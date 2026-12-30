// A PDF.js buffer is local to one document. Share the allowance for
// speculative paper across covered tabs, in actual backing pixels.
const EXTRA_PIXELS = 16 * 1024 * 1024;

class HiddenPageCache {
  constructor(limit = EXTRA_PIXELS, host = globalThis) {
    this.host = host;
    this.limit = limit;
    this.pages = new Map();
    this.pixels = 0;
  }

  retain(view, visible) {
    if (!view.paneInactive || !visible?.size || this.pages.has(view)) return;
    const { pdfViewer } = view;
    const entries = [];
    // Both the tabs and each native page buffer are oldest first. Use
    // the last published visibility pass without measuring hidden DOM.
    for (const page of pdfViewer.getCachedPageViews()) {
      if (visible.has(page.id)) continue;
      // Prefetch allocates its canvas before the first paint. A parked
      // neighbor still holds those pixels even if it never entered the DOM.
      const { canvas, renderTask } = page;
      if (!canvas || (!renderTask && !pdfViewer.renderingQueue.isViewFinished(page))) continue;
      const pixels = canvas.width * canvas.height;
      if (!pixels) continue;
      entries.push({ page, canvas, renderTask, pixels });
      this.pixels += pixels;
    }
    if (entries.length) this.pages.set(view, entries);
    this.schedule();
  }

  release(view) {
    const entries = this.pages.get(view);
    if (!entries) return;
    this.pages.delete(view);
    for (const entry of entries) this.pixels -= entry.pixels;
    if (this.pixels <= this.limit && this.idle != null) {
      this.host.cancelIdleCallback(this.idle);
      this.idle = null;
    }
  }

  schedule() {
    if (this.pixels <= this.limit || this.idle != null) return;
    const idle = this.host.requestIdleCallback((deadline) => {
      if (this.idle !== idle) return;
      this.idle = null;
      // Releasing a dense text layer can cost more than releasing its
      // canvas. Bound each turn even when Chromium reports a long idle.
      for (let i = 0; i < 3 && this.pixels > this.limit; i++) {
        if (deadline.timeRemaining() < 2) break;
        this.evict();
      }
      this.schedule();
    });
    this.idle = idle;
  }

  evict() {
    const [view, entries] = this.pages.entries().next().value;
    const { page, canvas, renderTask, pixels } = entries.shift();
    this.pixels -= pixels;
    if (!entries.length) this.pages.delete(view);
    // A reveal can precede its mutation observer, and a reload or zoom
    // can retire a canvas without changing the owner of the tab.
    if (
      view.destroyed ||
      !view.paneInactive ||
      view.pdfViewer.getPageView(page.id - 1) !== page ||
      page.canvas !== canvas ||
      (page.renderTask
        ? page.renderTask !== renderTask
        : !view.pdfViewer.renderingQueue.isViewFinished(page))
    )
      return;
    const selection = view.element.ownerDocument.getSelection();
    if (
      selection &&
      (view.pagesElement.contains(selection.anchorNode) ||
        view.pagesElement.contains(selection.focusNode))
    )
      return;
    // Use PDF.js's normal eviction path so text, links and worker data
    // retire together. The same page view can be drawn again on demand.
    page.destroy();
  }
}

module.exports = HiddenPageCache;
