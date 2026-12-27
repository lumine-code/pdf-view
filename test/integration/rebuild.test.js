const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF viewing while a compiler replaces its output", () => {
  let main, PdfDocument, viewer, directory, subscriptions, gates;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-rebuild-"));
    subscriptions = new CompositeDisposable();
    gates = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    PdfDocument = require("../../lib/document");
    lumine.config.set("pdf-view.autoRefresh", false);
  });

  afterEach(async () => {
    for (const release of gates) release();
    subscriptions.dispose();
    if (viewer) {
      const observation = viewer.fileObservation;
      await viewer.destroy();
      await observation.closed;
      viewer = null;
    }
    await lumine.packages.deactivatePackage("pdf-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Unsafe PDF rebuild fixture cleanup.");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function open() {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(
      file,
      createPdf({
        pages: 12,
        pagePadding: 1024 * 1024,
        pageTreeGroupSize: 1,
        outline: [{ title: "Middle", page: 6, dest: "middle" }],
      }),
    );
    viewer = main.createViewer(file);
    viewer.element.style.cssText = "position:absolute;width:900px;height:600px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await rendered(1);
    await viewer.fileObservation.ready;
    // A small all-in-memory PDF cannot reproduce a compiler corrupting a later
    // range read. Keep most bytes and the target pages unloaded at this point.
    assert.ok(viewer.document.bytesRead < viewer.document.size / 2);
    assert.equal(viewer.pdfViewer.getPageView(6).pdfPage, null);
    return file;
  }

  async function rendered(pageNumber) {
    await conditionPromise(
      () => viewer.pdfViewer.getPageView(pageNumber - 1)?.renderingState === 3,
      `PDF page ${pageNumber} rendered from disk ranges`,
      15000,
    );
    const page = await viewer.pdfDocument.getPage(pageNumber);
    const text = await page.getTextContent();
    assert.ok(
      text.items
        .map((item) => item.str)
        .join(" ")
        .includes(`page ${pageNumber}`),
    );
  }

  function scrollToPage(pageNumber) {
    const page = viewer.pdfViewer.getPageView(pageNumber - 1);
    viewer.viewport.scrollTop = page.div.offsetTop + 5;
    viewer.viewport.dispatchEvent(new Event("scroll"));
    viewer.pdfViewer.update();
  }

  function compiler(file, observeBuilding) {
    const events = new Emitter();
    const sourcePath = path.join(directory, "document.tex");
    let building = false;
    const payload = {
      id: "rebuild-fixture",
      name: "Rebuild fixture",
      resolveSource: async (pdfPath) => (pdfPath === file ? sourcePath : null),
      canBuild: () => !building,
      build: () => null,
      canToggleCompileOnSave: () => false,
      isCompileOnSaveEnabled: () => false,
      toggleCompileOnSave: () => null,
      isBuilding: (pdfPath) => building && pdfPath === file,
      observeBuilding,
      onDidChangeBuilds: (callback) => events.on("builds", callback),
      onDidChangeSources: (callback) => events.on("sources", callback),
    };
    subscriptions.add(events, main.consumePdfBuildProvider(payload));
    return (active) => {
      building = active;
      events.emit("builds");
    };
  }

  it(
    "keeps both visible sheets in place until the replacement has painted both",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = await open();
      const building = compiler(file);
      const { pdfViewer, viewport, eventBus, pdfDocument } = viewer;
      viewer.setScale(1.25);
      const page = (number) => pdfViewer.getPageView(number - 1);
      viewport.scrollTop = page(7).div.offsetTop - 260;
      viewport.scrollLeft = 35;
      pdfViewer.update();
      await rendered(6);
      await rendered(7);
      const old = [page(6).canvas, page(7).canvas];
      const before = old.map((canvas) => canvas.getBoundingClientRect().toJSON());
      const { scrollWidth, scrollHeight, scrollLeft, scrollTop } = viewport;
      const checkPreview = () => {
        assert.equal(getComputedStyle(viewport).opacity, "0");
        assert.equal(viewer.pageClip.inert, true);
        for (const [index, canvas] of old.entries()) {
          assert.equal(canvas.isConnected, true);
          assert.equal(canvas.closest(".pdf-view-reload-preview")?.inert, true);
          assert.deepEqual(canvas.getBoundingClientRect().toJSON(), before[index]);
        }
      };

      // Let several real frames pass during positioning, then hold the less
      // visible sheet independently of the first replacement canvas.
      const { promise, resolve } = Promise.withResolvers();
      gates.push(resolve);
      const geometry = viewer.ensurePageGeometry.bind(viewer);
      const positioning = mock.method(viewer, "ensurePageGeometry", async (number) => {
        await promise;
        return geometry(number);
      });
      const queue = pdfViewer.renderingQueue;
      const render = queue.renderView.bind(queue);
      const drawing = mock.method(queue, "renderView", (sheet) =>
        sheet.id === 6 ? false : render(sheet),
      );
      const started = [];
      eventBus.on("pagerender", ({ pageNumber }) => {
        if (viewer.pdfDocument !== pdfDocument) started.push(pageNumber);
      });
      const locations = [];
      subscriptions.add(
        viewer.onDidChangeView(({ location }) => {
          if (location) locations.push(location.pageNumber);
        }),
      );
      lumine.config.set("pdf-view.autoRefresh", true);
      building(true);
      fs.writeFileSync(file, createPdf({ pages: 10 }));
      building(false);
      await conditionPromise(() => positioning.mock.callCount() > 0, "reload positioning", 10000);
      for (let frame = 0; frame < 3; frame++) {
        await new Promise(requestAnimationFrame);
        checkPreview();
        assert.equal(viewport.scrollWidth, scrollWidth);
        assert.equal(viewport.scrollHeight, scrollHeight);
        assert.equal(viewport.scrollLeft, scrollLeft);
        assert.equal(viewport.scrollTop, scrollTop);
      }
      assert.ok(!started.includes(1));
      assert.ok(!locations.includes(1));
      resolve();
      await viewer.whenReady();
      await rendered(7);
      checkPreview();
      assert.equal(started[0], 7);
      drawing.mock.restore();
      pdfViewer.update();
      await rendered(6);
      assert.ok(viewport.scrollHeight < scrollHeight);
      assert.equal(viewer.pageClip.inert, false);
      assert.equal(getComputedStyle(viewport).opacity, "1");
      assert.equal(
        old.every((canvas) => !canvas.isConnected),
        true,
      );
      assert.ok(!locations.includes(1));
      for (const [index, number] of [6, 7].entries()) {
        const rect = page(number).canvas.getBoundingClientRect();
        assertClose(rect.top, before[index].top, 0);
        assertClose(rect.left, before[index].left, 0);
      }
    },
  );

  it(
    "keeps uncached pages readable through truncation, deletion and rewriting until the build finishes",
    { timeout: 60000 },
    async ({ mock }) => {
      const file = await open();
      const building = compiler(file);
      const previous = viewer.document;
      const reportError = mock.method(viewer, "showError");
      const consoleError = mock.method(console, "error");
      const reload = mock.method(viewer, "reload");
      lumine.config.set("pdf-view.autoRefresh", true);
      building(true);
      assert.equal(viewer.builds.size, 1);

      const before = previous.rangesRead;
      fs.truncateSync(file, 0);
      scrollToPage(4);
      await rendered(4);
      assert.ok(previous.rangesRead > before);

      fs.unlinkSync(file);
      await viewer.linkService.goToDestination("middle");
      await rendered(7);
      assert.equal(viewer.getCurrentPage(), 7);

      fs.writeFileSync(file, createPdf({ pages: 2 }));
      scrollToPage(9);
      await rendered(9);
      assert.equal(viewer.document, previous);
      assert.equal(previous.closed, false);
      assert.equal(reload.mock.callCount(), 0);
      assert.equal(reportError.mock.callCount(), 0);
      assert.equal(consoleError.mock.callCount(), 0);

      building(false);
      await conditionPromise(
        () => reload.mock.callCount() === 1,
        "finished build automatic reload",
        15000,
      );
      await reload.mock.calls.at(-1).result;
      assert.notEqual(viewer.document, previous);
      assert.equal(viewer.getPageCount(), 2);
      assert.equal(previous.closed, true);
      await rendered(2);
      assert.equal(reportError.mock.callCount(), 0);
      assert.equal(consoleError.mock.callCount(), 0);
    },
  );

  it(
    "keeps the PDF through a profile-wide write and reloads despite unchanged activity events",
    { timeout: 60000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      const reload = mock.method(viewer, "reload");
      let updateActivity;
      const building = compiler(file, (pdfPath, callback) => {
        assert.equal(pdfPath, file);
        updateActivity = callback;
        return new Disposable();
      });
      lumine.config.set("pdf-view.autoRefresh", true);
      const changed = new Promise((resolve) => subscriptions.add(viewer.onDidChangeFile(resolve)));
      fs.truncateSync(file, 0);
      await changed;
      await window.timeoutPromise(500);
      assert.equal(viewer.document, previous);
      assert.equal(reload.mock.callCount(), 0);

      updateActivity(true);
      fs.writeFileSync(file, createPdf({ pages: 2 }));
      assert.equal(reload.mock.callCount(), 0);
      const repeatedEvents = setInterval(() => building(false), 75);
      try {
        updateActivity(false);
        await conditionPromise(
          () => reload.mock.callCount() === 1,
          "reload after shared writer",
          3000,
        );
        await reload.mock.calls.at(-1).result;
      } finally {
        clearInterval(repeatedEvents);
      }
      assert.notEqual(viewer.document, previous);
      assert.equal(viewer.getPageCount(), 2);
    },
  );

  it(
    "recovers silently when a compiler finishes writing without another file event",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      scrollToPage(4);
      await rendered(4);
      const reportError = mock.method(viewer, "showError");
      const reload = mock.method(viewer, "reload");
      lumine.config.set("pdf-view.autoRefresh", true);
      fs.writeFileSync(file, "%PDF-1.7\n");
      await conditionPromise(() => reload.mock.callCount(), "automatic reload", 10000);
      await assert.rejects(reload.mock.calls[0].result, { name: "InvalidPDFException" });
      assert.equal(viewer.document, previous);
      assert.equal(viewer.statusElement.hidden, true);
      assert.equal(await viewer.whenReady(), viewer);

      // The first write was observed, but the final notification is lost.
      viewer.fileObservation.dispose();
      await viewer.fileObservation.closed;
      fs.writeFileSync(file, createPdf({ pages: 6 }));
      await conditionPromise(() => previous.closed, "automatic recovery", 10000);
      await rendered(4);
      assert.equal(viewer.getPageCount(), 6);
      assert.equal(viewer.getCurrentPage(), 4);
      assert.equal(viewer.statusElement.hidden, true);
      assert.equal(reportError.mock.callCount(), 0);
    },
  );

  it(
    "reports a persistently invalid replacement once and detects a late repair without reparsing it repeatedly",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      viewer.fileObservation.dispose();
      await viewer.fileObservation.closed;
      const reload = mock.method(viewer, "reload");
      lumine.config.set("pdf-view.autoRefresh", true);
      fs.truncateSync(file);
      viewer.scheduleRefresh();
      await conditionPromise(() => viewer.error, "persistent reload failure", 10000);
      assert.equal(viewer.document, previous);
      assert.match(viewer.statusElement.textContent, /Showing the previous version/);
      assert.equal(reload.mock.callCount(), 3);

      fs.writeFileSync(file, createPdf({ pages: 2 }));
      await conditionPromise(() => previous.closed, "late replacement", 12000);
      assert.equal(reload.mock.callCount(), 4);
      assert.equal(viewer.error, null);
      assert.equal(viewer.statusElement.hidden, true);
      assert.equal(viewer.getPageCount(), 2);
    },
  );

  it(
    "keeps the displayed generation usable while a replacement is pending and freezes the replacement's bytes too",
    { timeout: 60000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      const consoleError = mock.method(console, "error");
      let release, candidate;
      const released = new Promise((resolve) => (release = resolve));
      gates.push(release);
      const originalOpen = PdfDocument.prototype.open;
      mock.method(PdfDocument.prototype, "open", async function (...args) {
        const pdf = await originalOpen.apply(this, args);
        if (this.filePath === file && this !== previous) {
          candidate = this;
          await released;
        }
        return pdf;
      });
      fs.writeFileSync(
        file,
        createPdf({ pages: 3, pagePadding: 1024 * 1024, pageTreeGroupSize: 1 }),
      );
      const pending = viewer.reload();
      await conditionPromise(() => candidate, "parsed replacement waiting to be installed", 15000);
      fs.truncateSync(file, 0);
      scrollToPage(7);
      await rendered(7);
      assert.equal(viewer.document, previous);
      assert.equal(previous.closed, false);

      release();
      await pending;
      assert.equal(viewer.document, candidate);
      assert.equal(viewer.getPageCount(), 3);
      assert.equal(previous.closed, true);
      viewer.goToPage(2);
      await rendered(2);
      assert.equal(viewer.error, null);
      assert.equal(consoleError.mock.callCount(), 0);
    },
  );

  it(
    "finishes an old page's in-flight range after a successful swap without cancelling its worker underneath the viewer",
    { timeout: 60000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      const consoleError = mock.method(console, "error");
      const read = previous.read.bind(previous);
      let release,
        rangeStarted = false;
      const released = new Promise((resolve) => (release = resolve));
      gates.push(release);
      previous.read = async (...args) => {
        rangeStarted = true;
        await released;
        return read(...args);
      };
      scrollToPage(7);
      await conditionPromise(
        () => rangeStarted,
        "uncached old page waiting on a disk range",
        15000,
      );
      assert.ok(previous.pageRequests.size > 0);

      fs.writeFileSync(file, createPdf({ pages: 2 }));
      const pending = viewer.reload();
      await conditionPromise(
        () => viewer.document !== previous && viewer.getPageCount() === 2,
        "replacement installed while the previous page is still loading",
        15000,
      );
      assert.equal(previous.closed, false);
      release();
      await pending;
      await conditionPromise(() => previous.closed, "retired PDF worker cleanup", 15000);
      await rendered(2);
      assert.equal(consoleError.mock.callCount(), 0);
    },
  );

  it(
    "keeps reading previously uncached pages and destinations after a replacement fails to parse",
    { timeout: 60000 },
    async ({ mock }) => {
      const file = await open();
      const previous = viewer.document;
      const consoleError = mock.method(console, "error");
      fs.writeFileSync(file, "unfinished compiler output");
      await assert.rejects(viewer.reload());
      assert.equal(viewer.document, previous);
      assert.equal(previous.closed, false);
      assert.notEqual(viewer.error, null);

      const before = previous.rangesRead;
      scrollToPage(4);
      await rendered(4);
      await viewer.linkService.goToDestination("middle");
      await rendered(7);
      assert.ok(previous.rangesRead > before);
      assert.equal(viewer.getCurrentPage(), 7);
      assert.equal(consoleError.mock.callCount(), 0);

      fs.writeFileSync(file, createPdf({ pages: 2 }));
      await viewer.reload();
      assert.equal(viewer.getPageCount(), 2);
      assert.equal(previous.closed, true);
      assert.equal(viewer.error, null);
      await rendered(2);
      assert.equal(consoleError.mock.callCount(), 0);
    },
  );
});
