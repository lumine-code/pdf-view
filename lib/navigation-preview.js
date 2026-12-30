// PDF.js renders only after the real viewport has moved. Keep one picture of
// the outgoing viewport while it draws the new sheets and positions a match.
// The live canvases must stay in the PDF.js buffer, which can evict them at
// any time. Copy only their visible parts and never read pixels back to JS.
class NavigationPreview {
  constructor(view) {
    this.view = view;
  }

  // A new destination may need worker round trips before it can move the
  // viewport. Keep the existing picture through late results of the old jump.
  hold(revision, signal) {
    if (!this.layer) return;
    this.revision = revision;
    this.searchPage = null;
    this.positioning = true;
    this.rememberScroll();
    this.armTimeout();
    if (signal) {
      const abort = () => {
        if (this.revision === revision) this.clear();
      };
      signal.addEventListener("abort", abort, { once: true });
      this.unsubscribe = () => signal.removeEventListener("abort", abort);
    }
  }

  begin(pageNumber, { search = false } = {}) {
    const { pdfViewer, viewport, loading, reloadPreview, destinationRevision } = this.view;
    if (
      (loading && !this.view.candidate) ||
      reloadPreview.positioning ||
      reloadPreview.layer ||
      !this.view.hasLayout()
    )
      return;
    const page = pageNumber && pdfViewer.getPageView(pageNumber - 1);
    if (!this.layer) {
      // Remember the old geometry before the jump. Even a buffered destination
      // may expose an unpainted neighbor or need a different adaptive scale.
      this.bounds = viewport.getBoundingClientRect();
      this.sheets = [];
      for (const { view } of pdfViewer._getVisiblePages().views) {
        const source = view.div.querySelector(".canvasWrapper > canvas");
        if (!source) continue;
        // Until a rotated replacement paints, PDF.js turns the previous
        // canvas using CSS. drawImage sees only the unrotated pixels.
        const rotation = Number(source.style.transform.match(/^rotate\((\d+)deg\)/)?.[1] || 0);
        this.sheets.push({ source, rect: source.getBoundingClientRect(), view, rotation });
      }
      if (!this.sheets.length) return;
    }
    // Successive jumps share the last complete picture, never a placeholder.
    this.revision = destinationRevision;
    this.searchPage = search ? page : null;
    this.positioning = true;
    this.top = this.left = null;
    this.armTimeout();
    if (page && !pdfViewer.renderingQueue.isViewFinished(page)) this.retain();
  }

  armTimeout() {
    this.disarm();
    // A cancelled PDF.js draw or failed worker may never send a layer event.
    this.timer = setTimeout(() => this.expire(), 2000);
  }

