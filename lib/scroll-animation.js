const Animation = require("./animation");
const DURATION = 120;

class ScrollAnimation extends Animation {
  constructor(view) {
    super(view, view.viewport, DURATION);
  }

  canAnimate() {
    return this.view.hasLayout();
  }

  by({ left = 0, top = 0 }, { fractional = false } = {}) {
    if (this.view.destroyed || !this.canAnimate()) {
      this.cancel();
      return Promise.resolve();
    }
    const viewport = this.view.viewport;
    this.startLeft = viewport.scrollLeft;
    this.startTop = viewport.scrollTop;
    this.targetLeft = clamp(
      (this.active ? this.targetLeft : this.startLeft) + left,
      viewport.scrollWidth - viewport.clientWidth,
      fractional,
    );
    this.targetTop = clamp(
      (this.active ? this.targetTop : this.startTop) + top,
      viewport.scrollHeight - viewport.clientHeight,
      fractional,
    );
    return this.start(this.startLeft === this.targetLeft && this.startTop === this.targetTop);
  }

  draw(eased, final) {
    if (final) return this.apply(this.targetLeft, this.targetTop);
    this.apply(
      this.startLeft + (this.targetLeft - this.startLeft) * eased,
      this.startTop + (this.targetTop - this.startTop) * eased,
    );
  }

  apply(left, top) {
    this.view.viewport.scrollTo({ left, top, behavior: "instant" });
    // The native scroll notification comes a frame later.
    this.view.adaptiveZoom?.didScroll();
  }

  shiftHorizontal(delta) {
    if (!this.active) return;
    const { viewport } = this.view;
    const maximum = viewport.scrollWidth - viewport.clientWidth;
    this.startLeft = clamp(this.startLeft + delta, maximum, true);
    this.targetLeft = clamp(this.targetLeft + delta, maximum, true);
  }

  shiftVertical(delta) {
    if (!this.active) return;
    const { viewport } = this.view;
    const maximum = viewport.scrollHeight - viewport.clientHeight;
    this.startTop = clamp(this.startTop + delta, maximum, true);
    this.targetTop = clamp(this.targetTop + delta, maximum, true);
  }

  finish() {
    const resolve = this.release();
    this.targetLeft = this.targetTop = null;
    resolve?.();
  }

  cancel() {
    this.view.pageScroller?.interrupt();
    this.finish();
  }
}

function clamp(value, maximum, fractional) {
  const bounded = Math.max(0, Math.min(Math.max(0, maximum), value));
  return fractional ? bounded : Math.round(bounded);
}

module.exports = ScrollAnimation;
