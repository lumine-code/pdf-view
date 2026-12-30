const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");
const PdfScrollmap = require("../../lib/scrollmap");
const MAX_DEPTH_CONFIG = `${require("../../package.json").name}.scrollmap.maxDepth`;

class FakeSimplemap {
  constructor() {
    this.element = document.createElement("div");
    this.items = [];
    this.destroyed = false;
  }
  setItems(items) {
    this.items = items;
  }
  destroy() {
    this.destroyed = true;
    this.element.remove();
  }
}

function watch(emitter, event, callback) {
  emitter.on(event, callback);
  return { dispose: () => emitter.off(event, callback) };
}

describe("PDF overview through scrollmap.widget", () => {
  let viewer,
    overview,
    events,
    searchEvents,
    navigation,
    publish,
    metrics,
    pageViews,
    previousDepth;

  beforeEach(({ mock }) => {
    previousDepth = lumine.config.get(MAX_DEPTH_CONFIG);
    lumine.config.unset(MAX_DEPTH_CONFIG);
    metrics = { width: 600, height: 400, total: 2000 };
    events = new EventEmitter();
    searchEvents = new EventEmitter();
    const element = document.createElement("div");
    element.style.cssText = "position:relative;width:600px;height:400px";
    const viewport = document.createElement("div");
    element.append(viewport);
    window.attachToDOM(element);
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, get: () => metrics.width },
      clientHeight: { configurable: true, get: () => metrics.height },
      scrollHeight: { configurable: true, get: () => metrics.total },
      scrollTop: { configurable: true, value: 200, writable: true },
    });
    const readGeometry = lumine.scrollbars.getGeometry.bind(lumine.scrollbars);
    mock.method(lumine.scrollbars, "getGeometry", (element) =>
      element === viewport
        ? (metrics.frozen ?? {
            verticalSize: 10,
            horizontalSize: 10,
            viewportWidth: metrics.width,
            viewportHeight: metrics.height,
            scrollWidth: metrics.width,
            scrollHeight: metrics.total,
          })
        : readGeometry(element),
    );
    viewport.getBoundingClientRect = () => ({
      top: 40,
      left: 0,
      width: metrics.width,
      height: metrics.height,
    });
    const positions = [
      { top: 0, height: 500 },
      { top: 500, height: 1000 },
      { top: 1500, height: 500 },
    ];
    pageViews = positions.map(({ top, height }) => {
      const div = document.createElement("div");
      viewport.append(div);
      div.getBoundingClientRect = () => ({
        top: 40 + top - viewport.scrollTop,
        height,
        width: 600,
      });
      return {
        div,
        viewport: {
          height,
          transform: [1, 0, 0, -1, 0, height],
          convertToViewportPoint: (x, y) => [x, height - y],
        },
      };
    });
    const pdfDocument = { numPages: 3, getPage: mock.fn() };
    viewer = {
      element,
      viewport,
      pdfDocument,
      eventBus: new EventEmitter(),
      pdfViewer: {
        currentScale: 1,
        pagesRotation: 0,
        getPageView: mock.fn((index) => pageViews[index]),
      },
      onDidLoad: (callback) => watch(events, "load", callback),
      onDidChangeView: (callback) => watch(events, "view", callback),
      onDidDestroy: (callback) => watch(events, "destroy", callback),
      searchAdapter: {
        highlightMatches: true,
        document: pdfDocument,
        matchedPages: [1],
        onDidUpdate: (callback) => watch(searchEvents, "update", callback),
        onDidChangeCurrentResult: (callback) => watch(searchEvents, "current", callback),
      },
    };
    navigation = {
      observeHeaders: mock.fn((_viewer, callback) => {
        publish = callback;
        callback([
          { level: 1, pageIndex: 0, resolvedDestination: [0, { name: "Fit" }], children: [] },
          {
            level: 2,
            pageIndex: 1,
            resolvedDestination: [1, { name: "XYZ" }, 0, 700, null],
            children: [],
          },
          { level: 7, pageIndex: 2, resolvedDestination: [2, { name: "Fit" }], children: [] },
        ]);
        return {
          dispose: () => {
            publish = null;
          },
        };
      }),
    };
  });

  afterEach(() => {
    overview?.destroy();
    if (previousDepth === undefined) lumine.config.unset(MAX_DEPTH_CONFIG);
    else lumine.config.set(MAX_DEPTH_CONFIG, previousDepth);
  });

  async function create(Widget = FakeSimplemap) {
    overview = new PdfScrollmap(viewer, Widget, navigation);
    await lumine.views.getNextUpdatePromise();
    return overview.simplemap;
  }

  function flushDocumentReads() {
    // Previews intentionally enqueue no measurement. Queue a read so the
    // assertion runs after a document update even when the editor is idle.
    return new Promise((resolve) => lumine.views.readDocument(resolve));
  }

  it("positions bookmarks from real page geometry without duplicating the native scroll thumb", async () => {
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    const widget = await create();
    assert.equal(navigation.observeHeaders.mock.calls[0].arguments[2].trackPosition, false);
    assert.equal(widget.element.parentNode, viewer.element);
    assert.equal(widget.element.classList.contains("pdf-view-scrollmap"), true);
    assert.equal(
      widget.items.some((item) => item.cls === "marker-pdf-viewport"),
      false,
    );
    assert.equal(
      widget.items.some((item) => item.end !== undefined),
      false,
    );
    const headings = widget.items.filter((item) => item.cls.startsWith("marker-pdf-h"));
    assert.deepEqual(
      headings.map((item) => item.prc),
      [0, 40],
    );
    assert.deepEqual(
      headings.map((item) => item.cls),
      ["marker-pdf-h1", "marker-pdf-h2"],
    );
    assert.equal(
      widget.items.every((item) => item.position === undefined),
      true,
    );
    assert.equal(widget.items.find((item) => item.cls === "marker-pdf-search").prc, 25);
    assert.equal(viewer.pdfDocument.getPage.mock.callCount(), 0);
  });

  it("uses the top edge of the rotated FitR rectangle for overview markers", async () => {
    const widget = await create();
    const destination = [0, { name: "FitR" }, 10, 100, 400, 450];
    publish([{ level: 1, pageIndex: 0, resolvedDestination: destination }]);
    for (const [rotation, convert] of [
      [180, (x, y) => [500 - x, y]],
      [270, (x, y) => [500 - y, 500 - x]],
    ]) {
      pageViews[0].viewport.convertToViewportPoint = convert;
      viewer.pdfViewer.pagesRotation = rotation;
      viewer.eventBus.emit("rotationchanging");
      await flushDocumentReads();
      assert.equal(widget.items[0].prc, 5);
    }
  });

  it("defaults to top-level headings and reacts to depth changes including zero for all levels", async () => {
    assert.equal(
      require("../../package.json").configSchema.scrollmap.properties.maxDepth.default,
      1,
    );
    const widget = await create();
    const headings = () => widget.items.filter((item) => item.cls.startsWith("marker-pdf-h"));
    assert.deepEqual(
      headings().map((item) => item.cls),
      ["marker-pdf-h1"],
    );
    lumine.config.set(MAX_DEPTH_CONFIG, 0);
    await lumine.views.getNextUpdatePromise();
    assert.deepEqual(
      headings().map((item) => item.cls),
      ["marker-pdf-h1", "marker-pdf-h2", "marker-pdf-h6"],
    );
    assert.deepEqual(
      headings().map((item) => item.prc),
      [0, 40, 75],
    );
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    await lumine.views.getNextUpdatePromise();
    assert.equal(headings().length, 2);
    assert.equal(navigation.observeHeaders.mock.callCount(), 1);
    assert.equal(viewer.pdfDocument.getPage.mock.callCount(), 0);
  });

  it("keeps markers unchanged while scrolling and drawing pages with the same geometry", async ({
    mock,
  }) => {
    const widget = await create();
    const previousItems = widget.items;
    const setItems = mock.method(widget, "setItems");
    viewer.pdfViewer.getPageView.mock.resetCalls();
    viewer.viewport.scrollTop = 400;
    for (let index = 0; index < 10; index++) events.emit("view", { location: {} });
    // Lazy page loading replaces a placeholder viewport even for identical sheets.
    for (const [index, page] of pageViews.entries()) {
      page.viewport = { ...page.viewport, transform: [...page.viewport.transform] };
      viewer.eventBus.emit("pagerendered", { pageNumber: index + 1, source: page });
    }
    await lumine.views.getNextUpdatePromise();
    assert.equal(setItems.mock.callCount(), 0);
    assert.equal(widget.items, previousItems);
    assert.equal(
      widget.items.some((item) => item.end !== undefined),
      false,
    );
    assert.equal(navigation.observeHeaders.mock.callCount(), 1);
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 0);
  });

  it("projects detached pages and keeps their markers while the mounted window moves", async ({
    mock,
  }) => {
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    viewer.pagesElement = viewer.viewport;
    viewer.viewport.replaceChildren(pageViews[2].div);
    const positions = [
      { top: 0, height: 590, width: 600, viewport: pageViews[0].viewport },
      { top: 600, height: 800, width: 600, viewport: pageViews[1].viewport },
    ];
    const position = mock.fn((index) => positions[index]);
    viewer.pageWindow = { active: true, revision: 1, position };
    const widget = await create();
    const setItems = mock.method(widget, "setItems");
    const markers = () => widget.items.map(({ prc }) => prc);
    assert.deepEqual(markers(), [0, 42, 30]);
    assert.equal(position.mock.callCount(), 2);
    viewer.viewport.replaceChildren(pageViews[0].div);
    viewer.viewport.scrollTop = 400;
    events.emit("view", { location: { pageNumber: 1 } });
    viewer.eventBus.emit("pagerendered", { pageNumber: 1, source: pageViews[0] });
    await flushDocumentReads();
    assert.equal(position.mock.callCount(), 2);
    assert.equal(setItems.mock.callCount(), 0);

    // Redistribute the same total height without mounting the matching page.
    positions[1] = { ...positions[1], top: 800, height: 500 };
    viewer.pageWindow.revision++;
    events.emit("view");
    await flushDocumentReads();
    assert.deepEqual(markers(), [0, 47.5, 40]);
    assert.equal(position.mock.callCount(), 4);
    assert.equal(setItems.mock.callCount(), 1);
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 0);
    assert.equal(viewer.pdfDocument.getPage.mock.callCount(), 0);

    viewer.pageWindow.active = false;
    viewer.viewport.replaceChildren(pageViews[1].div);
    events.emit("view");
    await flushDocumentReads();
    assert.deepEqual(markers(), [40, 25]);
    assert.equal(position.mock.callCount(), 4);
  });

  it("updates lazy bookmark coordinates even when the document height stays the same", async () => {
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    const widget = await create();
    const heading = () => widget.items.find((item) => item.cls === "marker-pdf-h2").prc;
    assert.equal(heading(), 40);
    const page = pageViews[1];
    page.viewport = {
      height: 1000,
      transform: [1, 0, 0, -1, 0, 1100],
      convertToViewportPoint: (x, y) => [x, 1100 - y],
    };
    viewer.eventBus.emit("pagerendered", { pageNumber: 2, source: page });
    await lumine.views.getNextUpdatePromise();
    assert.equal(heading(), 45);

    metrics.total = 2500;
    viewer.eventBus.emit("pagerendered", { pageNumber: 3, source: pageViews[2] });
    await lumine.views.getNextUpdatePromise();
    assert.equal(heading(), 36);
    assert.equal(widget.items.find((item) => item.cls === "marker-pdf-search").prc, 20);
  });

  it("reprojects an equally sized sheet after rotation or a single-page swap", async ({ mock }) => {
    viewer.pagesElement = viewer.viewport;
    viewer.viewport.replaceChildren(pageViews[0].div);
    const widget = await create();
    const setItems = mock.method(widget, "setItems");
    viewer.pdfViewer.pagesRotation = 180;
    viewer.eventBus.emit("rotationchanging");
    await lumine.views.getNextUpdatePromise();
    assert.equal(setItems.mock.callCount(), 1);
    assert.deepEqual(
      widget.items.map((item) => item.cls),
      ["marker-pdf-h1"],
    );

    viewer.viewport.replaceChildren(pageViews[1].div);
    events.emit("view", { location: { pageNumber: 2 } });
    await lumine.views.getNextUpdatePromise();
    assert.deepEqual(
      widget.items.map((item) => item.cls),
      ["marker-pdf-search"],
    );
  });

  it("holds pending search and geometry changes until the final zoom view", async ({ mock }) => {
    const widget = await create();
    const setItems = mock.method(widget, "setItems");
    viewer.pdfViewer.getPageView.mock.resetCalls();
    viewer.zoomAnimation = { active: true };
    viewer.searchAdapter.matchedPages = [2];
    searchEvents.emit("update");
    viewer.eventBus.emit("scalechanging");
    await flushDocumentReads();
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 0);
    assert.equal(setItems.mock.callCount(), 0);

    viewer.zoomAnimation.active = false;
    events.emit("view", { location: {} });
    await flushDocumentReads();
    assert.equal(setItems.mock.callCount(), 1);
    assert.equal(widget.items.find((item) => item.cls === "marker-pdf-search").prc, 75);
  });

  it("keeps vertical markers during width changes and waits for the committed fit", async ({
    mock,
  }) => {
    const widget = await create();
    const previousItems = widget.items;
    const setItems = mock.method(widget, "setItems");
    viewer.pdfViewer.getPageView.mock.resetCalls();
    metrics.width = 450;
    events.emit("view", { location: {} });
    await flushDocumentReads();
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 0);
    assert.equal(setItems.mock.callCount(), 0);

    viewer.previewScale = 1.15;
    metrics.total = 2300;
    events.emit("view", { location: {} });
    await flushDocumentReads();
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 0);
    assert.equal(setItems.mock.callCount(), 0);
    assert.equal(widget.items, previousItems);

    viewer.previewScale = null;
    viewer.pdfViewer.currentScale = 1.15;
    viewer.eventBus.emit("scalechanging");
    await flushDocumentReads();
    assert.equal(setItems.mock.callCount(), 1);
    assertClose(
      widget.items.find((item) => item.cls === "marker-pdf-search").prc,
      (500 / 2300) * 100,
      2,
    );
  });

  it("projects zoomed pages against the current scroll height before the scrollbar updates", async () => {
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    const widget = await create();
    const previousGeometry = lumine.scrollbars.getGeometry(viewer.viewport);
    metrics.frozen = previousGeometry;
    metrics.width = 360;
    metrics.total = 1200;
    pageViews[1].div.getBoundingClientRect = () => ({
      top: 40 + 320 - viewer.viewport.scrollTop,
      height: 600,
    });
    viewer.pdfViewer.currentScale = 0.6;
    viewer.eventBus.emit("scalechanging");
    await lumine.views.getNextUpdatePromise();

    assertClose(
      widget.items.find((item) => item.cls === "marker-pdf-h2").prc,
      (500 / 1200) * 100,
      2,
    );
    assertClose(
      widget.items.find((item) => item.cls === "marker-pdf-search").prc,
      (320 / 1200) * 100,
      2,
    );
  });

  it("drops stale document markers on reload and refreshes when hidden views become visible", async () => {
    const widget = await create();
    viewer.pdfDocument = { numPages: 3 };
    events.emit("load");
    await lumine.views.getNextUpdatePromise();
    assert.equal(widget.items.length, 0);
    publish([{ level: 1, pageIndex: 2, children: [] }]);
    await lumine.views.getNextUpdatePromise();
    assert.equal(widget.items[0].prc, 75);
    metrics.width = 0;
    events.emit("view");
    await lumine.views.getNextUpdatePromise();
    assert.deepEqual(widget.items, []);
    assert.equal(widget.element.style.visibility, "hidden");
    metrics.width = 600;
    events.emit("view");
    await lumine.views.getNextUpdatePromise();
    assert.equal(widget.items[0].prc, 75);
    assert.equal(widget.element.style.visibility, "");
  });

  it("defers queued and new bookmark measurements until a retained PDF returns", async () => {
    const widget = await create();
    const getPage = viewer.pdfViewer.getPageView.mock;
    getPage.resetCalls();
    publish([{ level: 1, pageIndex: 1 }]);
    viewer.element.setAttribute("data-pane-layout-inactive", "");
    await flushDocumentReads();
    publish([{ level: 1, pageIndex: 2 }]);
    await flushDocumentReads();
    assert.equal(getPage.callCount(), 0);
    viewer.element.removeAttribute("data-pane-layout-inactive");
    events.emit("view");
    await flushDocumentReads();
    assert.ok(getPage.callCount() > 0);
    assert.equal(widget.items[0].prc, 75);
  });

  it("processes only new matches and replaces each marker once the earlier page is known", async ({
    mock,
  }) => {
    metrics.height = 1;
    const widget = await create();
    const setItems = mock.method(widget, "setItems");
    const markers = () => widget.items.filter((item) => item.cls === "marker-pdf-search");
    const pages = viewer.searchAdapter.matchedPages;
    const read = mock.fn(() => 1);
    Object.defineProperty(pages, 0, { get: read });
    assert.deepEqual(
      markers().map(({ prc }) => prc),
      [25],
    );
    pages.push(2);
    searchEvents.emit("update");
    await flushDocumentReads();
    searchEvents.emit("current");
    await flushDocumentReads();
    assert.equal(setItems.mock.callCount(), 0);
    pages.push(0);
    searchEvents.emit("update");
    await flushDocumentReads();
    assert.equal(setItems.mock.callCount(), 1);
    assert.deepEqual(
      markers().map(({ prc }) => prc),
      [0],
    );
    assert.equal(read.mock.callCount(), 0);
    viewer.searchAdapter.matchedPages = [2];
    searchEvents.emit("update");
    await flushDocumentReads();
    assert.equal(setItems.mock.callCount(), 2);
    assert.deepEqual(
      markers().map(({ prc }) => prc),
      [75],
    );
  });

  it("positions new results after a pane move without remeasuring earlier results", async () => {
    const widget = await create();
    viewer.pdfViewer.getPageView.mock.resetCalls();
    viewer.viewport.getBoundingClientRect = () => ({ top: 100 });
    pageViews[2].div.getBoundingClientRect = () => ({
      top: 100 + 1500 - viewer.viewport.scrollTop,
      height: 500,
    });
    viewer.searchAdapter.matchedPages.push(2);
    searchEvents.emit("update");
    await flushDocumentReads();
    assert.equal(viewer.pdfViewer.getPageView.mock.callCount(), 1);
    assert.deepEqual(
      widget.items.filter((item) => item.cls === "marker-pdf-search").map(({ prc }) => prc),
      [25, 75],
    );
  });

  it("observes bounded markers for matching pages without requesting text", async () => {
    metrics.total = 5000000;
    metrics.height = 100;
    viewer.pdfDocument.numPages = 10000;
    viewer.searchAdapter.matchedPages = Array.from({ length: 10000 }, (_, index) => index);
    viewer.searchAdapter.pending = true;
    viewer.pdfViewer.getPageView.mock.mockImplementation((index) => ({
      div: {
        isConnected: true,
        getBoundingClientRect: () => ({
          top: 40 + index * 500 - viewer.viewport.scrollTop,
          height: 500,
        }),
      },
      viewport: { height: 500 },
    }));
    const widget = await create();
    const markers = widget.items.filter((item) => item.cls === "marker-pdf-search");
    assert.equal(markers.length, 100);
    assert.equal(
      markers.every((item) => item.position === undefined),
      true,
    );
    assert.equal(viewer.searchAdapter.pending, true);
    assert.ok(viewer.pdfViewer.getPageView.mock.callCount() <= 103);
    assert.equal(viewer.pdfDocument.getPage.mock.callCount(), 0);
    viewer.searchAdapter.highlightMatches = false;
    searchEvents.emit("update");
    await lumine.views.getNextUpdatePromise();
    assert.equal(
      widget.items.some((item) => item.cls === "marker-pdf-search"),
      false,
    );
  });

  it("cancels queued rendering and releases all subscriptions on provider withdrawal", async ({
    mock,
  }) => {
    const widget = await create();
    const render = mock.method(overview, "render");
    events.emit("view");
    overview.destroy();
    const schedule = mock.method(overview, "schedule", () => {});
    lumine.config.set(MAX_DEPTH_CONFIG, 1);
    await lumine.views.getNextUpdatePromise();
    assert.equal(render.mock.callCount(), 0);
    assert.equal(widget.destroyed, true);
    assert.equal(widget.element.parentNode, null);
    assert.equal(publish, null);
    assert.equal(events.listenerCount("view"), 0);
    assert.equal(searchEvents.listenerCount("update"), 0);
    assert.equal(viewer.eventBus.listenerCount("pagerendered"), 0);
    assert.equal(schedule.mock.callCount(), 0);
  });

  it("renders through the real widget supplied by the marker-backed service", async () => {
    lumine.config.set(MAX_DEPTH_CONFIG, 2);
    const markerWasActive = Boolean(lumine.packages.getActivePackage("marker"));
    const scrollmapWasActive = Boolean(lumine.packages.getActivePackage("scrollmap"));
    try {
      await lumine.packages.activatePackage("marker");
      const pack = await lumine.packages.activatePackage("scrollmap");
      // Match the PDF scrollport. A non-scrolling gutter has no mounted track.
      viewer.viewport.style.cssText = "position:absolute;inset:0;overflow:auto";
      overview = new PdfScrollmap(viewer, pack.mainModule.provideScrollmapWidget(), navigation);
      const widget = overview.simplemap;
      assert.notEqual(widget.canvas, null);
      assert.notEqual(widget.element.querySelector("canvas"), null);
      await window.waitForFrames(() => widget.element.isConnected && widget.drawnItems.length > 0, {
        description: "the PDF scrollport to mount its track and paint the markers",
      });
      assert.equal(
        widget.drawnItems.some((item) => item.cls === "marker-pdf-h2"),
        true,
      );
      assert.equal(
        widget.drawnItems.some((item) => item.cls === "marker-pdf-viewport"),
        false,
      );
      assert.equal(
        widget.drawnItems.some((item) => item.end !== undefined),
        false,
      );
    } finally {
      overview?.destroy();
      if (!scrollmapWasActive) await lumine.packages.deactivatePackage("scrollmap");
      if (!markerWasActive) await lumine.packages.deactivatePackage("marker");
    }
  });
});

