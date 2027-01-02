const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose, assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");
const { ZoomMotion } = require("lumine");

describe("PDF adaptive width zoom", () => {
  let mock;
  let main, viewers, directory;

  beforeEach(async (t) => {
    mock = t.mock;

    lumine.config.set("pdf-view.autoRefresh", false);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-zoom-"));
    viewers = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    for (const viewer of viewers) {
      const observation = viewer.fileObservation;
      await viewer.destroy();
      await observation.closed;
    }
    await lumine.packages.deactivatePackage("pdf-view");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function attach(viewer, width = 1000, height = 500) {
    viewers.push(viewer);
    viewer.element.style.cssText = `position:absolute;width:${width}px;height:${height}px;top:0;left:0`;
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    return viewer;
  }

  async function open(width = 1000, height = 500, fixture = {}) {
    const file = path.join(directory, "zoom.pdf");
    fs.writeFileSync(file, createPdf(fixture));
    return attach(main.createViewer(file), width, height);
  }

  it("keeps the painted canvas across interrupted zoom and rotation draws", async () => {
    const viewer = await open();
    const { pdfViewer, eventBus } = viewer;
    const page = pdfViewer.getPageView(0);
    const queue = pdfViewer.renderingQueue;
    await window.waitForFrames(() => queue.isViewFinished(page), {
      description: "first complete sheet",
    });
    const original = page.canvas;
    const started = Promise.withResolvers();
    eventBus.on("pagerender", () => started.resolve(), { once: true });
    viewer.setScale(1.25);
    await started.promise;
    assert.ok(page.canvas !== original, "A new canvas is being drawn");
    const hold = mock.method(queue, "renderView", () => false);
    viewer.rotate(90);
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
      assert.ok(original.isConnected && original.width, "No blank sheet during redraw");
      assert.match(original.style.transform, /rotate\(90deg\)/);
      assert.equal(getComputedStyle(page.div, "::after").content, "none");
    }
    hold.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(() => queue.isViewFinished(page), {
      description: "painted rotated sheet",
    });
    assert.equal(original.isConnected, false);
    assert.equal(original.width, 0);
    assert.equal(page.div.querySelectorAll("canvas").length, 1);
    assert.ok(page.canvas.isConnected && page.canvas.width);
  });

  it("keeps a progressive first paint through an interrupted draw until replacement", async () => {
    const viewer = await open(1000, 500, { pages: 8 });
    const { pdfViewer, eventBus } = viewer;
    const page = pdfViewer.getPageView(5);
    const queue = pdfViewer.renderingQueue;
    let partial, scratch, hold;
    const pause = ({ source }) => {
      if (source !== page) return;
      eventBus.off("pagerender", pause);
      // PDF.js publishes the current pixels when another page takes
      // priority, even before its usual progressive update interval.
      scratch = page.canvas;
      const context = scratch.getContext("2d", { alpha: false });
      context.fillStyle = "#0077ff";
      context.fillRect(0, 0, 8, 8);
      const priority = mock.method(queue, "isHighestPriority", () => false);
      page.renderTask.onContinue(() => {});
      priority.mock.restore();
      partial = page.canvas;
      hold = mock.method(queue, "renderView", () => false);
    };
    eventBus.on("pagerender", pause);
    viewer.viewport.scrollTop = page.div.offsetTop;
    pdfViewer.update();
    await window.waitForFrames(() => partial, { description: "progressive first paint" });
    assert.ok(partial?.isConnected && partial.width, "Progressive canvas is visible");
    viewer.setScale(1.75);
    await new Promise(requestAnimationFrame);
    assert.ok(partial.isConnected && partial.width, "Preserve the visible pixels during zoom");
    assert.equal(scratch.width, 0);
    assert.deepEqual(
      [...partial.getContext("2d").getImageData(3, 3, 1, 1).data],
      [0, 119, 255, 255],
    );
    hold.mock.restore();
    pdfViewer.update();
    await waitForCanvas(page);
    assert.equal(partial.width, 0);
    assert.equal(page.div.querySelectorAll(".canvasWrapper > canvas").length, 1);
  });

  for (const pages of [8, 320]) {
    it(`reuses distant paper across zooms and sharpens it on approach (${pages} pages)`, async () => {
      const viewer = await open(1000, 500, { pages });
      const { pdfViewer, viewport } = viewer;
      const first = pdfViewer.getPageView(0);
      const next = pdfViewer.getPageView(1);
      await waitForCanvas(next);
      const original = next.canvas;
      const draw = mock.method(next, "draw");
      for (const scale of [1.6, 2]) {
        viewer.setScale(scale);
        await waitForCanvas(first);
        // Ask again after the visible sheet has finished, as PDF.js does
        // when the rest of its annotation work completes.
        pdfViewer.renderingQueue.renderHighestPriority();
        await new Promise(requestAnimationFrame);
        assert.equal(draw.mock.callCount(), 0);
        assert.ok(next.canvas === original && original.isConnected, "Keep the old image");
      }
      viewport.scrollTop = next.div.offsetTop - Math.floor(viewport.clientHeight * 1.75);
      pdfViewer.update();
      assert.ok(!pdfViewer._getVisiblePages().ids.has(next.id));
      await waitForCanvas(next);
      assert.equal(draw.mock.callCount(), 1);
      assert.equal(original.width, 0);
      assert.equal(next.scale, 2);
      assert.equal(next.div.querySelectorAll(".canvasWrapper > canvas").length, 1);
    });
  }

  it("defers the previous sheet until a reversal brings its edge close", async () => {
    const viewer = await open(1000, 500, { pages: 8 });
    const { pdfViewer, viewport } = viewer;
    const first = pdfViewer.getPageView(0);
    const second = pdfViewer.getPageView(1);
    await waitForCanvas(second);
    viewer.setScale(2);
    viewport.scrollTop = second.div.offsetTop + 1200;
    pdfViewer.update();
    await waitForCanvas(second);
    const draw = mock.method(first, "draw");
    viewport.scrollTop = second.div.offsetTop + 850;
    await window.waitForFrames(() => !pdfViewer.scroll.down, {
      description: "upward scroll within the second sheet",
    });
    pdfViewer.update();
    await new Promise(requestAnimationFrame);
    assert.equal(draw.mock.callCount(), 0);
    viewport.scrollTop = second.div.offsetTop + 80;
    await waitForCanvas(first);
    assert.equal(draw.mock.callCount(), 1);
    assert.ok(!pdfViewer._getVisiblePages().ids.has(first.id));
  });

  it("fills blank visible sheets before sharpening a zoomed preview", async () => {
    const viewer = await open(1000, 680, { pages: 8 });
    const { pdfViewer, eventBus } = viewer;
    const first = pdfViewer.getPageView(0);
    const second = pdfViewer.getPageView(1);
    const third = pdfViewer.getPageView(2);
    await waitForCanvas(second);
    const original = first.canvas;
    const draws = [];
    eventBus.on("pagerender", ({ pageNumber }) => {
      draws.push(pageNumber);
      if (pageNumber === 3) pdfViewer.update();
    });
    viewer.setScale(0.24);
    const visible = pdfViewer._getVisiblePages();
    assert.deepEqual([...visible.ids], [1, 2, 3]);
    assert.ok(!third.canvas, "Third sheet starts blank");
    await waitForCanvas(third);
    assert.equal(draws[0], 3);
    await waitForCanvas(first);
    await waitForCanvas(second);
    assert.equal(original.width, 0);
    assert.deepEqual(draws.slice(0, 3), [3, 1, 2]);
  });

  async function waitForWidth(viewer, pageNumber = viewer.getCurrentPage()) {
    const page = await viewer.pdfDocument.getPage(pageNumber);
    const width = page.getViewport({
      scale: 96 / 72,
      rotation: (page.rotate + viewer.pdfViewer.pagesRotation) % 360,
    }).width;
    await conditionPromise(
      () =>
        viewer.getCurrentPage() === pageNumber &&
        Math.abs(viewer.getViewState().scale - Math.min(1, viewer.viewport.clientWidth / width)) <
          0.0001,
      "adaptive PDF width scale",
      10000,
    );
  }

  it("defaults to automatic width fitting and caps a wide viewport at 100 percent", async () => {
    const viewer = await open(420, 170);
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    assert.ok(viewer.getViewState().scale < 1);
    assertClose(viewer.pdfViewer.getPageView(0).width, viewer.viewport.clientWidth, 0);
    // Width fitting deliberately leaves a tall page taller than this viewport.
    assert.ok(viewer.pdfViewer.getPageView(0).height > viewer.viewport.clientHeight);
    viewer.element.style.width = "1400px";
    await waitForWidth(viewer);
    assert.equal(viewer.getViewState().scale, 1);
    viewer.setScale("page-width");
    assert.ok(viewer.getViewState().scale > 1);
    assert.equal(viewer.getViewState().zoomMode, null);
  });

  it("shares zoom and tool choices across popup/application aliases without borrowing another viewer's state", async () => {
    const first = await open(420, 300);
    const second = main.createViewer(first.getPath());
    viewers.push(second);
    second.element.style.cssText = "position:absolute;width:700px;height:500px;top:0;left:0";
    await lumine.workspace.open(second, { split: "right" });
    await second.whenReady();
    second.setScale("page-fit");
    const state = (command, target = first.viewport, detail) =>
      lumine.commands.getCommandState(`pdf-view:${command}`, { target, detail });
    assert.equal(lumine.workspace.getActivePaneItem(), second);
    assert.deepEqual(state("automatic-zoom"), { type: "radio", checked: true });
    assert.deepEqual(state("fit-to-view"), { type: "radio", checked: false });
    assert.deepEqual(state("fit-to-view", second.viewport), { type: "radio", checked: true });
    assert.deepEqual(state("automatic-zoom", second.viewport), { type: "radio", checked: false });

    const invalidate = mock.method(lumine.commands, "invalidateAvailability");
    first.setScale(1);
    assertCalledWith(invalidate, { target: first.element });
    assert.equal(state("automatic-zoom").checked, false);
    assert.deepEqual(state("zoom-100"), { type: "radio", checked: true });
    first.setScale(0.5);
    assert.equal(state("zoom-100").checked, false);
    assert.deepEqual(state("set-zoom", first.viewport, { scale: 0.5 }), {
      type: "radio",
      checked: true,
    });
    assert.equal(state("set-zoom", first.viewport, { scale: 1 }).checked, false);
    invalidate.mock.resetCalls();
    first.executeCommand("hand-tool");
    assertCalledWith(invalidate, { target: first.element });
    assert.deepEqual(state("hand-tool"), { type: "radio", checked: true });
    assert.equal(state("select-tool").checked, false);
    assert.equal(state("select-tool", second.viewport).checked, true);
    for (const command of [
      "zoom-in",
      "zoom-out",
      "zoom-next-level",
      "zoom-previous-level",
      "next-page",
      "previous-page",
    ]) {
      assert.equal(state(command), null);
    }
  });

  it("preserves restored and explicitly requested zoom instead of replacing it with the default", async () => {
    const viewer = await open(420, 300);
    const restored = await attach(
      main.createViewer(viewer.getPath(), "", { scaleValue: "0.75" }),
      420,
      300,
    );
    assert.equal(restored.pdfViewer.currentScale, 0.75);
    assert.equal(restored.zoomMode, null);
    const explicit = await attach(
      main.createViewer(viewer.getPath(), "#page=1&zoom=150"),
      420,
      300,
    );
    assert.equal(explicit.pdfViewer.currentScale, 1.5);
    assert.equal(explicit.zoomMode, null);
  });

  it("adapts to width changes and ignores changes to viewport height", async () => {
    const viewer = await open(520, 700);
    await viewer.executeCommand("automatic-zoom");
    const scale = viewer.getViewState().scale;
    const availableWidth = viewer.viewport.clientWidth;
    viewer.element.style.height = "140px";
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await waitForWidth(viewer);
    // Height can introduce a vertical scrollbar and reduce the available
    // width. Only that width change may influence the fitted scale.
    assertClose(
      viewer.getViewState().scale,
      (scale * viewer.viewport.clientWidth) / availableWidth,
      4,
    );
    viewer.element.style.width = "350px";
    await waitForWidth(viewer);
    assert.ok(viewer.getViewState().scale < scale);
    viewer.element.style.width = "1200px";
    await waitForWidth(viewer);
    assert.equal(viewer.getViewState().scale, 1);
  });

  it("refits on window resize without waiting for a pane observer or scrolling", async () => {
    const viewer = await open(520, 700);
    const window = viewer.element.ownerDocument.defaultView;
    // Native resize must also drive layout when observer delivery is delayed.
    viewer.resizeObserver.disconnect();
    viewer.element.style.width = "350px";
    window.dispatchEvent(new window.Event("resize"));
    await waitForWidth(viewer);
    for (const preset of ["page-width", "page-fit", "page-height", "auto-width"]) {
      viewer.setScale(preset === "auto-width" ? "auto" : preset);
      viewer.element.style.width = "520px";
      viewer.element.style.height = "700px";
      window.dispatchEvent(new window.Event("resize"));
      await waitForPreset(viewer, preset);
      viewer.element.style.width = "350px";
      viewer.element.style.height = "210px";
      window.dispatchEvent(new window.Event("resize"));
      await waitForPreset(viewer, preset);
    }
    viewer.setScale(0.75);
    viewer.element.style.width = "800px";
    window.dispatchEvent(new window.Event("resize"));
    await twoFrames();
    assert.equal(viewer.pdfViewer.currentScale, 0.75);
    const layout = mock.method(viewer, "layoutChanged");
    await viewer.destroy();
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(layout.mock.callCount(), 0);
  });

  it("previews window resizes across a page gap and restores the reading point", async () => {
    const viewer = await open(500, 400, { pages: 12 });
    const { viewport, pdfViewer } = viewer;
    await viewer.setScale("page-width");
    const previous = pdfViewer.getPageView(4);
    const page = pdfViewer.getPageView(5);
    viewport.scrollTop = page.div.offsetTop - 140;
    await waitForCanvas(page);
    await waitForCanvas(previous);
    await twoFrames();
    assert.equal(viewer.getCurrentPage(), 6);
    const original = viewport.scrollTop;
    const refresh = mock.method(pdfViewer, "refresh");
    const overlays = [];
    viewer.eventBus.on("pagerender", ({ source }) => {
      if (source === page && page.div.querySelector(".canvasWrapper > canvas"))
        overlays.push(getComputedStyle(page.div, "::after").content);
    });
    const resize = (width, height) => {
      viewer.element.style.width = `${width}px`;
      viewer.element.style.height = `${height}px`;
      window.dispatchEvent(new Event("resize"));
      expectVisibleWidth(viewer, 6);
      const gap =
        page.div.getBoundingClientRect().top - previous.div.getBoundingClientRect().bottom;
      assertClose(gap, 10, 0);
    };
    const canvas = page.canvas;
    resize(710, 580);
    resize(1000, 660);
    assert.equal(refresh.mock.callCount(), 0);
    assert.ok(canvas.isConnected);
    const preview = page.div.getBoundingClientRect().top;
    await waitForPreset(viewer, "page-width", 6);
    await waitForCanvas(page);
    assert.equal(refresh.mock.callCount(), 1);
    assert.deepEqual(overlays, ["none"]);
    assert.ok(Math.abs(page.div.getBoundingClientRect().top - preview) < 2);
    assert.equal(previous.div.style.translate, "");
    resize(500, 400);
    await waitForPreset(viewer, "page-width", 6);
    assert.ok(Math.abs(viewport.scrollTop - original) < 2);
    assert.equal(refresh.mock.callCount(), 2);
  });

  it("retires the window preview when zoom changes or the viewer closes", async () => {
    const viewer = await open(500, 400, { pages: 5 });
    const page = viewer.pdfViewer.getPageView(0);
    await waitForCanvas(page);
    const resize = (width) => {
      viewer.element.style.width = `${width}px`;
      window.dispatchEvent(new Event("resize"));
      assert.equal(viewer.resizePreview.active, true);
    };
    resize(650);
    const displayed = viewer.getViewState().displayScale;
    await viewer.zoomBy(1.1);
    assertClose(viewer.pdfViewer.currentScale, displayed * 1.1, 5);
    assert.equal(viewer.resizePreview.active, false);
    await viewer.setScale("page-width");
    await waitForCanvas(page);
    resize(620);
    viewer.setScale(0.75);
    assert.equal(viewer.resizePreview.active, false);
    assert.equal(viewer.pagesElement.style.transform, "");
    await viewer.setScale("page-width");
    await waitForCanvas(page);
    resize(580);
    await viewer.destroy();
    assert.equal(viewer.resizePreview.active, false);
    assert.equal(viewer.pagesElement.style.transform, "");
  });

  it("refits a pane when the native window changes size without user input", async () => {
    const originalSize = await lumine.window.getSize();
    const viewer = await open();
    viewer.element.style.width = "60vw";
    viewer.element.style.height = "60vh";
    try {
      for (const mode of ["auto-width", "page-width", "page-fit"]) {
        if (mode === "auto-width") await viewer.setAutoWidth();
        else viewer.setScale(mode);
        for (const [width, height] of [
          [originalSize.width - 40, originalSize.height - 40],
          [originalSize.width - 140, originalSize.height - 140],
        ]) {
          const previousWidth = viewer.viewport.clientWidth;
          await lumine.window.setSize(width, height);
          await conditionPromise(
            () => viewer.viewport.clientWidth !== previousWidth,
            "PDF pane follows the native window size",
          );
          if (mode === "auto-width") await waitForWidth(viewer);
          else await waitForPreset(viewer, mode);
        }
      }
    } finally {
      await lumine.window.setSize(originalSize.width, originalSize.height);
    }
  });

  it("leaves adaptive mode for numeric zoom, zoom commands and explicit fit presets", async () => {
    const viewer = await open(500, 500);
    for (const value of [0.75, "page-width", "page-fit", "page-actual"]) {
      await viewer.executeCommand("automatic-zoom");
      viewer.setScale(value);
      assert.equal(viewer.getViewState().zoomMode, null);
    }
    for (const command of ["zoom-in", "zoom-out"]) {
      await viewer.executeCommand("automatic-zoom");
      await viewer.executeCommand(command);
      assert.equal(viewer.getViewState().zoomMode, null);
    }
    viewer.setScale(0.75);
    viewer.element.style.width = "1400px";
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert.equal(viewer.getViewState().scale, 0.75);
    // Exiting at the same numeric scale still updates the toolbar's mode.
    await viewer.executeCommand("automatic-zoom");
    assert.equal(viewer.getViewState().scale, 1);
    viewer.setScale(1);
    assert.equal(viewer.getViewState().zoomMode, null);
    viewer.element.style.width = "60px";
    await viewer.executeCommand("automatic-zoom");
    assert.ok(viewer.getViewState().scale < 0.1);
    await viewer.executeCommand("zoom-in");
    assert.equal(viewer.getViewState().zoomMode, null);
    assert.equal(viewer.getViewState().scale, 0.1);
  });

  it("preserves adaptive mode through reload, serialization and pane copies", async () => {
    const viewer = await open(450, 500);
    await viewer.executeCommand("automatic-zoom");
    assert.equal(viewer.captureView().zoomMode, "auto-width");
    assert.equal(viewer.serialize().state.zoomMode, "auto-width");
    await viewer.reload();
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    await waitForWidth(viewer);
    const copy = await attach(viewer.copy(), 1200, 300);
    assert.equal(copy.getViewState().zoomMode, "auto-width");
    assert.equal(copy.getViewState().scale, 1);
    copy.element.style.width = "420px";
    await waitForWidth(copy);
    assert.ok(copy.getViewState().scale < 1);
  });

  async function waitForPreset(viewer, preset, pageNumber = viewer.getCurrentPage()) {
    const page = await viewer.pdfDocument.getPage(pageNumber);
    const expected = () => {
      const size = page.getViewport({
        scale: 96 / 72,
        rotation: (page.rotate + viewer.pdfViewer.pagesRotation) % 360,
      });
      const width = viewer.viewport.clientWidth / size.width;
      const height = viewer.viewport.clientHeight / size.height;
      if (preset === "auto-width") return Math.min(1, width);
      if (preset === "page-width") return width;
      if (preset === "page-height") return height;
      return Math.min(width, height);
    };
    await conditionPromise(
      () => {
        const { page, scale, zoomMode, scaleValue } = viewer.getViewState();
        return (
          page === pageNumber &&
          (zoomMode || scaleValue) === preset &&
          !viewer.zoomAnimation.active &&
          Math.abs(scale - expected()) < 0.0001
        );
      },
      `PDF fit scale ${preset} for page ${pageNumber}`,
      1500,
    ).catch((error) => {
      throw new Error(
        `${error.message}: page=${viewer.getCurrentPage()}, actual=${viewer.pdfViewer.currentScale}, expected=${expected()}, retained=${viewer.getViewState().zoomMode || viewer.getViewState().scaleValue}, size=${viewer.viewport.clientWidth}:${viewer.viewport.clientHeight}`,
      );
    });
  }

  it("recalculates named fit modes on width and height changes while keeping actual size fixed", async () => {
    const viewer = await open(1000, 800);
    for (const preset of ["page-width", "page-fit", "page-height"]) {
      viewer.element.style.width = "1000px";
      viewer.element.style.height = "800px";
      viewer.layoutChanged();
      viewer.setScale(preset);
      viewer.element.style.width = "430px";
      viewer.layoutChanged();
      await waitForPreset(viewer, preset);
      viewer.element.style.height = "210px";
      viewer.layoutChanged();
      await waitForPreset(viewer, preset);
      assert.equal(viewer.captureView().scaleValue, preset);
    }
    viewer.setScale("page-actual");
    viewer.element.style.width = "1400px";
    viewer.element.style.height = "900px";
    viewer.layoutChanged();
    await twoFrames();
    assert.equal(viewer.getViewState().scale, 1);
  });

  function holdUnvisitedGeometry(viewer, pageNumber) {
    viewer.setScale(1);
    assert.ok(!viewer.pdfViewer.getPageView(pageNumber - 1).pdfPage);
    const { promise, resolve } = Promise.withResolvers();
    const geometry = mock.method(viewer, "ensurePageGeometry", () => promise);
    // Select the lazy placeholder without the normal navigation prefetch.
    viewer.pdfViewer.currentPageNumber = pageNumber;
    return { geometry, release: resolve };
  }

  it("retains a requested fit mode when resize interrupts pending geometry or a zoom animation", async () => {
    const viewer = await open(1000, 800, { pages: 8 });
    const { geometry, release } = holdUnvisitedGeometry(viewer, 8);
    const pending = viewer.setScale("page-fit", { smooth: true });
    assertCalledWith(geometry, 8);
    assert.equal(viewer.captureView().scaleValue, "page-fit");
    geometry.mock.restore();
    viewer.element.style.height = "300px";
    viewer.layoutChanged();
    release(await viewer.pdfDocument.getPage(8));
    await pending;
    await waitForPreset(viewer, "page-fit", 8);

    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(8);
    const animating = viewer.setScale("page-width", { smooth: true });
    await twoFrames();
    assert.equal(viewer.zoomAnimation.active, true);
    viewer.element.style.width = "410px";
    viewer.layoutChanged();
    await animating;
    await waitForPreset(viewer, "page-width", 8);
    assert.equal(viewer.getViewState().scaleValue, "page-width");
  });

  it("preserves fit mode through a copy during selection and reload in the new pane size", async () => {
    const viewer = await open(1000, 800);
    setMotion(viewer, true);
    const pending = viewer.setScale("page-fit", { smooth: true });
    assert.equal(viewer.serialize().state.scaleValue, "page-fit");
    const copy = await attach(viewer.copy(), 420, 230);
    await pending;
    await waitForPreset(copy, "page-fit");
    await copy.reload();
    await waitForPreset(copy, "page-fit");
    copy.element.style.height = "600px";
    copy.layoutChanged();
    await waitForPreset(copy, "page-fit");
  });

  it("uses the selected page's real dimensions and rotation in a mixed-size PDF", async () => {
    const viewer = await open(500, 500, {
      pageSizes: [
        [612, 792],
        [999, 400],
      ],
    });
    await viewer.executeCommand("automatic-zoom");
    const firstScale = viewer.getViewState().scale;
    viewer.goToPage(2);
    await waitForWidth(viewer, 2);
    assert.ok(viewer.getViewState().scale < firstScale);
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    viewer.executeCommand("rotate-clockwise");
    await waitForWidth(viewer, 2);
    assert.equal(viewer.getCurrentPage(), 2);
    assert.ok(viewer.getViewState().scale > firstScale);
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    viewer.goToPage(1);
    await waitForWidth(viewer);
    assert.equal(viewer.pdfViewer.pagesRotation, 90);
  });

  for (const [command, preset] of [
    ["automatic-zoom", "auto-width"],
    ["fit-width", "page-width"],
    ["fit-to-view", "page-fit"],
  ]) {
    it(`keeps ${command} fitted to the active mixed-size page through navigation`, async () => {
      const pageSizes = Array.from({ length: 8 }, () => [612, 792]);
      pageSizes[6] = [2400, 400];
      const viewer = await open(620, 350, { pageSizes });
      const wide = viewer.pdfViewer.getPageView(6);
      await viewer.executeCommand(command);
      await waitForPreset(viewer, preset, 1);
      assert.ok(!wide.pdfPage);

      await viewer.goToPage(7);
      await waitForPreset(viewer, preset, 7);
      assert.ok(
        Math.abs(centerX(wide.div.getBoundingClientRect()) - viewportCenterX(viewer.viewport)) < 1,
      );
      assert.ok(!viewer.pdfViewer.getPageView(4).pdfPage);

      viewer.executeCommand("rotate-clockwise");
      await waitForPreset(viewer, preset, 7);
      viewer.element.style.width = "480px";
      viewer.element.style.height = "510px";
      await waitForPreset(viewer, preset, 7);

      const second = viewer.pdfViewer.getPageView(1).div;
      viewer.viewport.scrollTop =
        second.offsetTop + second.offsetHeight / 2 - viewer.viewport.clientHeight / 2;
      await waitForPreset(viewer, preset, 2);
      assert.equal(viewer.pageLayout.pageAtFocusLine(), 2);
    });
  }

  for (const [command, preset] of [
    ["automatic-zoom", "auto-width"],
    ["fit-width", "page-width"],
  ]) {
    it(`preserves the reading position under ${command} when the pane gets narrower`, async () => {
      const viewer = await open(620, 350, {
        pageSizes: [
          [2400, 400],
          [400, 960],
          [612, 792],
        ],
      });
      const { viewport } = viewer;
      await viewer.executeCommand(command);
      await viewer.goToPage(2);
      await waitForPreset(viewer, preset, 2);
      const page = viewer.pdfViewer.getPageView(1).div;
      viewport.scrollTop = page.offsetTop + 400;
      viewer.pdfViewer.update();
      const readingY = () =>
        pdfPoint(viewer, viewportCenterX(viewport), viewport.getBoundingClientRect().top, 1)[1];
      const before = readingY();

      viewer.element.style.width = "420px";
      await waitForPreset(viewer, preset, 2);
      assert.ok(Math.abs(readingY() - before) < 2);
    });
  }

  async function mixedSheets() {
    const viewer = await open(620, 350, {
      pageSizes: Array.from({ length: 10 }, (_, index) => [index % 2 ? 960 : 612, 792]),
    });
    for (let page = 2; page <= 6; page++) await viewer.ensurePageGeometry(page);
    await viewer.goToPage(1);
    await twoFrames();
    return viewer;
  }

  function expectVisibleWidth(viewer, number, width = viewer.viewport.clientWidth) {
    const sheet = viewer.pdfViewer.getPageView(number - 1).div.getBoundingClientRect();
    assert.ok(Math.abs(sheet.width - width) < 2);
    assert.ok(Math.abs(centerX(sheet) - viewportCenterX(viewer.viewport)) < 1);
  }

  it("fits each reading page during a burst and commits only the sheet where it stops", async () => {
    const viewer = await mixedSheets();
    const { viewport, pdfViewer } = viewer;
    const refresh = mock.method(pdfViewer, "refresh");
    const initial = pdfViewer.currentScale;
    for (let number = 2; number <= 6; number++) {
      const page = pdfViewer.getPageView(number - 1);
      viewport.scrollTop = page.div.offsetTop + 190;
      viewport.dispatchEvent(new Event("scroll"));
      // Geometry hints can arrive while newly visible pages are still loading.
      viewer.adaptiveZoom.schedule();
      await window.flushMicrotasks();
      assert.equal(viewer.getCurrentPage(), number);
      assert.equal(pdfViewer.currentScale, initial);
      assert.equal(refresh.mock.callCount(), 0);
      expectVisibleWidth(viewer, number);
      if (number % 2 === 0) {
        assertClose(viewer.previewScale, 620 / 1280, 6);
      } else {
        assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
      }
      const line = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      const shown = pdfPoint(viewer, viewportCenterX(viewport), line, number - 1)[1];
      const y = viewport.scrollTop + viewport.clientHeight / 2 - page.div.offsetTop;
      const source = page.viewport.convertToPdfPoint(
        0,
        (y * page.viewport.height) / page.div.offsetHeight,
      )[1];
      assert.ok(Math.abs(shown - source) < 2);
    }
    const y = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
    const readingY = () => pdfPoint(viewer, viewportCenterX(viewport), y, 5)[1];
    const point = readingY();
    // At a scroll limit the last wheel event can arrive without another scroll.
    viewer.handleWheel(new WheelEvent("wheel", { deltaY: 10 }));
    await waitForWidth(viewer, 6);
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
    assert.ok(Math.abs(readingY() - point) < 2);
  });

  for (const [mode, width] of [
    ["auto-width", 480],
    ["page-width", 620],
  ]) {
    it(`enlarges a narrow sheet during ${mode} scrolling and restores the original width on reversal`, async () => {
      const viewer = await open(620, 350, {
        pageSizes: [
          [960, 792],
          [360, 900],
          [960, 792],
        ],
      });
      await viewer.ensurePageGeometry(2);
      await viewer.setScale(mode);
      await viewer.goToPage(1);
      await twoFrames();
      const { viewport, pdfViewer } = viewer;
      const initial = pdfViewer.currentScale;
      const refresh = mock.method(pdfViewer, "refresh");
      viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop + 90;
      viewport.dispatchEvent(new Event("scroll"));
      await window.flushMicrotasks();
      expectVisibleWidth(viewer, 2, width);
      assertClose(viewer.previewScale, width / 480, 6);
      assert.equal(pdfViewer.currentScale, initial);
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      await window.flushMicrotasks();
      expectVisibleWidth(viewer, 1);
      assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
      await window.timeoutPromise(150);
      assert.equal(refresh.mock.callCount(), 0);
      assert.equal(viewer.getCurrentPage(), 1);
    });
  }

  it("keeps the gap above a narrow page fixed through a scroll fit and reversal", async () => {
    const viewer = await open(620, 350, {
      pageSizes: [
        [960, 792],
        [360, 900],
        [960, 792],
      ],
    });
    await viewer.ensurePageGeometry(2);
    await viewer.setScale("page-width");
    const { viewport, pdfViewer } = viewer;
    const first = pdfViewer.getPageView(0).div;
    const next = pdfViewer.getPageView(1).div;
    const gap = () => next.getBoundingClientRect().top - first.getBoundingClientRect().bottom;
    const original = gap();
    assert.ok(original > 0);
    const cross = () => {
      viewport.scrollTop = next.offsetTop - viewport.clientHeight / 2 + 15;
      viewport.dispatchEvent(new Event("scroll"));
      assert.ok(viewer.previewScale > 2 * pdfViewer.currentScale);
      assertClose(gap(), original, 1);
    };
    cross();
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    assert.equal(first.style.translate, "");
    assertClose(gap(), original, 1);
    cross();
    const top = next.getBoundingClientRect().top;
    await window.waitForFrames(() => viewer.previewScale == null, {
      description: "commit the narrow sheet fit",
    });
    assert.equal(first.style.translate, "");
    assertClose(gap(), original, 1);
    assert.ok(Math.abs(next.getBoundingClientRect().top - top) <= 1);
  });

  it("defers fitting a wider sheet across a pause between precise step pixels", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    lumine.config.set("core.smoothScrolling", true);
    lumine.config.set("core.commandScrollDistance", 1 / 64);
    const { viewport, pdfViewer, pageScroller } = viewer;
    viewer.focus();
    const initial = pdfViewer.currentScale;
    viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop - viewer.pageLayout.focusLine() - 2;
    await twoFrames();
    // Advance only the keyboard gesture. The native fit timer keeps running.
    let draw;
    mock.method(pageScroller.frame, "schedule", (owner, callback) => {
      draw = callback;
    });
    const key = (type) =>
      viewport.dispatchEvent(
        new KeyboardEvent(type, {
          key: "PageDown",
          code: "PageDown",
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    key("keydown");
    const start = window.performance.now();
    try {
      for (let ms = 25; ms <= 500; ms += 25) draw(start + ms);
      assert.equal(viewer.getCurrentPage(), 2);
      expectVisibleWidth(viewer, 2);
      const top = viewport.scrollTop;
      await window.timeoutPromise(150);
      assert.equal(pdfViewer.currentScale, initial);
      assert.equal(pageScroller.active, true);
      for (let ms = 525; ms <= 750; ms += 25) draw(start + ms);
      assert.ok(viewport.scrollTop > top);
    } finally {
      key("keyup");
    }
    assert.equal(pageScroller.active, false);
    await waitForWidth(viewer, 2);
  });

  it("applies the live fit on the Alt-wheel frame before the native scroll event", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    const { viewport, pdfViewer, scrollAnimation } = viewer;
    const refresh = mock.method(pdfViewer, "refresh");
    const clock = useAnimationClock(viewer, scrollAnimation);
    try {
      const target = pdfViewer.getPageView(1).div.offsetTop + 190;
      const event = new WheelEvent("wheel", {
        altKey: true,
        cancelable: true,
        deltaY: (target - viewport.scrollTop) / lumine.config.get("core.altWheelScrollMultiplier"),
      });
      const finished = viewer.handleWheel(event);
      assert.equal(event.defaultPrevented, true);
      clock.frame(60);
      assert.equal(scrollAnimation.active, true);
      expectVisibleWidth(viewer, 2);
      assert.equal(refresh.mock.callCount(), 0);
      clock.frame(120);
      await finished;
      assert.equal(viewport.scrollTop, target);
      expectVisibleWidth(viewer, 2);
      assert.equal(refresh.mock.callCount(), 0);
      await waitForWidth(viewer, 2);
      assert.equal(refresh.mock.callCount(), 1);
    } finally {
      clock.restore();
    }
  });

  it("uses newly loaded sheet dimensions before an ongoing scroll settles", async () => {
    const pageSizes = Array.from({ length: 16 }, () => [612, 792]);
    pageSizes[7] = [960, 792];
    const viewer = await open(620, 350, { pageSizes });
    setMotion(viewer);
    await twoFrames();
    const { viewport, pdfViewer, scrollAnimation } = viewer;
    const sheet = pdfViewer.getPageView(7);
    assert.ok(!sheet.pdfPage);
    const refresh = mock.method(pdfViewer, "refresh");
    const clock = useAnimationClock(viewer, scrollAnimation);
    try {
      // Hold the gesture on the placeholder while PDF.js fetches its geometry.
      const target = sheet.div.offsetTop + 190;
      const finished = viewer.scrollBy({ top: target - viewport.scrollTop });
      clock.frame(110);
      await waitForCanvas(sheet);
      assert.equal(scrollAnimation.active, true);
      expectVisibleWidth(viewer, 8);
      assert.equal(refresh.mock.callCount(), 0);
      clock.frame(120);
      await finished;
      await waitForWidth(viewer, 8);
      assert.equal(refresh.mock.callCount(), 1);
    } finally {
      clock.restore();
    }
  });

  for (const [width, shown] of [
    [960, 620],
    [360, 480],
  ]) {
    it(`keeps the reading point at the end of the document when fitting a ${width} pt sheet`, async () => {
      const viewer = await open(620, 350, {
        pageSizes: [
          [612, 792],
          [width, 792],
        ],
      });
      await viewer.ensurePageGeometry(2);
      await twoFrames();
      const { viewport, pdfViewer } = viewer;
      const refresh = mock.method(pdfViewer, "refresh");
      const line = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      const readingY = () => pdfPoint(viewer, viewportCenterX(viewport), line, 1)[1];
      viewport.style.paddingBottom = "10px";
      // Another input at the lower limit must not scroll past the transformed page.
      for (let i = 0; i < 4; i++) {
        viewport.scrollTop = viewport.scrollHeight;
        viewport.dispatchEvent(new Event("scroll"));
        await window.flushMicrotasks();
        expectVisibleWidth(viewer, 2, shown);
        const sheet = pdfViewer.getPageView(1).div.getBoundingClientRect();
        assert.ok(sheet.top < line);
        assert.ok(sheet.bottom > line);
      }
      const point = readingY();
      // Simulate the native scroll range shrinking while the preview is live.
      const top = viewport.scrollTop;
      viewport.style.removeProperty("padding-bottom");
      assert.ok(viewport.scrollTop < top);
      viewport.dispatchEvent(new Event("scroll"));
      assert.ok(Math.abs(readingY() - point) < 2);
      assert.equal(refresh.mock.callCount(), 0);
      await waitForWidth(viewer, 2);
      assert.equal(refresh.mock.callCount(), 1);
      assert.ok(Math.abs(readingY() - point) < 2);
    });
  }

  it("lets a scrolling gesture reach its target before fitting a wider sheet", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    const { viewport, pdfViewer } = viewer;
    const refresh = mock.method(pdfViewer, "refresh");
    const target = pdfViewer.getPageView(5).div.offsetTop + 70;
    await viewer.scrollBy({ top: target - viewport.scrollTop });
    assert.equal(viewport.scrollTop, target);
    assert.equal(refresh.mock.callCount(), 0);
    await waitForWidth(viewer, 6);
    assert.equal(refresh.mock.callCount(), 1);
  });

  it("does not revive a pending scroll fit after a manual zoom or navigation", async () => {
    const viewer = await mixedSheets();
    const { viewport, pdfViewer } = viewer;
    viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    assert.equal(viewer.getCurrentPage(), 2);
    expectVisibleWidth(viewer, 2);
    await viewer.goToPage(4);
    assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
    assertClose(pdfViewer.currentScale, 620 / 1280, 6);
    viewport.scrollTop = pdfViewer.getPageView(4).div.offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    expectVisibleWidth(viewer, 5);
    viewer.setScale(1.25);
    assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
    const refresh = mock.method(pdfViewer, "refresh");
    await window.timeoutPromise(150);
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(pdfViewer.currentScale, 1.25);
  });

  it("starts wheel zoom at the scale visible under the pointer during a scroll fit", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    const { viewport, pdfViewer } = viewer;
    viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop + 190;
    viewport.dispatchEvent(new Event("scroll"));
    expectVisibleWidth(viewer, 2);
    const x = viewport.getBoundingClientRect().left + 220;
    const y = viewport.getBoundingClientRect().top + 140;
    const before = pdfPoint(viewer, x, y, 1);
    const target = viewer.previewScale * 1.2;
    await viewer.handleWheel(
      new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -100,
        cancelable: true,
        clientX: x,
        clientY: y,
      }),
    );
    assert.equal(viewer.zoomMode, null);
    assertClose(pdfViewer.currentScale, target, 6);
    const after = pdfPoint(viewer, x, y, 1);
    for (const axis of [0, 1]) assert.ok(Math.abs(after[axis] - before[axis]) < 2);
  });

  it("keeps the PDF point under the reading line when scrolling across a short sheet", async () => {
    const viewer = await open(620, 350, {
      pageSizes: [
        [612, 792],
        [300, 60],
        [1000, 1600],
      ],
    });
    await viewer.goToPage(2);
    await viewer.executeCommand("last-page");
    await waitForPreset(viewer, "auto-width", 3);
    await twoFrames();

    const { viewport } = viewer;
    const shortPage = viewer.pdfViewer.getPageView(1).div;
    const lastPage = viewer.pdfViewer.getPageView(2).div;
    const readingLine = () => viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
    const moveReadingLineTo = (y) => (viewport.scrollTop += y - readingLine());

    const scrollIntoGap = async (pageNumber) => {
      const { scale } = viewer.getViewState();
      const gap =
        (shortPage.getBoundingClientRect().bottom + lastPage.getBoundingClientRect().top) / 2;
      moveReadingLineTo(gap);
      await twoFrames();
      assert.equal(viewer.getCurrentPage(), pageNumber);
      assert.equal(viewer.getViewState().scale, scale);
      assert.ok(readingLine() > shortPage.getBoundingClientRect().bottom);
      assert.ok(readingLine() < lastPage.getBoundingClientRect().top);
    };

    const scrollIntoPage = async (pageNumber, y) => {
      const { scale } = viewer.getViewState();
      moveReadingLineTo(y);
      const pdfY = () =>
        pdfPoint(viewer, viewportCenterX(viewport), readingLine(), pageNumber - 1)[1];
      const beforeFit = pdfY();
      await waitForPreset(viewer, "auto-width", pageNumber);
      assert.notEqual(viewer.getViewState().scale, scale);
      assert.ok(Math.abs(pdfY() - beforeFit) < 2);
    };

    await scrollIntoGap(3);
    await scrollIntoPage(2, shortPage.getBoundingClientRect().bottom - 16);
    await scrollIntoGap(2);
    await scrollIntoPage(3, lastPage.getBoundingClientRect().top + 16);
  });

  it("centers the sheet horizontally and preserves the vertical reading point when fitting", async () => {
    const viewer = await open(620, 350, {
      pageSizes: [
        [1750, 300],
        [612, 792],
        [612, 792],
      ],
    });
    setMotion(viewer, true);
    viewer.setScale(1.25);
    await viewer.goToPage(2);
    const { viewport } = viewer;
    const page = viewer.pdfViewer.getPageView(1).div;
    await conditionPromise(() => page.querySelector("canvas"), "page canvas before fitting");
    viewport.scrollTop = page.offsetTop + 200;
    viewport.scrollLeft = page.offsetLeft + (page.offsetWidth - viewport.clientWidth) / 2 + 120;
    viewer.pdfViewer.update();
    assert.equal(viewer.getCurrentPage(), 2);

    const offsetX = () => centerX(page.getBoundingClientRect()) - viewportCenterX(viewport);
    const midpointPdfY = () =>
      pdfPoint(
        viewer,
        viewportCenterX(viewport),
        viewport.getBoundingClientRect().top + viewport.clientTop + viewport.clientHeight / 2,
        1,
      )[1];
    const beforeY = midpointPdfY();
    await viewer.executeCommand("fit-to-view");
    await waitForPreset(viewer, "page-fit", 2);
    await twoFrames();
    const { scale } = viewer.getViewState();
    const pixelsPerPoint = (scale * 96) / 72;
    assert.ok(Math.abs(offsetX()) < 1);
    assert.ok(Math.abs(midpointPdfY() - beforeY) * pixelsPerPoint < 1.5);

    const { scrollLeft, scrollTop } = viewport;
    const zoom = mock.method(viewer.zoomAnimation, "to");
    const scroll = mock.method(viewer.scrollAnimation, "by");
    await viewer.executeCommand("fit-to-view");
    await twoFrames();
    assert.equal(viewer.getViewState().scaleValue, "page-fit");
    assert.equal(viewer.pdfViewer.currentScale, scale);
    assert.equal(viewport.scrollLeft, scrollLeft);
    assert.equal(viewport.scrollTop, scrollTop);
    assert.equal(zoom.mock.callCount(), 0);
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("leaves each adaptive preset when arrow keys move the PDF horizontally", async () => {
    const viewer = await open(620, 350, {
      pageSizes: [
        [1750, 300],
        [612, 792],
        [612, 792],
      ],
    });
    setMotion(viewer, true);
    const { viewport } = viewer;
    await viewer.goToPage(2);
    viewer.focus();

    for (const [preset, key, direction] of [
      ["auto-width", "right", 1],
      ["page-width", "left", -1],
      ["page-fit", "right", 1],
      ["page-height", "left", -1],
    ]) {
      await viewer.setScale(preset);
      await waitForPreset(viewer, preset, 2);
      await viewer.setScale(preset);
      await twoFrames();
      const { scale } = viewer.getViewState();
      const { scrollLeft, scrollTop } = viewport;
      const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target: viewport });
      lumine.keymaps.handleKeyboardEvent(event);
      assert.equal(event.defaultPrevented, true);
      await conditionPromise(() => (viewport.scrollLeft - scrollLeft) * direction > 1);
      assert.equal(viewer.getViewState().scaleValue, String(scale));
      assert.equal(viewer.pdfViewer.currentScale, scale);
      assert.equal(viewport.scrollTop, scrollTop);
    }
  });

  for (const [action, supersede] of [
    ["manual zoom", (viewer) => viewer.setScale(0.75)],
    ["document reload", (viewer) => viewer.reload()],
  ]) {
    it(`ignores fit geometry returned after a ${action}`, async () => {
      const pageSizes = Array.from({ length: 8 }, () => [612, 792]);
      pageSizes[7] = [2400, 400];
      const viewer = await open(650, 500, { pageSizes });
      const obsoletePage = await viewer.pdfDocument.getPage(1);
      const { geometry, release } = holdUnvisitedGeometry(viewer, 8);
      const pending = viewer.setAutoWidth({ smooth: true });
      assertCalledWith(geometry, 8);
      geometry.mock.restore();

      try {
        await supersede(viewer);
        if (action === "document reload") {
          await twoFrames();
          await waitForPreset(viewer, "auto-width", 8);
        }
        const state = viewer.getViewState();
        release(obsoletePage);
        await pending;
        await twoFrames();
        assert.deepEqual(viewer.getViewState(), state);
      } finally {
        release(obsoletePage);
      }
    });
  }

  function setMotion(viewer, reduced = false) {
    const native = viewer.zoomAnimation.window.matchMedia.bind(viewer.zoomAnimation.window);
    mock.method(viewer.zoomAnimation.window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: reduced } : native(query),
    );
  }

  function twoFrames() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function useAnimationClock(viewer, animation = viewer.zoomAnimation) {
    const nativeWindow = animation.window;
    assert.equal(nativeWindow, viewer.element.ownerDocument.defaultView);
    let time = 0;
    let nextFrame = 0;
    const frames = new Map();
    const animationWindow = {
      performance: { now: () => time },
      matchMedia: nativeWindow.matchMedia.bind(nativeWindow),
      requestAnimationFrame(callback) {
        const id = ++nextFrame;
        frames.set(id, callback);
        return id;
      },
      cancelAnimationFrame: (id) => frames.delete(id),
    };
    Object.defineProperty(animation, "window", { configurable: true, value: animationWindow });
    return {
      frame(timestamp) {
        time = timestamp;
        assert.equal(frames.size, 1);
        const [id, callback] = frames.entries().next().value;
        frames.delete(id);
        callback(time);
      },
      get pendingFrames() {
        return frames.size;
      },
      restore() {
        animation.cancel({ redraw: false });
        delete animation.window;
      },
    };
  }

  function pdfPoint(viewer, x, y, pageIndex = 0) {
    const page = viewer.pdfViewer.getPageView(pageIndex);
    const rect = page.div.getBoundingClientRect();
    return page.viewport.convertToPdfPoint(
      ((x - rect.left) * page.viewport.width) / rect.width,
      ((y - rect.top) * page.viewport.height) / rect.height,
    );
  }

  function waitForCanvas(page) {
    return window.waitForFrames(() => page.renderingState === 3 && page.canvas?.isConnected, {
      description: "the zoomed page canvas to finish drawing",
    });
  }

  it("previews command zoom and updates the document only once at the final scale", async () => {
    const viewer = await open(1000, 500, { pages: 120 });
    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(60);
    const { pdfViewer } = viewer;
    const page = pdfViewer.getPageView(59);
    await waitForCanvas(page);
    const { canvas } = page;
    const width = page.div.getBoundingClientRect().width;
    const refresh = mock.method(pdfViewer, "refresh");
    const updates = mock.method(page, "update");
    const distantUpdates = mock.method(pdfViewer.getPageView(119), "update");
    const draw = mock.method(page, "draw");
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.executeCommand("zoom-in");
      assert.equal(viewer.zoomAnimation.active, true);
      let previous = 1;
      for (const time of [30, 75]) {
        clock.frame(time);
        const shown = page.div.getBoundingClientRect().width / width;
        assert.ok(shown > previous);
        assert.ok(shown < 1.1);
        assert.equal(viewer.getViewState().scale, 1);
        assert.equal(page.canvas, canvas);
        previous = shown;
      }
      assert.equal(refresh.mock.callCount(), 0);
      assert.equal(updates.mock.callCount(), 0);
      assert.equal(distantUpdates.mock.callCount(), 0);
      assert.equal(draw.mock.callCount(), 0);
      clock.frame(ZoomMotion.duration);
      await finished;
      await waitForCanvas(page);
      assert.equal(clock.pendingFrames, 0);
    } finally {
      clock.restore();
    }
    assertClose(pdfViewer.currentScale, 1.1, 8);
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(updates.mock.callCount(), 1);
    assert.equal(distantUpdates.mock.callCount(), 1);
    assert.equal(draw.mock.callCount(), 1);
    assert.equal(viewer.getCurrentPage(), 60);
    await viewer.setScale("page-width", { smooth: true });
    assert.equal(viewer.getViewState().scaleValue, "page-width");
  });

  it("advances every frame during a wheel burst and commits once after the last input", async () => {
    const viewer = await open(650, 500);
    setMotion(viewer);
    viewer.setScale(1);
    await waitForCanvas(viewer.pdfViewer.getPageView(0));
    const { left, top } = viewer.viewport.getBoundingClientRect();
    const refresh = mock.method(viewer.pdfViewer, "refresh");
    const clock = useAnimationClock(viewer);
    try {
      let completion;
      let target = 1;
      let shown = 1;
      let time = 0;
      let previous;
      for (const [deltaY, deltaMode] of [
        [-500, 0],
        [-1, 1],
        [-1, 2],
        [-12, 0],
        [-0.5, 0],
      ]) {
        const event = new WheelEvent("wheel", {
          ctrlKey: true,
          deltaY,
          deltaMode,
          clientX: left + 210,
          clientY: top + 180,
          cancelable: true,
        });
        const next = viewer.handleWheel(event);
        completion ??= next;
        assert.ok(next === completion);
        target *= 1.2 ** (deltaMode ? 1 : Math.min(1, -deltaY / 100));
        assertClose(viewer.zoomAnimation.targetScale, target, 8);
        previous = new ZoomMotion({ from: shown, to: target, now: time, previous });
        clock.frame(time + 16);
        const sampled = previous.sample(time + 16);
        assertClose(viewer.previewScale, sampled.scale, 8);
        assertClose(viewer.zoomAnimation.progress, sampled.progress, 8);
        assert.ok(viewer.previewScale > shown);
        shown = viewer.previewScale;
        time += 16;
      }
      const deadline = time - 16 + ZoomMotion.duration;
      clock.frame(deadline - 1);
      assert.equal(refresh.mock.callCount(), 0);
      clock.frame(deadline);
      await completion;
      assert.equal(refresh.mock.callCount(), 1);
      assertClose(viewer.pdfViewer.currentScale, target, 8);
      assert.equal(clock.pendingFrames, 0);
    } finally {
      clock.restore();
    }
  });

  it("accumulates wheel bursts and keeps the PDF point under the pointer fixed on both axes", async () => {
    const viewer = await open(650, 500, { pages: 40 });
    setMotion(viewer);
    viewer.element.style.left = "130px";
    viewer.element.style.top = "70px";
    await twoFrames();
    viewer.setScale(2);
    viewer.viewport.scrollLeft = 260;
    viewer.viewport.scrollTop = 310;
    viewer.pdfViewer.update();
    const bounds = viewer.viewport.getBoundingClientRect();
    const x = bounds.left + 210;
    const y = bounds.top + 230;
    const before = pdfPoint(viewer, x, y);
    const startLeft = viewer.viewport.scrollLeft;
    const startTop = viewer.viewport.scrollTop;
    const renderedPages = new Set();
    viewer.eventBus.on("pagerendered", ({ pageNumber, cssTransform }) => {
      if (!cssTransform) renderedPages.add(pageNumber);
    });
    let finished;
    for (let index = 0; index < 8; index++) {
      const event = new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -10,
        clientX: x,
        clientY: y,
        cancelable: true,
      });
      finished = viewer.handleWheel(event);
      assert.equal(event.defaultPrevented, true);
    }
    assertClose(viewer.zoomAnimation.targetScale, 2 * 1.2 ** 0.8, 8);
    await twoFrames();
    const middle = pdfPoint(viewer, x, y);
    assert.ok(Math.abs(middle[0] - before[0]) < 0.8);
    assert.ok(Math.abs(middle[1] - before[1]) < 0.8);
    await finished;
    const after = pdfPoint(viewer, x, y);
    assertClose(viewer.pdfViewer.currentScale, 2 * 1.2 ** 0.8, 8);
    assert.ok(Math.abs(after[0] - before[0]) < 0.8);
    assert.ok(Math.abs(after[1] - before[1]) < 0.8);
    assert.ok(viewer.viewport.scrollLeft > startLeft);
    assert.ok(viewer.viewport.scrollTop > startTop);
    assert.ok(renderedPages.size < 5);
    assert.ok(viewer.pagesElement.querySelectorAll("canvas").length < 6);
  });

  it("retargets from the visible scale around the new pointer without an intermediate refresh", async () => {
    const viewer = await open(650, 500, { pages: 120, rotation: 90 });
    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(60);
    const { pdfViewer, viewport } = viewer;
    const page = pdfViewer.getPageView(59);
    await waitForCanvas(page);
    viewport.scrollLeft = 120;
    viewport.scrollTop = page.div.offsetTop + 100;
    await twoFrames();
    const rect = viewport.getBoundingClientRect();
    const x = rect.left + 400;
    const y = rect.top + 280;
    const refresh = mock.method(pdfViewer, "refresh");
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.zoomBy(1.25, [rect.left + 130, rect.top + 120]);
      clock.frame(45);
      const firstWidth = page.div.getBoundingClientRect().width;
      const before = pdfPoint(viewer, x, y, 59);
      const expectAnchored = () => {
        const after = pdfPoint(viewer, x, y, 59);
        for (const axis of [0, 1]) assert.ok(Math.abs(after[axis] - before[axis]) < 0.8);
      };

      assert.equal(viewer.zoomBy(1.1, [x, y]), finished);
      assertClose(viewer.zoomAnimation.targetScale, 1.375, 8);
      assert.equal(page.div.getBoundingClientRect().width, firstWidth);
      clock.frame(55);
      assert.ok(page.div.getBoundingClientRect().width > firstWidth);
      expectAnchored();
      assert.equal(refresh.mock.callCount(), 0);
      clock.frame(45 + ZoomMotion.duration);
      await finished;
      expectAnchored();
      assertClose(pdfViewer.currentScale, 1.375, 8);
      assert.equal(refresh.mock.callCount(), 1);
    } finally {
      clock.restore();
    }
  });

  it("commits the visible wheel zoom at its anchor when ordinary scrolling interrupts it", async () => {
    const viewer = await open(650, 500, { pages: 8 });
    setMotion(viewer);
    viewer.setScale(1);
    const page = viewer.pdfViewer.getPageView(0);
    await waitForCanvas(page);
    const rect = viewer.viewport.getBoundingClientRect();
    const x = rect.left + 210;
    const y = rect.top + 230;
    const before = pdfPoint(viewer, x, y);
    const width = page.div.getBoundingClientRect().width;
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.zoomBy(1.5, [x, y]);
      clock.frame(45);
      const shown = page.div.getBoundingClientRect().width / width;
      assert.ok(shown > 1);
      assert.ok(shown < 1.5);
      const wheel = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
      viewer.handleWheel(wheel);
      assert.equal(wheel.defaultPrevented, false);
      assert.equal(clock.pendingFrames, 0);
      await finished;
      assertClose(viewer.pdfViewer.currentScale, shown, 5);
      assert.equal(getComputedStyle(viewer.pagesElement).transform, "none");
      const after = pdfPoint(viewer, x, y);
      for (const axis of [0, 1]) assert.ok(Math.abs(after[axis] - before[axis]) < 0.8);
    } finally {
      clock.restore();
    }
  });

  it("keeps the anchor relative to the pane when it moves between zoom frames", async () => {
    const viewer = await open(650, 500);
    setMotion(viewer);
    viewer.setScale(1);
    await waitForCanvas(viewer.pdfViewer.getPageView(0));
    const origin = () => {
      const bounds = viewer.viewport.getBoundingClientRect();
      return [bounds.left + 210, bounds.top + 180];
    };
    const before = pdfPoint(viewer, ...origin());
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.zoomBy(1.5, origin());
      clock.frame(45);
      viewer.element.style.left = "100px";
      viewer.element.style.top = "80px";
      for (const time of [80, ZoomMotion.duration]) {
        clock.frame(time);
        const after = pdfPoint(viewer, ...origin());
        for (const axis of [0, 1]) assert.ok(Math.abs(after[axis] - before[axis]) < 0.8);
      }
      await finished;
    } finally {
      clock.restore();
    }
  });

  it("holds the gap around a distant zoom anchor and clears row offsets", async () => {
    const viewer = await open(650, 500, { pages: 300, pageTreeGroupSize: 24 });
    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(65);
    const { viewport, pdfViewer } = viewer;
    const above = pdfViewer.getPageView(63).div;
    const page = pdfViewer.getPageView(64);
    await waitForCanvas(page);
    viewport.scrollTop = page.div.offsetTop - 180;
    await twoFrames();
    const gap = () => page.div.getBoundingClientRect().top - above.getBoundingClientRect().bottom;
    const previous = gap();
    assert.ok(previous > 0);
    const clock = useAnimationClock(viewer);
    try {
      const bounds = viewport.getBoundingClientRect();
      const origin = [bounds.left + 300, bounds.top + 200];
      const finished = viewer.zoomBy(2, origin);
      for (const ms of [35, 80, ZoomMotion.duration - 5, ZoomMotion.duration]) {
        clock.frame(ms);
        assertClose(gap(), previous, 1);
      }
      await finished;
      assert.equal(above.style.translate, "");
      assert.equal(page.div.style.translate, "");
    } finally {
      clock.restore();
    }
  });

  it("corrects a late paper height during a zoom before the next animation callback", async () => {
    const pageSizes = Array.from({ length: 387 }, () => [612, 792]);
    pageSizes[24] = [612, 1800];
    const viewer = await open(720, 500, { pageSizes, pageTreeGroupSize: 24 });
    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(201);
    const page = viewer.pdfViewer.getPageView(200);
    await waitForCanvas(page);
    await twoFrames();
    const clock = useAnimationClock(viewer);
    try {
      const zoom = viewer.setScale(2, { smooth: true });
      clock.frame(75);
      const top = page.div.getBoundingClientRect().top;
      assert.ok(viewer.previewScale > 1);
      const sample = () => ({
        top: page.div.getBoundingClientRect().top,
        offset: page.div.offsetTop,
        scroll: viewer.viewport.scrollTop,
        transform: viewer.pagesElement.style.transform,
        anchor: viewer.zoomAnimation.anchor?.pageNumber,
        scale: viewer.previewScale,
        translate: page.div.style.translate,
        pending: !!viewer.pageWindow.deferred,
      });
      const before = sample();
      await viewer.ensurePageGeometry(25);
      assert.ok(
        Math.abs(page.div.getBoundingClientRect().top - top) < 1,
        JSON.stringify({ before, after: sample() }),
      );
      clock.frame(ZoomMotion.duration);
      await zoom;
      assert.equal(viewer.getCurrentPage(), 201);
    } finally {
      clock.restore();
    }
  });

  for (const complete of [false, true]) {
    it(`keeps projected sheets through a queue update until zoom-out is ${complete ? "committed" : "cancelled"}`, async () => {
      const viewer = await open(1000, 420, {
        pageSizes: Array.from({ length: 387 }, () => [612, 180]),
        pageTreeGroupSize: 24,
      });
      setMotion(viewer);
      viewer.setScale(1);
      await viewer.goToPage(193);
      const { pdfViewer, viewport, pagesElement, frames } = viewer;
      await waitForCanvas(pdfViewer.getPageView(192));
      await twoFrames();
      const original = frames.frames.size;
      const bounds = viewport.getBoundingClientRect();
      const mounted = () => [...pagesElement.querySelectorAll(".page")];
      const visible = () =>
        mounted().filter((sheet) => {
          const rect = sheet.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom;
        });
      const clock = useAnimationClock(viewer);
      try {
        const finished = viewer.setScale(0.1, { smooth: true });
        clock.frame(ZoomMotion.duration - 2);
        const projected = visible();
        assert.ok(projected.length >= 12, "The preview extends beyond the native page window");
        const edges = [projected[0], projected.at(-1)].map((sheet) => ({
          sheet,
          frame: frames.frames.get(sheet),
        }));
        const checkEdges = () => {
          for (const { sheet, frame } of edges) {
            assert.ok(sheet.isConnected, "Keep the projected paper mounted");
            assert.ok(frame?.isConnected && frames.frames.get(sheet) === frame, "Keep its outline");
          }
        };
        checkEdges();
        // A late scroll update and a completed draw both query the native
        // viewport while the transformed column shows many more sheets.
        pdfViewer.update();
        pdfViewer.renderingQueue.renderHighestPriority();
        checkEdges();
        await twoFrames();
        checkEdges();
        if (complete) clock.frame(ZoomMotion.duration);
        else viewer.setScale(1);
        await finished;
        assert.equal(viewer.previewScale, null);
        assert.equal(pdfViewer.currentScale, complete ? 0.1 : 1);
        assert.equal(frames.frames.size, visible().length + 4);
        if (!complete) assert.equal(frames.frames.size, original);
        assert.ok(mounted().length <= frames.frames.size + pdfViewer.getCachedPageViews().size + 4);
        assert.ok(
          mounted().every((sheet) => !sheet.style.translate),
          "Clear preview offsets",
        );
      } finally {
        clock.restore();
      }
    });
  }

  it("restores the original range of frames when a preview is reset to its base scale", async () => {
    const viewer = await open(650, 500, { pages: 100 });
    setMotion(viewer);
    viewer.setScale(1);
    await viewer.goToPage(50);
    await waitForCanvas(viewer.pdfViewer.getPageView(49));
    await twoFrames();
    const anchors = () =>
      Array.from(viewer.pageFrames.children, (frame) => frame.style.positionAnchor);
    const original = anchors();
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.setScale(0.1, { smooth: true });
      clock.frame(120);
      assert.ok(anchors().length > original.length);
      viewer.setScale(1);
      await finished;
      assert.deepEqual(anchors(), original);
      assert.equal(viewer.previewScale, null);
    } finally {
      clock.restore();
    }
  });

  async function openMixedWidths() {
    const viewer = await open(650, 240, {
      pageSizes: [
        [360, 792],
        [2400, 400],
      ],
    });
    await viewer.goToPage(2);
    await waitForWidePage(viewer);
    return viewer;
  }

  function waitForWidePage(viewer) {
    return conditionPromise(
      () => Boolean(viewer.pdfViewer.getPageView(1)?.pdfPage),
      "PDF.js has loaded the wide sheet's real dimensions",
    );
  }

  function centerX({ left, width }) {
    return left + width / 2;
  }

  function viewportCenterX(viewport) {
    return viewport.getBoundingClientRect().left + viewport.clientWidth / 2;
  }

  it("keeps the opening page centered when PDF.js discovers a wider sheet", async () => {
    const viewer = await open(650, 240, {
      pageSizes: [
        [360, 120],
        [2400, 400],
      ],
    });
    await waitForWidePage(viewer);
    const narrow = viewer.pdfViewer.getPageView(0).div;
    await conditionPromise(
      () =>
        Math.abs(centerX(narrow.getBoundingClientRect()) - viewportCenterX(viewer.viewport)) < 1,
      "the narrow opening page is still on screen",
    );
    assert.equal(viewer.getCurrentPage(), 1);
  });

  it("keeps mixed-width pages aligned while zooming past the pane width and panning", async () => {
    const viewer = await openMixedWidths();
    setMotion(viewer);
    const { viewport } = viewer;
    const narrow = viewer.pdfViewer.getPageView(0).div;
    const wide = viewer.pdfViewer.getPageView(1).div;
    const expectAligned = () => {
      assertClose(
        centerX(narrow.getBoundingClientRect()),
        centerX(wide.getBoundingClientRect()),
        0,
      );
    };

    const start = 0.17;
    viewer.setScale(start);
    await viewer.goToPage(2);
    assert.equal(viewport.scrollWidth, viewport.clientWidth);
    expectAligned();
    const x = viewportCenterX(viewport) - 125;
    const y = wide.getBoundingClientRect().top + 35;
    const before = pdfPoint(viewer, x, y, 1);
    const expectAnchored = () => {
      const [pdfX, pdfY] = pdfPoint(viewer, x, y, 1);
      assert.ok(Math.abs(pdfX - before[0]) < 2);
      assert.ok(Math.abs(pdfY - before[1]) < 2);
    };

    const clock = useAnimationClock(viewer);
    try {
      let finished;
      for (let i = 0; i < 4; i++) {
        finished = viewer.handleWheel(
          new WheelEvent("wheel", {
            ctrlKey: true,
            deltaY: -100,
            clientX: x,
            clientY: y,
            cancelable: true,
          }),
        );
      }
      clock.frame(10);
      expectAligned();
      clock.frame(ZoomMotion.duration * 0.75);
      assert.ok(viewport.scrollWidth > viewport.clientWidth);
      expectAligned();
      expectAnchored();
      clock.frame(ZoomMotion.duration);
      await finished;
    } finally {
      clock.restore();
    }
    expectAligned();
    expectAnchored();

    const left = viewport.scrollLeft;
    await viewer.executeCommand("scroll-right");
    assert.ok(viewport.scrollLeft > left);
    expectAligned();
    const pannedLeft = viewport.scrollLeft;
    const top = viewport.scrollTop;
    await viewer.executeCommand("scroll-up");
    assert.ok(viewport.scrollTop < top);
    assert.equal(viewport.scrollLeft, pannedLeft);
    expectAligned();
  });

  for (const [action, reveal] of [
    ["navigating explicitly", (viewer) => viewer.goToPage(1)],
    ["scrolling vertically", (viewer) => (viewer.viewport.scrollTop = 0)],
  ]) {
    it(`reveals a narrow page outside the horizontal viewport when ${action}`, async () => {
      const viewer = await openMixedWidths();
      const { viewport } = viewer;
      const narrow = viewer.pdfViewer.getPageView(0).div;
      viewer.setScale(1);
      await viewer.goToPage(2);
      viewport.scrollLeft = 0;
      await twoFrames();
      assert.ok(
        narrow.getBoundingClientRect().left >
          viewport.getBoundingClientRect().left + viewport.clientWidth,
      );

      await reveal(viewer);
      await conditionPromise(
        () =>
          viewer.getCurrentPage() === 1 &&
          Math.abs(centerX(narrow.getBoundingClientRect()) - viewportCenterX(viewport)) < 1,
        "the narrow PDF page is centered after moving out of the wide sheet",
      );
    });
  }

  it("keeps the horizontal pan when jumping to an unvisited wide sheet", async () => {
    const pageSizes = Array.from({ length: 8 }, () => [360, 792]);
    pageSizes[1] = [2400, 400];
    pageSizes[7] = [2400, 400];
    const viewer = await open(650, 240, { pageSizes });
    viewer.setScale(1);
    await viewer.goToPage(2);
    await waitForWidePage(viewer);
    await twoFrames();

    const target = viewer.pdfViewer.getPageView(7);
    assert.ok(!target.pdfPage);
    viewer.viewport.scrollLeft = 137;
    await viewer.goToPage(8);
    await conditionPromise(
      () => Boolean(target.pdfPage) && viewer.getCurrentPage() === 8,
      "the wide destination page is loaded and visible",
    );
    assert.equal(viewer.viewport.scrollLeft, 137);
  });

  it("restores the mixed-width scroll origin when a different page supplies the toolbar number", async () => {
    const viewer = await openMixedWidths();
    const { viewport } = viewer;
    viewer.setScale(0.35);
    const wide = viewer.pdfViewer.getPageView(1).div;
    viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2 + 45;
    viewport.scrollTop = wide.offsetTop - 50;
    viewer.pdfViewer.update();

    const saved = viewer.captureView();
    assert.equal(saved.page, 2);
    assert.equal(saved.positionPage, 1);
    const { scrollLeft, scrollTop } = viewport;
    function expectRestored(restored) {
      assert.equal(restored.getCurrentPage(), 2);
      assert.ok(Math.abs(restored.viewport.scrollLeft - scrollLeft) < 1);
      assert.ok(Math.abs(restored.viewport.scrollTop - scrollTop) < 1);
    }

    await viewer.reload();
    expectRestored(viewer);
    const copy = await attach(viewer.copy(), 650, 240);
    expectRestored(copy);
  });

  it("preserves fractional intermediate scales during a small zoom", async () => {
    const viewer = await open();
    setMotion(viewer);
    viewer.setScale(0.5);
    // Sample distinct times: a host frame near the endpoint can round to the
    // final scale before completion, and duplicate RAF timestamps are valid.
    const page = viewer.pdfViewer.getPageView(0);
    await waitForCanvas(page);
    const width = page.div.getBoundingClientRect().width;
    const clock = useAnimationClock(viewer);
    const scales = [];
    try {
      const finished = viewer.setScale(0.55, { smooth: true });
      for (let time = 15; time < ZoomMotion.duration; time += 15) {
        clock.frame(time);
        const shown = (0.5 * page.div.getBoundingClientRect().width) / width;
        assertClose(shown, viewer.previewScale, 5);
        scales.push(shown);
      }
      clock.frame(ZoomMotion.duration);
      await finished;
      scales.push(viewer.pdfViewer.currentScale);
      assert.equal(clock.pendingFrames, 0);
    } finally {
      clock.restore();
    }
    assert.ok(scales.length > 5);
    assert.equal(new Set(scales).size, scales.length);
    assert.equal(
      scales.slice(0, -1).some((scale) => Math.abs(scale * 100 - Math.round(scale * 100)) > 1e-5),
      true,
    );
    assert.equal(scales.at(-1), 0.55);
  });

  it("finishes a fit animation through scrollbar changes without cancellation or a final scale jump", async () => {
    const viewer = await open(1000, 800);
    setMotion(viewer);
    viewer.setScale(2);
    await twoFrames();
    const interrupted = [];
    const cancel = viewer.zoomAnimation.cancel.bind(viewer.zoomAnimation);
    mock.method(viewer.zoomAnimation, "cancel", (options) => {
      if (viewer.zoomAnimation.active) interrupted.push(viewer.pdfViewer.currentScale);
      return cancel(options);
    });
    const page = viewer.pdfViewer.getPageView(0);
    await waitForCanvas(page);
    const clock = useAnimationClock(viewer);
    try {
      const fitting = viewer.setScale("page-fit", { smooth: true });
      const target = viewer.zoomAnimation.targetScale;
      clock.frame(90);
      await twoFrames();
      clock.frame(ZoomMotion.duration - 1);
      const lastWidth = page.div.getBoundingClientRect().width;
      clock.frame(ZoomMotion.duration);
      await fitting;
      assert.deepEqual(interrupted, []);
      assertClose(viewer.pdfViewer.currentScale, target, 8);
      assert.ok(Math.abs(page.div.getBoundingClientRect().width - lastWidth) < 2);
    } finally {
      clock.restore();
    }
    await waitForPreset(viewer, "page-fit");
  });

  it("keeps queued automatic fitting from interrupting a newer animation", async () => {
    const viewer = await open(650, 500);
    setMotion(viewer);
    viewer.setScale(1.5);
    viewer.adaptiveZoom.setMode("auto-width", viewer.getCurrentPage());
    viewer.adaptiveZoom.schedule();
    const pending = viewer.setAutoWidth({ smooth: true });
    await Promise.resolve();
    assert.equal(viewer.zoomAnimation.active, true);
    await pending;
    await waitForWidth(viewer);
  });

  it("finishes fitting when ordinary wheel input interrupts it at a scroll boundary", async () => {
    const viewer = await open(650, 500);
    setMotion(viewer);
    viewer.setScale(2);
    const clock = useAnimationClock(viewer);
    try {
      const fitting = viewer.executeCommand("fit-to-view");
      clock.frame(30);
      assert.equal(viewer.zoomAnimation.active, true);
      viewer.handleWheel(new WheelEvent("wheel", { deltaY: -50 }));
      await fitting;
      await waitForPreset(viewer, "page-fit");
      assert.equal(viewer.zoomAnimation.active, false);
    } finally {
      clock.restore();
    }
  });

  it("keeps an explicit zoom link on an existing PDF after the pane resizes", async () => {
    const viewer = await open(650, 500, { pages: 3 });
    assert.equal(viewer.getViewState().zoomMode, "auto-width");
    await viewer.applyHash("#page=2&zoom=35");
    viewer.element.style.width = "280px";
    await twoFrames();
    assert.equal(viewer.getViewState().zoomMode, null);
    assertClose(viewer.getViewState().scale, 0.35, 8);
  });

  it("honors reduced motion and leaves ordinary scrolling alone", async () => {
    const viewer = await open();
    setMotion(viewer, true);
    viewer.setScale(1);
    await viewer.executeCommand("zoom-in");
    assertClose(viewer.pdfViewer.currentScale, 1.1, 8);
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(viewer.zoomAnimation.frame, null);
    const ordinary = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
    viewer.handleWheel(ordinary);
    assert.equal(ordinary.defaultPrevented, false);
    const loading = new WheelEvent("wheel", { ctrlKey: true, deltaY: 40, cancelable: true });
    viewer.handleWheel.call({ pdfDocument: null }, loading);
    assert.equal(loading.defaultPrevented, false);
  });

  it("cancels animation on manual scale, page changes, reload and destruction", async () => {
    const viewer = await open(650, 500, { pages: 3 });
    setMotion(viewer);
    viewer.setScale(1);
    const manual = viewer.setScale(3, { smooth: true });
    viewer.setScale(0.75);
    await manual;
    await twoFrames();
    assert.equal(viewer.pdfViewer.currentScale, 0.75);
    const navigating = viewer.executeCommand("zoom-in");
    viewer.goToPage(2);
    await navigating;
    assert.equal(viewer.zoomAnimation.active, false);
    const reloading = viewer.setScale(2, { smooth: true });
    const reload = viewer.reload();
    await Promise.all([reloading, reload]);
    assert.equal(viewer.zoomAnimation.active, false);
    const scale = viewer.pdfViewer.currentScale;
    await twoFrames();
    assert.equal(viewer.pdfViewer.currentScale, scale);
    const retiring = viewer.setScale(3, { smooth: true });
    await viewer.destroy();
    await retiring;
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(viewer.zoomAnimation.frame, null);
  });
});
