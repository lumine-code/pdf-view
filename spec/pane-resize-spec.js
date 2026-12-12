const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("PDF pane resizing", () => {
  let directory, root, previousStyle, pane, viewer, page;

  beforeEach(async () => {
    jasmine.useRealClock();
    const main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-resize-"));
    const file = path.join(directory, "mixed.pdf");
    // The column is much wider than the sheet at the reading position.
    const pageSizes = Array.from({ length: 24 }, () => [960, 792]);
    pageSizes[11] = [432, 1080];
    fs.writeFileSync(file, createPdf({ pageSizes }));
    root = lumine.workspace.getElement();
    previousStyle = root.style.cssText;
    root.style.cssText = "position:fixed;left:0;top:0;width:1000px;height:400px";
    jasmine.attachToDOM(root);
    pane = lumine.workspace.getActivePane();
    pane.splitRight({ activate: false });
    viewer = main.createViewer(file, "", { page: 12, scaleValue: "page-width" });
    await lumine.workspace.open(viewer, { pane });
    await viewer.whenReady();
    page = viewer.pdfViewer.getPageView(11);
    await rendered();
    viewer.viewport.scrollTop = page.div.offsetTop + 180;
    await settle();
  });

  afterEach(async () => {
    release();
    const observation = viewer?.fileObservation;
    await lumine.packages.deactivatePackage("pdf-view");
    await observation?.closed;
    root.style.cssText = previousStyle;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function rendered() {
    return window.waitForFrames(() => page.renderingState === 3 && page.canvas, {
      description: "the selected PDF page to finish drawing",
    });
  }

  function settle() {
    // The divider writes the pane sizes on the first frame. ResizeObserver
    // sees the new viewport before the second frame.
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function start() {
    const handle = pane.getElement().nextElementSibling;
    handle.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
  }

  function move(width) {
    const clientX = pane.getElement().getBoundingClientRect().left + width;
    document.dispatchEvent(new MouseEvent("mousemove", { clientX, button: 0, buttons: 1 }));
  }

  function release() {
    document.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
  }

  function readingPoint() {
    const rect = page.div.getBoundingClientRect();
    const top = viewer.viewport.getBoundingClientRect().top;
    return page.viewport.convertToPdfPoint(
      0,
      ((top - rect.top) * page.viewport.height) / rect.height,
    )[1];
  }

  function expectFit() {
    const sheet = page.div.getBoundingClientRect();
    const port = viewer.viewport.getBoundingClientRect();
    expect(Math.abs(sheet.width - port.width)).toBeLessThan(2);
    expect(Math.abs(sheet.left - port.left)).toBeLessThan(2);
    const frame = [...viewer.pageFrames.children].find(
      (element) => element.style.positionAnchor === page.div.style.anchorName,
    );
    const outline = frame.getBoundingClientRect();
    for (const edge of ["left", "right", "top", "bottom"])
      expect(Math.abs(outline[edge] - sheet[edge]))
        .withContext(edge)
        .toBeLessThan(1);
  }

  it("previews both directions and commits the last pending width once on release", async () => {
    const { pdfViewer, viewport } = viewer;
    const { canvas } = page;
    const scale = pdfViewer.currentScale;
    const point = readingPoint();
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const draw = spyOn(page, "draw").and.callThrough();
    start();
    for (const width of [360, 660, 440]) {
      move(width);
      await settle();
      expect(viewport.clientWidth).toBe(width);
      expectFit();
      expect(Math.abs(readingPoint() - point)).toBeLessThan(2);
      expect(pdfViewer.currentScale).toBe(scale);
      expect(page.canvas).toBe(canvas);
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
    move(580);
    release();
    await settle();
    await rendered();
    expect(viewport.clientWidth).toBe(580);
    expect(pdfViewer.currentScale).toBeCloseTo(580 / (432 * (96 / 72)), 6);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(viewer.getCurrentPage()).toBe(12);
    expect(Math.abs(readingPoint() - point)).toBeLessThan(2);
    expectFit();
  });

  it("keeps a fixed zoom and its canvas throughout a drag", async () => {
    viewer.setScale(1);
    await rendered();
    const { canvas } = page;
    const refresh = spyOn(viewer.pdfViewer, "refresh").and.callThrough();
    start();
    for (const width of [400, 640]) {
      move(width);
      await settle();
      expect(viewer.viewport.clientWidth).toBe(width);
      expect(page.div.getBoundingClientRect().width).toBe(576);
      expect(page.canvas).toBe(canvas);
    }
    release();
    await settle();
    expect(viewer.pdfViewer.currentScale).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("preserves horizontal pan through a series of odd-pixel width changes", async () => {
    viewer.setScale(1);
    await rendered();
    const { viewport } = viewer;
    viewport.scrollLeft = 280;
    await settle();
    const point = () => viewport.scrollLeft + viewport.clientWidth / 2;
    const initial = point();
    const width = viewport.clientWidth;
    start();
    for (let i = 1; i <= 8; i++) {
      move(width - i * 7);
      await settle();
      expect(Math.abs(point() - initial)).toBeLessThan(1.1);
    }
    release();
  });

  it("keeps the horizontal scrollbar hidden while the full column fits", async () => {
    await viewer.goToPage(1);
    page = viewer.pdfViewer.getPageView(0);
    await rendered();
    await settle();
    start();
    for (const width of [350, 630]) {
      move(width);
      await settle();
      await settle();
      expectFit();
      expect(lumine.scrollbars.getGeometry(viewer.viewport).canScrollHorizontally).toBeFalse();
    }
    release();
    await settle();
    expect(getComputedStyle(viewer.viewport).overflowX).toBe("auto");
  });

  it("reveals the entire selected sheet as soon as it fits in the preview", async () => {
    start();
    move(140);
    await settle();
    const bounds = viewer.viewport.getBoundingClientRect();
    const preview = page.div.getBoundingClientRect();
    expect(preview.top).toBeCloseTo(bounds.top, 0);
    expect(preview.bottom).toBeLessThan(bounds.bottom);
    release();
    await settle();
    await rendered();
    expect(page.div.getBoundingClientRect().top).toBeCloseTo(preview.top, 0);
  });

  it("uncovers the side outlines when automatic zoom reaches actual size", async () => {
    await viewer.setScale("auto");
    await rendered();
    const frame = [...viewer.pageFrames.children].find(
      (element) => element.style.positionAnchor === page.div.style.anchorName,
    );
    const clip = () => frame.style.getPropertyValue("--pdf-view-frame-clip").split(" ");
    start();
    move(400);
    await settle();
    expect(clip()[1]).toBe("1px");
    move(710);
    await settle();
    expect(page.div.getBoundingClientRect().width).toBeCloseTo(576, 0);
    expect(clip()[1]).toBe("-1px");
    expect(clip()[3]).toBe("-1px");
    release();
    await settle();
    expect(viewer.pdfViewer.currentScale).toBe(1);
  });

  for (const mode of ["page-height", "page-fit"]) {
    it(`keeps the selected sheet in ${mode} when a taller pane spans the next unscaled page`, async () => {
      await viewer.setScale(mode);
      await viewer.goToPage(12);
      await rendered();
      await viewer.setScale(mode);
      await settle();
      const session = lumine.workspace.beginLayoutResize();
      const expectSelectedSheet = () => {
        expect(viewer.getCurrentPage()).toBe(12);
        const sheet = page.div.getBoundingClientRect();
        const port = viewer.viewport.getBoundingClientRect();
        expect(Math.abs(sheet.top - port.top)).toBeLessThan(3);
        expect(Math.abs(sheet.bottom - port.bottom)).toBeLessThan(3);
      };
      try {
        root.style.height = "880px";
        await settle();
        expectSelectedSheet();
      } finally {
        session.dispose();
      }
      await settle();
      await rendered();
      expectSelectedSheet();
    });
  }

  it("drops the preview without a redraw when overlapping resizes restore the original size", async () => {
    const { pdfViewer, pagesElement, viewport } = viewer;
    const width = viewport.clientWidth;
    const scale = pdfViewer.currentScale;
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const session = lumine.workspace.beginLayoutResize();
    try {
      start();
      move(370);
      await settle();
      release();
      await settle();
      expectFit();
      expect(pdfViewer.currentScale).toBe(scale);
      start();
      move(width);
      release();
    } finally {
      session.dispose();
    }
    await settle();
    expect(viewport.clientWidth).toBe(width);
    expectFit();
    expect(getComputedStyle(pagesElement).transform).toBe("none");
    expect(viewer.getViewState().displayScale).toBe(scale);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("honors a new explicit zoom chosen while the divider is held", async () => {
    start();
    move(380);
    await settle();
    expectFit();
    viewer.setScale(0.75);
    expect(page.div.getBoundingClientRect().width).toBe(432);
    release();
    await settle();
    expect(viewer.pdfViewer.currentScale).toBe(0.75);
    expect(page.div.getBoundingClientRect().width).toBe(432);
  });

  it("releases a pending fit when the document closes mid-drag", async () => {
    start();
    move(360);
    await settle();
    expectFit();
    await pane.destroyItem(viewer);
    await viewer.destroy();
    const layout = spyOn(viewer, "layoutChanged").and.callThrough();
    release();
    await settle();
    expect(layout).not.toHaveBeenCalled();
    expect(viewer.pagesElement.style.transform).toBe("");
  });
});
