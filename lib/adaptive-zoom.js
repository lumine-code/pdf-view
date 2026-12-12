const EPSILON = 1e-8;
const SCROLL_SETTLE_MS = 90;

function adaptiveMode(value) {
  if (value === "auto") return "auto-width";
  if (["auto-width", "page-width", "page-height", "page-fit"].includes(value)) return value;
  return null;
}

class AdaptiveZoom {
  constructor(view) {
    this.view = view;
    this.mode = null;
    this.pageNumber = null;
    this.followingFocus = false;
    this.revision = 0;
  }

  setMode(mode, pageNumber, { followingFocus = false } = {}) {
    this.mode = mode;
    this.pageNumber = mode ? pageNumber : null;
    this.followingFocus = followingFocus;
    this.applied = null;
    this.invalidate();
  }

  selectPage(pageNumber, { followingFocus = false } = {}) {
    if (!this.mode || (this.pageNumber === pageNumber && this.followingFocus === followingFocus))
      return;
    this.pageNumber = pageNumber;
    this.followingFocus = followingFocus;
    this.invalidate();
  }

  invalidate({ scrolling = false } = {}) {
    if (!scrolling) this.cancelScrollFit();
    this.view.resizePreview.cancel();
    this.revision++;
  }

  didResize() {
    // At the old scale a taller pane's center can already be on the next
    // sheet. Fit the selected sheet until scrolling picks another one.
    if (this.mode === "page-height" || this.mode === "page-fit") this.followingFocus = false;
    this.invalidate();
  }

  rememberScroll() {
    this.scrollTop = this.view.viewport.scrollTop;
  }

  layoutKey() {
    const { pdfViewer, viewport } = this.view;
    return `${pdfViewer.pagesRotation}:${viewport.clientWidth}:${viewport.clientHeight}`;
  }

  didScroll() {
    const { viewport, pageLayout, loading, zoomAnimation } = this.view;
    const previous = this.scrollTop;
    this.rememberScroll();
    if (!this.mode || loading || zoomAnimation?.active || previous === viewport.scrollTop) return;
    const maximum = viewport.scrollHeight - viewport.clientHeight;
    if (previous > maximum && viewport.scrollTop >= maximum - 1) return;
    const pageNumber = pageLayout.pageAtFocusLine();
    if (!pageNumber) return;
    if (pageNumber !== this.pageNumber) {
      this.selectPage(pageNumber, { followingFocus: true });
      const { pdfViewer } = this.view;
      const page = pdfViewer.getPageView(pageNumber - 1)?.pdfPage;
      if (page && this.applied?.layout === this.layoutKey()) {
        const scale = this.scaleFor(this.pageSize(page), this.mode);
        if (Math.abs(scale - pdfViewer.currentScale) <= EPSILON)
          this.applied.pageNumber = pageNumber;
      }
    }
    if (this.applied?.pageNumber === pageNumber) return;
    // Keep the page indicator live, but don't rescale the whole document for
    // each different sheet that passes through the center of the viewport.
    // A scroll can also overtake an outstanding request for page geometry.
    if (this.pending?.revision === this.revision) this.invalidate();
    this.cancelScrollFit();
    const fit = (this.scrollFit = {});
    const settle = () => {
      if (this.scrollFit !== fit) return;
      const { scrollAnimation } = this.view;
      if (scrollAnimation.active) {
        scrollAnimation.promise.then(settle);
        return;
      }
      this.scrollFit = null;
      this.schedule();
    };
    fit.timer = setTimeout(settle, SCROLL_SETTLE_MS);
  }

  cancelScrollFit() {
    if (!this.scrollFit) return;
    clearTimeout(this.scrollFit.timer);
    this.scrollFit = null;
  }

  schedule() {
    if (
      !this.mode ||
      this.scrollFit ||
      this.scheduled ||
      this.view.loading ||
      this.view.destroyed ||
      this.view.resizePreview.active
    )
      return;
    this.scheduled = true;
    queueMicrotask(async () => {
      this.scheduled = false;
      if (
        this.scrollFit ||
        this.view.loading ||
        this.view.zoomAnimation.active ||
        this.view.resizePreview.active
      )
        return;
      try {
        await this.update();
      } catch (error) {
        this.view.showError(error);
      }
    });
  }