describe("PDF scrollmap provider edges and pane ownership", () => {
  let main, directory, file, observations, leases;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-overview-owner-"));
    file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: 3, outline: [{ title: "First", page: 0 }] }));
    observations = new Set();
    leases = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("pdf-view");
    await Promise.all([...observations].map((observation) => observation.closed));
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error("Unsafe PDF overview fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function consume(Widget) {
    const lease = main.consumeScrollmapWidget(Widget);
    leases.push(lease);
    return lease;
  }

  function createViewer() {
    const viewer = main.createViewer(file);
    observations.add(viewer.fileObservation);
    return viewer;
  }

  it(
    "places a distant bookmark and search result before the real sheet is mounted",
    { timeout: 30000 },
    async () => {
      const count = 384;
      const index = count - 1;
      fs.writeFileSync(
        file,
        createPdf({
          pages: count,
          pageTreeGroupSize: 24,
          outline: [{ title: "Closing chapter", page: index, top: 792 }],
        }),
      );
      consume(FakeSimplemap);
      const viewer = createViewer();
      viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
      await lumine.workspace.open(viewer);
      await viewer.whenReady();
      const { pdfViewer, viewport } = viewer;
      const widget = main.owner.scrollmaps.get(viewer).simplemap;
      const marker = (name) => widget.items.find(({ cls }) => cls === name);
      assert.equal(viewer.pageWindow.active, true);
      await conditionPromise(() => marker("marker-pdf-h1"), "last PDF bookmark", 10000);
      assert.ok(pdfViewer.getPageView(index).div === null, "A bookmark needs no mounted page");
      await viewer.getSearchAdapter().search({ findPattern: `integration page ${count}` });
      await window.waitForFrames(() => marker("marker-pdf-search"), {
        description: "last PDF search result",
      });
      assert.ok(pdfViewer.getPageView(index).div === null, "A search needs no mounted page");
      const heading = marker("marker-pdf-h1").prc;
      const match = marker("marker-pdf-search").prc;
      await viewer.getSearchAdapter().selectNext({ mode: "center" });
      const sheet = pdfViewer.getPageView(index);
      await window.waitForFrames(
        () =>
          sheet.canvas?.isConnected &&
          !viewer.navigationPreview.layer &&
          sheet.div.querySelector(".highlight.selected"),
        {
          description: "selected result on the last PDF sheet",
        },
      );
      const top =
        sheet.div.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        viewport.clientTop +
        viewport.scrollTop;
      assertClose(heading, (top / viewport.scrollHeight) * 100, 2);
      assertClose(match, heading, 2);
    },
  );

  it("keeps one widget alive until the shared class's last edge retires", () => {
    class Widget extends FakeSimplemap {}
    const baseline = main.owner.scrollmapWidget;
    const first = consume(Widget);
    const viewer = createViewer();
    const overview = main.owner.scrollmaps.get(viewer);
    const second = consume(Widget);
    assert.equal(main.owner.scrollmaps.get(viewer), overview);
    assert.equal(viewer.element.querySelectorAll(".pdf-view-scrollmap").length, 1);
    first.dispose();
    assert.equal(main.owner.scrollmaps.get(viewer), overview);
    assert.equal(overview.simplemap.destroyed, false);
    second.dispose();
    assert.equal(overview.destroyed, true);
    assert.equal(overview.simplemap.element.parentNode, null);
    assert.equal(main.owner.scrollmapWidget, baseline);
    if (!baseline) assert.equal(main.owner.scrollmaps.has(viewer), false);
  });

  it("restores the latest surviving widget in A-B-A provider order", () => {
    class A extends FakeSimplemap {}
    class B extends FakeSimplemap {}
    const first = consume(A);
    const viewer = createViewer();
    const original = main.owner.scrollmaps.get(viewer);
    const middle = consume(B);
    assert.equal(original.destroyed, true);
    assert.equal(main.owner.scrollmaps.get(viewer).simplemap.constructor, B);
    const last = consume(A);
    assert.equal(main.owner.scrollmaps.get(viewer).simplemap.constructor, A);
    last.dispose();
    assert.equal(main.owner.scrollmaps.get(viewer).simplemap.constructor, B);
    middle.dispose();
    assert.equal(main.owner.scrollmaps.get(viewer).simplemap.constructor, A);
    assert.equal(viewer.element.querySelectorAll(".pdf-view-scrollmap").length, 1);
    first.dispose();
  });

  it("keeps a retired provider lease from changing a reactivated owner's maps", async () => {
    class Widget extends FakeSimplemap {}
    const oldLease = consume(Widget);
    const oldViewer = createViewer();
    const oldOwner = main.owner;
    const previous = oldOwner.scrollmaps.get(oldViewer);
    await lumine.packages.deactivatePackage("pdf-view");
    assert.equal(previous.destroyed, true);
    assert.equal(oldOwner.scrollmaps.size, 0);
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    consume(Widget);
    const viewer = createViewer();
    const current = main.owner.scrollmaps.get(viewer);
    oldLease.dispose();
    assert.equal(main.owner.scrollmaps.get(viewer), current);
    assert.equal(current.destroyed, false);
    assert.equal(viewer.element.querySelectorAll(".pdf-view-scrollmap").length, 1);
  });

  it(
    "owns independent widgets for real pane copies and removes only the closed copy's strip",
    { timeout: 15000 },
    async () => {
      class Widget extends FakeSimplemap {}
      consume(Widget);
      const original = createViewer();
      original.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
      await lumine.workspace.open(original);
      await original.whenReady();
      const result = await lumine.workspace.copyPaneItem(original, { splitDirection: "right" });
      const copy = result.item;
      observations.add(copy.fileObservation);
      copy.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
      copy.layoutChanged();
      await copy.whenReady();
      const originalMap = main.owner.scrollmaps.get(original);
      const copyMap = main.owner.scrollmaps.get(copy);
      assert.notEqual(copyMap, originalMap);
      assert.equal(copyMap.simplemap.element.parentNode, copy.element);
      assert.equal(originalMap.simplemap.element.parentNode, original.element);
      assert.equal(main.owner.scrollmaps.size, 2);
      await copy.destroy();
      assert.equal(copyMap.destroyed, true);
      assert.equal(main.owner.scrollmaps.has(copy), false);
      assert.equal(main.owner.scrollmaps.get(original), originalMap);
      assert.equal(originalMap.destroyed, false);
    },
  );

  it(
    "keeps the scrollmap track at the PDF edge throughout a pane resize",
    { timeout: 15000 },
    async () => {
      const workspace = lumine.workspace.getElement();
      const previousStyle = workspace.style.cssText;
      workspace.style.cssText = "position:fixed;left:0;top:0;width:800px;height:500px";
      try {
        const pane = lumine.workspace.getActivePane();
        const viewer = createViewer();
        await lumine.workspace.open(viewer, { pane });
        pane.splitRight({ activate: false });
        const track = lumine.scrollbars.getVerticalTrack(viewer.viewport);
        const rightEdge = (element) => element.getBoundingClientRect().right;
        await conditionPromise(
          () =>
            track.clientWidth > 0 && Math.abs(rightEdge(track) - rightEdge(viewer.viewport)) < 1,
          "shared PDF scrollbar track",
        );

        let previousEdge = rightEdge(viewer.viewport);
        for (const scale of [0.5, 2]) {
          pane.setFlexScale(scale);
          // Check the new layout before the scrollbar manager's next update.
          const edge = rightEdge(viewer.viewport);
          assert.notEqual(edge, previousEdge);
          assertClose(rightEdge(track), edge, 0);
          previousEdge = edge;
        }
      } finally {
        workspace.style.cssText = previousStyle;
      }
    },
  );
});
it("styles marker layers without requiring a particular overview renderer", async () => {
  const alreadyActive = Boolean(lumine.packages.getActivePackage("pdf-view"));
  await lumine.packages.activatePackage("pdf-view");
  try {
    for (const className of ["marker-pdf-h1", "marker-pdf-h2", "marker-pdf-search"]) {
      const probe = document.createElement("div");
      probe.className = `marker ${className}`;
      document.body.append(probe);
      try {
        probe.style.setProperty("--ui-site-color-1", "rgb(10, 20, 30)");
        probe.style.setProperty("--ui-site-color-2", "rgb(40, 50, 60)");
        const style = getComputedStyle(probe);
        assert.notEqual(style.backgroundColor, "rgba(0, 0, 0, 0)");
        assert.equal(style.opacity, "1");
        assert.ok(Number(style.zIndex) > 0);
      } finally {
        probe.remove();
      }
    }
  } finally {
    if (!alreadyActive) await lumine.packages.deactivatePackage("pdf-view");
  }
});