  disarm() {
    clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  expire() {
    // A slow replacement may still be reading its snapshot. Let pagesdestroy
    // take over this picture first, without expiring a subsequent jump.
    if (!this.layer || !this.view.loading) return this.clear();
    const revision = this.revision;
    const release = () => {
      if (this.revision === revision) this.clear();
    };
    this.view.whenReady().then(release, release);
  }

  retain() {
    if (this.layer) return;
    const { viewport, pdfViewer } = this.view;
    const doc = viewport.ownerDocument;
    const bounds = this.bounds;
    const ratio = Math.min(
      doc.defaultView.devicePixelRatio,
      Math.sqrt(pdfViewer.maxCanvasPixels / (bounds.width * bounds.height)),
    );
    const layer = doc.createElement("div");
    layer.className = "pdf-view-navigation-preview";
    layer.dataset.scrollbar = "none";
    layer.inert = true;
    for (const { source, rect, view, rotation } of this.sheets) {
      if (!source.width || !source.height) continue;
      const left = Math.max(bounds.left, rect.left);
      const top = Math.max(bounds.top, rect.top);
      const width = Math.min(bounds.right, rect.right) - left;
      const height = Math.min(bounds.bottom, rect.bottom) - top;
      if (width <= 0 || height <= 0) continue;
      const canvas = doc.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      const context = canvas.getContext("2d");
      if (!context) return this.clear();
      context.scale(canvas.width / width, canvas.height / height);
      if (rotation) {
        // Rotate about the full sheet's center, even when only a corner
        // intersects the viewport. The measured rectangle includes CSS scale.
        const w = rotation === 180 ? rect.width : rect.height;
        const h = rotation === 180 ? rect.height : rect.width;
        context.save();
        context.translate(rect.left - left + rect.width / 2, rect.top - top + rect.height / 2);
        context.rotate((rotation * Math.PI) / 180);
        context.drawImage(source, -w / 2, -h / 2, w, h);
        context.restore();
      } else context.drawImage(source, rect.left - left, rect.top - top, rect.width, rect.height);
      // The selected occurrence is painted over the paper by the text layer.
      // Keep it visible until the next result can replace it.
      if (this.view.searchAdapter.highlightMatches) {
        const current = source.getBoundingClientRect();
        for (const span of view.div.querySelectorAll(".textLayer .highlight")) {
          const hit = span.getBoundingClientRect();
          const x = hit.left - current.left + rect.left - left;
          const y = hit.top - current.top + rect.top - top;
          if (y >= height || y + hit.height <= 0) continue;
          context.fillStyle = doc.defaultView.getComputedStyle(span).backgroundColor;
          context.fillRect(x, y, hit.width, hit.height);
        }
      }
      const sheet = doc.createElement("div");
      Object.assign(sheet.style, {
        left: `${left - bounds.left}px`,
        top: `${top - bounds.top}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      sheet.append(canvas);
      layer.append(sheet);
    }
    this.sheets = null;
    if (!layer.childElementCount) return this.clear();
    this.layer = layer;
    this.view.preservePageFocus();
    this.view.setPreviewActive(true);
    viewport.before(layer);
  }

  pageMoved(revision, pending) {
    if (revision !== this.revision) return;
    if (pending) this.retain();
    this.rememberScroll();
    // Search publishes its own final position after dispatching the matches.
    if (this.searchPage) return;
    if (pending) pending.then(() => this.positioned(revision));
    else this.positioned(revision);
  }

  positioned(revision, signal) {
    if (revision !== this.revision) return;
    if (signal?.aborted) return this.clear();
    this.rememberScroll();
    this.positioning = false;
    this.revealIfReady();
  }

  rememberScroll() {
    this.top = this.view.viewport.scrollTop;
    this.left = this.view.viewport.scrollLeft;
  }

  didScroll() {
    if (!this.layer || this.top == null) return;
    const { viewport } = this.view;
    if (viewport.scrollTop !== this.top || viewport.scrollLeft !== this.left) this.interrupt();
  }

  revealIfReady() {
    if (this.revision == null || this.positioning || this.view.renderScheduler.suspended) return;
    const { pdfViewer } = this.view;
    if (this.searchPage?.textLayer && !this.searchPage.textLayer.highlighter.enabled)
      return this.retain();
    const { views } = pdfViewer._getVisiblePages();
    if (views.every(({ view }) => pdfViewer.renderingQueue.isViewFinished(view))) this.clear();
    else this.retain();
  }

  interrupt({ keepImage = false } = {}) {
    // User input also takes precedence over a delayed highlight when there
    // was no previous canvas to keep, or the preview has already expired.
    if (this.view.searchAdapter?.scrollRequest) this.view.searchAdapter.scrollRequest = null;
    if (this.revision == null && !this.layer) return;
    if (this.revision === this.view.destinationRevision) this.view.destinationRevision++;
    // Retire the pending destination, but keep the last complete picture
    // over a retained pane. Its canvas queue is asleep until the tab returns.
    if (keepImage && this.layer) this.retire();
    else this.clear();
  }

  resume() {
    if (!this.layer || this.revision != null) return;
    this.revision = this.view.destinationRevision;
    this.rememberScroll();
    this.armTimeout();
  }

  retire() {
    this.disarm();
    this.revision = this.searchPage = this.sheets = null;
    this.top = this.left = null;
    this.positioning = false;
  }

  takeLayer() {
    this.retire();
    const layer = this.layer;
    this.layer = null;
    return layer;
  }

  clear() {
    const layer = this.takeLayer();
    if (!layer) return;
    layer.remove();
    for (const sheet of layer.children) sheet.firstChild.width = 0;
    this.view.setPreviewActive(false);
  }
}

module.exports = NavigationPreview;
