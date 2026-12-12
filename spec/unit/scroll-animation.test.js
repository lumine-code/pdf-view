const test = require("node:test");
const assert = require("node:assert/strict");
const ScrollAnimation = require("../../lib/scroll-animation");

function fixture(initialTime = 1000) {
  let now = initialTime;
  let nextFrame = 0;
  const frames = new Map();
  const ownerWindow = {
    performance: { now: () => now },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame(callback) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const viewport = {
    ownerDocument: { defaultView: ownerWindow },
    scrollLeft: 150,
    scrollTop: 200,
    scrollWidth: 2000,
    scrollHeight: 3000,
    clientWidth: 650,
    clientHeight: 420,
    scrollTo({ left, top, behavior }) {
      assert.equal(behavior, "instant");
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  };
  const view = { viewport, destroyed: false, hasLayout: () => true };
  const animation = new ScrollAnimation(view);
  return {
    animation,
    ownerWindow,
    view,
    viewport,
    setTime(time) {
      assert.ok(time >= now, "The input clock must move forwards");
      now = time;
    },
    frame(callbackTime, timestamp = callbackTime) {
      this.setTime(callbackTime);
      assert.equal(frames.size, 1, "Exactly one animation frame should be pending");
      const [id, callback] = frames.entries().next().value;
      frames.delete(id);
      callback(timestamp);
    },
    get pendingFrames() {
      return frames.size;
    },
    get pendingCallback() {
      return frames.values().next().value;
    },
  };
}

test("lagging frame timestamps cannot move either axis backwards or prove elapsed animation time", async () => {
  const clock = fixture();
  const completion = clock.animation.by({ left: 100, top: 80 });
  assert.equal(clock.animation.window, clock.ownerWindow);

  // Callback execution time and its frame timestamp are distinct. Two RAFs
  // do not guarantee a timestamp strictly between input and the 120ms end.
  clock.frame(1001, 999);
  clock.frame(1002, 1000);
  assert.equal(clock.viewport.scrollLeft, 150);
  assert.equal(clock.viewport.scrollTop, 200);
  assert.equal(clock.animation.active, true);

  clock.frame(1030);
  assert.ok(clock.viewport.scrollLeft > 150 && clock.viewport.scrollLeft < 250);
  assert.ok(clock.viewport.scrollTop > 200 && clock.viewport.scrollTop < 280);
  clock.frame(1120);
  await completion;
  assert.equal(clock.viewport.scrollLeft, 250);
  assert.equal(clock.viewport.scrollTop, 280);
  assert.equal(clock.animation.active, false);
  assert.equal(clock.pendingFrames, 0);
});

test("held inputs retarget the drawn position while accumulating both outstanding distances", async () => {
  const clock = fixture();
  const completion = clock.animation.by({ top: 42 });
  for (let index = 0; index < 3; index++)
    assert.equal(clock.animation.by({ left: 65 }), completion);
  assert.equal(clock.animation.targetLeft, 345);
  assert.equal(clock.animation.targetTop, 242);
  clock.frame(1030);
  const left = clock.viewport.scrollLeft;
  const top = clock.viewport.scrollTop;
  assert.ok(left > 150 && left < 345);
  assert.ok(top > 200 && top < 242);

  clock.setTime(1040);
  assert.equal(clock.animation.by({ left: -20, top: 10 }), completion);
  assert.equal(clock.viewport.scrollLeft, left);
  assert.equal(clock.viewport.scrollTop, top);
  assert.equal(clock.animation.targetLeft, 325);
  assert.equal(clock.animation.targetTop, 252);
  clock.frame(1070);
  assert.ok(clock.viewport.scrollLeft > left && clock.viewport.scrollLeft < 325);
  assert.ok(clock.viewport.scrollTop > top && clock.viewport.scrollTop < 252);
  clock.frame(1160);
  await completion;
  assert.equal(clock.viewport.scrollLeft, 325);
  assert.equal(clock.viewport.scrollTop, 252);
  assert.equal(clock.pendingFrames, 0);
});

test("wheel inputs just after every frame timestamp still scroll throughout the burst", async () => {
  const clock = fixture();
  let completion;
  let lastInput;
  for (let i = 0; i < 26; i++) {
    const time = 1000 + i * 16;
    lastInput = time + 0.5;
    clock.setTime(lastInput);
    const promise = clock.animation.by({ top: 20 });
    completion ??= promise;
    assert.equal(promise, completion);
    const previous = clock.viewport.scrollTop;
    clock.frame(time + 1, time);
    if (i === 0) assert.equal(clock.viewport.scrollTop, previous);
    else assert.ok(clock.viewport.scrollTop > previous);
  }
  assert.ok(clock.viewport.scrollTop > 200 + 0.75 * 26 * 20);
  clock.frame(lastInput + 119);
  assert.equal(clock.animation.active, true);
  clock.frame(lastInput + 120);
  await completion;
  assert.equal(clock.viewport.scrollTop, 200 + 26 * 20);
  assert.equal(clock.pendingFrames, 0);
});

test("cancellation resolves the current completion and removes its owning-window frame", async () => {
  const clock = fixture();
  const completion = clock.animation.by({ left: 100, top: 100 });
  clock.frame(1040);
  const position = [clock.viewport.scrollLeft, clock.viewport.scrollTop];
  clock.animation.cancel();
  await completion;
  assert.deepEqual([clock.viewport.scrollLeft, clock.viewport.scrollTop], position);
  assert.equal(clock.pendingFrames, 0);
  assert.equal(clock.animation.frame, null);
  assert.equal(clock.animation.active, false);
});

test("retargeting in another window preserves distance and rejects the old frame", async () => {
  const first = fixture();
  const next = fixture(10);
  const { animation, viewport } = first;
  const completion = animation.by({ top: 100 });
  const stale = first.pendingCallback;
  viewport.ownerDocument = next.viewport.ownerDocument;
  assert.equal(animation.by({ left: 80, top: 10 }), completion);
  assert.equal(first.pendingFrames, 0);
  assert.equal(next.pendingFrames, 1);
  stale(1120);
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop], [150, 200]);
  next.frame(130);
  await completion;
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop], [230, 310]);
  assert.equal(next.pendingFrames, 0);
});

test("a cancelled frame cannot complete a later gesture on the same window", async () => {
  const clock = fixture();
  const first = clock.animation.by({ left: 100 });
  const stale = clock.pendingCallback;
  clock.animation.cancel();
  await first;
  const second = clock.animation.by({ top: 50 });
  stale(2000);
  assert.equal(clock.animation.active, true);
  assert.equal(clock.viewport.scrollTop, 200);
  clock.frame(1120);
  await second;
  assert.equal(clock.viewport.scrollTop, 250);
});

for (const invalidation of ["destroyed", "no-layout"]) {
  test(`a frame stops and resolves its completion when the view becomes ${invalidation}`, async () => {
    const clock = fixture();
    const completion = clock.animation.by({ top: 100 });
    if (invalidation === "destroyed") clock.view.destroyed = true;
    else clock.view.hasLayout = () => false;
    clock.frame(1030);
    await completion;
    assert.equal(clock.viewport.scrollTop, 200);
    assert.equal(clock.animation.active, false);
    assert.equal(clock.pendingFrames, 0);
  });
}
