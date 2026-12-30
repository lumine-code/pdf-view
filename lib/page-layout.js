// PDF.js lays out pages in one column. Its auto margins now center every page
// against the column's intrinsic width, including pages smaller than the pane.
class PageLayout {
  constructor(view) {
    this.view = view;
    this.middle = null;
    this.scrollTop = 0;
    this.shifted = new Set();
  }

  beginPreview() {
    // Work in the intrinsic column. Center it with the transform instead of
    // letting a changing minimum width reposition every page.
    this.view.pagesElement.style.minWidth = "0";
  }

  preview(ratio, top, pageNumber, left) {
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
    // Share one range calculation with the frames. Read row offsets before
    // applying either the column transform or the individual translations.
    const rows = [...frames.rows(nextTop, ratio)];
    this.alignGaps(rows, pageNumber, ratio);
    viewport.classList.toggle("is-previewing-fit", overflow <= 0.5);
    pagesElement.style.transform = `translate(${x}px, ${y}px) scale(${ratio})`;
    frames.update(rows, ratio);
  }

  // PDF.js scales the paper but keeps its margins fixed. Compensate for
  // the transformed gaps on both sides of the sheet under the anchor.
  alignGaps(rows, pageNumber, ratio) {
    if (this.gap == null) {
      const page = this.view.pdfViewer.getPageView(pageNumber - 1);
      this.gap =
        this.view.pageWindow?.geometry?.gap ??
        parseFloat(this.view.resizeWindow.getComputedStyle(page.div).marginBottom);
    }
    const shifted = new Set();
    if (this.gap && ratio !== 1) {
      const step = this.gap * (1 / ratio - 1);
      for (const row of rows) {
        const distance = Number(row.dataset.pageNumber) - pageNumber;
        if (!distance) continue;
        row.style.translate = `0 ${distance * step}px`;
        shifted.add(row);
      }
    }
    for (const row of this.shifted) if (!shifted.has(row)) row.style.removeProperty("translate");
    this.shifted = shifted;
  }

  clearPreview() {
    const { viewport, pagesElement } = this.view;
    for (const row of this.shifted) row.style.removeProperty("translate");
    this.shifted.clear();
    this.gap = null;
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

  shiftVertical(previous, next) {
    const {
      viewport,
      adaptiveZoom,
      navigationPreview,
      renderScheduler,
      scrollAnimation,
      searchAdapter,
    } = this.view;
    viewport.scrollTop = next;
    const top = viewport.scrollTop;
    const delta = top - previous;
    if (!delta) return;
    // Rebase only gestures that still own the old offset. A newer manual
    // scroll must continue to interrupt a pending destination or search.
    if (this.scrollTop === previous) this.scrollTop = top;
    if (adaptiveZoom.scrollTop === previous) adaptiveZoom.rememberScroll();
    if (navigationPreview.top === previous) navigationPreview.top = top;
    if (renderScheduler.lastTop === previous) renderScheduler.lastTop = top;
    if (searchAdapter?.scrollRequest?.scrollTop === previous)
      searchAdapter.scrollRequest.scrollTop = top;
    scrollAnimation.shiftVertical(delta);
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
    const geometry = this.view.pageWindow?.geometry;
    if (geometry) {
      const index = geometry.first(line);
      return index < geometry.count && geometry.top(index) <= line ? index + 1 : null;
    }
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
    const { pdfViewer, pagesElement, pageWindow } = this.view;
    if (pageWindow?.active) {
      yield* pageWindow.rows(top, bottom, margin);
      return;
    }
    const count = pagesElement.children.length;
    const at = (index) => pagesElement.children[index];
    let low = 0;
    let high = count;
    // The most visible sheet usually contains the reading line or follows
    // the first partially visible row. Verify against the live offsets so
    // a jump, rotation or newly discovered paper size cannot stale the hint.
    const current = pdfViewer.currentPageNumber - 1;
    let mid = current >= 0 && current < count ? current : count >>> 1;
    while (low < high) {
      const page = at(mid);
      const start = page.offsetTop;
      if (start > top) high = mid;
      else if (start + page.offsetHeight <= top) low = mid + 1;
      else {
        low = mid;
        break;
      }
      mid = mid === current ? (start > top ? high - 1 : low) : (low + high) >>> 1;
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
