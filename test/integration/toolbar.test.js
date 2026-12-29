const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose, assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF viewing controls", () => {
  let mock;
  let main, viewer, directory;

  beforeEach(async (t) => {
    mock = t.mock;

    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-controls-"));
    const pack = await lumine.packages.activatePackage("pdf-view");
    main = pack.mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    document.getSelection().removeAllRanges();
    if (viewer) {
      const observation = viewer.fileObservation;
      await viewer.destroy();
      await observation.closed;
      viewer = null;
    }
    await lumine.packages.deactivatePackage("pdf-view");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function open(pages = 8, pageSizes, state) {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages, pageSizes }));
    viewer = main.createViewer(file, "", state);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".page canvas"),
      "PDF canvas for control tests",
      15000,
    );
    return viewer;
  }

  function keymapEvent(target, key, modifiers = {}) {
    const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target, ...modifiers });
    lumine.keymaps.handleKeyboardEvent(event);
    return event;
  }

  function inputKey(input, key) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  }

  function openZoomMenu(target = viewer.toolbar.scaleField) {
    const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }

  function setMotion(reduced) {
    const native = window.matchMedia.bind(window);
    mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: reduced } : native(query),
    );
  }

  it("leaves typing and clipboard shortcuts native in the page field, then commits or cancels", async () => {
    await open();
    viewer.setScale(1.5);
    const input = viewer.element.querySelector(".pdf-view-page-input");
    input.focus();
    const copy = mock.method(viewer, "copyText");

    // Synthetic keydown cannot insert trusted browser text. Check that the
    // real keymap leaves insertion native, then supply the resulting input.
    assert.equal(keymapEvent(input, "7").defaultPrevented, false);
    assertClose(viewer.pdfViewer.currentScale, 1.5, 3);
    input.value = "7";
    input.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: "7" }),
    );
    const modifier = process.platform === "darwin" ? { cmd: true } : { ctrl: true };
    assert.equal(keymapEvent(input, "c", modifier).defaultPrevented, false);
    assert.equal(copy.mock.callCount(), 0);
    assert.equal(viewer.getCurrentPage(), 1);

    assert.equal(inputKey(input, "Enter").defaultPrevented, true);
    assert.equal(viewer.getCurrentPage(), 7);
    assert.equal(document.activeElement, viewer.viewport);

    input.focus();
    input.value = "8";
    assert.equal(inputKey(input, "Escape").defaultPrevented, true);
    assert.equal(input.value, "7");
    assert.equal(viewer.getCurrentPage(), 7);
    assert.equal(document.activeElement, viewer.viewport);
  });

  it("selects the zoom percentage on left-click and commits valid percentages with Enter", async () => {
    setMotion(true);
    await open(3);
    viewer.setScale(1);
    viewer.focus();
    const { scaleField, scaleInput } = viewer.toolbar;
    scaleField.click();
    assert.equal(document.activeElement, scaleInput);
    assert.equal(scaleInput.selectionStart, 0);
    assert.equal(scaleInput.selectionEnd, scaleInput.value.length);
    assert.equal(viewer.pdfViewer.currentScale, 1);
    assert.equal(viewer.zoomMode, null);

    const modifier = process.platform === "darwin" ? { cmd: true } : { ctrl: true };
    assert.equal(keymapEvent(scaleInput, "0").defaultPrevented, false);
    assert.equal(keymapEvent(scaleInput, "left").defaultPrevented, false);
    assert.equal(keymapEvent(scaleInput, "c", modifier).defaultPrevented, false);
    assert.equal(viewer.pdfViewer.currentScale, 1);

    for (const [entered, scale, displayed] of [
      ["125", 1.25, "125%"],
      ["87.5%", 0.875, "88%"],
      ["123,4%", 1.234, "123%"],
    ]) {
      scaleInput.focus();
      scaleInput.value = entered;
      assert.equal(inputKey(scaleInput, "Enter").defaultPrevented, true);
      assertClose(viewer.pdfViewer.currentScale, scale, 8);
      assert.equal(scaleInput.value, displayed);
      assert.equal(document.activeElement, viewer.viewport);
    }

    viewer.setScale(1.23456);
    assert.equal(scaleInput.value, "123%");
    scaleInput.focus();
    assert.equal(inputKey(scaleInput, "Enter").defaultPrevented, true);
    assert.equal(viewer.pdfViewer.currentScale, 1.23456);
    assert.equal(document.activeElement, viewer.viewport);

    viewer.element.style.width = "701px";
    for (const preset of ["auto-width", "page-width", "page-fit", "page-height"]) {
      await viewer.setScale(preset);
      const { scale, scaleValue } = viewer.getViewState();
      assert.equal(scaleValue, preset);
      assertClose(Number.parseFloat(scaleInput.value) / 100, scale, 8, false);

      scaleField.click();
      assert.equal(document.activeElement, scaleInput);
      assert.equal(inputKey(scaleInput, "Enter").defaultPrevented, true);
      assert.equal(viewer.getViewState().scaleValue, String(scale));
      assert.equal(viewer.pdfViewer.currentScale, scale);
      assert.equal(document.activeElement, viewer.viewport);
    }
  });

  it("cancels zoom edits on Escape or blur and rejects invalid zoom percentages", async () => {
    setMotion(true);
    await open(3);
    viewer.setScale(1.25);
    const { scaleInput } = viewer.toolbar;
    for (const entered of ["125% extra", "1001%", "0%", ""]) {
      scaleInput.focus();
      scaleInput.value = entered;
      assert.equal(inputKey(scaleInput, "Enter").defaultPrevented, true);
      assert.equal(viewer.pdfViewer.currentScale, 1.25);
      assert.equal(scaleInput.value, "125%");
      assert.equal(document.activeElement, viewer.viewport);
    }

    scaleInput.focus();
    scaleInput.value = "200";
    assert.equal(inputKey(scaleInput, "Escape").defaultPrevented, true);
    assert.equal(scaleInput.value, "125%");
    assert.equal(document.activeElement, viewer.viewport);

    const outside = document.createElement("input");
    window.attachToDOM(outside);
    scaleInput.focus();
    scaleInput.value = "200";
    viewer.setScale(1.5);
    assert.equal(scaleInput.value, "200");
    outside.focus();
    assert.equal(viewer.pdfViewer.currentScale, 1.5);
    assert.equal(scaleInput.value, "150%");
    assert.equal(document.activeElement, outside);
  });

  it("uses middle-click on the zoom field and its input to activate automatic zoom", async () => {
    setMotion(true);
    await open(3);
    const { scaleField, scaleInput } = viewer.toolbar;
    for (const [target, type] of [
      [scaleField, "auxclick"],
      [scaleInput, "click"],
    ]) {
      viewer.setScale(1.5);
      const down = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      assert.equal(down.defaultPrevented, true);

      const click = new MouseEvent(type, { button: 1, bubbles: true, cancelable: true });
      target.dispatchEvent(click);
      assert.equal(click.defaultPrevented, true);
      assert.equal(viewer.zoomMode, "auto-width");
      assert.equal(scaleInput.value, "100%");
      assert.equal(document.activeElement, viewer.viewport);
    }
  });

  it("centers the PDF when middle-click enables Auto and ignores repeated activation", async () => {
    setMotion(true);
    await open(3, [
      [1000, 792],
      [612, 792],
      [612, 792],
    ]);
    viewer.element.style.width = "701px";
    viewer.setScale(1.5);
    await viewer.goToPage(2);
    const { viewport } = viewer;
    const page = viewer.pdfViewer.getPageView(1);
    const horizontalOffset = () => {
      const { left, width } = page.div.getBoundingClientRect();
      const center =
        viewport.getBoundingClientRect().left + viewport.clientLeft + viewport.clientWidth / 2;
      return left + width / 2 - center;
    };
    viewport.scrollTop =
      page.div.offsetTop + page.div.offsetHeight * 0.85 - viewport.clientHeight / 2;
    viewport.scrollLeft += horizontalOffset() + 80;
    viewer.pdfViewer.update();
    assert.ok(Math.abs(horizontalOffset()) > 70);

    const pdfYAtMidpoint = () => {
      const { top, height } = page.div.getBoundingClientRect();
      const midpoint =
        viewport.getBoundingClientRect().top + viewport.clientTop + viewport.clientHeight / 2;
      return page.viewport.convertToPdfPoint(
        0,
        ((midpoint - top) * page.viewport.height) / height,
      )[1];
    };
    const pdfY = pdfYAtMidpoint();

    const middleClick = () =>
      viewer.toolbar.scaleInput.dispatchEvent(
        new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }),
      );
    middleClick();
    await conditionPromise(
      () => viewer.zoomMode === "auto-width" && viewer.pdfViewer.currentScale < 1,
      "automatic width fitting from the zoom field",
    );
    assert.ok(Math.abs(horizontalOffset()) < 1);
    assert.ok(Math.abs(pdfYAtMidpoint() - pdfY) < 2);

    const { scale } = viewer.getViewState();
    viewer.setScale(scale);
    viewport.scrollLeft += horizontalOffset() + 80;
    assert.ok(Math.abs(horizontalOffset()) > 70);
    const { scrollTop } = viewport;
    middleClick();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    assert.equal(viewer.pdfViewer.currentScale, scale);
    assert.ok(Math.abs(horizontalOffset()) < 1);
    assert.equal(viewport.scrollTop, scrollTop);

    const scrollLeft = viewport.scrollLeft;
    const zoom = mock.method(viewer.zoomAnimation, "to");
    const scroll = mock.method(viewer.scrollAnimation, "by");
    middleClick();
    assert.equal(viewer.zoomMode, "auto-width");
    assert.equal(viewer.pdfViewer.currentScale, scale);
    assert.equal(viewport.scrollLeft, scrollLeft);
    assert.equal(viewport.scrollTop, scrollTop);
    assert.equal(zoom.mock.callCount(), 0);
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("uses the image-editor keyboard conventions on the PDF surface", async () => {
    await open(3);
    viewer.focus();
    keymapEvent(viewer.viewport, "end");
    assert.equal(viewer.getCurrentPage(), 3);
    keymapEvent(viewer.viewport, "home");
    assert.equal(viewer.getCurrentPage(), 1);
    keymapEvent(viewer.viewport, "pagedown");
    assert.equal(viewer.getCurrentPage(), 2);
    keymapEvent(viewer.viewport, "pageup");
    assert.equal(viewer.getCurrentPage(), 1);
    keymapEvent(viewer.viewport, "0");
    await conditionPromise(
      () => Math.abs(viewer.pdfViewer.currentScale - 1) < 0.0001,
      "actual size zoom",
      10000,
    );
    assert.equal(viewer.pdfViewer.currentScale, 1);
    keymapEvent(viewer.viewport, "]");
    assert.equal(viewer.pdfViewer.pagesRotation, 90);
    keymapEvent(viewer.viewport, "[");
    assert.equal(viewer.pdfViewer.pagesRotation, 0);
  });

  it("uses a for automatic zoom and distinct theme backgrounds for adaptive modes", async () => {
    await open(3);
    const field = viewer.toolbar.scaleField;
    field.style.setProperty("--ui-site-color-2", "rgb(20, 180, 50)");
    field.style.setProperty("--ui-site-color-3", "rgb(220, 120, 10)");
    viewer.element.style.setProperty("--button-background-color", "rgb(230, 230, 230)");
    viewer.setScale(1.25);
    const manual = getComputedStyle(field).backgroundColor;
    assert.equal(field.classList.contains("selected"), false);
    keymapEvent(viewer.viewport, "a");
    await conditionPromise(() => viewer.zoomMode === "auto-width" && !viewer.zoomAnimation.active);
    assert.equal(field.classList.contains("selected"), true);
    assert.equal(field.dataset.zoomMode, "auto-width");
    keymapEvent(viewer.viewport, "f");
    await conditionPromise(
      () => viewer.getViewState().scaleValue === "page-fit" && !viewer.zoomAnimation.active,
    );
    const fit = getComputedStyle(field).backgroundColor;
    assert.equal(field.dataset.zoomMode, "page-fit");
    assert.equal(field.classList.contains("selected"), false);
    keymapEvent(viewer.viewport, "w");
    await conditionPromise(
      () => viewer.getViewState().scaleValue === "page-width" && !viewer.zoomAnimation.active,
    );
    const width = getComputedStyle(field).backgroundColor;
    assert.equal(field.dataset.zoomMode, "page-width");
    assert.notEqual(fit, width);
    assert.notEqual(fit, manual);
    assert.notEqual(width, manual);
    keymapEvent(viewer.viewport, "0");
    await conditionPromise(() => viewer.pdfViewer.currentScaleValue === "1");
    assert.equal(getComputedStyle(field).backgroundColor, manual);
    assert.equal(field.classList.contains("selected"), false);
  });

  it("pans real page content with the hand tool and zooms only on modified wheel events", async () => {
    await open(3);
    viewer.setScale(2);
    viewer.viewport.scrollLeft = 150;
    viewer.viewport.scrollTop = 200;
    const startLeft = viewer.viewport.scrollLeft;
    const startTop = viewer.viewport.scrollTop;
    keymapEvent(viewer.viewport, "h");
    assert.equal(viewer.getViewState().tool, "hand");

    // Chromium grants capture only for trusted active pointers. Keep that
    // browser boundary stubbed while exercising real listeners and scrolling.
    mock.method(viewer.viewport, "setPointerCapture", () => {});
    mock.method(viewer.viewport, "hasPointerCapture", () => true);
    const release = mock.method(viewer.viewport, "releasePointerCapture", () => {});
    viewer.viewport.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 7,
        clientX: 300,
        clientY: 300,
      }),
    );
    viewer.viewport.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        buttons: 1,
        pointerId: 7,
        clientX: 260,
        clientY: 250,
      }),
    );
    assert.equal(viewer.viewport.scrollLeft, startLeft + 40);
    assert.equal(viewer.viewport.scrollTop, startTop + 50);
    assert.equal(viewer.element.classList.contains("is-panning"), true);
    viewer.viewport.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, pointerId: 7, clientX: 260, clientY: 250 }),
    );
    assert.equal(viewer.viewport.scrollLeft, startLeft + 40);
    assert.equal(viewer.viewport.scrollTop, startTop + 50);
    assertCalledWith(release, 7);
    assert.equal(viewer.element.classList.contains("is-panning"), false);

    const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    viewer.viewport.dispatchEvent(plain);
    assert.equal(plain.defaultPrevented, false);
    assert.equal(viewer.pdfViewer.currentScale, 2);
    const modified = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -100,
    });
    viewer.viewport.dispatchEvent(modified);
    assert.equal(modified.defaultPrevented, true);
    await viewer.zoomAnimation.promise;
    assert.ok(viewer.pdfViewer.currentScale > 2);
    keymapEvent(viewer.viewport, "s");
    assert.equal(viewer.getViewState().tool, "select");
  });

  it("zooms smoothly with the wheel over the zoom field without scrolling or taking focus", async () => {
    setMotion(false);
    await open(3);
    viewer.setScale(1);
    viewer.viewport.scrollTop = 200;
    const outside = document.createElement("input");
    window.attachToDOM(outside);
    outside.focus();
    const bubbled = mock.fn();
    viewer.element.addEventListener("wheel", bubbled);
    const { scaleField, scaleInput } = viewer.toolbar;
    const wheel = (deltaY, options = {}, target = scaleField) => {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        ...options,
      });
      target.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(document.activeElement, outside);
      return viewer.zoomAnimation.promise;
    };

    wheel(-100);
    assert.equal(viewer.zoomAnimation.active, true);
    const firstTarget = viewer.zoomAnimation.targetScale;
    assert.ok(firstTarget > 1);
    wheel(-100, { ctrlKey: true }, scaleInput);
    assert.ok(viewer.zoomAnimation.targetScale > firstTarget);
    wheel(100, { altKey: true });
    await wheel(100, { metaKey: true });
    assertClose(viewer.pdfViewer.currentScale, 1, 8);
    assertClose(viewer.viewport.scrollTop, 200, 0);
    assert.equal(bubbled.mock.callCount(), 0);
    assert.equal(viewer.getCurrentPage(), 1);
    viewer.element.removeEventListener("wheel", bubbled);
  });

  it("accepts fine, line and page wheel input on the zoom field and releases its listener", async () => {
    setMotion(false);
    await open(1);
    const field = viewer.toolbar.scaleField;
    const wheel = (deltaY, deltaMode = 0) => {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        deltaMode,
      });
      field.dispatchEvent(event);
      return event;
    };
    viewer.setScale(1);
    wheel(-0.5);
    const fineTarget = viewer.zoomAnimation.targetScale;
    assert.ok(fineTarget > 1);
    assert.ok(fineTarget < 1.01);
    wheel(0.5);
    await viewer.zoomAnimation.promise;
    assertClose(viewer.pdfViewer.currentScale, 1, 8);
    wheel(-16);
    const pixelTarget = viewer.zoomAnimation.targetScale;
    viewer.setScale(1);
    wheel(-1, WheelEvent.DOM_DELTA_LINE);
    assertClose(viewer.zoomAnimation.targetScale, pixelTarget, 8);
    viewer.setScale(1);
    wheel(-16 / viewer.viewport.clientHeight, WheelEvent.DOM_DELTA_PAGE);
    assertClose(viewer.zoomAnimation.targetScale, pixelTarget, 8);
    await viewer.zoomAnimation.promise;
    const scale = viewer.pdfViewer.currentScale;
    assert.equal(wheel(0).defaultPrevented, false);
    assert.equal(viewer.pdfViewer.currentScale, scale);
    viewer.setScale(10);
    assert.equal(wheel(-100).defaultPrevented, true);
    await viewer.zoomAnimation.promise;
    assert.equal(viewer.pdfViewer.currentScale, 10);

    await viewer.destroy();
    const zoom = mock.method(viewer, "zoomBy", () => {});
    assert.equal(wheel(-100).defaultPrevented, false);
    assert.equal(zoom.mock.callCount(), 0);
  });

  it("applies wheel and shortcut zoom immediately when reduced motion is preferred", async () => {
    setMotion(true);
    await open(3);
    viewer.setScale(1);
    const outside = document.createElement("input");
    window.attachToDOM(outside);
    outside.focus();
    const bubbled = mock.fn();
    viewer.element.addEventListener("wheel", bubbled);
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    viewer.toolbar.scaleField.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, true);
    assert.equal(bubbled.mock.callCount(), 0);
    assert.equal(document.activeElement, outside);
    assertClose(viewer.pdfViewer.currentScale, Math.exp(0.2), 8);
    assert.equal(viewer.toolbar.scaleInput.value, "122%");
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(viewer.zoomAnimation.frame, null);
    assert.equal(viewer.zoomAnimation.targetScale, null);
    viewer.element.removeEventListener("wheel", bubbled);

    viewer.setScale(1);
    viewer.focus();
    keymapEvent(viewer.viewport, "+");
    assertClose(viewer.pdfViewer.currentScale, 1.1, 8);
    keymapEvent(viewer.viewport, "+");
    assertClose(viewer.pdfViewer.currentScale, 1.21, 8);
    lumine.commands.dispatch(viewer.viewport, "pdf-view:zoom-next-level");
    assert.equal(viewer.pdfViewer.currentScale, 1.25);
    assert.equal(viewer.toolbar.scaleInput.value, "125%");
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(viewer.zoomAnimation.frame, null);
    assert.equal(document.activeElement, viewer.viewport);
  });

  it("navigates with the wheel anywhere on the page counter while preserving focus and page bounds", async () => {
    await open(3);
    viewer.setScale(1);
    const { pageInput, pageCount } = viewer.toolbar;
    const field = pageInput.parentElement;
    const bubbled = mock.fn();
    viewer.element.addEventListener("wheel", bubbled);
    const wheel = (target, deltaY) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
      target.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(pageInput.value, String(viewer.getCurrentPage()));
    };
    viewer.focus();
    wheel(pageCount, 100);
    assert.equal(viewer.getCurrentPage(), 2);
    assert.equal(document.activeElement, viewer.viewport);
    pageInput.focus();
    wheel(pageInput, 100);
    assert.equal(viewer.getCurrentPage(), 3);
    assert.equal(document.activeElement, pageInput);
    wheel(field, 100);
    assert.equal(viewer.getCurrentPage(), 3);
    wheel(pageInput, -0.5);
    assert.equal(viewer.getCurrentPage(), 2);
    wheel(pageCount, -100);
    wheel(field, -100);
    assert.equal(viewer.getCurrentPage(), 1);
    assert.equal(viewer.pdfViewer.currentScale, 1);
    assert.equal(bubbled.mock.callCount(), 0);
    viewer.element.removeEventListener("wheel", bubbled);

    await viewer.destroy();
    const navigate = mock.method(viewer, "goToPage", () => {});
    const after = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
    pageInput.dispatchEvent(after);
    assert.equal(after.defaultPrevented, false);
    assert.equal(navigate.mock.callCount(), 0);
  });

  it("merges PDF actions with the inherited split and close context actions", async () => {
    await open(1);
    const page = viewer.pagesElement.querySelector(".page");
    const rows = lumine.contextMenu.templateForElement(page);
    const commands = rows.map((row) => row.command).filter(Boolean);
    assert.equal(rows.find((row) => row.command === "pdf-view:copy").label, "Copy Text");
    assert.ok(commands.includes("pdf-view:synctex"));
    assert.ok(!commands.includes("pdf-view:fit-width"));
    assert.ok(!commands.includes("pdf-view:fit-to-view"));
    assert.ok(commands.includes("pane:split-right-and-copy-active-item"));
    assert.equal(commands.filter((command) => command === "pane:close").length, 1);
    assert.equal(commands.at(-1), "pane:close");
    assert.notEqual(rows[0].type, "separator");
    assert.notEqual(rows.at(-1).type, "separator");
    for (let index = 1; index < rows.length; index++) {
      assert.equal(rows[index].type === "separator" && rows[index - 1].type === "separator", false);
    }
  });

  it("uses host theme variables for a compact floating button group", async () => {
    await open(1);
    const group = viewer.element.querySelector(".pdf-view-controls-group.btn-group");
    viewer.element.style.setProperty("--tool-panel-background-color", "rgb(10, 20, 30)");
    viewer.element.style.setProperty("--text-color", "rgb(20, 40, 60)");
    viewer.element.style.setProperty("--ui-border-radius", "6px");
    const firstBackground = getComputedStyle(group).backgroundColor;
    assert.equal(firstBackground, "rgb(10, 20, 30)");
    assert.equal(getComputedStyle(group).opacity, "1");
    assert.equal(getComputedStyle(viewer.viewport).position, "absolute");
    assert.equal(getComputedStyle(viewer.toolbar.element).pointerEvents, "none");
    assert.equal(getComputedStyle(group).pointerEvents, "auto");
    assert.equal(getComputedStyle(group).borderTopLeftRadius, "0px");
    assert.equal(getComputedStyle(group).borderBottomLeftRadius, "6px");
    assert.equal(getComputedStyle(group).color, "rgb(20, 40, 60)");
    viewer.element.style.setProperty("--tool-panel-background-color", "rgb(80, 90, 100)");
    assert.equal(getComputedStyle(group).backgroundColor, "rgb(80, 90, 100)");
    assert.ok(group.querySelectorAll("button.btn").length > 5);
    assert.equal(viewer.element.querySelector("input[type=search], .pdf-view-outline"), null);
    const reference = document.createElement("div");
    reference.className = "btn-group";
    reference.style.cssText = "position:absolute;visibility:hidden";
    for (let index = 0; index < 3; index++) {
      const button = document.createElement("button");
      button.className = "btn";
      button.textContent = "+";
      reference.append(button);
    }
    viewer.element.append(reference);
    try {
      const native = getComputedStyle(reference.children[1]);
      const toolbar = getComputedStyle(viewer.toolbar.buttons.get("zoom-in"));
      for (const property of [
        "height",
        "lineHeight",
        "paddingLeft",
        "paddingRight",
        "fontSize",
        "backgroundColor",
      ])
        assert.equal(toolbar[property], native[property]);
      assert.equal(toolbar.borderTopWidth, "0px");
      assert.equal(toolbar.borderBottomWidth, native.borderBottomWidth);
      reference.children[0].disabled = true;
      assert.equal(
        getComputedStyle(viewer.toolbar.buttons.get("first-page")).opacity,
        getComputedStyle(reference.children[0]).opacity,
      );
    } finally {
      reference.remove();
    }
  });

  it("uses the native button font for the page and zoom fields", async () => {
    await open(3);
    const elements = [
      viewer.toolbar.pageInput.closest(".btn"),
      viewer.toolbar.pageInput,
      viewer.toolbar.pageCount,
      viewer.toolbar.scaleField,
      viewer.toolbar.scaleInput,
    ];
    viewer.element.style.fontFamily = "var(--ui-font-family)";
    for (const [family, size, height] of [
      ["monospace", "14px", "30px"],
      ["serif", "17px", "38px"],
    ]) {
      viewer.element.style.setProperty("--ui-font-family", family);
      viewer.element.style.setProperty("--ui-font-size", size);
      viewer.element.style.setProperty("--ui-unit", size);
      viewer.element.style.setProperty("--ui-row-height", height);
      viewer.element.style.setProperty("--ui-control-height", height);
      const native = getComputedStyle(viewer.toolbar.buttons.get("zoom-in"));
      assert.equal(native.fontFamily, family);
      assert.equal(native.fontSize, size);
      assert.equal(native.fontVariantNumeric, "tabular-nums");
      for (const element of elements) {
        const actual = getComputedStyle(element);
        for (const property of [
          "fontFamily",
          "fontSize",
          "fontWeight",
          "lineHeight",
          "fontVariantNumeric",
        ])
          assert.equal(actual[property], native[property], `${element.className}: ${property}`);
      }
    }
  });

  it("overlays a compact toolbar without reserving a row above the PDF", async () => {
    await open(1);
    await viewer.executeCommand("fit-to-view");
    for (let frame = 0; frame < 3; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const page = viewer.pagesElement.querySelector(".page").getBoundingClientRect();
    const viewport = viewer.viewport.getBoundingClientRect();
    const controls = viewer.toolbar.element.getBoundingClientRect();
    const item = viewer.element.getBoundingClientRect();
    const group = viewer.toolbar.group.getBoundingClientRect();
    assertClose(viewport.top, item.top, 1);
    assertClose(viewport.height, item.height, 1);
    assertClose(controls.top, viewport.top, 1);
    assert.ok(group.width < viewport.width);
    assert.ok(page.left >= viewport.left - 1);
    assert.ok(page.right <= viewport.right + 1);
    assert.ok(page.top >= viewport.top - 1);
    assert.ok(page.bottom <= viewport.bottom + 1);
    assert.ok(page.top < controls.bottom);
  });

  it("keeps the right edge of Last page clickable beside the document scrollbar", async () => {
    const root = lumine.workspace.getElement();
    document.body.append(root);
    try {
      await open(3);
      viewer.element.style.cssText =
        "position:fixed;left:0;top:0;width:520px;height:340px;z-index:10000";
      const { group, buttons } = viewer.toolbar;
      await window.waitForFrames(() => group.classList.contains("lumine-scrollport"));
      const last = buttons.get("last-page");
      const { right, top, height } = last.getBoundingClientRect();
      const target = document.elementFromPoint(right - 3, top + height / 2);
      assert.equal(target?.dataset.action, "last-page");
      target.click();
      assert.equal(viewer.getCurrentPage(), 3);
    } finally {
      window.attachToDOM(root);
    }
  });

  it("orders only the requested page and zoom controls", async () => {
    await open(3);
    const order = [...viewer.toolbar.group.children].map((element) =>
      element.classList.contains("pdf-view-page-field") ? "page/pages" : element.dataset.action,
    );
    assert.deepEqual(order, [
      "first-page",
      "previous-page",
      "zoom-out",
      "page/pages",
      "automatic-zoom",
      "zoom-in",
      "next-page",
      "last-page",
    ]);
    assert.equal(
      viewer.toolbar.group.querySelector(".pdf-view-zoom-menu-button, .pdf-view-zoom-chevron"),
      null,
    );
    assert.equal(getComputedStyle(viewer.toolbar.buttons.get("first-page")).cursor, "default");
  });

  it("shares one separator with the breadcrumb bar above the floating controls", async () => {
    const wasActive = Boolean(lumine.packages.getActivePackage("breadcrumbs"));
    await lumine.packages.activatePackage("breadcrumbs");
    try {
      await open(3);
      const pane = lumine.workspace.paneForItem(viewer).element;
      await conditionPromise(
        () => pane.querySelector(".breadcrumbs:not([hidden])"),
        "PDF breadcrumbs",
        10000,
      );
      const breadcrumbs = pane.querySelector(".breadcrumbs");
      assert.equal(getComputedStyle(breadcrumbs).borderBottomWidth, "1px");
      for (const button of viewer.toolbar.group.querySelectorAll(".btn")) {
        assert.equal(getComputedStyle(button).borderTopWidth, "0px");
      }
    } finally {
      if (!wasActive) await lumine.packages.deactivatePackage("breadcrumbs");
    }
  });

  it("updates the zoom number immediately without animating the field text", async () => {
    await open(3);
    viewer.setScale(1.23456);
    assert.equal(viewer.toolbar.scaleInput.value, "123%");
    assert.equal(viewer.pdfViewer.currentScale, 1.23456);
    viewer.setScale(1);
    viewer.toolbar.buttons.get("zoom-in").click();
    assert.equal(viewer.toolbar.scaleInput.value, "110%");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(viewer.toolbar.scaleInput.value, "110%");
    await viewer.zoomAnimation.promise;
    assert.equal(viewer.toolbar.scaleInput.value, "110%");
    viewer.toolbar.buttons.get("zoom-out").click();
    assert.equal(viewer.toolbar.scaleInput.value, "100%");
    await viewer.zoomAnimation.promise;
  });

  it("keeps ordinary zoom relative and steps preset commands through the menu levels", async () => {
    setMotion(false);
    await open(3);
    const run = mock.method(main, "run");
    const next = () => lumine.commands.dispatch(viewer.viewport, "pdf-view:zoom-next-level");
    const previous = () =>
      lumine.commands.dispatch(viewer.viewport, "pdf-view:zoom-previous-level");
    viewer.setScale(1);
    keymapEvent(viewer.viewport, "+");
    assertClose(viewer.zoomAnimation.targetScale, 1.1, 8);
    keymapEvent(viewer.viewport, "+");
    assertClose(viewer.zoomAnimation.targetScale, 1.21, 8);
    await run.mock.calls.at(-1).result;

    viewer.setScale(1);
    next();
    assert.equal(viewer.zoomAnimation.targetScale, 1.25);
    next();
    assert.equal(viewer.zoomAnimation.targetScale, 1.5);
    previous();
    assert.equal(viewer.zoomAnimation.targetScale, 1.25);
    assert.equal(viewer.toolbar.scaleInput.value, "125%");
    await run.mock.calls.at(-1).result;

    viewer.setScale(0.73);
    next();
    await run.mock.calls.at(-1).result;
    assert.equal(viewer.pdfViewer.currentScale, 0.75);
    viewer.setScale(0.73);
    previous();
    await run.mock.calls.at(-1).result;
    assert.equal(viewer.pdfViewer.currentScale, 0.5);
    previous();
    assert.equal(viewer.pdfViewer.currentScale, 0.5);
    viewer.setScale(4);
    next();
    assert.equal(viewer.pdfViewer.currentScale, 4);
  });

  it("routes zoom shortcuts to the PDF or the window according to the modifier", async () => {
    setMotion(true);
    await open(3);
    const presentation = lumine.workspace.getWindowForElement(viewer.viewport);
    const zoomIn = mock.method(presentation, "zoomIn", () => {});
    const zoomOut = mock.method(presentation, "zoomOut", () => {});
    const resetZoom = mock.method(presentation, "resetZoom", () => {});
    const modifier = process.platform === "darwin" ? { cmd: true } : { ctrl: true };
    const { pageInput, scaleInput } = viewer.toolbar;

    for (const [key, scale] of [
      ["+", 1.65],
      ["=", 1.65],
      ["-", 1.5 / 1.1],
      ["_", 1.5 / 1.1],
      ["0", 1],
      ["numpad0", 1],
    ]) {
      viewer.setScale(1.5);
      for (const field of [pageInput, scaleInput]) {
        assert.equal(keymapEvent(field, key).defaultPrevented, false);
      }
      assert.equal(viewer.pdfViewer.currentScale, 1.5);
      assert.equal(keymapEvent(viewer.viewport, key).defaultPrevented, true);
      assertClose(viewer.pdfViewer.currentScale, scale, 8);
    }
    assert.equal(zoomIn.mock.callCount(), 0);
    assert.equal(zoomOut.mock.callCount(), 0);
    assert.equal(resetZoom.mock.callCount(), 0);

    viewer.setScale(1.5);
    for (const target of [viewer.viewport, pageInput, scaleInput]) {
      for (const key of ["+", "=", "-", "_", "0", "numpad0"]) {
        assert.equal(keymapEvent(target, key, modifier).defaultPrevented, true);
      }
    }
    assert.equal(zoomIn.mock.callCount(), 6);
    assert.equal(zoomOut.mock.callCount(), 6);
    assert.equal(resetZoom.mock.callCount(), 6);
    assert.equal(viewer.pdfViewer.currentScale, 1.5);
  });

  it("captures right-clicks on other controls without opening the document menu", async () => {
    await open(3);
    viewer.setScale(1);
    const bubbled = mock.fn();
    viewer.element.addEventListener("contextmenu", bubbled);
    for (const button of viewer.toolbar.buttons.values()) {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      button.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.equal(bubbled.mock.callCount(), 0);
    assert.equal(viewer.pdfViewer.currentScale, 1);
    assert.equal(viewer.getCurrentPage(), 1);
    assert.equal(viewer.toolbar.zoomMenu, undefined);
    viewer.element.removeEventListener("contextmenu", bubbled);
    openZoomMenu();
    assert.notEqual(viewer.toolbar.zoomMenu, null);
  });

  it("returns pointer focus to the document while preserving keyboard button focus", async () => {
    await open(3);
    const button = viewer.toolbar.buttons.get("zoom-in");
    viewer.focus();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    button.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(document.activeElement, viewer.viewport);
    button.focus();
    button.click();
    assert.equal(document.activeElement, button);
    await viewer.zoomAnimation.promise;
  });

  for (const key of ["a", "f", "w", "0", "+", "-"]) {
    it(`keeps document focus when ${key} rebuilds a focused PDF text layer`, async () => {
      await open(3, undefined, { scaleValue: 1.25 });
      const run = mock.method(main, "run");
      await conditionPromise(
        () => viewer.pagesElement.querySelector(".textLayer span"),
        "focusable PDF text",
        1500,
      );
      const layer = viewer.pagesElement.querySelector(".textLayer");
      layer.focus();
      assert.equal(document.activeElement, layer);
      keymapEvent(layer, key);
      assert.equal(document.activeElement, viewer.viewport);
      await run.mock.calls.at(-1).result;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.equal(document.activeElement, viewer.viewport);
      assert.equal(lumine.workspace.getActivePaneItem(), viewer);
      const pending = viewer.setScale(1.5, { smooth: true });
      const other = document.createElement("input");
      window.attachToDOM(other);
      other.focus();
      await pending;
      assert.equal(document.activeElement, other);
    });
  }

  it("uses the shared menu to choose a preset and restores PDF focus", async () => {
    await open(3);
    viewer.setScale(1.25);
    openZoomMenu(viewer.toolbar.scaleInput);
    assert.equal(viewer.pdfViewer.currentScale, 1.25);
    assert.equal(viewer.toolbar.scaleInput.getAttribute("aria-expanded"), "true");
    const menu = viewer.toolbar.zoomMenu;
    assert.equal(menu.element.classList.contains("pdf-view-zoom-menu"), true);
    const rows = [...menu.element.querySelectorAll('[role="menuitemradio"]')];
    assert.deepEqual(
      rows.map((row) => row.querySelector(".menu-item-name").textContent.trim()),
      [
        "Automatic Zoom",
        "Fit to View",
        "Fit Width",
        "50%",
        "75%",
        "100%",
        "125%",
        "150%",
        "200%",
        "300%",
        "400%",
      ],
    );
    assert.equal(
      rows.find((row) => row.textContent.trim() === "125%").getAttribute("aria-checked"),
      "true",
    );
    rows.find((row) => row.textContent.trim() === "150%").click();
    await flushMicrotasks();
    await conditionPromise(
      () => Math.abs(viewer.pdfViewer.currentScale - 1.5) < 0.0001,
      "preset zoom animation",
      10000,
    );
    assert.equal(viewer.pdfViewer.currentScale, 1.5);
    assert.notEqual(viewer.getViewState().zoomMode, "auto-width");
    assert.equal(viewer.toolbar.zoomMenu, null);
    assert.equal(viewer.toolbar.scaleInput.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, viewer.viewport);
    openZoomMenu();
    const hundred = [
      ...viewer.toolbar.zoomMenu.element.querySelectorAll('[role="menuitemradio"]'),
    ].find((row) => row.querySelector(".menu-item-name").textContent.trim() === "100%");
    assert.equal(hundred.querySelector(".menu-item-keystroke").textContent, "0");
    hundred.click();
    await flushMicrotasks();
    await conditionPromise(
      () => viewer.pdfViewer.currentScale === 1 && !viewer.zoomAnimation.active,
    );
    openZoomMenu();
    const checked = [...viewer.toolbar.zoomMenu.element.querySelectorAll('[aria-checked="true"]')];
    assert.deepEqual(
      checked.map((row) => row.querySelector(".menu-item-name").textContent.trim()),
      ["100%"],
    );
    const pendingMenu = viewer.toolbar.zoomMenu;
    await viewer.destroy();
    assert.equal(pendingMenu.closed, true);
  });
});
