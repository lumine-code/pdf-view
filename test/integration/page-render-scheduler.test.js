const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF rendering during scrolling and tab changes", () => {
  let mock;
  let directory, viewer, scheduler, page;

  beforeEach(async (t) => {
    mock = t.mock;

    const main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-layers-"));
    const file = path.join(directory, "sheets.pdf");
    const pdf = createPdf({ pages: 24 });
    // Keep the content stream length and cross-reference offsets intact.
    const label = "PDF integration page 6";
    pdf.write("https://example.org/6".padEnd(label.length), pdf.indexOf(label), "ascii");
    fs.writeFileSync(file, pdf);
    window.attachToDOM(lumine.workspace.getElement());
    viewer = main.createViewer(file, "", { scaleValue: 1 });
    viewer.element.style.cssText = "position:absolute;width:1000px;height:720px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    scheduler = viewer.renderScheduler;
    page = viewer.pdfViewer.getPageView(5);
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer .endOfContent"),
      "first PDF text layer",
    );
    scheduler.reset();
  });

  afterEach(async () => {
    document.getSelection().removeAllRanges();
    const observation = viewer?.fileObservation;
    await lumine.packages.deactivatePackage("pdf-view");
    await observation?.closed;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function scrollTo(sheet) {
    const { viewport } = viewer;
    viewport.scrollTop = sheet.div.offsetTop - 500;
    viewport.dispatchEvent(new Event("scroll"));
    viewport.scrollTop = sheet.div.offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    viewer.pdfViewer.update();
  }

  async function pauseAtLink() {
    // Hold the quiet period across arbitrary renderer/worker latencies.
    const settle = mock.method(scheduler, "reset", () => {});
    scrollTo(page);
    await conditionPromise(() => scheduler.pending.has(page.textLayer), "deferred PDF text");
    settle.mock.restore();
    assert.equal(page.canvas.isConnected, true);
    assert.equal(page.div.querySelector(".textLayer"), null);
  }

  it("only preloads one neighbor in the direction of rapid movement", async () => {
    const pages = Array.from({ length: 5 }, (_, index) => ({ id: index + 1 }));
    const viewport = { scrollTop: 0, clientHeight: 700 };
    const pending = Promise.withResolvers();
    const getPage = mock.fn(() => pending.promise);
    const queue = new scheduler.constructor({
      pdfDocument: { getPage },
      pdfViewer: { getPageView: (index) => pages[index] },
      viewport,
    });
    try {
      queue.didScroll(0);
      viewport.scrollTop = 20;
      queue.didScroll(16);
      queue.prepare(pages[1]);
      assert.equal(getPage.mock.callCount(), 0);
      viewport.scrollTop = 500;
      queue.didScroll(32);
      queue.prepare(pages[1]);
      queue.prepare(pages[2]);
      assert.deepEqual(globalThis.callArgs(getPage), [[3]]);
      pending.reject(new Error("Page not available"));
      await window.flushMicrotasks();
      getPage.mock.mockImplementation(async () => ({}));
      viewport.scrollTop = 100;
      queue.didScroll(48);
      queue.prepare(pages[0]);
      queue.prepare(pages[1]);
      assert.deepEqual(globalThis.callArgs(getPage), [[3], [1]]);
      assert.equal(pages[0].pdfPage, undefined);
    } finally {
      queue.reset();
    }
  });

  it("ignores a late page after reversing direction and draws it on return", async () => {
    const { pdfViewer, pdfDocument, viewport } = viewer;
    const queue = pdfViewer.renderingQueue;
    const distant = pdfViewer.getPageView(15);
    // Hold the worker result without replacing PDF.js's priority selection
    // or the viewer's tracked getPage promise.
    const sheet = await pdfDocument.getPage(distant.id);
    assert.ok(!distant.pdfPage, "The distant page is still a placeholder");
    const gate = Promise.withResolvers();
    const transport = pdfDocument._transport;
    const getPage = transport.getPage.bind(transport);
    const requests = mock.method(transport, "getPage", (number) =>
      number === distant.id ? gate.promise : getPage(number),
    );
    const draw = mock.method(distant, "draw");
    const move = (target) => {
      viewport.scrollTop = target.div.offsetTop;
      viewport.dispatchEvent(new Event("scroll"));
      pdfViewer.update();
    };
    try {
      move(distant);
      pdfViewer.update();
      pdfViewer.update();
      assert.equal(
        requests.mock.calls.filter((call) => call.arguments[0] === distant.id).length,
        1,
      );
      move(page);
      await conditionPromise(() => queue.isViewFinished(page), "page after reversing", 10000);
      const canvas = page.canvas;
      gate.resolve(sheet);
      // The queued getPage continuations run before the next animation frame.
      await new Promise(requestAnimationFrame);
      assert.equal(draw.mock.callCount(), 0);
      assert.equal(queue.isHighestPriority(distant), false);
      assert.ok(page.canvas === canvas && canvas.isConnected, "Keep the visible page painted");
      assert.equal(pdfViewer.currentPageNumber, page.id);

      move(distant);
      await conditionPromise(() => queue.isViewFinished(distant), "revisited page", 10000);
      assert.equal(draw.mock.callCount(), 1);
      assert.ok(distant.canvas.isConnected);
    } finally {
      gate.resolve(sheet);
    }
  });

  it("resumes selectable text, highlights and inferred links on the original canvas", async () => {
    await pauseAtLink();
    const canvas = page.canvas;
    scheduler.reset();
    await conditionPromise(
      () => page.div.querySelector('.annotationLayer a[href="https://example.org/6"]'),
      "inferred link from deferred text",
    );
    const text = page.div.querySelector(".textLayer span");
    document.getSelection().selectAllChildren(text);
    assert.equal(viewer.getSelectedText().trim(), "https://example.org/6");
    document.getSelection().removeAllRanges();
    await viewer.getSearchAdapter().search({ findPattern: "example.org" });
    await conditionPromise(() => page.div.querySelector(".highlight"), "deferred text highlight");
    assert.equal(page.canvas, canvas);
    assert.equal(scheduler.pending.size, 0);
  });

  async function coverDuringDraw() {
    const pane = lumine.workspace.paneForItem(viewer);
    const other = await lumine.workspace.open(undefined, { activateItem: false });
    const draw = mock.method(page, "draw");
    let task, canvas, steps;
    const cover = ({ source }) => {
      if (source !== page) return;
      viewer.eventBus.off("pagerender", cover);
      task = page.renderTask;
      canvas = page.canvas;
      const onContinue = task.onContinue;
      steps = mock.fn();
      task.onContinue = mock.fn((next) =>
        onContinue(() => {
          steps();
          next();
        }),
      );
      pane.activateItem(other);
    };
    viewer.eventBus.on("pagerender", cover);
    viewer.viewport.scrollTop = page.div.offsetTop;
    viewer.pdfViewer.update();
    await window.waitForFrames(() => viewer.paneInactive && task?.onContinue.mock.callCount(), {
      description: "first batch of PDF drawing commands behind the other tab",
    });
    return { pane, other, draw, task, canvas, steps };
  }

  it("parks an in-flight canvas and resumes it once on the same sheet", async () => {
    const { pane, draw, task, canvas, steps } = await coverDuringDraw();
    await new Promise(requestAnimationFrame);
    assert.equal(steps.mock.callCount(), 0);
    assert.ok(page.renderTask === task && page.canvas === canvas, "Keep the pending raster");
    assert.equal(page.div.querySelector(".canvasWrapper > canvas"), null);
    pane.activateItem(viewer);
    await window.waitForFrames(() => viewer.pdfViewer.renderingQueue.isViewFinished(page), {
      description: "resumed PDF canvas",
    });
    assert.ok(steps.mock.callCount() > 0);
    assert.equal(draw.mock.callCount(), 1);
    assert.ok(page.canvas === canvas && canvas.isConnected, "Show the original raster");
    assert.equal(viewer.viewport.scrollTop, page.div.offsetTop);
  });

  it("does not resume a covered sheet ahead of a newer destination", async () => {
    const { pane, steps, draw } = await coverDuringDraw();
    const target = viewer.pdfViewer.getPageView(14);
    viewer.viewport.scrollTop = target.div.offsetTop;
    pane.activateItem(viewer);
    await window.waitForFrames(() => viewer.pdfViewer.renderingQueue.isViewFinished(target), {
      description: "new destination on tab return",
    });
    assert.equal(steps.mock.callCount(), 0);
    viewer.viewport.scrollTop = page.div.offsetTop;
    await window.waitForFrames(() => viewer.pdfViewer.renderingQueue.isViewFinished(page), {
      description: "return to parked sheet",
    });
    assert.equal(draw.mock.callCount(), 1);
    assert.ok(steps.mock.callCount() > 0);
  });

  it("shows resumed paper before extracting text and cancels that frame on hide", async () => {
    const { pane, other, canvas } = await coverDuringDraw();
    const stream = mock.method(page.pdfPage, "streamTextContent");
    // Cover it again at the exact handoff from the canvas to the text layer.
    const schedule = scheduler.frame.schedule.bind(scheduler.frame);
    let covered = false;
    mock.method(scheduler.frame, "schedule", (owner, callback) => {
      schedule(owner, callback);
      if (!covered && scheduler.pending.has(page.textLayer)) {
        covered = true;
        pane.activateItem(other);
      }
    });
    pane.activateItem(viewer);
    await window.waitForFrames(() => covered && !scheduler.frame.pending, {
      description: "cancelled text frame on second tab switch",
    });
    assert.ok(canvas.isConnected && canvas.width, "Keep the completed raster");
    assert.equal(stream.mock.callCount(), 0);
    pane.activateItem(viewer);
    await conditionPromise(
      () => page.div.querySelector(".endOfContent"),
      "selectable text after return",
    );
    assert.equal(stream.mock.callCount(), 1);
    assert.ok(page.canvas === canvas, "Text did not replace the image");
  });

  it("does not draw behind a tab that covers the PDF again during reveal", async () => {
    const { pane, other, task, canvas, draw } = await coverDuringDraw();
    const resume = scheduler.resumeCanvas.bind(scheduler);
    let covered = false;
    mock.method(scheduler, "resumeCanvas", (candidate) => {
      resume(candidate);
      if (candidate === task && !covered) {
        covered = true;
        pane.activateItem(other);
      }
    });
    pane.activateItem(viewer);
    await window.waitForFrames(() => covered && viewer.paneInactive, {
      description: "second tab switch after selecting the parked canvas",
    });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.ok(page.renderTask === task, "Hidden raster must still be parked");
    assert.equal(canvas.isConnected, false);
    pane.activateItem(viewer);
    await window.waitForFrames(() => viewer.pdfViewer.renderingQueue.isViewFinished(page), {
      description: "first visible raster after the second reveal",
    });
    assert.equal(draw.mock.callCount(), 1);
    assert.ok(page.canvas === canvas && canvas.isConnected, "Keep the original canvas");
  });

  it("drops a parked draw if zoom replaces its task before the next frame", async () => {
    const { pane, task, canvas, steps } = await coverDuringDraw();
    pane.activateItem(viewer);
    viewer.setScale(1.5);
    await window.waitForFrames(() => viewer.pdfViewer.renderingQueue.isViewFinished(page), {
      description: "new raster after zoom on reveal",
    });
    const late = mock.fn();
    task.onContinue(late);
    assert.equal(late.mock.callCount(), 0);
    assert.equal(steps.mock.callCount(), 0);
    assert.equal(canvas.width, 0);
    assert.ok(page.canvas.isConnected && page.canvas !== canvas, "Only the new canvas is live");
  });

  it("cancels a parked draw on close without resuming the renderer", async () => {
    const { task, canvas, steps } = await coverDuringDraw();
    const cancel = mock.method(task, "cancel");
    await viewer.destroy();
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(steps.mock.callCount(), 0);
    assert.equal(canvas.width, 0);
    assert.ok(!page.renderTask, "The closed page released its task");
  });

  it("rechecks visibility when a released text request wakes after a tab switch", async () => {
    const pane = lumine.workspace.paneForItem(viewer);
    const other = await lumine.workspace.open(undefined, { activateItem: false });
    await pauseAtLink();
    const stream = mock.method(page.pdfPage, "streamTextContent");
    scheduler.reset();
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    assert.equal(stream.mock.callCount(), 0);
    assert.ok(scheduler.pending.has(page.textLayer));
    pane.activateItem(viewer);
    await conditionPromise(() => page.div.querySelector(".endOfContent"), "resumed text");
    assert.equal(stream.mock.callCount(), 1);
  });

  it("parks pending text and canvas requests while another tab owns the pane", async () => {
    const pane = lumine.workspace.paneForItem(viewer);
    const other = await lumine.workspace.open(undefined, { activateItem: false });
    await pauseAtLink();
    const canvas = page.canvas;
    const stream = mock.method(page.textLayer.pdfPage, "streamTextContent");
    pane.activateItem(other);
    assert.equal(viewer.paneInactive, true);
    const visible = mock.method(viewer.pdfViewer, "_getVisiblePages");
    // Both the quiet timer and a completed draw can arrive after the switch.
    scheduler.reset();
    viewer.pdfViewer.renderingQueue.renderHighestPriority();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(stream.mock.callCount(), 0);
    assert.equal(visible.mock.callCount(), 0);
    assert.equal(scheduler.frame.pending, false);
    pane.activateItem(viewer);
    await conditionPromise(
      () => page.div.querySelector('.annotationLayer a[href="https://example.org/6"]'),
      "deferred link after tab return",
    );
    assert.ok(page.canvas === canvas, "Returning preserves the original canvas");
    assert.equal(scheduler.pending.size, 0);
  });

  it("does not defer a single jump or text needed by an active search", async () => {
    viewer.viewport.scrollTop = page.div.offsetTop;
    viewer.viewport.dispatchEvent(new Event("scroll"));
    assert.equal(scheduler.timer, null);
    await viewer.getSearchAdapter().search({ findPattern: "integration" });
    const target = viewer.pdfViewer.getPageView(13);
    const settle = mock.method(scheduler, "reset", () => {});
    scrollTo(target);
    await conditionPromise(
      () => target.div.querySelector(".highlight"),
      "highlight during a fling",
    );
    assert.equal(scheduler.pending.size, 0);
    settle.mock.restore();
  });

  it("resumes a visible layer even when rapid input continues", async () => {
    await pauseAtLink();
    const start = performance.now();
    scheduler.didScroll(start);
    for (let i = 1; i <= 10; i++) {
      viewer.viewport.scrollTop = page.div.offsetTop + (i % 2) * 400;
      scheduler.didScroll(start + i * 50);
    }
    assert.equal(scheduler.pending.has(page.textLayer), false);
    await conditionPromise(() => page.div.querySelector(".endOfContent"), "live text at the stop");
  });

  it("resumes the visible page first and drains the rest across frames", async () => {
    const settle = mock.method(scheduler, "reset", () => {});
    scrollTo(page);
    await conditionPromise(
      () => scheduler.pending.has(page.textLayer) && scheduler.pending.size >= 2,
      "deferred visible page and its neighbor",
    );
    const count = scheduler.pending.size;
    settle.mock.restore();
    scheduler.reset();
    assert.equal(scheduler.pending.has(page.textLayer), false);
    assert.equal(scheduler.pending.size, count - 1);
    assert.equal(scheduler.frame.pending, true);
    await window.waitForFrames(() => scheduler.pending.size === 0, {
      description: "the text queue to drain",
    });
    assert.equal(scheduler.frame.pending, false);
  });

  it("automatically releases waiting layers at rest and does not revisit them after a reload", async () => {
    scrollTo(page);
    assert.notEqual(scheduler.timer, null);
    await conditionPromise(
      () => scheduler.timer == null && page.div.querySelector(".endOfContent"),
      "automatic text layer release",
    );
    const previous = page;
    page = viewer.pdfViewer.getPageView(14);
    await pauseAtLink();
    await viewer.reload();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer .endOfContent"),
      "text layer of the replacement document",
    );
    assert.equal(previous.div.isConnected, false);
    assert.equal(page.div.isConnected, false);
    assert.equal(scheduler.pending.size, 0);
    assert.notEqual(viewer.pdfViewer.getPageView(14), page);
  });

  it("discards deferred work when the page buffer evicts a sheet", async () => {
    await pauseAtLink();
    const retired = page.textLayer;
    const stream = mock.method(retired.pdfPage, "streamTextContent");
    page.destroy();
    assert.equal(scheduler.pending.has(retired), false);
    scheduler.reset();
    await window.flushMicrotasks();
    assert.equal(stream.mock.callCount(), 0);
    assert.equal(retired.div.isConnected, false);
  });

  it("does not render a stale viewport after Ctrl+wheel interrupts rapid scrolling", async () => {
    await pauseAtLink();
    const render = mock.method(page.textLayer.pdfPage, "streamTextContent");
    const bounds = viewer.viewport.getBoundingClientRect();
    await viewer.handleWheel(
      new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -120,
        cancelable: true,
        clientX: bounds.left + 400,
        clientY: bounds.top + 300,
      }),
    );
    await conditionPromise(() => page.div.querySelector(".endOfContent"), "zoomed selectable text");
    assert.equal(page.div.querySelectorAll(".textLayer").length, 1);
    assert.equal(scheduler.pending.size, 0);
    assert.equal(render.mock.callCount(), 1);
  });

  it("releases deferred work during teardown without starting extraction", async () => {
    await pauseAtLink();
    const stream = mock.method(page.textLayer.pdfPage, "streamTextContent");
    await viewer.destroy();
    assert.equal(scheduler.pending.size, 0);
    assert.equal(scheduler.timer, null);
    assert.equal(stream.mock.callCount(), 0);
  });
});
