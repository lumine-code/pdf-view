const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF pane resizing", () => {
  let directory, root, previousStyle, pane, viewer, page, pointer;

  beforeEach(async () => {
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
    window.attachToDOM(root);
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
    // The divider preserves the grab offset. Start on its actual seam,
    // including the second drag after the first one changed the pane width.
    const rect = handle.getBoundingClientRect();
    pointer = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    handle.dispatchEvent(new MouseEvent("mousedown", { ...pointer, button: 0, buttons: 1 }));
  }

  function move(width) {
    pointer.clientX = pane.getElement().getBoundingClientRect().left + width;
    document.dispatchEvent(new MouseEvent("mousemove", { ...pointer, button: 0, buttons: 1 }));
  }

  function release() {
    if (!pointer) return;
    document.dispatchEvent(new MouseEvent("mouseup", { ...pointer, button: 0 }));
    pointer = null;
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
    assert.ok(Math.abs(sheet.width - port.width) < 2);
    assert.ok(Math.abs(sheet.left - port.left) < 2);
    const frame = [...viewer.pageFrames.children].find(
      (element) => element.style.positionAnchor === page.div.style.anchorName,
    );
    const outline = frame.getBoundingClientRect();
    for (const edge of ["left", "right", "top", "bottom"])
      assert.ok(Math.abs(outline[edge] - sheet[edge]) < 1, edge);
  }

  it("previews both directions and commits the last pending width once on release", async ({
    mock,
  }) => {
    const { pdfViewer, viewport } = viewer;
    const { canvas } = page;
    const scale = pdfViewer.currentScale;
    const point = readingPoint();
    const refresh = mock.method(pdfViewer, "refresh");
    const draw = mock.method(page, "draw");
    start();
    for (const width of [360, 660, 440]) {
      move(width);
      await settle();
      assert.equal(viewport.clientWidth, width);
      expectFit();
      assert.ok(Math.abs(readingPoint() - point) < 2);
      assert.equal(pdfViewer.currentScale, scale);
      assert.equal(page.canvas, canvas);
    }
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(draw.mock.callCount(), 0);
    move(580);
    release();
    await settle();
    await rendered();
    assert.equal(viewport.clientWidth, 580);
    assertClose(pdfViewer.currentScale, 580 / (432 * (96 / 72)), 6);
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(draw.mock.callCount(), 1);
    assert.equal(viewer.getCurrentPage(), 12);
    assert.ok(Math.abs(readingPoint() - point) < 2);
    expectFit();
  });

  it("keeps a fixed zoom and its canvas throughout a drag", async ({ mock }) => {
    viewer.setScale(1);
    await rendered();
    const { canvas } = page;
    const refresh = mock.method(viewer.pdfViewer, "refresh");
    start();
    for (const width of [400, 640]) {
      move(width);
      await settle();
      assert.equal(viewer.viewport.clientWidth, width);
      assert.equal(page.div.getBoundingClientRect().width, 576);
      assert.equal(page.canvas, canvas);
    }
    release();
    await settle();
    assert.equal(viewer.pdfViewer.currentScale, 1);
    assert.equal(refresh.mock.callCount(), 0);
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
      assert.ok(Math.abs(point() - initial) < 1.1);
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
      assert.equal(lumine.scrollbars.getGeometry(viewer.viewport).canScrollHorizontally, false);
    }
    release();
    await settle();
    assert.equal(getComputedStyle(viewer.viewport).overflowX, "auto");
  });

  it("reveals the entire selected sheet as soon as it fits in the preview", async () => {
    start();
    move(140);
    await settle();
    const bounds = viewer.viewport.getBoundingClientRect();
    const preview = page.div.getBoundingClientRect();
    assertClose(preview.top, bounds.top, 0);
    assert.ok(preview.bottom < bounds.bottom);
    release();
    await settle();
    await rendered();
    assertClose(page.div.getBoundingClientRect().top, preview.top, 0);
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
    assert.equal(clip()[1], "1px");
    move(710);
    await settle();
    assertClose(page.div.getBoundingClientRect().width, 576, 0);
    assert.equal(clip()[1], "-1px");
    assert.equal(clip()[3], "-1px");
    release();
    await settle();
    assert.equal(viewer.pdfViewer.currentScale, 1);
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
        assert.equal(viewer.getCurrentPage(), 12);
        const sheet = page.div.getBoundingClientRect();
        const port = viewer.viewport.getBoundingClientRect();
        assert.ok(Math.abs(sheet.top - port.top) < 3);
        assert.ok(Math.abs(sheet.bottom - port.bottom) < 3);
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

  it("drops the preview without a redraw when overlapping resizes restore the original size", async ({
    mock,
  }) => {
    const { pdfViewer, pagesElement, viewport } = viewer;
    const width = viewport.clientWidth;
    const scale = pdfViewer.currentScale;
    const refresh = mock.method(pdfViewer, "refresh");
    const session = lumine.workspace.beginLayoutResize();
    try {
      start();
      move(370);
      await settle();
      release();
      await settle();
      expectFit();
      assert.equal(pdfViewer.currentScale, scale);
      start();
      move(width);
      release();
    } finally {
      session.dispose();
    }
    await settle();
    assert.equal(viewport.clientWidth, width);
    expectFit();
    assert.equal(getComputedStyle(pagesElement).transform, "none");
    assert.equal(viewer.getViewState().displayScale, scale);
    assert.equal(refresh.mock.callCount(), 0);
  });

  it("honors a new explicit zoom chosen while the divider is held", async () => {
    start();
    move(380);
    await settle();
    expectFit();
    viewer.setScale(0.75);
    assert.equal(page.div.getBoundingClientRect().width, 432);
    release();
    await settle();
    assert.equal(viewer.pdfViewer.currentScale, 0.75);
    assert.equal(page.div.getBoundingClientRect().width, 432);
  });

  it("releases a pending fit when the document closes mid-drag", async ({ mock }) => {
    start();
    move(360);
    await settle();
    expectFit();
    await pane.destroyItem(viewer);
    await viewer.destroy();
    const layout = mock.method(viewer, "layoutChanged");
    release();
    await settle();
    assert.equal(layout.mock.callCount(), 0);
    assert.equal(viewer.pagesElement.style.transform, "");
  });
});
