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
    const { viewport } = this.view;
    const previous = this.scrollTop;
    this.rememberScroll();
    if (!this.mode || previous === viewport.scrollTop) return;
    const maximum = viewport.scrollHeight - viewport.clientHeight;
    // A shrinking scroll range can clamp the native offset without user
    // input. Keep the existing transform in sync without starting a new fit.
    if (previous > maximum && viewport.scrollTop >= maximum - 1) return this.updateScrollPreview();
    this.updateScrollPreview(true);
  }

  // A page may acquire its real dimensions just after the scroll event.
  // Render and layout notifications can refine a gesture, but never start one.
  updateScrollPreview(scrolling = false) {
    if (!scrolling && !this.scrollFit) return;
    const { viewport, pageLayout, pdfViewer, loading, destroyed, zoomAnimation, resizePreview } =
      this.view;
    if (
      !this.mode ||
      destroyed ||
      loading ||
      zoomAnimation?.active ||
      resizePreview.active ||
      !this.view.hasLayout()
    )
      return;
    const focused = pageLayout.pageAtFocusLine();
    const pageNumber = focused ?? this.pageBeforeGap();
    if (!pageNumber) return this.cancelScrollFit();
    if (pageNumber !== this.pageNumber) this.selectPage(pageNumber, { followingFocus: true });
    if (this.applied?.pageNumber === this.pageNumber || !this.followingFocus) return;
    // A scroll can also overtake an outstanding request for page geometry.
    if (this.pending?.revision === this.revision) this.invalidate();
    if (this.previewScale == null) {
      const page = pdfViewer.getPageView(this.pageNumber - 1)?.pdfPage;
      if (page) {
        const scale = this.scaleFor(this.pageSize(page), this.mode);
        if (Math.abs(scale - pdfViewer.currentScale) <= EPSILON) {
          this.applied = { pageNumber: this.pageNumber, layout: this.layoutKey() };
          this.cancelScrollFit();
          return;
        }
        this.previewScale = scale;
        viewport.classList.add("is-previewing-scroll");
        pageLayout.beginPreview();
        this.view.toolbar.update();
      }
    }
    if (this.previewScale != null) this.projectScrollPreview(!focused);
    if (scrolling || !this.scrollFit) this.deferScrollFit();
  }

  pageBeforeGap() {
    // Keep the side we entered from. A scrollbar jump can skip several
    // sheets, in which case anchoring the original page pulls us backwards.
    const { viewport, pageLayout } = this.view;
    const line = viewport.scrollTop + pageLayout.focusLine();
    const geometry = this.view.pageWindow?.geometry;
    const below = geometry
      ? geometry.first(line) + 1
      : Number(pageLayout.visibleRows(line, Infinity).next().value?.dataset.pageNumber);
    if (geometry && below > geometry.count) return null;
    if (!below) return null;
    return below > this.pageNumber ? below - 1 : below;
  }

  projectScrollPreview(inGap) {
    const { viewport, pageLayout, pagesElement, pdfViewer } = this.view;
    const line = pageLayout.focusLine();
    const ratio = this.previewScale / pdfViewer.currentScale;
    const top = viewport.scrollTop;
    let anchor = line;
    if (ratio > 1) {
      // Pin the nearest sheet's edge to keep the reading line in the gap.
      if (inGap) {
        const index = this.pageNumber - 1;
        const position = this.view.pageWindow?.position(index);
        const { div } = pdfViewer.getPageView(index);
        const start = (position?.top ?? div.offsetTop) - top;
        anchor = Math.max(start, Math.min(line, start + (position?.height ?? div.offsetHeight)));
      } else {
        // Ease towards an edge only on its own sheet. At low zoom several
        // sheets may fit above the reading line even at the top of the file.
        if (this.pageNumber === 1) anchor = Math.min(line, top);
        if (this.pageNumber === pdfViewer.pagesCount) {
          const remaining = Math.max(0, pagesElement.offsetHeight - top - viewport.clientHeight);
          anchor += Math.max(0, line - remaining);
        }
      }
    }
    pageLayout.preview(ratio, top * ratio + anchor * (ratio - 1), this.pageNumber);
  }

  get scrollCompletion() {
    const { scrollAnimation, pageScroller } = this.view;
    if (pageScroller?.active) return pageScroller.finished;
    return scrollAnimation.active ? scrollAnimation.promise : null;
  }

  deferScrollFit() {
    if (this.scrollFit?.waiting) return;
    if (this.scrollFit) clearTimeout(this.scrollFit.timer);
    const fit = (this.scrollFit = {});
    const settle = () => {
      if (this.scrollFit !== fit) return;
      // Precise steps can take longer than the settle delay to move one pixel.
      const completion = this.scrollCompletion;
      if (completion) {
        fit.waiting = true;
        completion.then(settle);
        return;
      }
      this.scrollFit = null;
      this.schedule();
    };
    fit.timer = setTimeout(settle, SCROLL_SETTLE_MS);
  }

  cancelScrollFit() {
    if (this.scrollFit) clearTimeout(this.scrollFit.timer);
    this.scrollFit = null;
    if (this.previewScale != null) {
      this.previewScale = null;
      this.view.viewport.classList.remove("is-previewing-scroll");
      this.view.pageLayout.clearPreview();
    }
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
      if (this.scrollCompletion) {
        this.deferScrollFit();
        return;
      }
      try {
        await this.update();
      } catch (error) {
        this.view.showError(error);
      }
    });
  }

  update({ smooth = false, recenter = false, resizeAnchor } = {}) {
    const view = this.view;
    const { pdfDocument, pdfViewer, viewport, pageLayout, zoomAnimation } = view;
    const { mode, followingFocus } = this;
    // At a document edge the projected scroll offset may be clamped. Capture
    // the actual visible point before restoring the unscaled column.
    const previewAnchor =
      this.previewScale != null && view.hasLayout()
        ? this.captureAnchor(
            pdfViewer.getPageView(this.pageNumber - 1),
            this.pageNumber,
            pageLayout.focusLine(),
          )
        : resizeAnchor;
    this.cancelScrollFit();
    if (!mode || !pdfDocument || view.destroyed || !view.hasLayout()) return;
    const sameLayout = this.applied?.layout === this.layoutKey();
    if (followingFocus && !previewAnchor) {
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
      if (followingFocus && !previewAnchor) {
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
      const anchor = previewAnchor ?? this.captureAnchor(pageView, pageNumber, focusLine);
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
    this.view.pageWindow?.mount(page);
    const bounds = viewport.getBoundingClientRect();
    const rect = page.div.getBoundingClientRect();
    const viewportTop = bounds.top + viewport.clientTop;
    const centerX = viewport.clientWidth / 2;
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
    anchor.y = (y ?? viewportTop) - viewportTop;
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
