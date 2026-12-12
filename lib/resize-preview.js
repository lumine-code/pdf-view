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
    const { adaptiveZoom, pdfViewer, pagesElement } = this.view;
    const page = pdfViewer.getPageView(adaptiveZoom.pageNumber - 1);
    if (!page?.pdfPage || !page.canvas || !page.div.isConnected) return false;
    this.page = page.div;
    this.size = adaptiveZoom.pageSize(page.pdfPage);
    this.subscription = lumine.workspace.onDidEndLayoutResize(() => {
      this.cancel();
      this.view.layoutChanged();
    });
    // Let the transform center the intrinsic column without repositioning
    // every row as the pane grows.
    pagesElement.style.minWidth = "0";
    this.update();
    return true;
  }

  update() {
    const { adaptiveZoom, pdfViewer, pagesElement, viewport } = this.view;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const scrollTop = viewport.scrollTop;
    // An in-flight page request can still change the unscaled column.
    const columnWidth = pagesElement.offsetWidth;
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
    nextTop = Math.max(0, Math.min(pagesElement.offsetHeight * ratio - height, nextTop));
    const x = viewport.scrollLeft + (width - columnWidth) / 2;
    const y = scrollTop - nextTop;
    // CSS transforms can extend scroll bounds but can't shrink them. Don't
    // show a horizontal rail for a sheet that fits the resized pane.
    viewport.classList.toggle("is-previewing-fit", columnWidth * ratio <= width + 0.5);
    pagesElement.style.transform = `translate(${x}px, ${y}px) scale(${ratio})`;
    this.view.frames.update(nextTop, ratio);
    this.view.toolbar.update();
  }

  cancel() {
    if (!this.active) return;
    this.subscription.dispose();
    this.subscription = null;
    this.page = null;
    this.scale = null;
    this.view.viewport.classList.remove("is-previewing-fit");
    const { style } = this.view.pagesElement;
    style.removeProperty("transform");
    style.removeProperty("min-width");
  }
}

module.exports = ResizePreview;