  update({ smooth = false, recenter = false } = {}) {
    this.cancelScrollFit();
    const view = this.view;
    const { pdfDocument, pdfViewer, viewport, pageLayout, zoomAnimation } = view;
    const { mode, followingFocus } = this;
    if (!mode || !pdfDocument || view.destroyed || !view.hasLayout()) return;
    const sameLayout = this.applied?.layout === this.layoutKey();
    if (followingFocus) {
      const focusedPage = pageLayout.pageAtFocusLine();
      // An initial fit or resize can fall back to the selected page in a gap.
      if (!focusedPage && sameLayout) return;
      if (focusedPage) this.selectPage(focusedPage, { followingFocus });
    }
    const { pageNumber } = this;
    if (this.pending?.revision === this.revision) return this.pending.promise;
    if (!smooth && sameLayout && this.applied?.pageNumber === pageNumber) return;
    const revision = ++this.revision;
    const current = () =>
      !view.destroyed && view.pdfDocument === pdfDocument && this.revision === revision;
    const pageView = pdfViewer.getPageView(pageNumber - 1);
    const publishFit = () => {
      this.applied = { pageNumber, layout: this.layoutKey() };
      pdfViewer.update();
    };
    const apply = (page) => {
      if (!page || !current()) return;
      // An unloaded row may have changed size while its geometry was pending.
      const focusLine = followingFocus ? pageLayout.focusLine() : null;
      if (followingFocus) {
        const focusedPage = pageLayout.pageAtFocusLine(focusLine);
        if (focusedPage && focusedPage !== pageNumber) return this.update({ smooth, recenter });
        if (!focusedPage && sameLayout) return;
      }
      const size = this.pageSize(page);
      const scale = this.scaleFor(size, mode);
      if (!(scale > 0 && Number.isFinite(scale))) return;
      const scaleChanged = Math.abs(scale - pdfViewer.currentScale) > EPSILON;
      if (!scaleChanged && (followingFocus || (!smooth && this.applied))) {
        publishFit();
        if (recenter) {
          pageLayout.rememberMiddle();
          const left = pageLayout.middle - viewport.scrollLeft;
          if (left && smooth) return view.scrollAnimation.by({ left }, { fractional: true });
          pageLayout.shiftHorizontal(left);
        }
        return;
      }
      if (scaleChanged) view.scrollAnimation.cancel();
      view.preservePageFocus();
      pageLayout.adjustToWidth();
      const anchor = this.captureAnchor(pageView, pageNumber, focusLine);
      const settle = () => {
        if (!current()) return;
        // A scrollbar can change the available box as the new scale settles.
        // Recheck once, then use a smaller fitting scale if it changed again.
        this.applyScale(this.scaleFor(size, mode));
        const fittingScale = this.scaleFor(size, mode);
        if (fittingScale < pdfViewer.currentScale - EPSILON) this.applyScale(fittingScale);
        zoomAnimation.restoreAnchor(anchor);
        if (!followingFocus) this.revealPage(pageView, pageNumber);
        this.rememberScroll();
        publishFit();
      };
      if (smooth) return zoomAnimation.to(scale, { anchor, onComplete: settle });
      this.applyScale(scale);
      settle();
    };
    if (pageView?.pdfPage) return apply(pageView.pdfPage);
    const promise = view
      .ensurePageGeometry(pageNumber)
      .then(apply, (error) => {
        if (current()) throw error;
      })
      .finally(() => {
        if (this.pending?.revision === revision) this.pending = null;
      });
    this.pending = { revision, promise };
    return promise;
  }

  pageSize(page) {
    return page.getViewport({
      scale: 96 / 72,
      rotation: (page.rotate + this.view.pdfViewer.pagesRotation) % 360,
    });
  }

  scaleFor(size, mode) {
    const { viewport } = this.view;
    const width = viewport.clientWidth / size.width;
    const height = viewport.clientHeight / size.height;
    if (mode === "auto-width") return Math.min(1, width);
    if (mode === "page-width") return width;
    if (mode === "page-height") return height;
    return Math.min(width, height);
  }

  applyScale(scale) {
    const { pdfViewer } = this.view;
    if (
      scale > 0 &&
      Number.isFinite(scale) &&
      (!pdfViewer.currentScaleValue || Math.abs(scale - pdfViewer.currentScale) > EPSILON)
    )
      pdfViewer.currentScaleValue = scale;
  }

  captureAnchor(page, pageNumber, focusLine = null) {
    const { viewport, zoomAnimation } = this.view;
    const bounds = viewport.getBoundingClientRect();
    const rect = page.div.getBoundingClientRect();
    const viewportTop = bounds.top + viewport.clientTop;
    const centerX = bounds.left + viewport.clientLeft + viewport.clientWidth / 2;
    if (focusLine != null) {
      const y = Math.max(rect.top, Math.min(rect.bottom, viewportTop + focusLine));
      const anchor = zoomAnimation.captureAnchor([rect.left + rect.width / 2, y], pageNumber);
      anchor.targetX = centerX;
      return anchor;
    }
    const y =
      rect.bottom > viewportTop && rect.top < viewportTop + viewport.clientHeight
        ? Math.max(viewportTop, rect.top)
        : null;
    const anchor = zoomAnimation.captureAnchor(
      [rect.left + rect.width / 2, y ?? rect.top],
      pageNumber,
    );
    anchor.x = centerX;
    anchor.y = y ?? viewportTop;
    return anchor;
  }

  revealPage(page, pageNumber) {
    const { viewport, pageLayout } = this.view;
    pageLayout.alignPage(pageNumber);
    viewport.scrollTop = this.clampToPage(
      viewport.scrollTop,
      page.div.offsetTop,
      page.div.offsetHeight,
    );
  }

  // Keep a short sheet fully visible, or keep the viewport on a tall sheet.
  // The preview and the final fit must agree as the sheet crosses that threshold.
  clampToPage(scrollTop, top, height) {
    const bottom = top + height - this.view.viewport.clientHeight;
    return Math.max(Math.min(top, bottom), Math.min(Math.max(top, bottom), scrollTop));
  }
}

module.exports = { AdaptiveZoom, adaptiveMode };
