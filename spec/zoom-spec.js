const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("PDF adaptive width zoom", () => {
  let main, viewers, directory;

  beforeEach(async () => {
    jasmine.useRealClock();
    lumine.config.set("pdf-view.autoRefresh", false);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-zoom-"));
    viewers = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    expect(viewer.getViewState().zoomMode).toBe("auto-width");
    expect(viewer.getViewState().scale).toBeLessThan(1);
    expect(viewer.pdfViewer.getPageView(0).width).toBeCloseTo(viewer.viewport.clientWidth, 0);
    // Width fitting deliberately leaves a tall page taller than this viewport.
    expect(viewer.pdfViewer.getPageView(0).height).toBeGreaterThan(viewer.viewport.clientHeight);
    viewer.element.style.width = "1400px";
    await waitForWidth(viewer);
    expect(viewer.getViewState().scale).toBe(1);
    viewer.setScale("page-width");
    expect(viewer.getViewState().scale).toBeGreaterThan(1);
    expect(viewer.getViewState().zoomMode).toBeNull();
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
    expect(lumine.workspace.getActivePaneItem()).toBe(second);
    expect(state("automatic-zoom")).toEqual({ type: "radio", checked: true });
    expect(state("fit-to-view")).toEqual({ type: "radio", checked: false });
    expect(state("fit-to-view", second.viewport)).toEqual({ type: "radio", checked: true });
    expect(state("automatic-zoom", second.viewport)).toEqual({ type: "radio", checked: false });

    const invalidate = spyOn(lumine.commands, "invalidateAvailability").and.callThrough();
    first.setScale(1);
    expect(invalidate).toHaveBeenCalledWith({ target: first.element });
    expect(state("automatic-zoom").checked).toBe(false);
    expect(state("zoom-100")).toEqual({ type: "radio", checked: true });
    first.setScale(0.5);
    expect(state("zoom-100").checked).toBe(false);
    expect(state("set-zoom", first.viewport, { scale: 0.5 })).toEqual({
      type: "radio",
      checked: true,
    });
    expect(state("set-zoom", first.viewport, { scale: 1 }).checked).toBe(false);
    invalidate.calls.reset();
    first.executeCommand("hand-tool");
    expect(invalidate).toHaveBeenCalledWith({ target: first.element });
    expect(state("hand-tool")).toEqual({ type: "radio", checked: true });
    expect(state("select-tool").checked).toBe(false);
    expect(state("select-tool", second.viewport).checked).toBe(true);
    for (const command of [
      "zoom-in",
      "zoom-out",
      "zoom-next-level",
      "zoom-previous-level",
      "next-page",
      "previous-page",
    ]) {
      expect(state(command)).toBeNull();
    }
  });

  it("preserves restored and explicitly requested zoom instead of replacing it with the default", async () => {
    const viewer = await open(420, 300);
    const restored = await attach(
      main.createViewer(viewer.getPath(), "", { scaleValue: "0.75" }),
      420,
      300,
    );
    expect(restored.pdfViewer.currentScale).toBe(0.75);
    expect(restored.zoomMode).toBeNull();
    const explicit = await attach(
      main.createViewer(viewer.getPath(), "#page=1&zoom=150"),
      420,
      300,
    );
    expect(explicit.pdfViewer.currentScale).toBe(1.5);
    expect(explicit.zoomMode).toBeNull();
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
    expect(viewer.getViewState().scale).toBeCloseTo(
      (scale * viewer.viewport.clientWidth) / availableWidth,
      4,
    );
    viewer.element.style.width = "350px";
    await waitForWidth(viewer);
    expect(viewer.getViewState().scale).toBeLessThan(scale);
    viewer.element.style.width = "1200px";
    await waitForWidth(viewer);
    expect(viewer.getViewState().scale).toBe(1);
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
    expect(viewer.pdfViewer.currentScale).toBe(0.75);
    const layout = spyOn(viewer, "layoutChanged").and.callThrough();
    await viewer.destroy();
    window.dispatchEvent(new window.Event("resize"));
    expect(layout).not.toHaveBeenCalled();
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
      expect(viewer.getViewState().zoomMode).toBeNull();
    }
    for (const command of ["zoom-in", "zoom-out"]) {
      await viewer.executeCommand("automatic-zoom");
      await viewer.executeCommand(command);
      expect(viewer.getViewState().zoomMode).toBeNull();
    }
    viewer.setScale(0.75);
    viewer.element.style.width = "1400px";
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(viewer.getViewState().scale).toBe(0.75);
    // Exiting at the same numeric scale still updates the toolbar's mode.
    await viewer.executeCommand("automatic-zoom");
    expect(viewer.getViewState().scale).toBe(1);
    viewer.setScale(1);
    expect(viewer.getViewState().zoomMode).toBeNull();
    viewer.element.style.width = "60px";
    await viewer.executeCommand("automatic-zoom");
    expect(viewer.getViewState().scale).toBeLessThan(0.1);
    await viewer.executeCommand("zoom-in");
    expect(viewer.getViewState().zoomMode).toBeNull();
    expect(viewer.getViewState().scale).toBe(0.1);
  });

  it("preserves adaptive mode through reload, serialization and pane copies", async () => {
    const viewer = await open(450, 500);
    await viewer.executeCommand("automatic-zoom");
    expect(viewer.captureView().zoomMode).toBe("auto-width");
    expect(viewer.serialize().state.zoomMode).toBe("auto-width");
    await viewer.reload();
    expect(viewer.getViewState().zoomMode).toBe("auto-width");
    await waitForWidth(viewer);
    const copy = await attach(viewer.copy(), 1200, 300);
    expect(copy.getViewState().zoomMode).toBe("auto-width");
    expect(copy.getViewState().scale).toBe(1);
    copy.element.style.width = "420px";
    await waitForWidth(copy);
    expect(copy.getViewState().scale).toBeLessThan(1);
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
      expect(viewer.captureView().scaleValue).toBe(preset);
    }
    viewer.setScale("page-actual");
    viewer.element.style.width = "1400px";
    viewer.element.style.height = "900px";
    viewer.layoutChanged();
    await twoFrames();
    expect(viewer.getViewState().scale).toBe(1);
  });

  function holdUnvisitedGeometry(viewer, pageNumber) {
    viewer.setScale(1);
    expect(viewer.pdfViewer.getPageView(pageNumber - 1).pdfPage).toBeFalsy();
    let resolvePage;
    const geometry = spyOn(viewer, "ensurePageGeometry").and.returnValue(
      new Promise((resolve) => (resolvePage = resolve)),
    );
    // Select the lazy placeholder without the normal navigation prefetch.
    viewer.pdfViewer.currentPageNumber = pageNumber;
    return { geometry, release: resolvePage };
  }

  it("retains a requested fit mode when resize interrupts pending geometry or a zoom animation", async () => {
    const viewer = await open(1000, 800, { pages: 8 });
    const { geometry, release } = holdUnvisitedGeometry(viewer, 8);
    const pending = viewer.setScale("page-fit", { smooth: true });
    expect(geometry).toHaveBeenCalledWith(8);
    expect(viewer.captureView().scaleValue).toBe("page-fit");
    geometry.and.callThrough();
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
    expect(viewer.zoomAnimation.active).toBe(true);
    viewer.element.style.width = "410px";
    viewer.layoutChanged();
    await animating;
    await waitForPreset(viewer, "page-width", 8);
    expect(viewer.getViewState().scaleValue).toBe("page-width");
  });

  it("preserves fit mode through a copy during selection and reload in the new pane size", async () => {
    const viewer = await open(1000, 800);
    setMotion(viewer, true);
    const pending = viewer.setScale("page-fit", { smooth: true });
    expect(viewer.serialize().state.scaleValue).toBe("page-fit");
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
    expect(viewer.getViewState().scale).toBeLessThan(firstScale);
    expect(viewer.getViewState().zoomMode).toBe("auto-width");
    viewer.executeCommand("rotate-clockwise");
    await waitForWidth(viewer, 2);
    expect(viewer.getCurrentPage()).toBe(2);
    expect(viewer.getViewState().scale).toBeGreaterThan(firstScale);
    expect(viewer.getViewState().zoomMode).toBe("auto-width");
    viewer.goToPage(1);
    await waitForWidth(viewer);
    expect(viewer.pdfViewer.pagesRotation).toBe(90);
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
      expect(wide.pdfPage).toBeFalsy();

      await viewer.goToPage(7);
      await waitForPreset(viewer, preset, 7);
      expect(
        Math.abs(centerX(wide.div.getBoundingClientRect()) - viewportCenterX(viewer.viewport)),
      ).toBeLessThan(1);
      expect(viewer.pdfViewer.getPageView(4).pdfPage).toBeFalsy();

      viewer.executeCommand("rotate-clockwise");
      await waitForPreset(viewer, preset, 7);
      viewer.element.style.width = "480px";
      viewer.element.style.height = "510px";
      await waitForPreset(viewer, preset, 7);

      const second = viewer.pdfViewer.getPageView(1).div;
      viewer.viewport.scrollTop =
        second.offsetTop + second.offsetHeight / 2 - viewer.viewport.clientHeight / 2;
      await waitForPreset(viewer, preset, 2);
      expect(viewer.pageLayout.pageAtFocusLine()).toBe(2);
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
      expect(Math.abs(readingY() - before)).toBeLessThan(2);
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
    expect(Math.abs(sheet.width - width)).toBeLessThan(2);
    expect(Math.abs(centerX(sheet) - viewportCenterX(viewer.viewport))).toBeLessThan(1);
  }

  it("fits each reading page during a burst and commits only the sheet where it stops", async () => {
    const viewer = await mixedSheets();
    const { viewport, pdfViewer } = viewer;
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const initial = pdfViewer.currentScale;
    for (let number = 2; number <= 6; number++) {
      const page = pdfViewer.getPageView(number - 1);
      viewport.scrollTop = page.div.offsetTop + 190;
      viewport.dispatchEvent(new Event("scroll"));
      // Geometry hints can arrive while newly visible pages are still loading.
      viewer.adaptiveZoom.schedule();
      await window.flushMicrotasks();
      expect(viewer.getCurrentPage()).toBe(number);
      expect(pdfViewer.currentScale).toBe(initial);
      expect(refresh).not.toHaveBeenCalled();
      expectVisibleWidth(viewer, number);
      if (number % 2 === 0) {
        expect(viewer.previewScale).toBeCloseTo(620 / 1280, 6);
      } else {
        expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
      }
      const line = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      const shown = pdfPoint(viewer, viewportCenterX(viewport), line, number - 1)[1];
      const y = viewport.scrollTop + viewport.clientHeight / 2 - page.div.offsetTop;
      const source = page.viewport.convertToPdfPoint(
        0,
        (y * page.viewport.height) / page.div.offsetHeight,
      )[1];
      expect(Math.abs(shown - source)).toBeLessThan(2);
    }
    const y = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
    const readingY = () => pdfPoint(viewer, viewportCenterX(viewport), y, 5)[1];
    const point = readingY();
    // At a scroll limit the last wheel event can arrive without another scroll.
    viewer.handleWheel(new WheelEvent("wheel", { deltaY: 10 }));
    await waitForWidth(viewer, 6);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
    expect(Math.abs(readingY() - point)).toBeLessThan(2);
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
      const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
      viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop + 90;
      viewport.dispatchEvent(new Event("scroll"));
      await window.flushMicrotasks();
      expectVisibleWidth(viewer, 2, width);
      expect(viewer.previewScale).toBeCloseTo(width / 480, 6);
      expect(pdfViewer.currentScale).toBe(initial);
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      await window.flushMicrotasks();
      expectVisibleWidth(viewer, 1);
      expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
      await window.timeoutPromise(150);
      expect(refresh).not.toHaveBeenCalled();
      expect(viewer.getCurrentPage()).toBe(1);
    });
  }

  it("defers fitting a wider sheet across a pause between precise step pixels", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    lumine.config.set("editor.smoothScrolling", true);
    lumine.config.set("editor.commandScrollDistance", 1 / 64);
    const { viewport, pdfViewer, pageScroller } = viewer;
    viewer.focus();
    const initial = pdfViewer.currentScale;
    viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop - viewer.pageLayout.focusLine() - 2;
    await twoFrames();
    // Advance only the keyboard gesture. The native fit timer keeps running.
    let draw;
    spyOn(pageScroller.frame, "schedule").and.callFake((owner, callback) => {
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
      expect(viewer.getCurrentPage()).toBe(2);
      expectVisibleWidth(viewer, 2);
      const top = viewport.scrollTop;
      await window.timeoutPromise(150);
      expect(pdfViewer.currentScale).toBe(initial);
      expect(pageScroller.active).toBeTrue();
      for (let ms = 525; ms <= 750; ms += 25) draw(start + ms);
      expect(viewport.scrollTop).toBeGreaterThan(top);
    } finally {
      key("keyup");
    }
    expect(pageScroller.active).toBeFalse();
    await waitForWidth(viewer, 2);
  });

  it("applies the live fit on the Alt-wheel frame before the native scroll event", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    const { viewport, pdfViewer, scrollAnimation } = viewer;
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const clock = useAnimationClock(viewer, scrollAnimation);
    try {
      const target = pdfViewer.getPageView(1).div.offsetTop + 190;
      const event = new WheelEvent("wheel", {
        altKey: true,
        cancelable: true,
        deltaY:
          (target - viewport.scrollTop) / lumine.config.get("editor.altWheelScrollMultiplier"),
      });
      const finished = viewer.handleWheel(event);
      expect(event.defaultPrevented).toBeTrue();
      clock.frame(60);
      expect(scrollAnimation.active).toBeTrue();
      expectVisibleWidth(viewer, 2);
      expect(refresh).not.toHaveBeenCalled();
      clock.frame(120);
      await finished;
      expect(viewport.scrollTop).toBe(target);
      expectVisibleWidth(viewer, 2);
      expect(refresh).not.toHaveBeenCalled();
      await waitForWidth(viewer, 2);
      expect(refresh).toHaveBeenCalledTimes(1);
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
    expect(sheet.pdfPage).toBeFalsy();
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const clock = useAnimationClock(viewer, scrollAnimation);
    try {
      // Hold the gesture on the placeholder while PDF.js fetches its geometry.
      const target = sheet.div.offsetTop + 190;
      const finished = viewer.scrollBy({ top: target - viewport.scrollTop });
      clock.frame(110);
      await waitForCanvas(sheet);
      expect(scrollAnimation.active).toBeTrue();
      expectVisibleWidth(viewer, 8);
      expect(refresh).not.toHaveBeenCalled();
      clock.frame(120);
      await finished;
      await waitForWidth(viewer, 8);
      expect(refresh).toHaveBeenCalledTimes(1);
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
      const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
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
        expect(sheet.top).toBeLessThan(line);
        expect(sheet.bottom).toBeGreaterThan(line);
      }
      const point = readingY();
      // Simulate the native scroll range shrinking while the preview is live.
      const top = viewport.scrollTop;
      viewport.style.removeProperty("padding-bottom");
      expect(viewport.scrollTop).toBeLessThan(top);
      viewport.dispatchEvent(new Event("scroll"));
      expect(Math.abs(readingY() - point)).toBeLessThan(2);
      expect(refresh).not.toHaveBeenCalled();
      await waitForWidth(viewer, 2);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(Math.abs(readingY() - point)).toBeLessThan(2);
    });
  }

  it("lets a scrolling gesture reach its target before fitting a wider sheet", async () => {
    const viewer = await mixedSheets();
    setMotion(viewer);
    const { viewport, pdfViewer } = viewer;
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const target = pdfViewer.getPageView(5).div.offsetTop + 70;
    await viewer.scrollBy({ top: target - viewport.scrollTop });
    expect(viewport.scrollTop).toBe(target);
    expect(refresh).not.toHaveBeenCalled();
    await waitForWidth(viewer, 6);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not revive a pending scroll fit after a manual zoom or navigation", async () => {
    const viewer = await mixedSheets();
    const { viewport, pdfViewer } = viewer;
    viewport.scrollTop = pdfViewer.getPageView(1).div.offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    expect(viewer.getCurrentPage()).toBe(2);
    expectVisibleWidth(viewer, 2);
    await viewer.goToPage(4);
    expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
    expect(pdfViewer.currentScale).toBeCloseTo(620 / 1280, 6);
    viewport.scrollTop = pdfViewer.getPageView(4).div.offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    expectVisibleWidth(viewer, 5);
    viewer.setScale(1.25);
    expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    await window.timeoutPromise(150);
    expect(refresh).not.toHaveBeenCalled();
    expect(pdfViewer.currentScale).toBe(1.25);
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
    const target = viewer.previewScale * Math.exp(0.2);
    await viewer.handleWheel(
      new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -100,
        cancelable: true,
        clientX: x,
        clientY: y,
      }),
    );
    expect(viewer.zoomMode).toBeNull();
    expect(pdfViewer.currentScale).toBeCloseTo(target, 6);
    const after = pdfPoint(viewer, x, y, 1);
    for (const axis of [0, 1]) expect(Math.abs(after[axis] - before[axis])).toBeLessThan(2);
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
      expect(viewer.getCurrentPage()).toBe(pageNumber);
      expect(viewer.getViewState().scale).toBe(scale);
      expect(readingLine()).toBeGreaterThan(shortPage.getBoundingClientRect().bottom);
      expect(readingLine()).toBeLessThan(lastPage.getBoundingClientRect().top);
    };

    const scrollIntoPage = async (pageNumber, y) => {
      const { scale } = viewer.getViewState();
      moveReadingLineTo(y);
      const pdfY = () =>
        pdfPoint(viewer, viewportCenterX(viewport), readingLine(), pageNumber - 1)[1];
      const beforeFit = pdfY();
      await waitForPreset(viewer, "auto-width", pageNumber);
      expect(viewer.getViewState().scale).not.toBe(scale);
      expect(Math.abs(pdfY() - beforeFit)).toBeLessThan(2);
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
    expect(viewer.getCurrentPage()).toBe(2);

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
    expect(Math.abs(offsetX())).toBeLessThan(1);
    expect(Math.abs(midpointPdfY() - beforeY) * pixelsPerPoint).toBeLessThan(1.5);

    const { scrollLeft, scrollTop } = viewport;
    const zoom = spyOn(viewer.zoomAnimation, "to").and.callThrough();
    const scroll = spyOn(viewer.scrollAnimation, "by").and.callThrough();
    await viewer.executeCommand("fit-to-view");
    await twoFrames();
    expect(viewer.getViewState().scaleValue).toBe("page-fit");
    expect(viewer.pdfViewer.currentScale).toBe(scale);
    expect(viewport.scrollLeft).toBe(scrollLeft);
    expect(viewport.scrollTop).toBe(scrollTop);
    expect(zoom).not.toHaveBeenCalled();
    expect(scroll).not.toHaveBeenCalled();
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
      expect(event.defaultPrevented).toBe(true);
      await conditionPromise(() => (viewport.scrollLeft - scrollLeft) * direction > 1);
      expect(viewer.getViewState().scaleValue).toBe(String(scale));
      expect(viewer.pdfViewer.currentScale).toBe(scale);
      expect(viewport.scrollTop).toBe(scrollTop);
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
      expect(geometry).toHaveBeenCalledWith(8);
      geometry.and.callThrough();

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
        expect(viewer.getViewState()).toEqual(state);
      } finally {
        release(obsoletePage);
      }
    });
  }

  function setMotion(viewer, reduced = false) {
    const native = viewer.zoomAnimation.window.matchMedia.bind(viewer.zoomAnimation.window);
    spyOn(viewer.zoomAnimation.window, "matchMedia").and.callFake((query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: reduced } : native(query),
    );
  }

  function twoFrames() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function useAnimationClock(viewer, animation = viewer.zoomAnimation) {
    const nativeWindow = animation.window;
    expect(nativeWindow).toBe(viewer.element.ownerDocument.defaultView);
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
        expect(frames.size).toBe(1);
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
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const updates = spyOn(page, "update").and.callThrough();
    const distantUpdates = spyOn(pdfViewer.getPageView(119), "update").and.callThrough();
    const draw = spyOn(page, "draw").and.callThrough();
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.executeCommand("zoom-in");
      expect(viewer.zoomAnimation.active).toBe(true);
      let previous = 1;
      for (const time of [30, 75]) {
        clock.frame(time);
        const shown = page.div.getBoundingClientRect().width / width;
        expect(shown).toBeGreaterThan(previous);
        expect(shown).toBeLessThan(1.1);
        expect(viewer.getViewState().scale).toBe(1);
        expect(page.canvas).toBe(canvas);
        previous = shown;
      }
      expect(refresh).not.toHaveBeenCalled();
      expect(updates).not.toHaveBeenCalled();
      expect(distantUpdates).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
      clock.frame(150);
      await finished;
      await waitForCanvas(page);
      expect(clock.pendingFrames).toBe(0);
    } finally {
      clock.restore();
    }
    expect(pdfViewer.currentScale).toBeCloseTo(1.1, 8);
    expect(viewer.zoomAnimation.active).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(distantUpdates).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(viewer.getCurrentPage()).toBe(60);
    await viewer.setScale("page-width", { smooth: true });
    expect(viewer.getViewState().scaleValue).toBe("page-width");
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
      expect(event.defaultPrevented).toBe(true);
    }
    expect(viewer.zoomAnimation.targetScale).toBeCloseTo(2 * Math.exp(0.16), 8);
    await twoFrames();
    const middle = pdfPoint(viewer, x, y);
    expect(Math.abs(middle[0] - before[0])).toBeLessThan(0.8);
    expect(Math.abs(middle[1] - before[1])).toBeLessThan(0.8);
    await finished;
    const after = pdfPoint(viewer, x, y);
    expect(viewer.pdfViewer.currentScale).toBeCloseTo(2 * Math.exp(0.16), 8);
    expect(Math.abs(after[0] - before[0])).toBeLessThan(0.8);
    expect(Math.abs(after[1] - before[1])).toBeLessThan(0.8);
    expect(viewer.viewport.scrollLeft).toBeGreaterThan(startLeft);
    expect(viewer.viewport.scrollTop).toBeGreaterThan(startTop);
    expect(renderedPages.size).toBeLessThan(5);
    expect(viewer.pagesElement.querySelectorAll("canvas").length).toBeLessThan(6);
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
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.zoomBy(1.25, [rect.left + 130, rect.top + 120]);
      clock.frame(45);
      const firstWidth = page.div.getBoundingClientRect().width;
      const before = pdfPoint(viewer, x, y, 59);
      const expectAnchored = () => {
        const after = pdfPoint(viewer, x, y, 59);
        for (const axis of [0, 1]) expect(Math.abs(after[axis] - before[axis])).toBeLessThan(0.8);
      };

      expect(viewer.zoomBy(1.1, [x, y])).toBe(finished);
      expect(viewer.zoomAnimation.targetScale).toBeCloseTo(1.375, 8);
      expect(page.div.getBoundingClientRect().width).toBe(firstWidth);
      clock.frame(55);
      expect(page.div.getBoundingClientRect().width).toBeGreaterThan(firstWidth);
      expectAnchored();
      expect(refresh).not.toHaveBeenCalled();
      clock.frame(195);
      await finished;
      expectAnchored();
      expect(pdfViewer.currentScale).toBeCloseTo(1.375, 8);
      expect(refresh).toHaveBeenCalledTimes(1);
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
      expect(shown).toBeGreaterThan(1);
      expect(shown).toBeLessThan(1.5);
      const wheel = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
      viewer.handleWheel(wheel);
      expect(wheel.defaultPrevented).toBe(false);
      expect(clock.pendingFrames).toBe(0);
      await finished;
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(shown, 5);
      expect(getComputedStyle(viewer.pagesElement).transform).toBe("none");
      const after = pdfPoint(viewer, x, y);
      for (const axis of [0, 1]) expect(Math.abs(after[axis] - before[axis])).toBeLessThan(0.8);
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
      for (const time of [80, 150]) {
        clock.frame(time);
        const after = pdfPoint(viewer, ...origin());
        for (const axis of [0, 1]) expect(Math.abs(after[axis] - before[axis])).toBeLessThan(0.8);
      }
      await finished;
    } finally {
      clock.restore();
    }
  });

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
      expect(anchors().length).toBeGreaterThan(original.length);
      viewer.setScale(1);
      await finished;
      expect(anchors()).toEqual(original);
      expect(viewer.previewScale).toBeNull();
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
    expect(viewer.getCurrentPage()).toBe(1);
  });

  it("keeps mixed-width pages aligned while zooming past the pane width and panning", async () => {
    const viewer = await openMixedWidths();
    setMotion(viewer);
    const { viewport } = viewer;
    const narrow = viewer.pdfViewer.getPageView(0).div;
    const wide = viewer.pdfViewer.getPageView(1).div;
    const expectAligned = () => {
      expect(centerX(narrow.getBoundingClientRect())).toBeCloseTo(
        centerX(wide.getBoundingClientRect()),
        0,
      );
    };

    const start = 0.17;
    const end = 0.35;
    viewer.setScale(start);
    await viewer.goToPage(2);
    expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    expectAligned();
    const x = viewportCenterX(viewport) - 125;
    const y = wide.getBoundingClientRect().top + 35;
    const before = pdfPoint(viewer, x, y, 1);
    const expectAnchored = () => {
      const [pdfX, pdfY] = pdfPoint(viewer, x, y, 1);
      expect(Math.abs(pdfX - before[0])).toBeLessThan(2);
      expect(Math.abs(pdfY - before[1])).toBeLessThan(2);
    };

    const clock = useAnimationClock(viewer);
    try {
      const finished = viewer.handleWheel(
        new WheelEvent("wheel", {
          ctrlKey: true,
          deltaY: Math.log(start / end) / 0.002,
          clientX: x,
          clientY: y,
          cancelable: true,
        }),
      );
      clock.frame(10);
      expectAligned();
      clock.frame(50);
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
      expectAligned();
      expectAnchored();
      clock.frame(150);
      await finished;
    } finally {
      clock.restore();
    }
    expectAligned();
    expectAnchored();

    const left = viewport.scrollLeft;
    await viewer.executeCommand("scroll-right");
    expect(viewport.scrollLeft).toBeGreaterThan(left);
    expectAligned();
    const pannedLeft = viewport.scrollLeft;
    const top = viewport.scrollTop;
    await viewer.executeCommand("scroll-up");
    expect(viewport.scrollTop).toBeLessThan(top);
    expect(viewport.scrollLeft).toBe(pannedLeft);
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
      expect(narrow.getBoundingClientRect().left).toBeGreaterThan(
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
    expect(target.pdfPage).toBeFalsy();
    viewer.viewport.scrollLeft = 137;
    await viewer.goToPage(8);
    await conditionPromise(
      () => Boolean(target.pdfPage) && viewer.getCurrentPage() === 8,
      "the wide destination page is loaded and visible",
    );
    expect(viewer.viewport.scrollLeft).toBe(137);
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
    expect(saved.page).toBe(2);
    expect(saved.positionPage).toBe(1);
    const { scrollLeft, scrollTop } = viewport;
    function expectRestored(restored) {
      expect(restored.getCurrentPage()).toBe(2);
      expect(Math.abs(restored.viewport.scrollLeft - scrollLeft)).toBeLessThan(1);
      expect(Math.abs(restored.viewport.scrollTop - scrollTop)).toBeLessThan(1);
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
      for (let time = 15; time < 150; time += 15) {
        clock.frame(time);
        const shown = (0.5 * page.div.getBoundingClientRect().width) / width;
        expect(shown).toBeCloseTo(viewer.previewScale, 5);
        scales.push(shown);
      }
      clock.frame(150);
      await finished;
      scales.push(viewer.pdfViewer.currentScale);
      expect(clock.pendingFrames).toBe(0);
    } finally {
      clock.restore();
    }
    expect(scales.length).toBeGreaterThan(5);
    expect(new Set(scales).size).toBe(scales.length);
    expect(
      scales.slice(0, -1).some((scale) => Math.abs(scale * 100 - Math.round(scale * 100)) > 1e-5),
    ).toBe(true);
    expect(scales.at(-1)).toBe(0.55);
  });

  it("finishes a fit animation through scrollbar changes without cancellation or a final scale jump", async () => {
    const viewer = await open(1000, 800);
    setMotion(viewer);
    viewer.setScale(2);
    await twoFrames();
    const interrupted = [];
    const cancel = viewer.zoomAnimation.cancel.bind(viewer.zoomAnimation);
    spyOn(viewer.zoomAnimation, "cancel").and.callFake((options) => {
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
      clock.frame(149);
      const lastWidth = page.div.getBoundingClientRect().width;
      clock.frame(150);
      await fitting;
      expect(interrupted).toEqual([]);
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(target, 8);
      expect(Math.abs(page.div.getBoundingClientRect().width - lastWidth)).toBeLessThan(2);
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
    expect(viewer.zoomAnimation.active).toBe(true);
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
      expect(viewer.zoomAnimation.active).toBe(true);
      viewer.handleWheel(new WheelEvent("wheel", { deltaY: -50 }));
      await fitting;
      await waitForPreset(viewer, "page-fit");
      expect(viewer.zoomAnimation.active).toBe(false);
    } finally {
      clock.restore();
    }
  });

  it("keeps an explicit zoom link on an existing PDF after the pane resizes", async () => {
    const viewer = await open(650, 500, { pages: 3 });
    expect(viewer.getViewState().zoomMode).toBe("auto-width");
    await viewer.applyHash("#page=2&zoom=35");
    viewer.element.style.width = "280px";
    await twoFrames();
    expect(viewer.getViewState().zoomMode).toBeNull();
    expect(viewer.getViewState().scale).toBeCloseTo(0.35, 8);
  });

  it("honors reduced motion and leaves ordinary scrolling alone", async () => {
    const viewer = await open();
    setMotion(viewer, true);
    viewer.setScale(1);
    await viewer.executeCommand("zoom-in");
    expect(viewer.pdfViewer.currentScale).toBeCloseTo(1.1, 8);
    expect(viewer.zoomAnimation.active).toBe(false);
    expect(viewer.zoomAnimation.frame).toBeNull();
    const ordinary = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
    viewer.handleWheel(ordinary);
    expect(ordinary.defaultPrevented).toBe(false);
    const loading = new WheelEvent("wheel", { ctrlKey: true, deltaY: 40, cancelable: true });
    viewer.handleWheel.call({ pdfDocument: null }, loading);
    expect(loading.defaultPrevented).toBe(false);
  });

  it("cancels animation on manual scale, page changes, reload and destruction", async () => {
    const viewer = await open(650, 500, { pages: 3 });
    setMotion(viewer);
    viewer.setScale(1);
    const manual = viewer.setScale(3, { smooth: true });
    viewer.setScale(0.75);
    await manual;
    await twoFrames();
    expect(viewer.pdfViewer.currentScale).toBe(0.75);
    const navigating = viewer.executeCommand("zoom-in");
    viewer.goToPage(2);
    await navigating;
    expect(viewer.zoomAnimation.active).toBe(false);
    const reloading = viewer.setScale(2, { smooth: true });
    const reload = viewer.reload();
    await Promise.all([reloading, reload]);
    expect(viewer.zoomAnimation.active).toBe(false);
    const scale = viewer.pdfViewer.currentScale;
    await twoFrames();
    expect(viewer.pdfViewer.currentScale).toBe(scale);
    const retiring = viewer.setScale(3, { smooth: true });
    await viewer.destroy();
    await retiring;
    expect(viewer.zoomAnimation.active).toBe(false);
    expect(viewer.zoomAnimation.frame).toBeNull();
  });
});
