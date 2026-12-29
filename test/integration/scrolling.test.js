const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF scrolling", () => {
  let viewer, main, directory, scrollClock;

  beforeEach(async ({ mock }) => {
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-scroll-"));
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: 8 }));
    viewer = main.createViewer(file);
    viewer.element.style.cssText = "position:absolute;width:650px;height:420px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    viewer.setScale(2);
    await frames();
    const native = viewer.element.ownerDocument.defaultView.matchMedia.bind(window);
    mock.method(viewer.element.ownerDocument.defaultView, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: false } : native(query),
    );
  });

  afterEach(async () => {
    scrollClock?.restore();
    scrollClock = null;
    const observation = viewer.fileObservation;
    await viewer.destroy();
    await observation.closed;
    await lumine.packages.deactivatePackage("pdf-view");
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw Error("Unsafe scroll fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function frames() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function arrow(target, key) {
    const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target });
    lumine.keymaps.handleKeyboardEvent(event);
    return event;
  }

  function useScrollClock() {
    const animation = viewer.scrollAnimation;
    const ownerWindow = viewer.viewport.ownerDocument.defaultView;
    assert.equal(animation.window, ownerWindow);
    let time = 0;
    let nextFrame = 0;
    const callbacks = new Map();
    const animationWindow = {
      performance: { now: () => time },
      matchMedia: ownerWindow.matchMedia.bind(ownerWindow),
      requestAnimationFrame(callback) {
        const id = ++nextFrame;
        callbacks.set(id, callback);
        return id;
      },
      cancelAnimationFrame: (id) => callbacks.delete(id),
    };
    // Control only this gesture's clock. PDF.js keeps its native window.
    Object.defineProperty(animation, "window", { configurable: true, value: animationWindow });
    scrollClock = {
      frame(timestamp) {
        assert.ok(timestamp >= time);
        time = timestamp;
        assert.equal(callbacks.size, 1);
        const [id, callback] = callbacks.entries().next().value;
        callbacks.delete(id);
        callback(timestamp);
      },
      restore() {
        animation.cancel();
        assert.equal(callbacks.size, 0);
        delete animation.window;
      },
    };
    return scrollClock;
  }

  it("scrolls by normal and precise steps without replacing page navigation", async () => {
    lumine.config.set("core.smoothScrolling", false);
    lumine.config.set("core.commandScrollDistance", 0.25);
    const port = viewer.viewport;
    viewer.focus();
    port.scrollTop = 200;
    const height = port.clientHeight - lumine.scrollbars.getGeometry(port).scrollEndInset;
    const page = (target, key, shiftKey = false) => {
      const event = new KeyboardEvent("keydown", {
        key,
        code: key,
        altKey: true,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      target.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true }));
      return event;
    };
    assert.equal(page(port, "PageDown").defaultPrevented, true);
    assert.ok(Math.abs(port.scrollTop - (200 + height / 4)) <= 1);
    const top = port.scrollTop;
    page(port, "PageUp", true);
    assert.ok(Math.abs(port.scrollTop - (top - height / 16)) <= 1);
    const precise = port.scrollTop;
    await lumine.commands.dispatch(port, "pdf-view:scroll-step-down-precisely");
    assert.ok(Math.abs(port.scrollTop - (precise + height / 16)) <= 1);
    assert.equal(document.activeElement, port);
    const input = viewer.toolbar.pageInput;
    input.focus();
    const before = port.scrollTop;
    assert.equal(page(input, "PageDown", true).defaultPrevented, false);
    assert.equal(port.scrollTop, before);
  });

  it("keeps a held page shortcut linear, switches precision and stops on Alt release", ({
    mock,
  }) => {
    const port = viewer.viewport;
    // A focused annotation moves to the stable viewport when scrolling starts.
    const link = document.createElement("a");
    link.href = "#page=2";
    viewer.pagesElement.querySelector(".page").append(link);
    link.focus({ preventScroll: true });
    assert.equal(document.activeElement, link);
    const frames = [];
    const owner = port.ownerDocument.defaultView;
    const now = owner.performance.now();
    mock.method(owner.performance, "now", () => now);
    mock.method(viewer.pageScroller.frame, "schedule", (window, callback) => {
      assert.equal(window, owner);
      frames.push(callback);
    });
    const send = (type, key, extra = {}) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent(type, {
          key,
          code: key,
          bubbles: true,
          cancelable: true,
          altKey: true,
          ...extra,
        }),
      );
    port.scrollTop = 100;
    const height = port.clientHeight - lumine.scrollbars.getGeometry(port).scrollEndInset;
    send("keydown", "PageDown");
    assert.equal(document.activeElement, port);
    for (let i = 1; i <= 12; i++) frames.shift()(now + i * 25);
    assert.ok(Math.abs(port.scrollTop - (100 + height / 2)) <= 1);
    send("keydown", "Shift", { shiftKey: true });
    send("keydown", "PageDown", { shiftKey: true, repeat: true });
    for (let i = 13; i <= 18; i++) frames.shift()(now + i * 25);
    assert.ok(Math.abs(port.scrollTop - (100 + (height * 9) / 16)) <= 1);
    const stopped = port.scrollTop;
    send("keyup", "Alt", { altKey: false, shiftKey: true });
    send("keydown", "PageDown", { altKey: false, shiftKey: true, repeat: true });
    frames.shift()(now + 500);
    assert.equal(port.scrollTop, stopped);
    assert.equal(frames.length, 0);
    send("keyup", "PageDown", { altKey: false });
  });

  it("animates both axes and accumulates held arrows through the public commands", async ({
    mock,
  }) => {
    const commands = lumine.commands
      .findCommands({ target: viewer.viewport })
      .map(({ name }) => name);
    for (const direction of ["up", "down", "left", "right"])
      assert.ok(commands.includes(`pdf-view:scroll-${direction}`));
    viewer.viewport.scrollTop = 200;
    viewer.viewport.scrollLeft = 150;
    viewer.focus();
    const clock = useScrollClock();
    const run = mock.method(main, "run");
    arrow(viewer.viewport, "down");
    for (let i = 0; i < 3; i++) arrow(viewer.viewport, "right");
    assert.deepEqual(
      globalThis.callArgs(run).map(([, action]) => action),
      ["scroll-down", "scroll-right", "scroll-right", "scroll-right"],
    );
    assert.equal(viewer.viewport.scrollTop, 200);
    assert.equal(viewer.viewport.scrollLeft, 150);
    const targetTop = viewer.scrollAnimation.targetTop;
    const targetLeft = viewer.scrollAnimation.targetLeft;
    assert.equal(targetTop, Math.round(200 + viewer.viewport.clientHeight / 10));
    assert.equal(targetLeft, 150 + 3 * Math.round(viewer.viewport.clientWidth / 10));
    clock.frame(30);
    assert.ok(viewer.viewport.scrollTop > 200);
    assert.ok(viewer.viewport.scrollTop < targetTop);
    assert.ok(viewer.viewport.scrollLeft > 150);
    assert.ok(viewer.viewport.scrollLeft < targetLeft);
    clock.frame(120);
    await viewer.scrollAnimation.promise;
    assert.equal(viewer.viewport.scrollTop, targetTop);
    assert.equal(viewer.viewport.scrollLeft, targetLeft);
    assert.equal(document.activeElement, viewer.viewport);
  });

  it("leaves arrows native while editing the page number", () => {
    const input = viewer.toolbar.pageInput;
    input.focus();
    const before = viewer.viewport.scrollTop;
    for (const key of ["up", "down", "left", "right"])
      assert.equal(arrow(input, key).defaultPrevented, false);
    assert.equal(viewer.scrollAnimation.active, false);
    assert.equal(viewer.viewport.scrollTop, before);
  });

  it("keeps an accumulated arrow movement running across PDF page changes", async () => {
    await viewer.setAutoWidth();
    viewer.viewport.scrollTop = 0;
    let pending;
    for (let i = 0; i < 24; i++) pending = viewer.executeCommand("scroll-down");
    const target = viewer.scrollAnimation.targetTop;
    await pending;
    assert.equal(viewer.viewport.scrollTop, target);
    viewer.pdfViewer.update();
    assert.ok(viewer.getCurrentPage() > 1);
    assert.equal(viewer.zoomMode, "auto-width");
  });

  it("leaves adaptive zoom only when middle-button autoscroll moves the PDF horizontally", async () => {
    viewer.element.style.height = "1000px";
    await viewer.goToPage(2);
    await viewer.setScale("page-height");
    await frames();
    const { viewport } = viewer;
    const { scale } = viewer.getViewState();
    const left = viewport.scrollLeft;
    assert.ok(viewport.scrollWidth - viewport.clientWidth - left > 30);

    const bounds = viewport.getBoundingClientRect();
    const origin = { clientX: bounds.left + bounds.width / 2, clientY: bounds.top + 100 };
    const pointer = (target, type, properties) => {
      const event = new PointerEvent(type, {
        ...origin,
        bubbles: true,
        cancelable: true,
        pointerType: "mouse",
        pointerId: 4,
        isPrimary: true,
        ...properties,
      });
      target.dispatchEvent(event);
      return event;
    };
    assert.equal(
      pointer(viewport, "pointerdown", { button: 1, buttons: 4 }).defaultPrevented,
      false,
    );
    pointer(viewport, "pointerup", { button: 1, buttons: 0 });
    assert.equal(viewer.getViewState().scaleValue, "page-height");

    // Synthetic pointers cannot start Chromium's autoscroll. Supply the
    // native offset changes after moving the pointer beyond the viewer.
    const outside = viewport.ownerDocument.body;
    pointer(outside, "pointermove", { clientY: origin.clientY + 90 });
    viewport.scrollTop = viewer.pdfViewer.getPageView(2).div.offsetTop;
    await conditionPromise(() => viewer.getCurrentPage() === 3);
    assert.equal(viewer.getViewState().scaleValue, "page-height");
    assert.equal(viewport.scrollLeft, left);

    pointer(outside, "pointermove", { clientX: bounds.right + 40 });
    assert.equal(viewer.getViewState().scaleValue, "page-height");
    const { scrollTop } = viewport;
    viewport.scrollLeft += 30;
    await conditionPromise(() => viewer.getViewState().scaleValue === String(scale));
    assert.equal(viewer.pdfViewer.currentScale, scale);
    assert.equal(viewport.scrollLeft, left + 30);
    assert.equal(viewport.scrollTop, scrollTop);
  });

  it("stops old scrolling for manual input, zoom, explicit navigation and destruction", async () => {
    viewer.viewport.scrollTop = 200;
    viewer.executeCommand("scroll-down");
    await frames();
    const wheel = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
    viewer.handleWheel(wheel);
    const stopped = viewer.viewport.scrollTop;
    assert.equal(wheel.defaultPrevented, false);
    assert.equal(viewer.scrollAnimation.active, false);
    await frames();
    assert.equal(viewer.viewport.scrollTop, stopped);
    viewer.executeCommand("scroll-down");
    viewer.viewport.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    assert.equal(viewer.scrollAnimation.active, false);
    viewer.executeCommand("scroll-down");
    viewer.setScale(1.5);
    assert.equal(viewer.scrollAnimation.active, false);
    viewer.executeCommand("scroll-down");
    viewer.goToPage(3);
    assert.equal(viewer.scrollAnimation.active, false);
    assert.equal(viewer.getCurrentPage(), 3);
    const pending = viewer.executeCommand("scroll-down");
    await viewer.destroy();
    await pending;
    assert.equal(viewer.scrollAnimation.frame, null);
  });

  it("honors reduced motion and clamps at the scroll boundaries", async () => {
    viewer.element.ownerDocument.defaultView.matchMedia.mock.mockImplementation(() => ({
      matches: true,
    }));
    viewer.viewport.scrollTop = 0;
    await viewer.executeCommand("scroll-up");
    assert.equal(viewer.viewport.scrollTop, 0);
    await viewer.executeCommand("scroll-down");
    assert.equal(viewer.viewport.scrollTop, Math.round(viewer.viewport.clientHeight / 10));
    viewer.viewport.scrollLeft = viewer.viewport.scrollWidth;
    const end = viewer.viewport.scrollLeft;
    await viewer.executeCommand("scroll-right");
    assert.equal(viewer.viewport.scrollLeft, end);
    assert.equal(viewer.scrollAnimation.active, false);
    assert.equal(viewer.scrollAnimation.frame, null);
  });

  it("leaves ordinary wheel input to Chromium and only cancels armed modifier gestures", ({
    mock,
  }) => {
    const zoom = mock.method(viewer, "zoomBy", () => {});
    const scroll = mock.method(viewer, "scrollBy", () => {});
    const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
    viewer.viewport.dispatchEvent(plain);
    assert.equal(plain.defaultPrevented, false);
    const alt = new WheelEvent("wheel", { altKey: true, cancelable: true, deltaY: 100 });
    viewer.handleWheel(alt, false);
    assert.equal(alt.defaultPrevented, false);
    assert.equal(scroll.mock.callCount(), 0);
    assert.equal(zoom.mock.callCount(), 0);
    const ctrl = new WheelEvent("wheel", { ctrlKey: true, cancelable: true, deltaY: -10 });
    viewer.handleWheel(ctrl, false);
    assert.equal(ctrl.defaultPrevented, false);
    assert.equal(zoom.mock.callCount(), 0);
    viewer.viewport.dispatchEvent(ctrl);
    assert.equal(ctrl.defaultPrevented, true);
    assert.equal(zoom.mock.callCount(), 1);
  });

  it("keeps the hand bound to its pointer and retires it before any stale move", ({ mock }) => {
    const port = viewer.viewport;
    let captured;
    mock.method(port, "setPointerCapture", (id) => {
      captured = id;
    });
    mock.method(port, "hasPointerCapture", (id) => id === captured);
    mock.method(port, "releasePointerCapture", () => {
      captured = null;
    });
    const pointer = (type, options = {}) =>
      port.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: 200,
          clientY: 200,
          pointerId: 7,
          ...options,
        }),
      );
    for (const end of ["blur", "focus", "lost", "release", "cancel", "tool", "window"]) {
      viewer.executeCommand("hand-tool");
      port.scrollLeft = port.scrollTop = 100;
      pointer("pointerdown");
      pointer("pointerup", { pointerId: 8, buttons: 0 });
      pointer("pointercancel", { pointerId: 8 });
      pointer("pointerup", { button: 2 });
      assert.equal(captured, 7);
      pointer("pointermove", { clientX: 175, clientY: 150 });
      assert.equal(port.scrollLeft, 125);
      assert.equal(port.scrollTop, 150);
      port.scrollLeft += 20;
      port.scrollTop += 120;
      pointer("pointermove", { clientX: 185, clientY: 165 });
      assert.equal(port.scrollLeft, 135);
      assert.equal(port.scrollTop, 255);
      if (end === "blur") window.dispatchEvent(new Event("blur"));
      if (end === "focus") viewer.toolbar.scaleInput.focus();
      if (end === "lost") {
        captured = null;
        pointer("lostpointercapture");
      }
      if (end === "release") pointer("pointermove", { buttons: 0 });
      if (end === "cancel") pointer("pointercancel");
      if (end === "tool") viewer.executeCommand("select-tool");
      if (end === "window") viewer.prepareWindowChange();
      assert.equal(captured, null);
      assert.equal(viewer.element.classList.contains("is-panning"), false);
      pointer("pointermove", { clientX: 30, clientY: 30 });
      assert.equal(port.scrollLeft, 135);
      assert.equal(port.scrollTop, 255);
    }
    viewer.executeCommand("hand-tool");
    port.scrollLeft = port.scrollTop = 100;
    pointer("pointerdown");
    viewer.pagesElement.dispatchEvent(
      new PointerEvent("lostpointercapture", { pointerId: 7, bubbles: true }),
    );
    assert.equal(captured, 7);
    pointer("pointerup", { buttons: 0, clientX: 185, clientY: 165 });
    assert.equal(captured, null);
    assert.equal(port.scrollLeft, 115);
    assert.equal(port.scrollTop, 135);

    // A drag clamped at the edge must not eat the next wheel step or
    // replay the overshoot when only one axis starts moving again.
    port.scrollLeft = port.scrollTop = 0;
    pointer("pointerdown");
    pointer("pointermove", { clientX: 250, clientY: 250 });
    port.scrollLeft = port.scrollTop = 120;
    pointer("pointermove", { clientX: 250, clientY: 245 });
    assert.equal(port.scrollLeft, 120);
    assert.equal(port.scrollTop, 125);
    pointer("pointerup", { buttons: 0, clientX: 245, clientY: 245 });
    assert.equal(port.scrollLeft, 125);
    assert.equal(port.scrollTop, 125);
  });

  it("releases capture if the owner changes tools while acquiring the hand", ({ mock }) => {
    const port = viewer.viewport;
    viewer.executeCommand("hand-tool");
    mock.method(port, "setPointerCapture", () => viewer.executeCommand("select-tool"));
    mock.method(port, "hasPointerCapture", () => true);
    const release = mock.method(port, "releasePointerCapture", () => {});
    port.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, buttons: 1 }));
    assert.equal(release.mock.callCount(), 1);
    assert.equal(viewer.element.classList.contains("is-panning"), false);
  });

  it("focuses a grabbed PDF and retires a hand started during a reload", async ({ mock }) => {
    const port = viewer.viewport;
    viewer.executeCommand("hand-tool");
    const reload = viewer.reload();
    const outside = document.createElement("button");
    viewer.element.append(outside);
    outside.focus();
    assert.equal(document.activeElement, outside);
    mock.method(port, "setPointerCapture", () => {});
    mock.method(port, "hasPointerCapture", () => true);
    const release = mock.method(port, "releasePointerCapture", () => {});
    const held = { pointerId: 7, buttons: 1, clientX: 120, clientY: 105 };
    port.dispatchEvent(new PointerEvent("pointerdown", { ...held, cancelable: true }));
    assert.equal(document.activeElement, port);
    assert.equal(viewer.element.classList.contains("is-panning"), true);
    await reload;
    assert.equal(release.mock.callCount(), 1);
    assert.equal(viewer.element.classList.contains("is-panning"), false);
    const top = port.scrollTop;
    port.dispatchEvent(new PointerEvent("pointermove", { ...held, clientY: 0 }));
    assert.equal(port.scrollTop, top);
  });

  it("keeps Auto Width and pending renders on horizontal Ctrl or Meta wheel input", async ({
    mock,
  }) => {
    await viewer.setAutoWidth();
    const reset = mock.method(viewer.renderScheduler, "reset");
    for (const modifier of ["ctrlKey", "metaKey"]) {
      const event = new WheelEvent("wheel", { [modifier]: true, deltaX: 120, cancelable: true });
      viewer.viewport.dispatchEvent(event);
      assert.equal(viewer.zoomMode, "auto-width");
      assert.equal(reset.mock.callCount(), 0);
      assert.equal(event.defaultPrevented, false);
    }
  });

  it("ignores wheel input already handled by a child while scrolling", async ({ mock }) => {
    await viewer.setAutoWidth();
    const clock = useScrollClock();
    const pending = viewer.executeCommand("scroll-down");
    const reset = mock.method(viewer.renderScheduler, "reset");
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, {}]) {
      const event = new WheelEvent("wheel", {
        ...modifiers,
        deltaY: 120,
        cancelable: true,
        bubbles: true,
      });
      viewer.pagesElement.addEventListener("wheel", (e) => e.preventDefault(), { once: true });
      viewer.pagesElement.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(viewer.zoomMode, "auto-width");
      assert.equal(viewer.scrollAnimation.active, true);
      assert.equal(reset.mock.callCount(), 0);
    }
    clock.frame(120);
    await pending;
  });

  it("smoothly accumulates Alt wheel bursts on both axes without changing zoom or focus", async () => {
    lumine.config.set("core.altWheelScrollMultiplier", 8);
    viewer.viewport.scrollLeft = 120;
    viewer.viewport.scrollTop = 200;
    viewer.toolbar.pageInput.focus();
    const clock = useScrollClock();
    for (let index = 0; index < 3; index++) {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        altKey: true,
        deltaX: 2,
        deltaY: 5,
      });
      viewer.viewport.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.equal(viewer.viewport.scrollLeft, 120);
    assert.equal(viewer.viewport.scrollTop, 200);
    assert.equal(viewer.scrollAnimation.targetLeft, 168);
    assert.equal(viewer.scrollAnimation.targetTop, 320);
    clock.frame(30);
    assert.ok(viewer.viewport.scrollTop > 200);
    assert.ok(viewer.viewport.scrollTop < 320);
    clock.frame(120);
    await viewer.scrollAnimation.promise;
    assert.equal(viewer.viewport.scrollLeft, 168);
    assert.equal(viewer.viewport.scrollTop, 320);
    assert.equal(viewer.pdfViewer.currentScale, 2);
    assert.equal(document.activeElement, viewer.toolbar.pageInput);
  });

  it("normalizes line and page wheel distances and follows the platform's Shift axis convention", () => {
    viewer.element.ownerDocument.defaultView.matchMedia.mock.mockImplementation(() => ({
      matches: true,
    }));
    for (const [deltaMode, multiplier, shiftKey, deltaX, deltaY] of [
      [1, 4, false, 0.05, 0.1],
      [2, 2, false, 0.05, 0.1],
      [0, 8, true, 0, 5],
      [0, 8, true, 2, 0],
      [0, 8, true, 2, 5],
    ]) {
      lumine.config.set("core.altWheelScrollMultiplier", multiplier);
      viewer.viewport.scrollLeft = 100;
      viewer.viewport.scrollTop = 100;
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        altKey: true,
        shiftKey,
        deltaMode,
        deltaX,
        deltaY,
      });
      let left =
        deltaX * (deltaMode === 1 ? 16 : deltaMode === 2 ? viewer.viewport.clientWidth : 1);
      let top =
        deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? viewer.viewport.clientHeight : 1);
      if (shiftKey && process.platform !== "darwin" && !deltaX) [left, top] = [top, 0];
      viewer.viewport.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.ok(Math.abs(viewer.viewport.scrollLeft - (100 + left * multiplier)) < 1);
      assert.ok(Math.abs(viewer.viewport.scrollTop - (100 + top * multiplier)) < 1);
      assert.equal(viewer.scrollAnimation.active, false);
    }
  });

  it("accepts queued reversals at the start edge and finishes outward bursts at the end edge", async () => {
    lumine.config.set("core.altWheelScrollMultiplier", 8);
    viewer.viewport.scrollLeft = 0;
    viewer.viewport.scrollTop = 0;
    const wheel = (deltaX, deltaY) => {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        altKey: true,
        deltaX,
        deltaY,
      });
      viewer.viewport.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    };
    wheel(20, 50);
    wheel(-5, -10);
    assert.equal(viewer.scrollAnimation.targetLeft, 120);
    assert.equal(viewer.scrollAnimation.targetTop, 320);
    await viewer.scrollAnimation.promise;
    assert.equal(viewer.viewport.scrollLeft, 120);
    assert.equal(viewer.viewport.scrollTop, 320);

    const maxLeft = viewer.viewport.scrollWidth - viewer.viewport.clientWidth;
    const maxTop = viewer.viewport.scrollHeight - viewer.viewport.clientHeight;
    viewer.viewport.scrollLeft = maxLeft - 20;
    viewer.viewport.scrollTop = maxTop - 20;
    wheel(20, 50);
    wheel(20, 50);
    assert.equal(viewer.scrollAnimation.active, true);
    assert.equal(viewer.scrollAnimation.targetLeft, maxLeft);
    assert.equal(viewer.scrollAnimation.targetTop, maxTop);
    await viewer.scrollAnimation.promise;
    // PDF.js can refine page layout during the animation. The final edge is
    // the live scroll limit, including a smaller limit clamped by Chromium.
    assert.equal(
      viewer.viewport.scrollLeft,
      viewer.viewport.scrollWidth - viewer.viewport.clientWidth,
    );
    assert.equal(
      viewer.viewport.scrollTop,
      viewer.viewport.scrollHeight - viewer.viewport.clientHeight,
    );
  });

  it("retains fractional touchpad distances through a wheel burst", async () => {
    lumine.config.set("core.altWheelScrollMultiplier", 8);
    viewer.viewport.scrollLeft = 20;
    viewer.viewport.scrollTop = 20;
    for (let index = 0; index < 10; index++) {
      viewer.viewport.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          altKey: true,
          deltaX: 0.05,
          deltaY: 0.05,
        }),
      );
    }
    assertClose(viewer.scrollAnimation.targetLeft, 24, 8);
    assertClose(viewer.scrollAnimation.targetTop, 24, 8);
    await viewer.scrollAnimation.promise;
    assert.equal(viewer.viewport.scrollLeft, 24);
    assert.equal(viewer.viewport.scrollTop, 24);
  });

  it("keeps native wheel behavior when the boost is disabled or the PDF cannot scroll", () => {
    lumine.config.set("core.altWheelScrollMultiplier", 1);
    const disabled = new WheelEvent("wheel", { altKey: true, deltaY: 40, cancelable: true });
    viewer.handleWheel(disabled);
    assert.equal(disabled.defaultPrevented, false);
    assert.equal(viewer.scrollAnimation.active, false);
    lumine.config.set("core.altWheelScrollMultiplier", 8);
    viewer.viewport.scrollTop = 0;
    const edge = new WheelEvent("wheel", { altKey: true, deltaY: -40, cancelable: true });
    viewer.handleWheel(edge);
    assert.equal(edge.defaultPrevented, false);
    const loading = new WheelEvent("wheel", { altKey: true, deltaY: 40, cancelable: true });
    viewer.handleWheel.call({ pdfDocument: null }, loading);
    assert.equal(loading.defaultPrevented, false);
  });

  for (const modifier of ["ctrlKey", "metaKey"]) {
    it(`keeps ${modifier} wheel zoom ahead of Alt scrolling`, async ({ mock }) => {
      const scroll = mock.method(viewer, "scrollBy");
      const event = new WheelEvent("wheel", {
        [modifier]: true,
        altKey: true,
        deltaY: 10,
        cancelable: true,
      });
      await viewer.handleWheel(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(scroll.mock.callCount(), 0);
      assertClose(viewer.pdfViewer.currentScale, 2 * Math.exp(-10 * 0.002), 5);
    });
  }
});
