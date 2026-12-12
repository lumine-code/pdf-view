const Animation = require("./animation");
const DURATION = 150;
const DRAWING_DELAY = 200;

// Keep one animation and one target per view. PDF.js reuses its existing
// canvases during the transition, then renders the visible pages at rest.
class ZoomAnimation extends Animation {
  constructor(view) {
    super(view, view.element, DURATION);
  }

  canAnimate() {
    return Boolean(this.view.pdfDocument);
  }

  to(scale, { origin, anchor, onComplete } = {}) {
    if (this.view.destroyed || !this.canAnimate()) {
      this.cancel({ redraw: false });
      return Promise.resolve();
    }
    this.targetScale = scale;
    this.startScale = this.view.pdfViewer.currentScale;
    this.anchor = anchor ?? this.captureAnchor(origin);
    this.onComplete = onComplete;
    return this.start(
      Math.abs(scale - this.startScale) < 0.000001 || Math.min(scale, this.startScale) < 0.1,
    );
  }

  draw(eased, final) {
    const scale = this.startScale * (this.targetScale / this.startScale) ** eased;
    this.apply(final ? this.targetScale : scale, final, eased);
  }

  captureAnchor(origin, pageNumber) {
    const viewport = this.view.viewport;
    const bounds = viewport.getBoundingClientRect();
    const x = origin?.[0] ?? bounds.left + viewport.clientWidth / 2;
    const y = origin?.[1] ?? bounds.top + viewport.clientHeight / 2;
    if (pageNumber == null) {
      const hit = this.view.element.ownerDocument
        .elementFromPoint(x, y)
        ?.closest(".page[data-page-number]");
      pageNumber =
        hit && this.view.pagesElement.contains(hit)
          ? Number(hit.dataset.pageNumber)
          : this.view.getCurrentPage();
    }
    const page = this.view.pdfViewer.getPageView(pageNumber - 1);
    if (!page?.viewport || !page.div) return { x, y, pageNumber };
    const rect = page.div.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x, y, pageNumber };
    const [pdfX, pdfY] = page.viewport.convertToPdfPoint(
      ((x - rect.left) * page.viewport.width) / rect.width,
      ((y - rect.top) * page.viewport.height) / rect.height,
    );
    return { x, y, pageNumber, pdfX, pdfY };
  }

  apply(scale, final, progress = 1) {
    const viewer = this.view.pdfViewer;
    this.drawingDelay = DRAWING_DELAY;
    try {
      // updateScale rounds to 0.01, which visibly steps at small zoom levels.
      // The exact setter shares PDF.js's layout path; the host defers canvas
      // drawing through refresh() while this animation applies each scale.
      viewer.currentScaleValue = scale;
      this.restoreAnchor(this.anchor, final ? 1 : progress);
    } finally {
      this.drawingDelay = null;
    }
  }

  restoreAnchor(anchor = this.anchor, progress = 1) {
    if (anchor?.pdfX === undefined) return;
    const page = this.view.pdfViewer.getPageView(anchor.pageNumber - 1);
    if (!page?.viewport) return;
    const rect = page.div.getBoundingClientRect();
    const [x, y] = page.viewport.convertToViewportPoint(anchor.pdfX, anchor.pdfY);
    const anchorX = anchor.x + ((anchor.targetX ?? anchor.x) - anchor.x) * progress;
    // Account for centered pages, pane offsets and rotated PDF coordinates.
    // Scroll bounds clamp an anchor that cannot physically stay in place.
    this.view.viewport.scrollLeft += rect.left + (x * rect.width) / page.viewport.width - anchorX;
    this.view.viewport.scrollTop += rect.top + (y * rect.height) / page.viewport.height - anchor.y;
  }

  finish() {
    const complete = this.onComplete;
    const scale = this.targetScale;
    const resolve = this.release();
    this.targetScale = null;
    this.onComplete = null;
    this.drawingDelay = DRAWING_DELAY;
    try {
      this.restoreAnchor();
      complete?.();
      this.view.layoutChanged();
      this.drawingDelay = null;
      this.view.pdfViewer.refresh();
    } finally {
      this.drawingDelay = null;
      resolve?.(scale);
    }
  }

  cancel({ redraw = true } = {}) {
    const resolve = this.release();
    this.targetScale = null;
    this.onComplete = null;
    resolve?.();
    if (resolve && redraw && !this.view.destroyed && this.view.pdfDocument)
      this.view.pdfViewer.refresh();
  }
}

module.exports = ZoomAnimation;
