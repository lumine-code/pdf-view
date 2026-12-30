const WINDOW_SETTLE_MS = 80;

// Changing PDFViewer.currentScaleValue updates every page, even with deferred
// canvas drawing. Keep the document at its committed scale throughout a layout
// gesture and project the existing pages into the changing viewport instead.
class ResizePreview {
  constructor(view) {
    this.view = view;
  }

  get active() {
    return this.page != null;
  }

  start(native) {
    const gesture = lumine.workspace.isLayoutResizeActive();
    if (!native && !gesture) return false;
    const { adaptiveZoom, pdfViewer } = this.view;
    const page = pdfViewer.getPageView(adaptiveZoom.pageNumber - 1);
    if (!page?.pdfPage || !page.canvas || !page.div?.isConnected) return false;
    this.size = adaptiveZoom.pageSize(page.pdfPage);
    if (gesture) {
      this.subscription = lumine.workspace.onDidEndLayoutResize(() => this.finish());
    } else {
      if (
        Math.abs(adaptiveZoom.scaleFor(this.size, adaptiveZoom.mode) - pdfViewer.currentScale) <
        1e-8
      )
        return false;
      // The window already has its new height. Keep the point from the old
      // reading line instead of sampling another sheet on maximize/restore.
      if (adaptiveZoom.followingFocus) {
        this.anchor = adaptiveZoom.captureAnchor(page, page.id, this.view.layoutHeight / 2);
      }
    }
    this.page = page.div;
    this.view.pageLayout.beginPreview();
    this.update();
    return true;
  }

  update() {
    const { adaptiveZoom, pdfViewer, viewport, pageLayout } = this.view;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    // Native windows have no layout gesture end event. ResizeObserver can
    // also report the projected column; only new viewport sizes extend the wait.
    if (!this.subscription && (this.width !== width || this.height !== height)) {
      this.width = width;
      this.height = height;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.finish(), WINDOW_SETTLE_MS);
    }
    const scrollTop = viewport.scrollTop;
    // An in-flight page request can still change the unscaled column.
    const top = this.page.offsetTop;
    const pageHeight = this.page.offsetHeight;
    this.scale = adaptiveZoom.scaleFor(this.size, adaptiveZoom.mode);
    const ratio = this.scale / pdfViewer.currentScale;
    // Match AdaptiveZoom's reading line, clamped to the selected sheet. At
    // the document edges the preview must respect the same scroll limits.
    const line = adaptiveZoom.followingFocus ? height / 2 : 0;
    const anchor = Math.max(top, Math.min(top + pageHeight, scrollTop + (this.anchor?.y ?? line)));
    let nextTop = this.anchor ? anchor * ratio - line : scrollTop + anchor * (ratio - 1);
    if (!adaptiveZoom.followingFocus)
      nextTop = adaptiveZoom.clampToPage(nextTop, top * ratio, pageHeight * ratio);
    pageLayout.preview(ratio, nextTop, adaptiveZoom.pageNumber);
    this.view.toolbar.update();
  }

  finishWindowResize() {
    if (this.active && !this.subscription) this.finish();
  }

  finish() {
    const commitResize = !this.subscription;
    const resizeAnchor = this.anchor;
    if (resizeAnchor) {
      resizeAnchor.y = this.view.viewport.clientHeight / 2;
      resizeAnchor.targetX = this.view.viewport.clientWidth / 2;
    }
    this.cancel();
    this.view.layoutChanged({ commitResize, resizeAnchor });
  }

  cancel() {
    if (!this.active) return;
    clearTimeout(this.timer);
    this.width = this.height = null;
    this.anchor = null;
    this.subscription?.dispose();
    this.subscription = null;
    this.page = null;
    this.scale = null;
    this.view.pageLayout.clearPreview();
  }
}

module.exports = ResizePreview;
