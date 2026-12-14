const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("Large PDF page groups", () => {
  const count = 387;
  let directory, main, viewer;

  beforeEach(async () => {
    jasmine.useRealClock();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-groups-"));
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    jasmine.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    const observation = viewer?.fileObservation;
    await lumine.packages.deactivatePackage("pdf-view");
    await observation?.closed;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    viewer = null;
  });

  async function open(options = {}) {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: count, pageTreeGroupSize: 24, ...options }));
    viewer = main.createViewer(file, "", { scaleValue: 1 });
    viewer.element.style.cssText = "position:absolute;width:720px;height:300px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await rendered(1);
  }

  const page = (number) => viewer.pdfViewer.getPageView(number - 1);
  const groups = () => [...viewer.pagesElement.querySelectorAll(".pdf-view-page-group")];

  it("rounds grouped page widths even before the renderer supplies its pixel step", () => {
    const root = document.createElement("div");
    root.className = "pdf-view";
    const group = document.createElement("div");
    group.className = "pdf-view-page-group";
    group.style.gridTemplateColumns = "0 107.75px 0";
    const sheet = document.createElement("div");
    sheet.className = "page";
    sheet.style.setProperty("--scale-round-x", "initial");
    group.append(sheet);
    root.append(group);
    jasmine.attachToDOM(root);
    expect(sheet.getBoundingClientRect().width).toBe(107);
    sheet.style.setProperty("--scale-round-x", "4px");
    expect(sheet.getBoundingClientRect().width).toBe(104);
  });

  async function rendered(number) {
    await window.waitForFrames(
      () => page(number).renderingState === 3 && page(number).canvas?.isConnected,
      { description: `page ${number} to finish rendering` },
    );
  }

  async function jump(number) {
    await viewer.goToPage(number);
    await rendered(number);
    expect(viewer.getCurrentPage()).toBe(number);
    expect(viewer.pageLayout.pageAtFocusLine()).toBe(number);
    const rect = page(number).div.getBoundingClientRect();
    expect(Math.abs(rect.top - viewer.viewport.getBoundingClientRect().top)).toBeLessThan(1.1);
  }

  function expectColumn() {
    const blocks = groups();
    const sizes = blocks.map((block) => block.childElementCount);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(count / 2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(64);
    const sheets = [...viewer.pagesElement.querySelectorAll(".page")];
    expect(sheets.length).toBe(count);
    expect(sheets.every((sheet, i) => sheet === page(i + 1).div)).toBeTrue();
    // Both PDF.js and the host binary-search offsets in the same column.
    // Crossing a group boundary must neither add a gap nor collapse one.
    const column = viewer.pagesElement.getBoundingClientRect();
    const center = column.left + column.width / 2;
    let bottom = -10;
    let largestError = 0;
    let offCenter = 0;
    for (const sheet of sheets) {
      const rect = sheet.getBoundingClientRect();
      offCenter = Math.max(offCenter, Math.abs(rect.left + rect.width / 2 - center));
      largestError = Math.max(largestError, Math.abs(sheet.offsetTop - bottom - 10));
      bottom = sheet.offsetTop + sheet.offsetHeight;
    }
    expect(offCenter).toBeLessThan(1.1);
    expect(largestError).toBeLessThan(1.1);
    expect(viewer.pagesElement.offsetHeight - bottom).toBeCloseTo(10, 0);
  }

  function expectSize(number, width, height) {
    const sheet = page(number);
    const rect = sheet.div.getBoundingClientRect();
    const style = getComputedStyle(sheet.div);
    const scale = viewer.pdfViewer.currentScale;
    expect(sheet.scale).toBeCloseTo(scale, 6);
    expect(sheet.viewport.width).toBeCloseTo((width * 96 * scale) / 72, 5);
    expect(sheet.viewport.height).toBeCloseTo((height * 96 * scale) / 72, 5);
    for (const [dimension, axis] of [
      ["width", "x"],
      ["height", "y"],
    ]) {
      const step = parseFloat(style.getPropertyValue(`--scale-round-${axis}`)) || 1;
      expect(Math.abs(rect[dimension] - sheet.viewport[dimension])).toBeLessThan(step + 0.1);
    }
  }

  it("scales empty sheets across block boundaries without resetting each page", async () => {
    await open();
    expectColumn();
    const blocks = groups();
    const boundary = Number(
      blocks[Math.floor(blocks.length / 2)].lastElementChild.dataset.pageNumber,
    );
    const before = page(boundary);
    const after = page(boundary + 1);
    expect(before.pdfPage).toBeFalsy();
    const reset = spyOn(before, "reset").and.callThrough();
    for (const scale of [0.617, 1.137]) {
      await viewer.setScale(scale, { smooth: true });
      await rendered(1);
      expectSize(boundary, 612, 792);
      expectSize(boundary + 1, 612, 792);
      expectColumn();
      const end = after.div.offsetTop;
      expect([...viewer.pageLayout.visibleRows(end - 15, end + 5)]).toEqual([
        before.div,
        after.div,
      ]);
    }
    expect(reset).not.toHaveBeenCalled();
    expect(before.pdfPage).toBeFalsy();
    await jump(boundary);
    await jump(count);
    await jump(2);
    expectSize(count, 612, 792);
  });

  it("discovers a different paper size after rotation and keeps its neighbors aligned", async () => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[324] = [966, 516];
    await open({ pageSizes });
    await viewer.rotate(90);
    await viewer.setScale(0.713);
    expect(page(325).pdfPage).toBeFalsy();
    expectSize(325, 792, 612);
    await jump(325);
    expectSize(325, 516, 966);
    expectSize(324, 792, 612);
    expectColumn();
    await viewer.rotate(270);
    await viewer.setScale(1.137);
    await jump(325);
    expectSize(325, 966, 516);
    expectSize(326, 612, 792);
    expectColumn();
  });

  it("rerenders a previously visited rotated sheet at the new scale after eviction", async () => {
    await open({ rotation: 90 });
    await jump(257);
    const sheet = page(257);
    const canvas = sheet.canvas;
    for (let number = 10; number <= 120; number += 10) await jump(number);
    expect(canvas.isConnected).toBeFalse();
    expect(sheet.pdfPage).toBeTruthy();
    const reset = spyOn(sheet, "reset").and.callThrough();
    await viewer.setScale(0.617);
    expect(reset).not.toHaveBeenCalled();
    expectSize(257, 792, 612);
    await jump(257);
    expect(sheet.canvas).not.toBe(canvas);
    expectSize(257, 792, 612);
    await conditionPromise(
      () => sheet.div.querySelector(".textLayer")?.textContent.includes("PDF integration page 257"),
      "the original text on the restored sheet",
    );
    expectColumn();
  });

  it("shares the local paper size when the cover differs from the rest of the document", async () => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[0] = [900, 600];
    await open({ pageSizes });
    for (let number = 65; number < 110; number++) await viewer.ensurePageGeometry(number);
    const reset = spyOn(page(80), "reset").and.callThrough();
    await viewer.setScale(0.813);
    expect(reset).not.toHaveBeenCalled();
    expectSize(80, 612, 792);
    expectSize(120, 900, 600);
    expectColumn();
    await jump(120);
    expectSize(120, 612, 792);
    expectColumn();
  });

  it("fits a wider sheet across a group boundary without moving the reading point", async () => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[64] = [960, 792];
    await open({ pageSizes });
    await viewer.setAutoWidth();
    await jump(64);
    await viewer.ensurePageGeometry(65);
    const { viewport, pdfViewer } = viewer;
    const wide = page(65);
    expect(wide.div.parentElement).not.toBe(page(64).div.parentElement);
    const refresh = spyOn(pdfViewer, "refresh").and.callThrough();
    const readingY = () => {
      const rect = wide.div.getBoundingClientRect();
      const line = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      return wide.viewport.convertToPdfPoint(
        0,
        ((line - rect.top) * wide.viewport.height) / rect.height,
      )[1];
    };
    const scale = viewport.clientWidth / ((960 * 96) / 72);
    viewport.scrollTop = wide.div.offsetTop + 100;
    viewport.dispatchEvent(new Event("scroll"));
    expect(viewer.previewScale).toBeCloseTo(scale, 6);
    expect(refresh).not.toHaveBeenCalled();
    expect(Math.abs(wide.div.getBoundingClientRect().width - viewport.clientWidth)).toBeLessThan(2);
    const point = readingY();
    await window.waitForFrames(
      () => viewer.previewScale == null && pdfViewer.currentScale === scale,
      { description: "mixed sheet fit to settle" },
    );
    await rendered(65);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(viewer.getCurrentPage()).toBe(65);
    expect(Math.abs(readingY() - point)).toBeLessThan(2);
    expectColumn();
  });

  it("returns to the grouped column after single-page mode and replaces it on reload", async () => {
    await open();
    const { ScrollMode } = require("../lib/pdfjs").getRuntime();
    const { pdfViewer } = viewer;
    pdfViewer.scrollMode = ScrollMode.PAGE;
    await jump(227);
    expect(groups().length).toBe(0);
    expect(viewer.pagesElement.querySelectorAll(".page").length).toBe(1);
    await viewer.setScale(0.625);
    pdfViewer.scrollMode = ScrollMode.VERTICAL;
    await jump(317);
    expectColumn();
    const previous = groups();
    await viewer.reload();
    await rendered(317);
    expect(previous.every((block) => !block.isConnected)).toBeTrue();
    expect(viewer.getCurrentPage()).toBe(317);
    expectSize(317, 612, 792);
    expectColumn();
  });

  it("uses PDF.js spread rows while paired pages are enabled", async () => {
    await open();
    const { SpreadMode } = require("../lib/pdfjs").getRuntime();
    const { pdfViewer, pagesElement } = viewer;
    pdfViewer.spreadMode = SpreadMode.ODD;
    expect(groups().length).toBe(0);
    expect(pagesElement.querySelectorAll(".spread > .page").length).toBe(count);
    await viewer.setScale(0.375);
    expectSize(258, 612, 792);
    pdfViewer.spreadMode = SpreadMode.NONE;
    await jump(258);
    expect(pagesElement.querySelector(".spread")).toBeNull();
    expectColumn();
  });
});
