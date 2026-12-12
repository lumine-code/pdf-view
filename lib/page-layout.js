// PDF.js lays out pages in one column. Its auto margins now center every page
// against the column's intrinsic width, including pages smaller than the pane.
class PageLayout {
  constructor(view) {
    this.view = view;
    this.middle = null;
    this.scrollTop = 0;
  }

  beginPreview() {
    // Work in the intrinsic column. Center it with the transform instead of
    // letting a changing minimum width reposition every page.
    this.view.pagesElement.style.minWidth = "0";
  }

  preview(ratio, top, left) {
    const { viewport, pagesElement, frames } = this.view;
    const width = pagesElement.offsetWidth;
    const available = viewport.clientWidth;
    const overflow = Math.max(0, width * ratio - available);
    const nextLeft = left == null ? overflow / 2 : Math.max(0, Math.min(overflow, left));
    const nextTop = Math.max(
      0,
      Math.min(pagesElement.offsetHeight * ratio - viewport.clientHeight, top),
    );
    // The column scales about its top center. Keep the native offsets intact
    // until the final scale is known, including when crossing the fit width.
    const x = viewport.scrollLeft + (available - width) / 2 + overflow / 2 - nextLeft;
    const y = viewport.scrollTop - nextTop;
    viewport.classList.toggle("is-previewing-fit", overflow <= 0.5);
    pagesElement.style.transform = `translate(${x}px, ${y}px) scale(${ratio})`;
    frames.update(nextTop, ratio);
  }

  clearPreview() {
    const { viewport, pagesElement } = this.view;
    viewport.classList.remove("is-previewing-fit");
    pagesElement.style.removeProperty("transform");
    pagesElement.style.removeProperty("min-width");
  }

  measureMiddle() {
    const { viewport, pagesElement } = this.view;
    return Math.max(0, (pagesElement.offsetWidth - viewport.clientWidth) / 2);
  }

  rememberMiddle() {
    this.middle = this.measureMiddle();
  }

  adjustToWidth() {
    const middle = this.measureMiddle();
    const previous = this.middle;
    this.middle = middle;
    if (previous == null || previous === middle || this.view.loading) return;
    // A lazily discovered width moves the whole column. Keep the same part of
    // it in view, except when the browser has already clamped to the right edge.
    if (middle < previous && this.view.viewport.scrollLeft >= 2 * middle) return;
    // Browser scroll offsets snap to physical pixels. Round the two absolute
    // positions so successive odd-width changes don't accumulate half pixels.
    const ratio = this.view.viewport.ownerDocument.defaultView.devicePixelRatio;
    return this.shiftHorizontal(
      (Math.round(middle * ratio) - Math.round(previous * ratio)) / ratio,
    );
  }

  shiftHorizontal(delta) {
    const { viewport, scrollAnimation, pan } = this.view;
    const previous = viewport.scrollLeft;
    viewport.scrollLeft += delta;
    const shift = viewport.scrollLeft - previous;
    if (!shift) return;
    scrollAnimation.shiftHorizontal(shift);
    if (pan) pan.left += shift;
    return shift;
  }

  alignPage(pageNumber, previousLeft = this.view.viewport.scrollLeft) {
    const { pdfViewer, viewport } = this.view;
    const page = pdfViewer.getPageView(pageNumber - 1)?.div;
    if (!page?.isConnected) return;
    const left = page.offsetLeft;
    const width = page.offsetWidth;
    const available = viewport.clientWidth;
    viewport.scrollLeft =
      width <= available
        ? left + (width - available) / 2
        : Math.max(left, Math.min(left + width - available, previousLeft));
  }

  scrollToPage(pageNumber) {
    const { viewport, pdfViewer } = this.view;
    this.adjustToWidth();
    const offset = viewport.scrollLeft - this.middle;
    pdfViewer.currentPageNumber = pageNumber;
    this.rememberMiddle();
    this.alignPage(pageNumber, this.middle + offset);
    return offset;
  }

  didScroll() {
    const { viewport, loading, zoomAnimation } = this.view;
    const top = viewport.scrollTop;
    const movedVertically = top !== this.scrollTop;
    this.scrollTop = top;
    if (movedVertically && !loading && !zoomAnimation?.active) this.revealVisibleRow();
  }

  focusLine() {
    return this.view.viewport.clientHeight / 2;
  }

  pageAtFocusLine(offset = this.focusLine()) {
    const line = this.view.viewport.scrollTop + offset;
    const row = this.visibleRows(line, Infinity).next().value;
    return row?.offsetTop <= line ? Number(row.dataset.pageNumber) : null;
  }

  revealVisibleRow() {
    if (!this.middle) return;
    const { viewport, pagesElement } = this.view;
    const left = viewport.scrollLeft;
    const right = left + viewport.clientWidth;
    const axis = pagesElement.offsetWidth / 2;
    if (left < axis && right > axis) return;

    // PDF.js only renders pages intersecting both axes. A vertical move from
    // the edge of a wide sheet can otherwise leave a completely blank pane.
    const top = viewport.scrollTop;
    const bottom = top + viewport.clientHeight;
    let hasPage = false;
    for (const page of this.visibleRows(top, bottom)) {
      hasPage = true;
      if (page.offsetLeft < right && page.offsetLeft + page.offsetWidth > left) return;
    }
    if (hasPage) this.shiftHorizontal(axis - (left + right) / 2);
  }

  *visibleRows(top, bottom, margin = 0) {
    const { pdfViewer, pagesElement, pageGroups } = this.view;
    const grouped = pageGroups?.active;
    const count = grouped ? pdfViewer.pagesCount : pagesElement.children.length;
    const at = grouped
      ? (index) => pdfViewer.getPageView(index).div
      : (index) => pagesElement.children[index];
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const page = at(mid);
      if (page.offsetTop + page.offsetHeight <= top) low = mid + 1;
      else high = mid;
    }
    for (let index = Math.max(0, low - margin); index < count; index++) {
      const page = at(index);
      if (page.offsetTop >= bottom) {
        if (margin === 0) break;
        margin--;
      }
      yield page;
    }
  }
}

module.exports = PageLayout;
