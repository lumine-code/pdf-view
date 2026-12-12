// Changing PDFViewer.currentScaleValue updates every page, even with deferred
// canvas drawing. Keep the document at its committed scale throughout a layout
// gesture and project the existing pages into the changing viewport instead.
class ResizePreview {
  constructor(view) {
    this.view = view;
  }

  get active() {
    return this.subscription != null;
  }

  start() {
    const { adaptiveZoom, pdfViewer } = this.view;
    const page = pdfViewer.getPageView(adaptiveZoom.pageNumber - 1);
    if (!page?.pdfPage || !page.canvas || !page.div.isConnected) return false;
    this.page = page.div;
    this.size = adaptiveZoom.pageSize(page.pdfPage);
    this.subscription = lumine.workspace.onDidEndLayoutResize(() => {
      this.cancel();
      this.view.layoutChanged();
    });
    this.view.pageLayout.beginPreview();
    this.update();
    return true;
  }

  update() {
    const { adaptiveZoom, pdfViewer, viewport } = this.view;
    const height = viewport.clientHeight;
    const scrollTop = viewport.scrollTop;
    // An in-flight page request can still change the unscaled column.
    const top = this.page.offsetTop;
    const pageHeight = this.page.offsetHeight;
    this.scale = adaptiveZoom.scaleFor(this.size, adaptiveZoom.mode);
    const ratio = this.scale / pdfViewer.currentScale;
    // Match AdaptiveZoom's reading line, clamped to the selected sheet. At
    // the document edges the preview must respect the same scroll limits.
    const line = adaptiveZoom.followingFocus ? height / 2 : 0;
    const anchor = Math.max(top, Math.min(top + pageHeight, scrollTop + line));
    let nextTop = scrollTop + anchor * (ratio - 1);
    if (!adaptiveZoom.followingFocus)
      nextTop = adaptiveZoom.clampToPage(nextTop, top * ratio, pageHeight * ratio);
    this.view.pageLayout.preview(ratio, nextTop);
    this.view.toolbar.update();
  }

  cancel() {
    if (!this.active) return;
    this.subscription.dispose();
    this.subscription = null;
    this.page = null;
    this.scale = null;
    this.view.pageLayout.clearPreview();
  }
}

module.exports = ResizePreview;
