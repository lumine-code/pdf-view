const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { ipcRenderer } = require("electron");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("Large PDF page groups", () => {
  const count = 387;
  let directory, main, viewer;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-groups-"));
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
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

  it("skips the flat column and draws the linked sheet first", async ({ mock }) => {
    const file = path.join(directory, "linked.pdf");
    fs.writeFileSync(file, createPdf({ pages: count, pageTreeGroupSize: 24 }));
    viewer = main.createViewer(file, "#page=325&zoom=125");
    viewer.element.style.cssText = "position:absolute;width:720px;height:300px;top:0;left:0";
    viewer.initializeRuntime();
    const { pdfViewer, eventBus } = viewer;
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const geometry = viewer.ensurePageGeometry.bind(viewer);
    mock.method(viewer, "ensurePageGeometry", async (number) => {
      if (number === 325) {
        started.resolve();
        await gate.promise;
      }
      return geometry(number);
    });
    const draws = [];
    eventBus.on("pagerender", ({ pageNumber, source }) => draws.push([pageNumber, source.scale]));
    const visible = pdfViewer._getVisiblePages.bind(pdfViewer);
    let flat = false;
    mock.method(pdfViewer, "_getVisiblePages", () => {
      const result = visible();
      if (!viewer.pageGroups.active && result.views.length) flat = true;
      return result;
    });
    await lumine.workspace.open(viewer);
    try {
      await started.promise;
      await new Promise(requestAnimationFrame);
      assert.equal(page(1).div.checkVisibility({ checkOpacity: true }), false);
      assert.equal(viewer.pageClip.getAttribute("aria-hidden"), "true");
      assert.equal(viewer.statusElement.hidden, false);
      assert.equal(draws.length, 0);
    } finally {
      gate.resolve();
    }
    await viewer.whenReady();
    assert.equal(viewer.pagesElement.hidden, false);
    assert.equal(viewer.pageClip.hasAttribute("aria-hidden"), false);
    assert.equal(flat, false, "Never measure visible paper in the flat intermediate column");
    assert.match(page(count).div.getAttribute("aria-label"), /387/);
    await rendered(325);
    assert.ok(page(325).canvas.checkVisibility({ checkOpacity: true }));
    assert.deepEqual(draws[0], [325, 1.25]);
    assert.equal(page(1).canvas, null);
    assert.equal(viewer.getCurrentPage(), 325);
    assert.ok(viewer.firstPaintAt > 0);
    await viewer.reload();
    await rendered(325);
    assert.match(page(count).div.getAttribute("aria-label"), /387/);
    assert.equal(viewer.pageClip.hasAttribute("aria-hidden"), false);
  });

  it("restores interaction when a replacement changes the size of the document", async () => {
    await open();
    for (const pages of [3, count]) {
      fs.writeFileSync(viewer.getPath(), createPdf({ pages, pageTreeGroupSize: 24 }));
      await viewer.reload();
      await rendered(1);
      assert.equal(viewer.getPageCount(), pages);
      assert.equal(viewer.pagesElement.hidden, false);
      assert.equal(viewer.pageClip.inert, false);
      assert.equal(viewer.pageClip.hasAttribute("aria-hidden"), false);
      assert.equal(page(1).div.inert, false);
      assert.ok(page(1).canvas.checkVisibility({ checkOpacity: true }));
      assert.match(page(pages).div.getAttribute("aria-label"), new RegExp(String(pages)));
    }
  });

  it("blocks cached and newly drawn paper during a jump without muting every placeholder", async ({
    mock,
  }) => {
    await open();
    const { viewport, pdfViewer, pageClip } = viewer;
    const first = page(1);
    const target = page(325);
    const unused = page(240);
    const queue = pdfViewer.renderingQueue;
    const render = queue.renderView.bind(queue);
    const hold = mock.method(queue, "renderView", (sheet) =>
      sheet === target ? false : render(sheet),
    );
    const control = document.createElement("button");
    first.div.append(control);
    control.focus({ preventScroll: true });
    assert.ok(document.activeElement === control, "A loaded sheet can own focus");
    await viewer.goToPage(325);
    assert.equal(pageClip.inert, false);
    assert.equal(pageClip.getAttribute("aria-hidden"), "true");
    assert.equal(first.div.inert, true);
    assert.equal(unused.div.inert, false);
    control.focus({ preventScroll: true });
    assert.ok(document.activeElement === viewport, "Covered links cannot acquire focus");
    let blocked;
    viewer.eventBus.on("pagerender", ({ source }) => {
      if (source === target) blocked = target.div.inert;
    });
    hold.mock.restore();
    pdfViewer.update();
    await rendered(325);
    assert.equal(blocked, true);
    assert.equal(pageClip.hasAttribute("aria-hidden"), false);
    assert.equal(first.div.inert, false);
    assert.equal(target.div.inert, false);
    control.focus({ preventScroll: true });
    assert.ok(document.activeElement === control, "Interaction resumes after the jump");
  });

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
    window.attachToDOM(root);
    assert.equal(sheet.getBoundingClientRect().width, 107);
    sheet.style.setProperty("--scale-round-x", "4px");
    assert.equal(sheet.getBoundingClientRect().width, 104);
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
    assert.equal(viewer.getCurrentPage(), number);
    assert.equal(viewer.pageLayout.pageAtFocusLine(), number);
    const rect = page(number).div.getBoundingClientRect();
    assert.ok(Math.abs(rect.top - viewer.viewport.getBoundingClientRect().top) < 1.1);
  }

  function expectColumn() {
    const blocks = groups();
    const sizes = blocks.map((block) => block.childElementCount);
    assert.ok(sizes.reduce((sum, size) => sum + size, 0) > count / 2);
    assert.ok(Math.max(...sizes) <= 64);
    const sheets = [...viewer.pagesElement.querySelectorAll(".page")];
    assert.equal(sheets.length, count);
    assert.equal(
      sheets.every((sheet, i) => sheet === page(i + 1).div),
      true,
    );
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
    assert.ok(offCenter < 1.1);
    assert.ok(largestError < 1.1);
    assertClose(viewer.pagesElement.offsetHeight - bottom, 10, 0);
  }

  function expectSize(number, width, height) {
    const sheet = page(number);
    const rect = sheet.div.getBoundingClientRect();
    const style = getComputedStyle(sheet.div);
    const scale = viewer.pdfViewer.currentScale;
    assertClose(sheet.scale, scale, 6);
    assertClose(sheet.viewport.width, (width * 96 * scale) / 72, 5);
    assertClose(sheet.viewport.height, (height * 96 * scale) / 72, 5);
    for (const [dimension, axis] of [
      ["width", "x"],
      ["height", "y"],
    ]) {
      const step = parseFloat(style.getPropertyValue(`--scale-round-${axis}`)) || 1;
      assert.ok(Math.abs(rect[dimension] - sheet.viewport[dimension]) < step + 0.1);
    }
  }

  it("keeps wheel hover on the paper under the pointer without restyling the column", async (t) => {
    const root = lumine.workspace.getElement();
    const previous = root.style.cssText;
    root.style.cssText = "position:fixed;left:8px;top:8px;width:760px;height:520px";
    t.after(() => {
      root.style.cssText = previous;
    });
    await open();
    const { viewport } = viewer;
    const first = page(1).div;
    const second = page(2).div;
    const bounds = viewport.getBoundingClientRect();
    const x = Math.round(bounds.left + 180);
    const y = Math.round(bounds.top + 110);
    const send = (input) => ipcRenderer.invoke("lumine:window", "sendInputEvent", input);
    viewport.scrollTop = second.offsetTop - 200;
    await rendered(2);
    const mutations = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    try {
      await send({ type: "mouseMove", x, y });
      await window.waitForFrames(() => first.matches(":hover"), {
        description: "pointer over the first sheet",
      });
      observer.observe(viewport, {
        subtree: true,
        attributeFilter: ["data-scroll-hover-muted", "data-scroll-hover"],
      });
      for (const [deltaY, target] of [
        [-240, second],
        [240, first],
      ]) {
        let finished = false;
        viewport.addEventListener("scrollend", () => (finished = true), { once: true });
        await send({ type: "mouseWheel", x, y, deltaX: 0, deltaY, canScroll: true });
        await window.waitForFrames(() => finished && target.matches(":hover"), {
          frames: 120,
          description: `wheel over sheet ${target.dataset.pageNumber}`,
        });
        assert.ok(target.contains(document.elementFromPoint(x, y)), "Paper owns the hit target");
      }
      assert.equal(mutations.length, 0);
    } finally {
      observer.disconnect();
      await send({ type: "mouseMove", x: 2, y: 2 });
    }
  });

  it("limits loading labels to nearby sheets while preserving distant paper edges", async () => {
    await open();
    const sheet = page(200).div;
    const label = () => getComputedStyle(sheet, "::after").content;
    assert.equal(label(), "none");
    const fallback = getComputedStyle(sheet).boxShadow;
    assert.notEqual(fallback, "none");
    assert.doesNotMatch(fallback, /inset/);
    viewer.viewport.scrollTop = sheet.offsetTop;
    viewer.frames.update();
    assert.equal(label(), '"Loading page 200…"');
    assert.equal(getComputedStyle(sheet).boxShadow, "none");
    viewer.viewport.scrollTop = 0;
    viewer.frames.update();
    assert.equal(label(), "none");
    assert.equal(getComputedStyle(sheet).boxShadow, fallback);
  });

  it("locates nearby rows without probing distant sheets and falls back on a jump", async ({
    mock,
  }) => {
    await open();
    await jump(193);
    const { pdfViewer, pageLayout } = viewer;
    const previous = page(192).div;
    const current = page(193).div;
    const last = page(count).div;
    const lookup = mock.method(pdfViewer, "getPageView");
    const at = (top) => pageLayout.visibleRows(top, Infinity).next().value;
    assert.ok(at(current.offsetTop + 1) === current, "current sheet");
    assert.ok(at(current.offsetTop - 1) === current, "gap before the current sheet");
    assert.ok(at(current.offsetTop - 15) === previous, "previous group");
    assert.ok(lookup.mock.calls.every(({ arguments: [index] }) => index === 191 || index === 192));
    lookup.mock.resetCalls();
    assert.ok(at(last.offsetTop) === last, "jump before the queue updates its current page");
    assert.ok(lookup.mock.callCount() <= Math.ceil(Math.log2(count)) + 3);
    assert.equal(at(last.offsetTop + last.offsetHeight), undefined);
  });

  it("scales empty sheets across block boundaries without resetting each page", async ({
    mock,
  }) => {
    await open();
    expectColumn();
    const blocks = groups();
    const boundary = Number(
      blocks[Math.floor(blocks.length / 2)].lastElementChild.dataset.pageNumber,
    );
    const before = page(boundary);
    const after = page(boundary + 1);
    assert.ok(!before.pdfPage);
    const reset = mock.method(before, "reset");
    for (const scale of [0.617, 1.137]) {
      await viewer.setScale(scale, { smooth: true });
      await rendered(1);
      expectSize(boundary, 612, 792);
      expectSize(boundary + 1, 612, 792);
      expectColumn();
      const end = after.div.offsetTop;
      assert.deepEqual(
        [...viewer.pageLayout.visibleRows(end - 15, end + 5)],
        [before.div, after.div],
      );
    }
    assert.equal(reset.mock.callCount(), 0);
    assert.ok(!before.pdfPage);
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
    assert.ok(!page(325).pdfPage);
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

  it("shares the cover geometry until a rotated placeholder leaves its grid", async ({ mock }) => {
    await open({ rotation: 90 });
    const sheet = page(200);
    const next = page(201);
    const reset = mock.method(sheet, "reset");
    const { SpreadMode } = require("../../lib/pdfjs").getRuntime();
    await viewer.setScale(0.625);
    assert.ok(sheet.viewport === next.viewport, "Empty sheets share one scaled viewport");
    await viewer.rotate(90);
    assert.equal(reset.mock.callCount(), 0);
    assert.ok(sheet.viewport === next.viewport, "Empty sheets share the rotated viewport");
    assert.equal(sheet.viewport.rotation, 180);
    expectSize(200, 612, 792);
    expectColumn();
    viewer.pdfViewer.spreadMode = SpreadMode.ODD;
    expectSize(200, 612, 792);
    viewer.pdfViewer.spreadMode = SpreadMode.NONE;
    await jump(200);
    assert.ok(sheet.viewport !== next.viewport, "Loaded paper owns its real coordinates");
    expectSize(200, 612, 792);
    expectSize(201, 612, 792);
  });

  it("rerenders a previously visited rotated sheet at the new scale after eviction", async ({
    mock,
  }) => {
    await open({ rotation: 90 });
    await jump(257);
    const sheet = page(257);
    const canvas = sheet.canvas;
    for (let number = 10; number <= 120; number += 10) await jump(number);
    assert.equal(canvas.isConnected, false);
    assert.ok(sheet.pdfPage);
    const reset = mock.method(sheet, "reset");
    await viewer.setScale(0.617);
    assert.equal(reset.mock.callCount(), 0);
    expectSize(257, 792, 612);
    await jump(257);
    assert.notEqual(sheet.canvas, canvas);
    expectSize(257, 792, 612);
    await conditionPromise(
      () => sheet.div.querySelector(".textLayer")?.textContent.includes("PDF integration page 257"),
      "the original text on the restored sheet",
    );
    expectColumn();
  });

  it("shares the local paper size when the cover differs from the rest of the document", async ({
    mock,
  }) => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[0] = [900, 600];
    await open({ pageSizes });
    for (let number = 65; number < 110; number++) await viewer.ensurePageGeometry(number);
    const reset = mock.method(page(80), "reset");
    await viewer.setScale(0.813);
    assert.equal(reset.mock.callCount(), 0);
    expectSize(80, 612, 792);
    expectSize(120, 900, 600);
    expectColumn();
    await jump(120);
    expectSize(120, 612, 792);
    expectColumn();
  });

  it("fits a wider sheet across a group boundary without moving the reading point", async ({
    mock,
  }) => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[64] = [960, 792];
    await open({ pageSizes });
    await viewer.setAutoWidth();
    await jump(64);
    await viewer.ensurePageGeometry(65);
    const { viewport, pdfViewer } = viewer;
    const wide = page(65);
    assert.notEqual(wide.div.parentElement, page(64).div.parentElement);
    const refresh = mock.method(pdfViewer, "refresh");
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
    assertClose(viewer.previewScale, scale, 6);
    assert.equal(refresh.mock.callCount(), 0);
    assert.ok(Math.abs(wide.div.getBoundingClientRect().width - viewport.clientWidth) < 2);
    const point = readingY();
    await window.waitForFrames(
      () => viewer.previewScale == null && pdfViewer.currentScale === scale,
      { description: "mixed sheet fit to settle" },
    );
    await rendered(65);
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(viewer.getCurrentPage(), 65);
    assert.ok(Math.abs(readingY() - point) < 2);
    expectColumn();
  });

  it("returns to the grouped column after single-page mode and replaces it on reload", async () => {
    await open();
    const { ScrollMode } = require("../../lib/pdfjs").getRuntime();
    const { pdfViewer } = viewer;
    pdfViewer.scrollMode = ScrollMode.PAGE;
    await jump(227);
    assert.equal(groups().length, 0);
    assert.equal(viewer.pagesElement.querySelectorAll(".page").length, 1);
    await viewer.setScale(0.625);
    pdfViewer.scrollMode = ScrollMode.VERTICAL;
    await jump(317);
    expectColumn();
    const previous = groups();
    await viewer.reload();
    await rendered(317);
    assert.equal(
      previous.every((block) => !block.isConnected),
      true,
    );
    assert.equal(viewer.getCurrentPage(), 317);
    expectSize(317, 612, 792);
    expectColumn();
  });

  it("uses PDF.js spread rows while paired pages are enabled", async () => {
    await open();
    const { SpreadMode } = require("../../lib/pdfjs").getRuntime();
    const { pdfViewer, pagesElement } = viewer;
    pdfViewer.spreadMode = SpreadMode.ODD;
    assert.equal(groups().length, 0);
    assert.equal(pagesElement.querySelectorAll(".spread > .page").length, count);
    await viewer.setScale(0.375);
    expectSize(258, 612, 792);
    pdfViewer.spreadMode = SpreadMode.NONE;
    await jump(258);
    assert.equal(pagesElement.querySelector(".spread"), null);
    expectColumn();
  });
});
