const test = require("node:test");
const assert = require("node:assert/strict");
const ZoomAnimation = require("../../lib/zoom-animation");

// Exercise the PDF clock and commit boundary without loading the editor.
// The integration suite checks Lumine's actual motion and wheel response.
class LinearMotion {
  static duration = 150;

  constructor({ from, to, previous, now }) {
    this.from = from;
    this.to = to;
    this.startTime = this.lastFrame = previous?.lastFrame ?? now;
    this.endTime = now + LinearMotion.duration;
  }

  sample(now) {
    this.lastFrame = Math.max(this.lastFrame, now);
    if (this.lastFrame >= this.endTime) return { scale: this.to, progress: 1, done: true };
    const progress = (this.lastFrame - this.startTime) / (this.endTime - this.startTime);
    return { scale: this.from + (this.to - this.from) * progress, progress, done: false };
  }
}

function fixture(initialTime = 1000) {
  let now = initialTime;
  let nextFrame = 0;
  let viewChanged;
  const frames = new Map();
  const applied = [];
  let refreshes = 0;
  const window = {
    performance: { now: () => now },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame(callback) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const view = {
    destroyed: false,
    pdfDocument: {},
    element: { ownerDocument: { defaultView: window } },
    pageLayout: { clearPreview() {} },
    pdfViewer: {
      currentScale: 1,
      set currentScaleValue(scale) {
        this.currentScale = scale;
        refreshes++;
      },
      update() {},
    },
    onDidChangeView(callback) {
      viewChanged = callback;
      return {
        dispose: () => {
          viewChanged = null;
        },
      };
    },
    showError: (error) => assert.fail(error),
  };
  const animation = new ZoomAnimation(view, LinearMotion);
  animation.captureAnchor = (origin) => ({ origin });
  animation.apply = (scale, final) => {
    applied.push({ time: now, scale, final });
    if (final) animation.commit(scale, 1);
    else animation.previewScale = scale;
  };
  return {
    animation,
    view,
    applied,
    get displayedScale() {
      return animation.previewScale ?? view.pdfViewer.currentScale;
    },
    setTime(time) {
      assert.ok(time >= now, "The test clock must move forwards");
      now = time;
    },
    frame(time, timestamp = time) {
      this.setTime(time);
      assert.equal(frames.size, 1, "Exactly one animation frame should be pending");
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(timestamp);
    },
    get pendingFrames() {
      return frames.size;
    },
    get pendingCallback() {
      return frames.values().next().value;
    },
    get observing() {
      return Boolean(viewChanged);
    },
    moveTo(other) {
      view.element.ownerDocument = other.view.element.ownerDocument;
      viewChanged?.();
    },
    get refreshes() {
      return refreshes;
    },
  };
}

test("wheel retargets keep scaling while requested targets accumulate", async () => {
  const clock = fixture();
  let requestedScale = 1;
  let completion;
  let lastInputTime;
  for (let index = 1; index <= 30; index++) {
    const frameTime = 1000 + index * 16.7;
    lastInputTime = frameTime - 0.1;
    clock.setTime(lastInputTime);
    requestedScale *= 1.1;
    const promise = clock.animation.to(requestedScale);
    completion ??= promise;
    assert.equal(promise, completion, "Retargeting should preserve the active completion");
    assert.equal(clock.animation.targetScale, requestedScale);
    const beforeFrame = clock.displayedScale;
    clock.frame(frameTime);
    assert.ok(
      clock.displayedScale > beforeFrame,
      `Zoom must visibly advance during wheel input ${index}`,
    );
    assert.ok(clock.displayedScale < requestedScale);
    assert.equal(clock.animation.motion.endTime, lastInputTime + LinearMotion.duration);
  }
  assert.ok(requestedScale > 17, "Wheel targets should accumulate independently of drawn scale");
  assert.equal(clock.view.pdfViewer.currentScale, 1);
  assert.equal(clock.refreshes, 0);
  assert.equal(clock.applied.length, 30);
  assert.ok(clock.applied.every(({ final }) => !final));

  clock.frame(lastInputTime + LinearMotion.duration);
  assert.equal(clock.view.pdfViewer.currentScale, requestedScale);
  assert.equal(clock.refreshes, 1);
  assert.equal(await completion, requestedScale);
  assert.equal(clock.animation.active, false);
  assert.equal(clock.pendingFrames, 0);
});

test("wheel inputs just after every frame timestamp still zoom throughout the burst", async () => {
  const clock = fixture();
  let completion;
  let lastInput;
  for (let i = 0; i < 26; i++) {
    const time = 1000 + i * 16;
    lastInput = time + 0.5;
    clock.setTime(lastInput);
    const previous = clock.displayedScale;
    const target = Math.exp((i + 1) * 0.02);
    completion = clock.animation.to(target);
    clock.frame(time + 1, time);
    if (i === 0) assert.equal(clock.displayedScale, previous);
    else {
      // The clock starts at the last drawn frame and includes the 0.5 ms
      // between this frame's timestamp and the retargeting input.
      const elapsed = i === 1 ? 15.5 : 16;
      const progress = (clock.displayedScale - previous) / (target - previous);
      assert.ok(Math.abs(progress - elapsed / (LinearMotion.duration + elapsed + 0.5)) < 1e-10);
    }
  }
  assert.equal(clock.refreshes, 0);
  clock.frame(lastInput + LinearMotion.duration - 1);
  assert.equal(clock.animation.active, true);
  clock.frame(lastInput + LinearMotion.duration);
  assert.equal(await completion, Math.exp(26 * 0.02));
  assert.equal(clock.refreshes, 1);
});

test("zoom starts at the input time and finishes on its deadline without an empty frame", async () => {
  const clock = fixture(1250);
  let completions = 0;
  const completion = clock.animation.to(2, { onComplete: () => completions++ });

  clock.frame(1290);
  assert.ok(clock.displayedScale > 1);
  assert.ok(clock.displayedScale < 2);
  assert.equal(clock.applied[0].final, false);

  clock.frame(1400);
  assert.equal(await completion, 2);
  assert.equal(clock.view.pdfViewer.currentScale, 2);
  assert.equal(clock.applied.at(-1).final, true);
  assert.equal(completions, 1);
  assert.equal(clock.animation.active, false);
  assert.equal(clock.pendingFrames, 0);
});

test("cancellation resolves completion and clears the active animation", async () => {
  const clock = fixture();
  let completions = 0;
  const completion = clock.animation.to(2, { onComplete: () => completions++ });
  clock.frame(1040);
  const interruptedScale = clock.displayedScale;

  clock.animation.cancel();

  assert.equal(await completion, undefined);
  assert.equal(clock.animation.active, false);
  assert.equal(clock.animation.targetScale, null);
  assert.equal(clock.pendingFrames, 0);
  assert.equal(clock.view.pdfViewer.currentScale, interruptedScale);
  assert.equal(clock.refreshes, 1);
  assert.equal(completions, 0);
});

test("a frame timestamp preceding the input cannot reverse a zoom", async () => {
  const clock = fixture();
  const completion = clock.animation.to(1.1);
  // RAF timestamps describe the frame's start, which can precede a later
  // input's performance.now() even though the callback runs after that input.
  clock.frame(1001, 999);
  assert.equal(clock.displayedScale, 1);
  assert.equal(clock.animation.active, true);
  clock.frame(1030);
  assert.ok(clock.displayedScale > 1);
  assert.ok(clock.displayedScale < 1.1);
  clock.frame(1150);
  assert.equal(await completion, 1.1);
});

test("retiring a document discards its pending preview without changing the scale", async () => {
  const clock = fixture();
  const completion = clock.animation.to(2);
  clock.frame(1030);
  assert.ok(clock.displayedScale > 1);
  clock.animation.cancel({ redraw: false });
  assert.equal(await completion, undefined);
  assert.equal(clock.displayedScale, 1);
  assert.equal(clock.refreshes, 0);
  assert.equal(clock.pendingFrames, 0);
});

test("zoom resumes on a new window clock even when the previous window stops painting", async () => {
  const first = fixture();
  const next = fixture(5);
  let finished = 0;
  const completion = first.animation.to(2, { onComplete: () => finished++ });
  first.frame(1040);
  const drawn = first.displayedScale;
  const stale = first.pendingCallback;
  first.moveTo(next);
  assert.equal(first.pendingFrames, 0);
  assert.equal(next.pendingFrames, 1);
  stale(1200);
  assert.equal(first.applied.length, 1);
  next.frame(5);
  assert.equal(first.displayedScale, drawn);
  next.frame(115);
  assert.equal(await completion, 2);
  assert.equal(finished, 1);
  assert.equal(first.refreshes, 1);
  assert.equal(first.observing, false);
  assert.equal(next.pendingFrames, 0);
});

test("a retargeted zoom carries the time left until its new deadline to another window", async () => {
  const first = fixture();
  const next = fixture(5);
  const completion = first.animation.to(2);
  first.frame(1040);
  first.setTime(1060);
  assert.equal(first.animation.to(3), completion);
  first.frame(1070);
  const drawn = first.displayedScale;
  first.moveTo(next);
  next.frame(5);
  assert.equal(first.displayedScale, drawn);
  // The retarget ends at 1210 on the first clock, 140 ms after the move.
  next.frame(144);
  assert.equal(first.animation.active, true);
  next.frame(145);
  assert.equal(await completion, 3);
  assert.equal(first.refreshes, 1);
});

test("retargeting after a move uses the new window's clock and the same motion", async () => {
  const first = fixture(10000);
  const next = fixture(5);
  const completion = first.animation.to(2);
  first.frame(10045);
  const drawn = first.displayedScale;
  first.moveTo(next);
  next.setTime(15);
  assert.equal(first.animation.to(3), completion);
  next.frame(16, 5);
  assert.equal(first.displayedScale, drawn);
  next.frame(15 + LinearMotion.duration - 1);
  assert.ok(first.displayedScale > drawn && first.displayedScale < 3);
  next.frame(15 + LinearMotion.duration);
  assert.equal(await completion, 3);
  assert.equal(first.refreshes, 1);
});

test("a reduced-motion retarget settles once and a stale callback cannot redraw it", async () => {
  const clock = fixture();
  const completion = clock.animation.to(2);
  const stale = clock.pendingCallback;
  clock.animation.window.matchMedia = () => ({ matches: true });
  assert.equal(clock.animation.to(3), completion);
  assert.equal(await completion, 3);
  assert.equal(clock.pendingFrames, 0);
  stale(1150);
  assert.equal(clock.applied.length, 1);
  assert.equal(clock.refreshes, 1);
  assert.equal(clock.observing, false);
});

test("a lost document releases the pending zoom without painting", async () => {
  const clock = fixture();
  const completion = clock.animation.to(2);
  clock.view.pdfDocument = null;
  clock.frame(1050);
  assert.equal(await completion, undefined);
  assert.equal(clock.applied.length, 0);
  assert.equal(clock.refreshes, 0);
  assert.equal(clock.observing, false);
});

test("a failed request on the destination window settles the original zoom", async () => {
  const first = fixture();
  const next = fixture();
  const failure = new Error("Cannot schedule frame");
  const errors = [];
  first.view.showError = (error) => errors.push(error);
  next.animation.window.requestAnimationFrame = () => {
    throw failure;
  };
  const completion = first.animation.to(2);
  first.moveTo(next);
  assert.equal(await completion, undefined);
  assert.deepEqual(errors, [failure]);
  assert.equal(first.pendingFrames, 0);
  assert.equal(first.observing, false);
  assert.equal(first.animation.active, false);
});
