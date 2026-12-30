// PDF.js clears the live column and starts at page one on setDocument().
// Keep just the visible sheets at their old viewport coordinates until the
// replacement can cover the whole viewport, including partially visible pages.
class ReloadPreview {
  constructor(view) {
    this.view = view;
    this.positioning = false;
  }

  begin() {
    this.view.preservePageFocus();
    this.positioning = true;
    // Keep the native scroll range (and the editor's scrollbar thumbs)
    // stable while PDF.js removes the column and fetches page geometry.
    // The viewport may include additional padding for a horizontal rail.
    const clip = this.view.pageClip;
    const { width, height } = clip.getBoundingClientRect();
    clip.style.width = `${width}px`;
    clip.style.height = `${height}px`;
    clip.classList.add("is-reloading");
    this.clip = clip;
  }

  releaseLayout() {
    if (!this.clip) return;
    this.clip.classList.remove("is-reloading");
    this.clip.style.removeProperty("width");
    this.clip.style.removeProperty("height");
    this.clip = null;
  }

  retainPages() {
    if (!this.positioning || this.layer || !this.view.pdfDocument) return;
    // A previous jump can still be waiting for its first canvas. Keep
    // the outgoing picture instead of moving those empty placeholders.
    this.layer = this.view.navigationPreview.takeLayer();
    if (this.layer) return;
    const { viewport, pagesElement, pdfViewer } = this.view;
    const bounds = viewport.getBoundingClientRect();
    const pages = pdfViewer._getVisiblePages().views.map(({ view: { div } }) => ({
      div,
      rect: div.getBoundingClientRect(),
    }));
    if (!pages.length) return;

    // Move the existing canvases and annotation layers without reading back
    // pixels or keeping a second PDF.js viewer. Preserve inherited PDF styles.
    const layer = pagesElement.cloneNode(false);
    layer.classList.remove("pdf-view-window");
    layer.style.removeProperty("width");
    layer.style.removeProperty("height");
    layer.classList.add("pdf-view-reload-preview");
    layer.dataset.scrollbar = "none";
    layer.inert = true;
    for (const { div, rect } of pages) {
      const sheet = layer.ownerDocument.createElement("div");
      Object.assign(sheet.style, {
        left: `${rect.left - bounds.left}px`,
        top: `${rect.top - bounds.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      div.style.removeProperty("top");
      sheet.append(div);
      layer.append(sheet);
    }
    viewport.before(layer);
    this.view.setPreviewActive(true);
    this.layer = layer;
  }

  revealIfReady() {
    if (
      !this.layer ||
      this.positioning ||
      this.view.previewScale != null ||
      this.view.zoomAnimation.active ||
      !this.view.hasLayout()
    )
      return;
    const { pdfViewer } = this.view;
    const { views } = pdfViewer._getVisiblePages();
    if (views.every(({ view }) => pdfViewer.renderingQueue.isViewFinished(view))) this.clear();
  }

  clear() {
    this.releaseLayout();
    this.positioning = false;
    if (!this.layer) return;
    this.layer.remove();
    this.view.setPreviewActive(false);
    this.layer = null;
  }
}

module.exports = ReloadPreview;
