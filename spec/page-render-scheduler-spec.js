const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("PDF text layers during rapid scrolling", () => {
  let directory, viewer, scheduler, page;

  beforeEach(async () => {
    jasmine.useRealClock();
    const main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-layers-"));
    const file = path.join(directory, "sheets.pdf");
    const pdf = createPdf({ pages: 24 });
    // Keep the content stream length and cross-reference offsets intact.
    const label = "PDF integration page 6";
    pdf.write("https://example.org/6".padEnd(label.length), pdf.indexOf(label), "ascii");
    fs.writeFileSync(file, pdf);
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    const settle = spyOn(scheduler, "reset").and.stub();
    scrollTo(page);
    await conditionPromise(() => scheduler.pending.has(page.textLayer), "deferred PDF text");
    settle.and.callThrough();
    expect(page.canvas.isConnected).toBeTrue();
    expect(page.div.querySelector(".textLayer")).toBeNull();
  }

  it("only preloads one neighbor in the direction of rapid movement", async () => {
    const pages = Array.from({ length: 5 }, (_, index) => ({ id: index + 1 }));
    const viewport = { scrollTop: 0, clientHeight: 700 };
    const pending = Promise.withResolvers();
    const getPage = jasmine.createSpy("getPage").and.returnValue(pending.promise);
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
      expect(getPage).not.toHaveBeenCalled();
      viewport.scrollTop = 500;
      queue.didScroll(32);
      queue.prepare(pages[1]);
      queue.prepare(pages[2]);
      expect(getPage).toHaveBeenCalledOnceWith(3);
      pending.reject(new Error("Page not available"));
      await window.flushMicrotasks();
      getPage.and.resolveTo({});
      viewport.scrollTop = 100;
      queue.didScroll(48);
      queue.prepare(pages[0]);
      queue.prepare(pages[1]);
      expect(getPage.calls.allArgs()).toEqual([[3], [1]]);
      expect(pages[0].pdfPage).toBeUndefined();
    } finally {
      queue.reset();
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
    expect(viewer.getSelectedText().trim()).toBe("https://example.org/6");
    document.getSelection().removeAllRanges();
    await viewer.getSearchAdapter().search({ findPattern: "example.org" });
    await conditionPromise(() => page.div.querySelector(".highlight"), "deferred text highlight");
    expect(page.canvas).toBe(canvas);
    expect(scheduler.pending.size).toBe(0);
  });

  it("does not defer a single jump or text needed by an active search", async () => {
    viewer.viewport.scrollTop = page.div.offsetTop;
    viewer.viewport.dispatchEvent(new Event("scroll"));
    expect(scheduler.timer).toBeNull();
    await viewer.getSearchAdapter().search({ findPattern: "integration" });
    const target = viewer.pdfViewer.getPageView(13);
    const settle = spyOn(scheduler, "reset").and.stub();
    scrollTo(target);
    await conditionPromise(
      () => target.div.querySelector(".highlight"),
      "highlight during a fling",
    );
    expect(scheduler.pending.size).toBe(0);
    settle.and.callThrough();
  });

  it("resumes a visible layer even when rapid input continues", async () => {
    await pauseAtLink();
    const start = performance.now();
    scheduler.didScroll(start);
    for (let i = 1; i <= 10; i++) {
      viewer.viewport.scrollTop = page.div.offsetTop + (i % 2) * 400;
      scheduler.didScroll(start + i * 50);
    }
    expect(scheduler.pending.has(page.textLayer)).toBeFalse();
    await conditionPromise(() => page.div.querySelector(".endOfContent"), "live text at the stop");
  });

  it("resumes the visible page first and drains the rest across frames", async () => {
    const settle = spyOn(scheduler, "reset").and.stub();
    scrollTo(page);
    await conditionPromise(
      () => scheduler.pending.has(page.textLayer) && scheduler.pending.size >= 2,
      "deferred visible page and its neighbor",
    );
    const count = scheduler.pending.size;
    settle.and.callThrough();
    scheduler.reset();
    expect(scheduler.pending.has(page.textLayer)).toBeFalse();
    expect(scheduler.pending.size).toBe(count - 1);
    expect(scheduler.frame.pending).toBeTrue();
    await window.waitForFrames(() => scheduler.pending.size === 0, {
      description: "the text queue to drain",
    });
    expect(scheduler.frame.pending).toBeFalse();
  });

  it("automatically releases waiting layers at rest and does not revisit them after a reload", async () => {
    scrollTo(page);
    expect(scheduler.timer).not.toBeNull();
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
    expect(previous.div.isConnected).toBeFalse();
    expect(page.div.isConnected).toBeFalse();
    expect(scheduler.pending.size).toBe(0);
    expect(viewer.pdfViewer.getPageView(14)).not.toBe(page);
  });

  it("discards deferred work when the page buffer evicts a sheet", async () => {
    await pauseAtLink();
    const retired = page.textLayer;
    const stream = spyOn(retired.pdfPage, "streamTextContent").and.callThrough();
    page.destroy();
    expect(scheduler.pending.has(retired)).toBeFalse();
    scheduler.reset();
    await window.flushMicrotasks();
    expect(stream).not.toHaveBeenCalled();
    expect(retired.div.isConnected).toBeFalse();
  });

  it("does not render a stale viewport after Ctrl+wheel interrupts rapid scrolling", async () => {
    await pauseAtLink();
    const render = spyOn(page.textLayer.pdfPage, "streamTextContent").and.callThrough();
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
    expect(page.div.querySelectorAll(".textLayer").length).toBe(1);
    expect(scheduler.pending.size).toBe(0);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("releases deferred work during teardown without starting extraction", async () => {
    await pauseAtLink();
    const stream = spyOn(page.textLayer.pdfPage, "streamTextContent").and.callThrough();
    await viewer.destroy();
    expect(scheduler.pending.size).toBe(0);
    expect(scheduler.timer).toBeNull();
    expect(stream).not.toHaveBeenCalled();
  });
});
