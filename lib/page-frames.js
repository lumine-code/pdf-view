// Frames live outside the inverted paper. Even an offscreen CSS anchor needs
// layout on every resize, so only keep nearby rows ahead of a scroll or zoom.
class PageFrames {
  constructor(view) {
    this.view = view;
    this.frames = new Map();
    this.margin = 2;
  }

  has(page) {
    return this.frames.has(page.div);
  }

  rows(top, ratio = 1) {
    // Row offsets are in layout pixels even when the preview is transformed.
    const { viewport, pageLayout } = this.view;
    return pageLayout.visibleRows(top / ratio, (top + viewport.clientHeight) / ratio, this.margin);
  }

  update(rows, ratio = 1) {
    const { viewport, pdfViewer, pageFrames, pageWindow } = this.view;
    // A retained pane keeps its document and offsets. Leave the existing
    // anchors alone until the first visible layout can reconcile them.
    if (this.view.paneInactive) return;
    if (!pdfViewer || !this.view.hasLayout()) return this.destroy();
    rows ??= this.rows(viewport.scrollTop);

    // Measure the whole visible range before changing anchors or clips.
    const bounds = viewport.getBoundingClientRect();
    const clips = new Map();
    let first, last;
    for (const row of rows) {
      const pages = row.classList.contains("spread") ? row.children : [row];
      for (const page of pages) {
        if (!page.dataset.pageNumber) continue;
        const number = Number(page.dataset.pageNumber);
        first ??= number;
        last = number;
        const paper = pdfViewer.getPageView(number - 1)?.viewport;
        if (paper) clips.set(page, frameClip(bounds, page.getBoundingClientRect(), paper, ratio));
      }
    }

    for (const page of this.frames.keys()) {
      if (!clips.has(page)) this.remove(page);
    }
    let next = pageFrames.firstElementChild;
    for (const [page, clip] of clips) {
      let frame = this.frames.get(page);
      if (!frame) {
        const anchor = `--pdf-view-page-${page.dataset.pageNumber}`;
        page.style.anchorName = anchor;
        page.classList.add("pdf-view-framed-page");
        frame = pageFrames.ownerDocument.createElement("div");
        frame.className = "pdf-view-page-frame";
        frame.style.positionAnchor = anchor;
        pageFrames.insertBefore(frame, next);
        this.frames.set(page, frame);
      }
      if (frame.style.getPropertyValue("--pdf-view-frame-clip") !== clip)
        frame.style.setProperty("--pdf-view-frame-clip", clip);
      next = frame.nextElementSibling;
    }
    if (pageWindow?.active && first != null) pageWindow.fill(first - 1, last);
  }

  remove(page) {
    page.style.removeProperty("anchor-name");
    page.classList.remove("pdf-view-framed-page");
    this.frames.get(page).remove();
    this.frames.delete(page);
  }

  destroy() {
    for (const page of this.frames.keys()) this.remove(page);
  }
}

function frameClip(bounds, rect, paper, ratio) {
  // PDF.js rounds down for rasterization. The missing width is split by
  // the page's auto margins, while the missing height is below the page.
  const inlineRounding = Math.max(0, (paper.width * ratio - rect.width) / 2);
  const blockRounding = Math.max(0, paper.height * ratio - rect.height);
  const gaps = [
    rect.top - bounds.top,
    bounds.right - rect.right - inlineRounding,
    bounds.bottom - rect.bottom - blockRounding,
    rect.left - bounds.left - inlineRounding,
  ];
  // Fitting uses integer client dimensions even when the pane is fractional.
  return gaps.map((gap) => (gap <= 0.5 ? "1px" : "-1px")).join(" ");
}

module.exports = PageFrames;
