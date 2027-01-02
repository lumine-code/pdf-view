// A gesture keeps one completion across retargets. Window clocks can have
// different origins, so carry the elapsed time of the last drawn frame.
class Animation {
  constructor(view, element, duration) {
    this.view = view;
    this.element = element;
    this.duration = duration;
    this.frame = null;
  }

  get window() {
    return this.element.ownerDocument.defaultView;
  }

  get active() {
    return this.resolve != null;
  }

  start(immediate) {
    if (!this.active) {
      const { promise, resolve } = Promise.withResolvers();
      this.promise = promise;
      this.resolve = resolve;
      this.viewChanges = this.view.onDidChangeView?.(() => {
        // The old window may close before it can deliver another frame.
        if (this.frame && this.frame.window !== this.window) this.resume();
      });
    }
    const promise = this.promise;
    this.resume({ fromInput: true, immediate });
    return promise;
  }

  resume({ fromInput = false, immediate = false } = {}) {
    const owner = this.window;
    if (!owner || owner.closed) return this.cancel({ redraw: false });
    const now = owner.performance.now();
    if (fromInput) {
      this.beginSegment(now, owner);
      this.elapsed = 0;
    } else {
      this.startedAt = now - this.elapsed;
    }
    if (immediate || owner.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.cancelFrame();
      return this.tick(this.segmentDuration);
    }
    if (this.frame?.window === owner) return;
    this.cancelFrame();
    this.requestFrame(owner);
  }

  beginSegment(now, owner) {
    // Wheel input can arrive just after every RAF timestamp. Retarget from
    // the last drawn frame so those inputs cannot keep progress at zero,
    // but keep the finish deadline relative to the newest input.
    this.startedAt = this.frame?.window === owner ? this.startedAt + this.elapsed : now;
    this.segmentDuration = now + this.duration - this.startedAt;
  }

  requestFrame(owner) {
    const frame = { window: owner, cancel: owner.cancelAnimationFrame.bind(owner) };
    this.frame = frame;
    try {
      frame.id = owner.requestAnimationFrame((time) => {
        if (this.frame !== frame) return;
        this.frame = null;
        if (owner !== this.window) return this.resume();
        this.tick(time - this.startedAt);
      });
    } catch (error) {
      this.frame = null;
      this.cancel({ redraw: false });
      if (!this.view.destroyed) this.view.showError(error);
    }
  }

  tick(elapsed) {
    if (this.view.destroyed || !this.canAnimate()) return this.cancel({ redraw: false });
    this.elapsed = Math.max(this.elapsed, elapsed);
    const completion = this.resolve;
    const owner = this.window;
    try {
      const done = this.drawFrame(this.elapsed);
      // Drawing can synchronously cancel or retarget this gesture.
      if (this.resolve !== completion || this.frame) return;
      if (done) this.finish();
      else if (owner !== this.window) this.resume();
      else this.requestFrame(owner);
    } catch (error) {
      if (this.resolve === completion) this.cancel({ redraw: false });
      if (!this.view.destroyed) this.view.showError(error);
    }
  }

  drawFrame(elapsed) {
    const progress = Math.min(1, elapsed / this.segmentDuration);
    this.draw(1 - (1 - progress) ** 3, progress === 1);
    return progress === 1;
  }

  cancelFrame() {
    const frame = this.frame;
    this.frame = null;
    frame?.cancel(frame.id);
  }

  release() {
    this.cancelFrame();
    this.viewChanges?.dispose();
    this.viewChanges = null;
    const resolve = this.resolve;
    this.resolve = null;
    return resolve;
  }
}

module.exports = Animation;
