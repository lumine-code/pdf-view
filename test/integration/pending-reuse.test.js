const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { CompositeDisposable, Emitter } = require("lumine");
const { createPdf } = require("../helpers/pdf-fixture");

describe("Native PDF pending pane item reuse", () => {
  let mock;
  let main, PdfDocument, directory, subscriptions, observations, gates, operations;

  beforeEach(async (t) => {
    mock = t.mock;

    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-pending-"));
    subscriptions = new CompositeDisposable();
    observations = new Set();
    gates = [];
    operations = new Set();
    lumine.config.set("core.allowPendingPaneItems", true);
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
    await activate();
  });

  afterEach(async () => {
    for (const gate of gates) gate.release();
    for (const viewer of main.viewers || []) observations.add(viewer.fileObservation);
    await lumine.packages.deactivatePackage("pdf-view");
    await Promise.allSettled([...operations]);
    subscriptions.dispose();
    await Promise.all([...observations].map((observation) => observation.closed));
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error("Unsafe PDF pending fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function activate() {
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    // Package teardown retires module identities; spies must use this generation.
    PdfDocument = require("../../lib/document");
    subscriptions.add(
      main.observeViewers((viewer) => {
        viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
        observations.add(viewer.fileObservation);
        subscriptions.add(viewer.onDidChangePath(() => observations.add(viewer.fileObservation)));
      }),
    );
  }

  function fixture(name, options = {}) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, createPdf(options));
    return file;
  }

  function track(operation) {
    operations.add(operation);
    operation.then(
      () => operations.delete(operation),
      () => operations.delete(operation),
    );
    return operation;
  }

  async function open(file, options = {}) {
    const viewer = await track(lumine.workspace.open(file, { pending: true, ...options }));
    await viewer.whenReady();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".page canvas"),
      "native PDF canvas",
      15000,
    );
    return viewer;
  }

  function holdLoadedDocument(file) {
    let release;
    const released = new Promise((resolve) => (release = resolve));
    const gate = { release, document: null };
    gates.push(gate);
    const original = PdfDocument.prototype.open;
    mock.method(PdfDocument.prototype, "open", async function (...args) {
      const pdf = await original.apply(this, args);
      if (this.filePath === file && !gate.document) {
        gate.document = this;
        await released;
      }
      return pdf;
    });
    return gate;
  }

  async function waitForCandidate(gate) {
    await conditionPromise(() => gate.document, "parsed replacement PDF before commit", 15000);
  }

  it("keeps the previous picture until the new preview tab content is painted", async () => {
    const viewer = await open(fixture("first.pdf"));
    const { pdfViewer, viewport } = viewer;
    const original = viewer.pagesElement.querySelector("canvas");
    const bounds = original.getBoundingClientRect().toJSON();
    const queue = pdfViewer.renderingQueue;
    const hold = mock.method(queue, "renderView", () => false);
    const next = fixture("second.pdf", { pages: 4 });
    await track(viewer.reusePendingDocument(next, "#page=3"));
    assert.equal(viewer.getCurrentPage(), 3);
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
      assert.ok(original.checkVisibility({ checkOpacity: true }), "No empty replacement frame");
      assert.deepEqual(original.getBoundingClientRect().toJSON(), bounds);
      assert.equal(getComputedStyle(viewport).opacity, "0");
    }
    hold.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(() => queue.isViewFinished(pdfViewer.getPageView(2)), {
      description: "destination sheet of the new preview",
    });
    assert.equal(original.isConnected, false);
    assert.equal(getComputedStyle(viewport).opacity, "1");
    assert.equal(viewer.pageClip.inert, false);
  });

  it(
    "retains the pane, tab position and native surface while updating the document address",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 4 });
      const second = fixture("second.pdf", { pages: 2 });
      const viewer = await open(first);
      const pane = lumine.workspace.paneForItem(viewer);
      const index = pane.getItems().indexOf(viewer);
      const { element, viewport, pagesElement, toolbar, pdfViewer, linkService } = viewer;
      const previousDocument = viewer.document;
      const previousObservation = viewer.fileObservation;
      await previousObservation.ready;
      const titleChanged = mock.fn();
      const pathChanged = mock.fn();
      const uriChanged = mock.fn();
      subscriptions.add(
        viewer.onDidChangeTitle(titleChanged),
        viewer.onDidChangePath(pathChanged),
        lumine.workspace.onDidChangePaneItemURI(uriChanged),
      );

      assert.equal(await open(second), viewer);

      assert.equal(lumine.workspace.paneForItem(viewer), pane);
      assert.equal(pane.getItems().indexOf(viewer), index);
      assert.equal(pane.getPendingItem(), viewer);
      assert.equal(pane.getActiveItem(), viewer);
      assert.equal(viewer.element, element);
      assert.equal(viewer.viewport, viewport);
      assert.equal(viewer.pagesElement, pagesElement);
      assert.equal(viewer.toolbar, toolbar);
      assert.equal(viewer.pdfViewer, pdfViewer);
      assert.equal(viewer.linkService, linkService);
      assert.equal(element.isConnected, true);
      assert.equal(viewer.getPath(), second);
      assert.equal(viewer.getURI(), second);
      assert.equal(viewer.getTitle(), "second.pdf");
      assert.equal(viewer.getPageCount(), 2);
      assert.equal(previousDocument.closed, true);
      assert.notEqual(viewer.fileObservation, previousObservation);
      await previousObservation.closed;
      await viewer.fileObservation.ready;
      assert.equal(viewer.fileObservation.path, second);
      assert.equal(titleChanged.mock.callCount(), 1);
      assertCalledWith(pathChanged, second);
      assertCalledWith(uriChanged, { item: viewer, pane, oldURI: first, newURI: second });
      assert.equal(
        Object.prototype.toString.call(viewer.document.task._worker.port),
        "[object Worker]",
      );
      assert.equal(element.querySelector("iframe"), null);
    },
  );

  it(
    "keeps existing search, navigation and build-service ownership on the reused item",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", {
        pages: 4,
        outline: [{ title: "Old bookmark", page: 3 }],
      });
      const second = fixture("second.pdf", {
        pages: 2,
        outline: [{ title: "New bookmark", page: 1, dest: "new" }],
      });
      const viewer = await open(first);
      const observed = mock.fn();
      const navigation = main.provideNavigationAdapter();
      const searchFactory = main.provideSearchAdapter();
      const search = searchFactory.getAdapterForItem(viewer);
      let headers = [];
      const buildEvents = new Emitter();
      const building = new Set();
      const buildService = {
        id: "fixture",
        name: "Fixture compiler",
        resolveSource: async () => null,
        canBuild: () => false,
        build: () => null,
        canToggleCompileOnSave: () => false,
        isCompileOnSaveEnabled: () => false,
        toggleCompileOnSave: () => null,
        isBuilding: (pdfPath) => building.has(pdfPath),
        onDidChangeBuilds: (callback) => buildEvents.on("builds", callback),
        onDidChangeSources: (callback) => buildEvents.on("sources", callback),
      };
      subscriptions.add(
        buildEvents,
        main.consumePdfBuildProvider(buildService),
        main.observeViewers(observed),
        navigation.observeHeaders(viewer, (value) => (headers = value)),
      );
      await search.search({ findPattern: "integration" });
      assert.equal(search.getResultCount(), 4);
      await conditionPromise(() => headers[0]?.text === "Old bookmark", "old PDF outline", 10000);

      assert.equal(await open(second), viewer);

      assert.equal(main.viewers.size, 1);
      assert.equal(observed.mock.callCount(), 1);
      assert.equal(main.viewerForTarget(viewer.viewport), viewer);
      assert.equal(navigation.handlesItem(viewer), true);
      assert.equal(searchFactory.getAdapterForItem(viewer), search);
      await conditionPromise(
        () => !search.isPending() && search.getResultCount() === 2,
        "retained search adapter on the replacement document",
        10000,
      );
      await conditionPromise(() => headers[0]?.text === "New bookmark", "new PDF outline", 10000);
      assert.equal(headers[0].filePath, second);
      await navigation.navigateTo(viewer, headers[0], { focus: false });
      assert.equal(viewer.getCurrentPage(), 2);
      building.add(first);
      buildEvents.emit("builds");
      assert.equal(viewer.builds.size, 0);
      building.add(second);
      buildEvents.emit("builds");
      assert.equal(viewer.builds.size, 1);
      building.delete(second);
      buildEvents.emit("builds");
      assert.equal(viewer.builds.size, 0);
    },
  );

  it(
    "resets to the configured zoom and opens the new PDF on page one with the current rotation",
    { timeout: 30000 },
    async () => {
      const viewer = await open(fixture("first.pdf", { pages: 5 }));
      viewer.setScale(1.25);
      lumine.commands.dispatch(viewer.viewport, "pdf-view:rotate-clockwise");
      viewer.goToPage(4);
      assert.equal(viewer.getCurrentPage(), 4);
      lumine.config.set("pdf-view.defaultZoom", "page-width");

      assert.equal(await open(fixture("second.pdf", { pages: 3 })), viewer);

      assert.equal(viewer.getCurrentPage(), 1);
      assert.equal(viewer.getViewState().scaleValue, "page-width");
      assert.equal(viewer.pdfViewer.pagesRotation, 90);
      assert.ok(viewer.viewport.scrollTop < 2);
    },
  );

  it(
    "applies a named destination at the new PDF's configured zoom",
    { timeout: 30000 },
    async () => {
      lumine.config.set("pdf-view.defaultZoom", "page-actual");
      const viewer = await open(fixture("first.pdf", { pages: 5 }));
      viewer.setScale(1.25);
      viewer.goToPage(4);
      const second = fixture("second file.pdf", {
        pages: 4,
        outline: [
          { title: "Target", page: 2, dest: "target", mode: "XYZ", coordinates: "40 210 null" },
        ],
      });
      const address = pathToFileURL(second);
      address.hash = "nameddest=target";

      assert.equal(await open(address.href), viewer);

      assert.equal(viewer.getURI(), `${second}#nameddest=target`);
      assert.equal(viewer.pdfViewer.currentScale, 1);
      await conditionPromise(
        () => viewer.location?.pageNumber === 3 && Math.abs(viewer.location.top - 210) < 2,
        "new PDF destination coordinates",
        10000,
      );
    },
  );

  it(
    "applies an explicit page and zoom from the replacement PDF URL",
    { timeout: 30000 },
    async () => {
      const viewer = await open(fixture("first.pdf", { pages: 4 }));
      await viewer.setScale("page-fit");
      const address = pathToFileURL(fixture("second.pdf", { pages: 4 }));
      address.hash = "page=2&zoom=150";
      const apply = mock.method(viewer, "applyHash");

      assert.equal(await open(address.href), viewer);

      assert.deepEqual(globalThis.callArgs(apply), [["#page=2&zoom=150"]]);
      assert.equal(viewer.getCurrentPage(), 2);
      assert.equal(viewer.getViewState().scaleValue, "1.5");
    },
  );

  it(
    "returns to the explicit fragment when reopening a file URL without reparsing the PDF",
    { timeout: 30000 },
    async () => {
      const file = fixture("document with spaces.pdf", { pages: 4 });
      const address = pathToFileURL(file);
      address.hash = "page=3";
      const options = { opener: "pdf-view", uriFragment: "#page=2" };
      const viewer = await open(address.href, options);
      const pdf = viewer.pdfDocument;
      const observation = viewer.fileObservation;
      const parse = mock.method(PdfDocument.prototype, "open");
      const reuse = mock.method(viewer, "reusePendingDocument");
      await viewer.goToPage(4);
      assert.equal(viewer.getCurrentPage(), 4);
      await lumine.workspace.open(viewer);
      assert.equal(viewer.getCurrentPage(), 4);

      assert.equal(await open(address.href, options), viewer);

      assert.equal(viewer.getURI(), `${file}#page=2`);
      assert.equal(viewer.getCurrentPage(), 2);
      assert.equal(viewer.pdfDocument, pdf);
      assert.equal(viewer.fileObservation, observation);
      assert.equal(parse.mock.callCount(), 0);
      assert.equal(reuse.mock.callCount(), 0);
    },
  );

  it(
    "opens another page from a different tab while the pending PDF is hidden",
    { timeout: 15000 },
    async () => {
      const file = fixture("linked.pdf", { pages: 4 });
      const source = await lumine.workspace.open();
      const pane = lumine.workspace.paneForItem(source);
      const first = await open(file, { pane, uriFragment: "#page=2" });
      assert.equal(pane.getPendingItem(), first);
      pane.activateItem(source);
      assert.equal(first.hasLayout(), false);

      const next = await open(file, { pane, uriFragment: "#page=3" });
      assert.equal(next.getCurrentPage(), 3);
      assert.equal(pane.getPendingItem(), next);
      assert.equal(pane.getActiveItem(), next);
      assert.deepEqual(pane.getItems(), [source, next]);

      pane.clearPendingItem();
      pane.activateItem(source);
      assert.equal(await open(file, { pane, uriFragment: "#page=3" }), next);
      assert.equal(pane.getPendingItem(), null);
    },
  );

  it(
    "opens a bookmark with a literal percent in new and replacement documents",
    { timeout: 30000 },
    async () => {
      const options = { pages: 4, outline: [{ title: "Half", dest: "50%", page: 1 }] };
      for (const name of ["first.pdf", "second.pdf"]) {
        const viewer = await open(fixture(name, options), { uriFragment: "#50%" });
        assert.equal(viewer.getCurrentPage(), 2);
      }
    },
  );

  it(
    "indexes each fragment immediately but applies only the latest requested destination",
    { timeout: 30000 },
    async () => {
      const file = fixture("fragment.pdf", { pages: 4 });
      const viewer = await open(file);
      const changed = mock.fn();
      const apply = mock.method(viewer, "applyHash");
      subscriptions.add(viewer.onDidChangeURI(changed));
      const earlier = viewer.setFile(file, "#page=2");
      assert.equal(lumine.workspace.getPaneItemForURI(file), undefined);
      assert.equal(lumine.workspace.getPaneItemForURI(file + "#page=2"), viewer);
      const later = viewer.setFile(file, "#page=3");
      await Promise.all([earlier, later]);
      assert.deepEqual(globalThis.callArgs(apply), [["#page=3"]]);
      assert.equal(viewer.getCurrentPage(), 3);
      assert.equal(lumine.workspace.getPaneItemForURI(file + "#page=2"), undefined);
      assert.equal(lumine.workspace.getPaneItemForURI(file + "#page=3"), viewer);
      const moved = fixture("moved.pdf", { pages: 4 });
      viewer.setPath(moved);
      assert.equal(lumine.workspace.getPaneItemForURI(file + "#page=3"), undefined);
      assert.equal(lumine.workspace.getPaneItemForURI(moved + "#page=3"), viewer);
      assert.deepEqual(globalThis.callArgs(changed), [
        [{ oldURI: file, newURI: file + "#page=2" }],
        [{ oldURI: file + "#page=2", newURI: file + "#page=3" }],
        [{ oldURI: file + "#page=3", newURI: moved + "#page=3" }],
      ]);
    },
  );

  it("keeps a permanent tab intact when another PDF is previewed", { timeout: 30000 }, async () => {
    const first = fixture("permanent.pdf");
    const viewer = await open(first, { pending: false });
    const pane = lumine.workspace.paneForItem(viewer);

    const preview = await open(fixture("preview.pdf"));

    assert.notEqual(preview, viewer);
    assert.equal(viewer.destroyed, false);
    assert.equal(viewer.getPath(), first);
    assert.ok(pane.getItems().includes(viewer));
    assert.equal(pane.getPendingItem(), preview);
  });

  for (const [label, options] of [
    ["split", { split: "right" }],
    ["background", { activateItem: false }],
    ["permanent", { pending: false }],
  ]) {
    it(
      `constructs a separate native viewer for a ${label} opening`,
      { timeout: 30000 },
      async () => {
        const first = fixture("first.pdf");
        const viewer = await open(first);
        const pane = lumine.workspace.paneForItem(viewer);
        const reuse = mock.method(viewer, "reusePendingDocument");
        const second = fixture("second.pdf", { pages: 2 });

        const next = await track(
          lumine.workspace.open(second, { pending: true, pane, ...options }),
        );

        assert.notEqual(next, viewer);
        assert.equal(reuse.mock.callCount(), 0);
        assert.equal(viewer.getPath(), first);
        if (label === "split") {
          assert.notEqual(lumine.workspace.paneForItem(next), pane);
          assert.equal(viewer.destroyed, false);
        }
        lumine.workspace.paneForItem(next).activateItem(next);
        next.layoutChanged();
        await next.whenReady();
        assert.equal(next.getPageCount(), 2);
        assert.equal(next.element.querySelector("iframe"), null);
      },
    );
  }

  it(
    "leaves the original document, address and watcher usable when the replacement PDF is invalid",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 3 });
      const viewer = await open(first);
      const pane = lumine.workspace.paneForItem(viewer);
      const previousDocument = viewer.pdfDocument;
      const previousObservation = viewer.fileObservation;
      const invalid = path.join(directory, "invalid.pdf");
      fs.writeFileSync(invalid, "not a PDF document");
      const uriChanged = mock.fn();
      subscriptions.add(viewer.onDidChangeURI(uriChanged));

      await assert.rejects(track(lumine.workspace.open(invalid, { pending: true })));

      assert.equal(viewer.pdfDocument, previousDocument);
      assert.equal(viewer.getPath(), first);
      assert.equal(viewer.getURI(), first);
      assert.equal(viewer.getTitle(), "first.pdf");
      assert.equal(viewer.fileObservation, previousObservation);
      assert.equal(uriChanged.mock.callCount(), 0);
      assert.equal(pane.getPendingItem(), viewer);
      assert.notEqual(viewer.pagesElement.querySelector("canvas"), null);
      lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
      assert.equal(viewer.getCurrentPage(), 3);
      await viewer.getSearchAdapter().search({ findPattern: "integration" });
      assert.equal(viewer.getSearchAdapter().getResultCount(), 3);
      assert.equal(await open(fixture("recovery.pdf", { pages: 2 })), viewer);
      assert.equal(viewer.getPageCount(), 2);
    },
  );

  it(
    "keeps the original PDF usable when the native viewer rejects installation",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 3 });
      const second = fixture("second.pdf", { pages: 2 });
      const viewer = await open(first);
      const pane = lumine.workspace.paneForItem(viewer);
      const previousDocument = viewer.document;
      const previousPdf = viewer.pdfDocument;
      const previousObservation = viewer.fileObservation;
      const previousCanvas = viewer.pagesElement.querySelector("canvas");
      const error = new Error("Native PDF installation failed");
      const install = viewer.pdfViewer.setDocument.bind(viewer.pdfViewer);
      const installation = mock.method(viewer.pdfViewer, "setDocument", (pdf) => {
        if (pdf && pdf !== previousPdf) throw error;
        return install(pdf);
      });
      const uriChanged = mock.fn();
      subscriptions.add(viewer.onDidChangeURI(uriChanged));

      await assert.rejects(track(lumine.workspace.open(second, { pending: true })), error);

      assert.equal(viewer.document, previousDocument);
      assert.equal(viewer.pdfDocument, previousPdf);
      assert.equal(previousDocument.closed, false);
      assert.equal(viewer.getPath(), first);
      assert.equal(viewer.getTitle(), "first.pdf");
      assert.equal(viewer.fileObservation, previousObservation);
      assert.equal(viewer.pagesElement.querySelector("canvas"), previousCanvas);
      assert.equal(pane.getPendingItem(), viewer);
      assert.equal(uriChanged.mock.callCount(), 0);
      lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
      assert.equal(viewer.getCurrentPage(), 3);
      await viewer.getSearchAdapter().search({ findPattern: "integration" });
      assert.equal(viewer.getSearchAdapter().getResultCount(), 3);
      installation.mock.restore();
      assert.equal(await open(second), viewer);
      assert.equal(viewer.getPageCount(), 2);
    },
  );

  it(
    "commits the newest PDF when an earlier parsed replacement finishes later",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 4 });
      const second = fixture("second.pdf", { pages: 2 });
      const third = fixture("third.pdf", { pages: 3 });
      const viewer = await open(first);
      const previousCanvas = viewer.pagesElement.querySelector("canvas");
      const previousObservation = viewer.fileObservation;
      const gate = holdLoadedDocument(second);
      const uriChanged = mock.fn();
      subscriptions.add(viewer.onDidChangeURI(uriChanged));
      const earlier = track(lumine.workspace.open(second, { pending: true }));
      await waitForCandidate(gate);
      assert.equal(viewer.getPath(), first);
      assert.equal(viewer.getPageCount(), 4);
      assert.equal(viewer.pagesElement.querySelector("canvas"), previousCanvas);
      assert.equal(viewer.fileObservation, previousObservation);
      lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
      assert.equal(viewer.getCurrentPage(), 4);

      assert.equal(await open(third), viewer);
      gate.release();

      assert.equal(await earlier, undefined);
      assert.equal(viewer.getPath(), third);
      assert.equal(viewer.getPageCount(), 3);
      assert.equal(uriChanged.mock.callCount(), 1);
      assert.equal(gate.document.closed, true);
      assert.equal(main.viewers.size, 1);
      assert.equal(viewer.fileObservation.path, third);
    },
  );

  it(
    "replaces an initial preview whose first worker result is still pending",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 3 });
      const second = fixture("second.pdf", { pages: 2 });
      const gate = holdLoadedDocument(first);
      const viewer = await track(lumine.workspace.open(first, { pending: true }));
      const initialReady = track(viewer.whenReady());
      const pane = lumine.workspace.paneForItem(viewer);
      const element = viewer.element;
      await waitForCandidate(gate);
      assert.equal(viewer.pdfDocument, undefined);
      let settled = false;
      const replacement = track(lumine.workspace.open(second, { pending: true }));
      replacement.then(
        () => (settled = true),
        () => (settled = true),
      );

      await conditionPromise(
        () => settled,
        "replacement PDF opens without waiting for the obsolete initial load",
        10000,
      );
      assert.equal(await replacement, viewer);
      await viewer.whenReady();
      assert.equal(viewer.getPath(), second);
      assert.equal(viewer.getPageCount(), 2);
      assert.equal(lumine.workspace.paneForItem(viewer), pane);
      assert.equal(viewer.element, element);
      assert.equal(pane.getPendingItem(), viewer);
      const pdf = viewer.pdfDocument;
      gate.release();
      await initialReady;
      assert.equal(gate.document.closed, true);
      assert.equal(viewer.pdfDocument, pdf);
      assert.equal(viewer.getPath(), second);
    },
  );

  it(
    "retires service navigation when a core preview replaces the same loading viewer",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", {
        pages: 3,
        outline: [{ title: "Original target", page: 2, dest: "target" }],
      });
      const second = fixture("second.pdf", {
        pages: 3,
        outline: [{ title: "Different target", page: 1, dest: "target" }],
      });
      const pane = lumine.workspace.getActivePane();
      const gate = holdLoadedDocument(first);
      const serviceOpening = track(
        main.providePdfView().open(first, { pending: true, pane, dest: "target" }),
      );
      await waitForCandidate(gate);
      const viewer = [...main.viewers][0];
      const initialReady = track(viewer.whenReady());
      const navigate = mock.method(viewer, "scrollToDestination");
      await conditionPromise(
        () => lumine.workspace.paneForItem(viewer) === pane && pane.getPendingItem() === viewer,
        "service's initial pending PDF placement",
        10000,
      );
      let settled = false;
      const replacement = track(lumine.workspace.open(second, { pending: true, pane }));
      replacement.then(
        () => (settled = true),
        () => (settled = true),
      );

      await conditionPromise(
        () => settled,
        "core preview replaces the service's loading PDF",
        10000,
      );
      assert.equal(await replacement, viewer);
      await viewer.whenReady();
      assert.equal(viewer.getPath(), second);
      assert.equal(viewer.getCurrentPage(), 1);
      const pdf = viewer.pdfDocument;
      gate.release();

      assert.equal(await serviceOpening, null);
      await initialReady;
      assert.equal(navigate.mock.callCount(), 0);
      assert.equal(viewer.pdfDocument, pdf);
      assert.equal(viewer.getPath(), second);
      assert.equal(viewer.getCurrentPage(), 1);
      assert.equal(viewer.destroyed, false);
    },
  );

  it(
    "settles an aborted layout wait and releases its waiter without a layout change",
    { timeout: 30000 },
    async () => {
      const first = fixture("first.pdf", { pages: 3 });
      const second = fixture("second.pdf", { pages: 2 });
      const viewer = await open(first);
      const pdf = viewer.pdfDocument;
      const observation = viewer.fileObservation;
      const controller = new AbortController();
      viewer.element.style.display = "none";
      const pending = track(
        lumine.workspace.open(second, { pending: true, signal: controller.signal }),
      );
      let settled = false;
      pending.then(
        () => (settled = true),
        () => (settled = true),
      );
      try {
        await conditionPromise(
          () => viewer.layoutWaiters.size > 0,
          "replacement PDF waiting for a visible layout",
          15000,
        );

        controller.abort();

        await conditionPromise(() => settled, "aborted PDF layout wait settles", 3000);
        assert.equal(await pending, undefined);
        assert.equal(viewer.layoutWaiters.size, 0);
        assert.equal(viewer.pdfDocument, pdf);
        assert.equal(viewer.getPath(), first);
        assert.equal(viewer.fileObservation, observation);
      } finally {
        viewer.element.style.display = "";
        viewer.layoutChanged();
      }
    },
  );

  for (const action of ["keep", "close", "abort"]) {
    it(
      `cancels a parsed preview before commit when the user chooses ${action}`,
      { timeout: 30000 },
      async () => {
        const first = fixture("first.pdf", { pages: 3 });
        const second = fixture("second.pdf", { pages: 2 });
        const viewer = await open(first);
        const pane = lumine.workspace.paneForItem(viewer);
        const previousDocument = viewer.pdfDocument;
        const gate = holdLoadedDocument(second);
        const controller = new AbortController();
        const uriChanged = mock.fn();
        subscriptions.add(viewer.onDidChangeURI(uriChanged));
        const pending = track(
          lumine.workspace.open(second, { pending: true, signal: controller.signal }),
        );
        await waitForCandidate(gate);

        if (action === "keep") pane.clearPendingItem();
        else if (action === "close") await pane.destroyItem(viewer);
        else controller.abort();
        gate.release();

        assert.equal(await pending, undefined);
        assert.equal(uriChanged.mock.callCount(), 0);
        assert.equal(viewer.getURI(), first);
        assert.equal(gate.document.closed, true);
        if (action === "close") {
          assert.equal(viewer.destroyed, true);
          assert.ok(!lumine.workspace.getPaneItems().includes(viewer));
        } else {
          assert.equal(viewer.pdfDocument, previousDocument);
          assert.equal(viewer.destroyed, false);
          lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
          assert.equal(viewer.getCurrentPage(), 3);
        }
      },
    );
  }

  for (const action of ["reload", "setFile"]) {
    it(
      `rejects superseded viewer-owned reuse with AbortError when ${action} takes over`,
      { timeout: 30000 },
      async () => {
        const first = fixture("first.pdf", { pages: 3 });
        const second = fixture("second.pdf", { pages: 2 });
        const third = fixture("third.pdf", { pages: 4 });
        const viewer = await open(first);
        const gate = holdLoadedDocument(second);
        const pending = track(
          viewer.reusePendingDocument(second, "", { signal: new AbortController().signal }),
        );
        const rejection = assert.rejects(pending, { name: "AbortError" });
        await waitForCandidate(gate);

        await (action === "reload" ? viewer.reload() : viewer.setFile(third, "#page=2"));
        gate.release();

        await rejection;
        assert.equal(viewer.getPath(), action === "reload" ? first : third);
        assert.equal(viewer.getPageCount(), action === "reload" ? 3 : 4);
        assert.equal(viewer.getCurrentPage(), action === "reload" ? 1 : 2);
        assert.equal(gate.document.closed, true);
      },
    );
  }

  it(
    "offers reuse from the active package generation after deactivation and reactivation",
    { timeout: 30000 },
    async () => {
      await lumine.packages.deactivatePackage("pdf-view");
      await activate();
      const viewer = await open(fixture("first.pdf"));

      assert.equal(await open(fixture("second.pdf", { pages: 2 })), viewer);

      assert.equal(main.viewers.has(viewer), true);
      assert.equal(viewer.getPageCount(), 2);
    },
  );
});
