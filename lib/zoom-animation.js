const Animation = require("./animation");

// Each PDF.js scale change visits every page, even with drawing deferred.
// Keep intermediate frames in the presentation and commit the scale once.
class ZoomAnimation extends Animation {
  constructor(view, ZoomMotion) {
    super(view, view.element, ZoomMotion.duration);
    this.ZoomMotion = ZoomMotion;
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
    this.startScale = this.previewScale ?? this.view.pdfViewer.currentScale;
    this.anchor = anchor ?? this.captureAnchor(origin);
    this.onComplete = onComplete;
    return this.start(
      Math.abs(scale - this.startScale) < 0.000001 || Math.min(scale, this.startScale) < 0.1,
    );
  }

  beginSegment(now) {
    // Moving a pane rebases startedAt onto its new window clock. Keep all
    // segments in the original time domain so retargets preserve velocity.
    const previous = this.motion;
    const offset = previous ? previous.startTime - this.startedAt : 0;
    this.motion = new this.ZoomMotion({
      from: this.startScale,
      to: this.targetScale,
      now: now + offset,
      previous,
    });
    this.startedAt = this.motion.startTime - offset;
    this.segmentDuration = this.motion.endTime - this.motion.startTime;
  }

  drawFrame(elapsed) {
    const { startTime, endTime } = this.motion;
    const time = elapsed >= this.segmentDuration ? endTime : startTime + elapsed;
    const { scale, progress, done } = this.motion.sample(time);
    this.apply(scale, done, progress);
    return done;
  }

  release() {
    this.motion = null;
    return super.release();
  }

  captureAnchor(origin, pageNumber) {
    const viewport = this.view.viewport;
    const bounds = viewport.getBoundingClientRect();
    const left = bounds.left + viewport.clientLeft;
    const top = bounds.top + viewport.clientTop;
    const x = origin?.[0] ?? left + viewport.clientWidth / 2;
    const y = origin?.[1] ?? top + viewport.clientHeight / 2;
    if (pageNumber == null) {
      const hit = this.view.element.ownerDocument
        .elementFromPoint(x, y)
        ?.closest(".page[data-page-number]");
      pageNumber =
        hit && this.view.pagesElement.contains(hit)
          ? Number(hit.dataset.pageNumber)
          : this.view.getCurrentPage();
    }
    // Keep the screen point relative to the scrollport. A pane can move to
    // another column or presentation window while its animation is running.
    const anchor = { x: x - left, y: y - top, pageNumber };
    const page = this.view.pdfViewer.getPageView(pageNumber - 1);
    if (!page?.viewport || !page.div) return anchor;
    const rect = page.div.getBoundingClientRect();
    if (!rect.width || !rect.height) return anchor;
    [anchor.pdfX, anchor.pdfY] = page.viewport.convertToPdfPoint(
      ((x - rect.left) * page.viewport.width) / rect.width,
      ((y - rect.top) * page.viewport.height) / rect.height,
    );
    return anchor;
  }

  apply(scale, final, progress = 1) {
    if (final) return this.commit(scale, 1);
    const { anchor } = this;
    const { pdfViewer, pageLayout } = this.view;
    const page = pdfViewer.getPageView(anchor.pageNumber - 1);
    if (anchor.pdfX === undefined || !page?.div?.isConnected) return;
    if (this.previewScale == null) pageLayout.beginPreview();
    this.previewScale = scale;
    this.progress = progress;
    const ratio = scale / pdfViewer.currentScale;
    const [x, y] = page.viewport.convertToViewportPoint(anchor.pdfX, anchor.pdfY);
    // Offsets remain in the original layout even across wheel retargets.
    // The projected point stays under the cursor as long as scrolling permits.
    const columnX = page.div.offsetLeft + (x * page.div.offsetWidth) / page.viewport.width;
    const columnY = page.div.offsetTop + (y * page.div.offsetHeight) / page.viewport.height;
    pageLayout.preview(
      ratio,
      columnY * ratio - anchor.y,
      anchor.pageNumber,
      columnX * ratio - this.anchorX(anchor, progress),
    );
  }

  anchorX(anchor, progress) {
    return anchor.x + ((anchor.targetX ?? anchor.x) - anchor.x) * progress;
  }

  clearPreview() {
    if (this.previewScale == null) return;
    this.previewScale = null;
    this.view.pageLayout.clearPreview();
  }

  commit(scale, progress) {
    this.clearPreview();
    // The exact setter avoids updateScale's rounding to hundredths.
    this.view.pdfViewer.currentScaleValue = scale;
    this.restoreAnchor(this.anchor, progress);
  }

  restoreAnchor(anchor = this.anchor, progress = 1) {
    if (anchor?.pdfX === undefined) return;
    const page = this.view.pdfViewer.getPageView(anchor.pageNumber - 1);
    if (!page?.viewport) return;
    this.view.pageWindow?.mount(page);
    const { viewport } = this.view;
    const bounds = viewport.getBoundingClientRect();
    const rect = page.div.getBoundingClientRect();
    const [x, y] = page.viewport.convertToViewportPoint(anchor.pdfX, anchor.pdfY);
    const anchorX = this.anchorX(anchor, progress);
    // Account for centered pages, pane offsets and rotated PDF coordinates.
    // Scroll bounds clamp an anchor that cannot physically stay in place.
    viewport.scrollLeft +=
      rect.left -
      bounds.left -
      viewport.clientLeft +
      (x * rect.width) / page.viewport.width -
      anchorX;
    viewport.scrollTop +=
      rect.top -
      bounds.top -
      viewport.clientTop +
      (y * rect.height) / page.viewport.height -
      anchor.y;
  }

  finish() {
    const complete = this.onComplete;
    const scale = this.targetScale;
    const resolve = this.release();
    this.targetScale = null;
    this.onComplete = null;
    try {
      if (complete) complete();
      else this.view.pdfViewer.update();
    } finally {
      resolve?.(scale);
    }
  }

  cancel({ redraw = true } = {}) {
    const resolve = this.release();
    this.targetScale = null;
    this.onComplete = null;
    try {
      if (resolve && redraw && !this.view.destroyed && this.view.pdfDocument) {
        if (this.previewScale != null) this.commit(this.previewScale, this.progress);
        this.view.pdfViewer.update();
      } else this.clearPreview();
    } finally {
      resolve?.();
    }
  }
}

module.exports = ZoomAnimation;
