const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { ipcRenderer } = require("electron");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("Large PDF page window", () => {
  const count = 387;
  let directory, main, viewer;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-window-"));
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
  const mounted = () => [...viewer.pagesElement.querySelectorAll(".page")];
  const position = (number) => viewer.pageWindow.position(number - 1);

  for (const pages of [32, count]) {
    it(`reclaims spare canvases without losing a two-sheet return or a later redraw (${pages} pages)`, async (t) => {
      const other = await lumine.workspace.open();
      await open({ pages });
      const { renderScheduler, viewport, pdfViewer } = viewer;
      renderScheduler.cache = new renderScheduler.cache.constructor(0);
      const cache = renderScheduler.cache;
      const pane = lumine.workspace.paneForItem(viewer);
      const early = page(1).canvas;
      await jump(14);
      await rendered(15);
      viewport.scrollTop = page(15).div.offsetTop - 140;
      await window.waitForFrames(() => renderScheduler.visible?.has(15), {
        description: "the second sheet to enter the visible range",
      });
      const top = viewport.scrollTop;
      const images = [page(14).canvas, page(15).canvas];
      assert.deepEqual([...pdfViewer._getVisiblePages().ids], [14, 15]);
      const visible = t.mock.method(pdfViewer, "_getVisiblePages");
      pane.activateItem(other);
      await window.waitForFrames(() => early.width === 0, {
        description: "idle release of the first PDF sheet",
      });
      assert.equal(visible.mock.callCount(), 0);
      assert.equal(cache.pixels, 0);
      pane.activateItem(viewer);
      await new Promise(requestAnimationFrame);
      assert.equal(viewport.scrollTop, top);
      for (const [i, canvas] of images.entries())
        assert.ok(
          canvas === page(14 + i).canvas && canvas.isConnected && canvas.width,
          "Keep both visible canvases",
        );
      await jump(1);
      assert.ok(page(1).canvas !== early && page(1).canvas.width, "Rebuild an evicted sheet");
      await window.waitForFrames(() => page(1).div.querySelector(".endOfContent"), {
        description: "text layer on the restored sheet",
      });
      assert.match(page(1).div.textContent, /integration page 1/);
    });
  }

  it("cancels a hidden prefetch over budget and redraws it when requested", async () => {
    const other = await lumine.workspace.open();
    await open();
    const { renderScheduler, eventBus } = viewer;
    const pane = lumine.workspace.paneForItem(viewer);
    renderScheduler.cache = new renderScheduler.cache.constructor(0);
    const started = ({ source }) => {
      if (source !== page(15)) return;
      eventBus.off("pagerender", started);
      pane.activateItem(other);
    };
    eventBus.on("pagerender", started);
    await viewer.goToPage(14);
    await window.waitForFrames(
      () => viewer.paneInactive && !page(15).renderTask && !page(15).canvas,
      {
        description: "release a parked offscreen canvas",
      },
    );
    const picture = page(14).canvas;
    assert.ok(picture?.isConnected && picture.width, "Keep the visible page");
    pane.activateItem(viewer);
    await jump(15);
    assert.ok(page(15).canvas.isConnected && page(15).canvas.width, "Recover cancelled prefetch");
  });

  it("keeps a buffered destination reached just before the pane is covered", async () => {
    const other = await lumine.workspace.open();
    await open();
    const { viewport, renderScheduler } = viewer;
    const pane = lumine.workspace.paneForItem(viewer);
    const first = page(1).canvas;
    await jump(14);
    await rendered(15);
    renderScheduler.cache = new renderScheduler.cache.constructor(0);
    const cache = renderScheduler.cache;
    // Chromium delivers the scroll notification after the tab switch.
    viewport.scrollTop = 0;
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    await new Promise((resolve) => requestIdleCallback(resolve));
    await window.waitForFrames(() => cache.idle == null, {
      description: "retiring the old visible range",
    });
    assert.ok(first.isConnected && first.width, "Do not evict the new reading position");
    pane.activateItem(viewer);
    await new Promise(requestAnimationFrame);
    assert.ok(page(1).canvas === first && first.isConnected, "Return to the already painted sheet");
    assert.equal(viewport.scrollTop, 0);
  });

  it("removes a covered PDF from the shared budget when its document closes", async () => {
    const other = await lumine.workspace.open();
    await open();
    await rendered(2);
    const { cache } = viewer.renderScheduler;
    lumine.workspace.paneForItem(viewer).activateItem(other);
    await window.waitForFrames(() => cache.pages.has(viewer), {
      description: "hidden PDF in the shared budget",
    });
    await viewer.destroy();
    assert.equal(cache.pages.has(viewer), false);
    assert.equal(cache.pixels, 0);
  });

  it("keeps the active canvas and its outline fixed when an earlier page changes height", async () => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[24] = [612, 1800];
    pageSizes[25] = [612, 240];
    await open({ pageSizes });
    await jump(201);
    const { viewport, pdfViewer } = viewer;
    viewport.scrollTop += 170;
    pdfViewer.update();
    const { canvas, div } = page(201);
    const frame = viewer.frames.frames.get(div);
    const top = canvas.getBoundingClientRect().top;
    for (const number of [25, 26]) {
      assert.ok(!page(number).pdfPage && !page(number).div);
      await viewer.ensurePageGeometry(number);
      assert.equal(canvas.getBoundingClientRect().top, top);
      await new Promise(requestAnimationFrame);
      assert.ok(page(201).canvas === canvas, "Retain the active canvas");
      assert.equal(viewer.getCurrentPage(), 201);
      assert.equal(viewport.scrollTop, position(201).top + 170);
      assert.equal(frame.getBoundingClientRect().top, top);
    }
  });

  for (const publish of [false, true])
    it(`applies pending height corrections after a ${publish ? "published" : "same-turn"} scroll and tab switch`, async () => {
      const other = await lumine.workspace.open();
      const pageSizes = Array.from({ length: count }, () => [612, 792]);
      pageSizes[24] = [612, 1200];
      pageSizes[25] = [612, 400];
      await open({ pageSizes });
      await jump(201);
      const { viewport, pdfViewer } = viewer;
      viewport.scrollTop += 170;
      if (publish) pdfViewer.update();
      const pane = lumine.workspace.paneForItem(viewer);
      const canvas = page(201).canvas;
      pane.activateItem(other);
      await new Promise(requestAnimationFrame);
      await viewer.ensurePageGeometry(25);
      await viewer.ensurePageGeometry(26);
      pane.activateItem(viewer);
      await new Promise(requestAnimationFrame);
      assert.ok(page(201).canvas === canvas, "Keep the retained image");
      assert.equal(viewport.scrollTop, position(201).top + 170);
      assert.equal(viewer.getCurrentPage(), 201);
    });

  it("respects an explicit scroll to zero after a hidden size correction", async () => {
    const other = await lumine.workspace.open();
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[24] = [612, 1200];
    await open({ pageSizes });
    await jump(201);
    const pane = lumine.workspace.paneForItem(viewer);
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    await viewer.ensurePageGeometry(25);
    viewer.viewport.scrollTop = 0;
    pane.activateItem(viewer);
    await new Promise(requestAnimationFrame);
    assert.equal(viewer.viewport.scrollTop, 0);
    await rendered(1);
    assert.equal(viewer.getCurrentPage(), 1);
  });

  it("jumps past the old scroll limit on the same turn as a tab return", async () => {
    const other = await lumine.workspace.open();
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[24] = [612, 2000];
    await open({ pageSizes });
    const pane = lumine.workspace.paneForItem(viewer);
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    await viewer.ensurePageGeometry(25);
    pane.activateItem(viewer);
    viewer.goToPage(count);
    assert.equal(viewer.getCurrentPage(), count);
    await rendered(count);
    assert.equal(viewer.viewport.scrollTop, position(count).top);
    assert.ok(page(count).canvas.checkVisibility({ checkOpacity: true }));
  });

  it("queries a one-page scroll and reversal without mutating paper in the visibility pass", async () => {
    await open();
    await jump(120);
    const { pdfViewer, viewport, pagesElement } = viewer;
    const observer = new MutationObserver(() => {});
    observer.observe(pagesElement, { childList: true });
    try {
      for (const number of [121, 122, 121, 120, 119, 118, 119]) {
        viewport.scrollTop = position(number).top;
        observer.takeRecords();
        const { first } = pdfViewer._getVisiblePages();
        assert.equal(first.id, number);
        assert.equal(observer.takeRecords().length, 0, "Reserve changes belong with frame writes");
        pdfViewer.update();
        assert.ok(page(number).div.isConnected);
        assert.ok(mounted().length <= 24);
      }
    } finally {
      observer.disconnect();
    }
  });

  it("reveals a cold PDF coordinate and keeps the previous canvas in place during reload", async ({
    mock,
  }) => {
    await open();
    const { pdfViewer, viewport } = viewer;
    await viewer.setScale(1.25);
    const target = page(326);
    assert.ok(!target.div);
    await viewer.scrollToPosition(326, 90, 592);
    await rendered(326);
    const [x, y] = target.viewport.convertToViewportPoint(90, 592);
    const bounds = viewport.getBoundingClientRect();
    const rect = target.canvas.getBoundingClientRect();
    assertClose(rect.top + y, bounds.top, 0);
    assertClose(rect.left + x, bounds.left, 0);
    const old = target.canvas;
    const hold = mock.method(pdfViewer.renderingQueue, "renderView", () => false);
    await viewer.reload();
    await new Promise(requestAnimationFrame);
    assert.ok(old.isConnected && old.checkVisibility({ checkOpacity: true }));
    assert.deepEqual(old.getBoundingClientRect().toJSON(), rect.toJSON());
    hold.mock.restore();
    pdfViewer.update();
    await rendered(326);
    assert.equal(old.isConnected, false);
    assert.equal(viewer.getCurrentPage(), 326);
    assert.deepEqual(page(326).canvas.getBoundingClientRect().toJSON(), rect.toJSON());
  });

  it("bounds both created and retained paper on a long tour and a layer change", async ({
    mock,
  }) => {
    const file = path.join(directory, "tour.pdf");
    const pages = 1500;
    fs.writeFileSync(file, createPdf({ pages, pageTreeGroupSize: 25 }));
    viewer = main.createViewer(file, "#page=871");
    viewer.element.style.cssText = "position:absolute;width:720px;height:300px;top:0;left:0";
    viewer.initializeRuntime();
    const { PDFPageView } = require("../../lib/pdfjs").getRuntime();
    const create = mock.method(PDFPageView.prototype, "createLuminePageElement");
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await rendered(871);
    assert.ok(create.mock.callCount() < 24, "Opening must not even create the distant nodes");
    assert.equal(viewer.pageWindow.active, true);
    const { pdfViewer, viewport } = viewer;
    const before = create.mock.callCount();
    const layers = viewer.pdfDocument.getOptionalContentConfig({ intent: "display" });
    pdfViewer.optionalContentConfigPromise = layers;
    assert.equal(create.mock.callCount(), before, "A layer change must not build the column");
    for (const number of [1488, 320, 14, 1111, 900, 511, 101, 600, 700, 800, 1, 871]) {
      await jump(number);
      assert.ok(mounted().length <= 24, "Bound the window through distant jumps");
      assert.ok(page(number)._optionalContentConfigPromise === layers, "Apply the latest layers");
      assert.ok(page(number).canvas.checkVisibility({ checkOpacity: true }));
    }
    assert.ok(!page(1488).div, "Release the evicted element, including detached references");
    assert.ok(create.mock.callCount() < 200, "Never build intermediate sheets on a jump");
    const last = position(pages);
    assert.equal(viewer.pagesElement.offsetHeight, last.top + last.height + 10);
    viewport.scrollTop = viewport.scrollHeight;
    pdfViewer.update();
    await rendered(pages);
    assert.equal(viewer.getCurrentPage(), pages);
    assert.ok(
      page(pages).div.getBoundingClientRect().bottom <= viewport.getBoundingClientRect().bottom + 1,
    );
  });

  it("keeps a selection and the same canvas as the window crosses both edges", async () => {
    await open();
    await jump(192);
    const sheet = page(192);
    await window.waitForFrames(() => sheet.div.querySelector(".textLayer span"), {
      description: "selectable text in the window",
    });
    const { div, canvas } = sheet;
    const original = div.querySelector(".textLayer span").firstChild;
    const selection = document.getSelection();
    try {
      selection.setBaseAndExtent(original, original.length, original, 0);
      for (const number of [193, 194, 193, 192, 191, 192]) {
        viewer.viewport.scrollTop = position(number).top;
        viewer.pdfViewer.update();
        await rendered(number);
        assert.ok(sheet.canvas === canvas && sheet.div === div, "Keep overlapping paper");
        assert.ok(
          selection.anchorNode === original && selection.focusNode === original,
          "Keep the text range",
        );
        assert.equal(selection.anchorOffset, original.length);
        assert.equal(selection.focusOffset, 0);
        assert.equal(viewer.getSelectedText(), original.data);
      }
    } finally {
      selection.removeAllRanges();
    }
  });

  it("only mounts the last requested destination after a retained tab returns", async ({
    mock,
  }) => {
    const other = await lumine.workspace.open();
    await open();
    const pane = lumine.workspace.paneForItem(viewer);
    const { pageWindow, viewport } = viewer;
    const before = mounted().length;
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    const place = mock.method(pageWindow, "mount");
    const geometry = mock.method(viewer.pageLayout, "measureMiddle");
    for (let number = 32; number <= 332; number++) viewer.goToPage(number);
    assert.equal(viewer.getCurrentPage(), 332);
    assert.equal(viewer.captureView().top, undefined);
    assert.equal(place.mock.callCount(), 0);
    assert.equal(geometry.mock.callCount(), 0);
    assert.equal(mounted().length, before);
    pane.activateItem(viewer);
    await rendered(332);
    assert.equal(viewport.scrollTop, position(332).top);
    assert.ok(mounted().length <= 24);
  });

  it("keeps a hidden page request across a reload and drops it on replacement", async () => {
    const other = await lumine.workspace.open();
    await open();
    const pane = lumine.workspace.paneForItem(viewer);
    for (const duringRead of [false, true]) {
      pane.activateItem(other);
      viewer.goToPage(105);
      const request = viewer.reload();
      await conditionPromise(() => viewer.layoutWaiters.size, "reload waiting for the tab");
      const before = mounted().length;
      if (duringRead) for (let number = 140; number <= 280; number++) viewer.goToPage(number);
      assert.equal(mounted().length, before);
      pane.activateItem(viewer);
      await request;
      const expected = duringRead ? 280 : 105;
      await rendered(expected);
      assert.equal(viewer.getCurrentPage(), expected);
      assert.equal(viewer.viewport.scrollTop, position(expected).top);
    }
    pane.activateItem(other);
    viewer.goToPage(122);
    const file = path.join(directory, "replacement.pdf");
    fs.writeFileSync(file, createPdf({ pages: 4 }));
    const request = viewer.setFile(file);
    pane.activateItem(viewer);
    await request;
    await rendered(1);
    assert.equal(viewer.getCurrentPage(), 1);
  });

  it("projects a gap above an unmounted neighbor without reading a missing div", async () => {
    const pageSizes = Array.from({ length: count }, () => [960, 792]);
    pageSizes[199] = [360, 900];
    await open({ pageSizes });
    await viewer.setScale("page-width");
    await viewer.ensurePageGeometry(200);
    assert.ok(!page(200).div);
    const { viewport, adaptiveZoom } = viewer;
    viewport.scrollTop = position(201).top - 5 - viewport.clientHeight / 2;
    adaptiveZoom.didScroll();
    assert.equal(viewer.getCurrentPage(), 200);
    assert.ok(viewer.previewScale > 1);
    const gap = () =>
      page(201).div.getBoundingClientRect().top - page(200).div.getBoundingClientRect().bottom;
    assertClose(gap(), 10, 1);
    await window.waitForFrames(() => viewer.previewScale == null, {
      description: "commit the gap fit",
    });
    assertClose(gap(), 10, 1);
  });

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
      if (!viewer.pageWindow.active && result.views.length) flat = true;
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
    assert.ok(!page(count).div, "The last sheet should not have a DOM element");
    await rendered(325);
    assert.match(page(325).div.getAttribute("aria-label"), /325/);
    assert.ok(page(325).canvas.checkVisibility({ checkOpacity: true }));
    assert.deepEqual(draws[0], [325, 1.25]);
    assert.equal(page(1).canvas, null);
    assert.equal(viewer.getCurrentPage(), 325);
    assert.ok(viewer.firstPaintAt > 0);
    await viewer.reload();
    await rendered(325);
    await jump(count);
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
      if (pages === 3) {
        assert.equal(viewer.pageWindow.geometry, null);
        assert.equal(viewer.pageWindow.methods, null);
      }
      await jump(pages);
      assert.match(page(pages).div.getAttribute("aria-label"), new RegExp(String(pages)));
      await jump(1);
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
    assert.ok(!unused.div, "No element is created just to block interaction");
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

  it("rounds the paper and the index together when the canvas uses a larger pixel step", async () => {
    await open();
    await viewer.setScale(0.617);
    await rendered(1);
    const sheet = page(1);
    assert.equal(position(1).width, Math.floor(sheet.viewport.width));
    sheet.div.style.setProperty("--scale-round-x", "4px");
    sheet.div.style.setProperty("--scale-round-y", "4px");
    viewer.pageWindow.drawing(sheet);
    assert.equal(position(1).width, Math.floor(sheet.viewport.width / 4) * 4);
    assert.equal(sheet.div.offsetWidth, position(1).width);
    assert.equal(position(2).top, sheet.div.offsetHeight + 10);
    expectColumn();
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
    const sheets = mounted();
    assert.ok(sheets.length > 0 && sheets.length <= 24, "Bounded native paper elements");
    const numbers = sheets.map((sheet) => Number(sheet.dataset.pageNumber));
    assert.deepEqual(
      numbers,
      numbers.toSorted((a, b) => a - b),
    );
    const column = viewer.pagesElement.getBoundingClientRect();
    const center = column.left + column.width / 2;
    let bottom = -10;
    for (let i = 1; i <= count; i++) {
      const { top, height } = position(i);
      assert.equal(top, bottom + 10);
      bottom = top + height;
    }
    let offCenter = 0;
    for (const sheet of sheets) {
      const number = Number(sheet.dataset.pageNumber);
      assert.ok(sheet === page(number).div, "The row belongs to its PDF.js page");
      assert.equal(sheet.offsetTop, position(number).top);
      assert.equal(sheet.offsetHeight, position(number).height);
      const rect = sheet.getBoundingClientRect();
      offCenter = Math.max(offCenter, Math.abs(rect.left + rect.width / 2 - center));
    }
    assert.ok(offCenter < 1.1);
    assertClose(viewer.pagesElement.offsetHeight - bottom, 10, 0);
  }

  function expectSize(number, width, height) {
    const sheet = page(number);
    const rect = sheet.div?.getBoundingClientRect() ?? position(number);
    const style = sheet.div && getComputedStyle(sheet.div);
    const scale = viewer.pdfViewer.currentScale;
    assertClose(sheet.scale, scale, 6);
    assertClose(sheet.viewport.width, (width * 96 * scale) / 72, 5);
    assertClose(sheet.viewport.height, (height * 96 * scale) / 72, 5);
    for (const [dimension, axis] of [
      ["width", "x"],
      ["height", "y"],
    ]) {
      const step = parseFloat(style?.getPropertyValue(`--scale-round-${axis}`)) || 1;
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

  it("mounts the correct loading label before drawing a distant sheet and releases it on reversal", async () => {
    await open();
    assert.ok(!page(200).div);
    viewer.viewport.scrollTop = position(200).top;
    viewer.pdfViewer.update();
    const sheet = page(200).div;
    const label = () => getComputedStyle(sheet, "::after").content;
    assert.equal(label(), '"Loading page 200…"');
    assert.equal(getComputedStyle(sheet).boxShadow, "none");
    viewer.viewport.scrollTop = 0;
    viewer.pdfViewer.update();
    assert.equal(sheet.isConnected, false);
    assert.ok(!page(200).div);
  });

  it("locates nearby rows without probing distant sheets and falls back on a jump", async ({
    mock,
  }) => {
    await open();
    await jump(193);
    const { pdfViewer, pageLayout } = viewer;
    const previous = page(192).div;
    const current = page(193).div;
    const last = position(count);
    const lookup = mock.method(pdfViewer, "getPageView");
    const at = (top) => pageLayout.visibleRows(top, Infinity).next().value;
    assert.ok(at(current.offsetTop + 1) === current, "current sheet");
    assert.ok(at(current.offsetTop - 1) === current, "gap before the current sheet");
    assert.ok(at(current.offsetTop - 15) === previous, "previous group");
    assert.ok(lookup.mock.calls.every(({ arguments: [index] }) => index === 191 || index === 192));
    lookup.mock.resetCalls();
    assert.ok(at(last.top) === page(count).div, "jump before the queue updates its current page");
    assert.ok(lookup.mock.callCount() <= Math.ceil(Math.log2(count)) + 3);
    assert.equal(at(last.top + last.height), undefined);
  });

  it("scales unmounted sheets without resetting each page", async ({ mock }) => {
    await open();
    expectColumn();
    const boundary = 192;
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
      const end = position(boundary + 1).top;
      const rows = [...viewer.pageLayout.visibleRows(end - 15, end + 5)];
      assert.equal(rows.length, 2);
      assert.ok(
        rows[0] === before.div && rows[1] === after.div,
        "Adjacent sheets in document order",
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

  it("shares cover geometry until a rotated placeholder enters a spread", async ({ mock }) => {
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

  it("keeps measured dimensions when the cover differs from later sheets", async ({ mock }) => {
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

  it("fits a newly discovered wider sheet without moving the reading point", async ({ mock }) => {
    const pageSizes = Array.from({ length: count }, () => [612, 792]);
    pageSizes[64] = [960, 792];
    await open({ pageSizes });
    await viewer.setAutoWidth();
    await jump(64);
    await viewer.ensurePageGeometry(65);
    const { viewport, pdfViewer } = viewer;
    const wide = page(65);
    assert.ok(wide.div.isConnected, "The next sheet is mounted before the scroll");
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

  it("returns to the page window after single-page mode and replaces it on reload", async () => {
    await open();
    const { ScrollMode } = require("../../lib/pdfjs").getRuntime();
    const { pdfViewer } = viewer;
    pdfViewer.scrollMode = ScrollMode.PAGE;
    await jump(227);
    assert.equal(viewer.pageWindow.active, false);
    assert.equal(viewer.pagesElement.querySelectorAll(".page").length, 1);
    await viewer.setScale(0.625);
    pdfViewer.scrollMode = ScrollMode.VERTICAL;
    await jump(317);
    expectColumn();
    const previous = mounted();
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
    assert.equal(viewer.pageWindow.active, false);
    assert.equal(pagesElement.querySelectorAll(".spread > .page").length, count);
    await viewer.setScale(0.375);
    expectSize(258, 612, 792);
    pdfViewer.spreadMode = SpreadMode.NONE;
    await jump(258);
    assert.equal(pagesElement.querySelector(".spread"), null);
    expectColumn();
  });
});
