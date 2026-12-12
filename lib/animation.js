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
    this.elapsed = 0;
    this.resume(immediate);
    return promise;
  }

  resume(immediate = false) {
    const owner = this.window;
    if (!owner || owner.closed) return this.cancel({ redraw: false });
    if (immediate || owner.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.cancelFrame();
      return this.tick(this.duration);
    }
    this.startedAt = owner.performance.now() - this.elapsed;
    if (this.frame?.window === owner) return;
    this.cancelFrame();
    this.requestFrame(owner);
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
    const progress = Math.min(1, this.elapsed / this.duration);
    const completion = this.resolve;
    const owner = this.window;
    try {
      this.draw(1 - (1 - progress) ** 3, progress === 1);
      // Drawing can synchronously cancel or retarget this gesture.
      if (this.resolve !== completion || this.frame) return;
      if (progress === 1) this.finish();
      else if (owner !== this.window) this.resume();
      else this.requestFrame(owner);
    } catch (error) {
      if (this.resolve === completion) this.cancel({ redraw: false });
      if (!this.view.destroyed) this.view.showError(error);
    }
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
