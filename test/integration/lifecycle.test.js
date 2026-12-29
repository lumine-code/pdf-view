const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose, assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Emitter, CompositeDisposable, Disposable } = require("lumine");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF viewer ownership and service lifetimes", () => {
  let main, directory, file, subscriptions, observations;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-native-lifetime-"));
    file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: 3 }));
    subscriptions = new CompositeDisposable();
    observations = new Set();
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    subscriptions.dispose();
    await lumine.packages.deactivatePackage("pdf-view");
    await Promise.all([...observations].map((observation) => observation.closed));
    const parent = path.resolve(os.tmpdir());
    const relative = path.relative(parent, path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error("Unsafe PDF lifecycle fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function createViewer() {
    const viewer = main.createViewer(file);
    observations.add(viewer.fileObservation);
    return viewer;
  }

  it("keeps existing page commands available without the optional scroll step controller", async () => {
    const scrollbars = lumine.scrollbars;
    Object.defineProperty(scrollbars, "createPageScroller", {
      configurable: true,
      value: undefined,
    });
    let viewer;
    try {
      viewer = createViewer();
    } finally {
      delete scrollbars.createPageScroller;
    }
    viewer.element.style.cssText = "position:absolute;width:650px;height:420px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    viewer.setScale(2);
    assert.equal(viewer.getCurrentPage(), 1);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:scroll-step-down"), false);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:next-page"), true);
    await lumine.commands.dispatch(viewer.viewport, "pdf-view:next-page");
    assert.equal(viewer.getCurrentPage(), 2);
  });

  function buildService() {
    const emitter = new Emitter();
    const jobs = new Map();
    subscriptions.add(emitter);
    return {
      id: "fixture",
      name: "Fixture compiler",
      resolveSource: async () => null,
      canBuild: () => false,
      build: () => null,
      canToggleCompileOnSave: () => false,
      isCompileOnSaveEnabled: () => false,
      toggleCompileOnSave: () => null,
      isBuilding: (pdfPath) =>
        [...jobs.values()].some((job) =>
          job.artifacts.some((artifact) => artifact.path === pdfPath),
        ),
      onDidChangeBuilds: (callback) => emitter.on("builds", callback),
      onDidChangeSources: (callback) => emitter.on("sources", callback),
      start(id, artifactPaths = [file]) {
        const job = {
          id,
          state: "running",
          artifacts: artifactPaths.map((artifactPath) => ({ path: artifactPath, kind: "pdf" })),
        };
        jobs.set(id, job);
        emitter.emit("builds");
        return job;
      },
      change(job, changes) {
        Object.assign(job, changes);
        emitter.emit("builds");
      },
      finish(job, state = "passed") {
        job.state = state;
        jobs.delete(job.id);
        emitter.emit("builds");
      },
    };
  }

  it("restores the page, zoom and rotation saved by the previous iframe viewer", async () => {
    const viewer = main.deserialize({
      filePath: file,
      hash: "",
      viewState: { page: 2, zoom: "1.25", rotation: 90, left: 15, top: 30 },
    });
    observations.add(viewer.fileObservation);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    assert.equal(viewer.getCurrentPage(), 2);
    assertClose(viewer.pdfViewer.currentScale, 1.25, 5);
    assert.equal(viewer.pdfViewer.pagesRotation, 90);
    assert.equal(viewer.element.querySelector("iframe"), null);
  });

  it("tracks a split copy in commands, adapters, viewer observers and package teardown", async ({
    mock,
  }) => {
    const original = createViewer();
    original.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(original);
    await original.whenReady();
    original.goToPage(2);
    original.setScale(1.25);
    const observed = mock.fn();
    const viewers = main.viewers;
    subscriptions.add(main.observeViewers(observed));
    const result = await lumine.workspace.copyPaneItem(original, { splitDirection: "right" });
    const copy = result.item;
    observations.add(copy.fileObservation);
    copy.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    copy.layoutChanged();
    await copy.whenReady();
    assert.notEqual(copy, original);
    assert.notEqual(copy.pdfDocument, original.pdfDocument);
    assert.equal(copy.getCurrentPage(), 2);
    assertClose(copy.pdfViewer.currentScale, 1.25, 2);
    assert.equal(viewers.has(copy), true);
    assertCalledWith(observed, copy);
    assert.equal(main.viewerForTarget(copy.viewport), copy);
    assert.equal(main.provideNavigationAdapter().handlesItem(copy), true);
    assert.equal(main.provideSearchAdapter().handlesItem(copy), true);
    assert.equal(typeof copy.getSyncTex, "function");
    await lumine.packages.deactivatePackage("pdf-view");
    assert.equal(copy.destroyed, true);
    assert.equal(viewers.size, 0);
  });

  it("detaches immediately but finishes queued pages before closing their worker", async () => {
    const viewer = createViewer();
    viewer.element.style.cssText = "position:absolute;width:700px;height:340px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    const owner = viewer.document;
    const page = viewer.pdfDocument.getPage(3);
    assert.ok(owner.pageRequests.has(page));
    const closed = viewer.destroy();
    assert.equal(viewer.element.isConnected, false);
    assert.equal(owner.closed, false);
    const [result] = await Promise.all([page, closed]);
    assert.equal(result.pageNumber, 3);
    assert.equal(owner.pageRequests.size, 0);
    assert.equal(owner.closed, true);
    assert.equal(owner.handle, null);
  });

  it("resumes a retained PDF at both offsets without a resize or a hidden focus change", async (t) => {
    const workspace = lumine.workspace;
    const root = workspace.getElement();
    const previous = root.style.cssText;
    root.style.cssText = "position:fixed;left:8px;top:8px;width:760px;height:520px";
    t.after(() => {
      root.style.cssText = previous;
    });
    const other = await workspace.open();
    const viewer = createViewer();
    viewer.element.style.cssText = "position:absolute;width:700px;height:340px;top:0;left:0";
    await workspace.open(viewer);
    await viewer.whenReady();
    await viewer.setScale(2);
    const pane = workspace.paneForItem(viewer);
    viewer.viewport.scrollTo(120, 520);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const frame = viewer.pageFrames.firstElementChild;
    assert.ok(frame, "The visible sheet has a frame");
    viewer.focus();
    pane.activateItem(other);
    other.getElement().focus();
    assert.equal(viewer.element.hasAttribute("data-pane-layout-inactive"), true);
    assert.equal(viewer.hasLayout(), false);
    assert.equal(viewer.viewport.checkVisibility(), false);
    const render = t.mock.method(viewer.pdfViewer.renderingQueue, "renderHighestPriority");
    viewer.pdfViewer.update();
    assert.equal(render.mock.callCount(), 0);
    const active = document.activeElement;
    viewer.element.focus();
    assert.equal(document.activeElement, active);
    const controller = new AbortController();
    let restored = false;
    const wait = viewer.waitForLayout(controller.signal).then(() => {
      restored = true;
    });
    try {
      await new Promise(requestAnimationFrame);
      assert.equal(restored, false);
      assert.ok(frame.isConnected, "Hiding a retained PDF preserves its anchors");
      pane.activateItem(viewer);
      await window.waitForFrames(() => restored && viewer.pageFrames.childElementCount > 0);
      assert.ok(render.mock.callCount() > 0);
      assert.equal(document.activeElement, viewer.viewport);
      assert.equal(viewer.hasLayout(), true);
      assert.equal(viewer.viewport.scrollLeft, 120);
      assert.equal(viewer.viewport.scrollTop, 520);
      assert.ok(viewer.pageFrames.firstElementChild === frame, "Reuse the visible page frame");
    } finally {
      controller.abort();
      await wait.catch(() => {});
    }
  });

  it("retires zoom frames before they can measure a hidden pane", async ({ mock }) => {
    const other = await lumine.workspace.open();
    const viewer = createViewer();
    viewer.element.style.cssText = "position:absolute;width:700px;height:340px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    const pane = lumine.workspace.paneForItem(viewer);
    const preview = mock.method(viewer.pageLayout, "preview");
    const zooming = viewer.setScale(2, { smooth: true });
    const committed = viewer.pdfViewer.currentScale;
    pane.activateItem(other);
    await zooming;
    assert.equal(viewer.zoomAnimation.active, false);
    assert.equal(preview.mock.callCount(), 0);
    assert.equal(viewer.pdfViewer.currentScale, committed);
    pane.activateItem(viewer);
    await window.waitForFrames(() => viewer.hasLayout() && viewer.firstPaintAt, {
      description: "return to the last committed PDF scale",
    });
    assert.equal(viewer.pagesElement.style.transform, "");
    assert.equal(viewer.pdfViewer.currentScale, committed);
  });

  it("observes selection only in the document that owns the focused PDF", async ({ mock }) => {
    const viewer = createViewer();
    viewer.element.style.cssText = "position:absolute;width:700px;height:340px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    const invalidate = mock.method(lumine.commands, "invalidateAvailability", () => {});
    const selection = (owner, expected) => {
      invalidate.mock.resetCalls();
      owner.dispatchEvent(new owner.defaultView.Event("selectionchange"));
      assert.equal(invalidate.mock.callCount(), expected);
      if (expected) assert.equal(invalidate.mock.calls[0].arguments[0].target, viewer.element);
    };
    viewer.focus();
    selection(document, 1);
    try {
      const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(viewer));
      const owner = extra.getDocument();
      viewer.focus();
      assert.equal(owner.activeElement, viewer.viewport);
      selection(document, 0);
      selection(owner, 1);
      const other = owner.createElement("button");
      owner.body.append(other);
      other.focus();
      selection(owner, 0);
      other.remove();
      await lumine.workspace.attachWindow(extra);
      viewer.focus();
      selection(document, 1);
      await viewer.destroy();
      selection(document, 0);
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("rebinds automatic fitting to the window that owns a detached PDF pane", async ({ mock }) => {
    const workspace = lumine.workspace;
    const viewer = createViewer();
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await workspace.open(viewer);
    await viewer.whenReady();
    viewer.setScale("page-width");
    const originalObserver = viewer.resizeObserver;
    const disconnectOriginal = mock.method(originalObserver, "disconnect");
    try {
      const extra = await workspace.detachPane(workspace.paneForItem(viewer));
      const extraWindow = extra.getDOMWindow();
      assert.equal(viewer.element.ownerDocument, extra.getDocument());
      assert.ok(disconnectOriginal.mock.callCount() > 0);
      assert.equal(viewer.resizeObserver instanceof extraWindow.ResizeObserver, true);
      const removeResize = mock.method(extraWindow, "removeEventListener");
      // The window event must refit without waiting for observer delivery or scrolling.
      viewer.resizeObserver.disconnect();
      viewer.element.style.width = "430px";
      extraWindow.dispatchEvent(new extraWindow.Event("resize"));
      const page = await viewer.pdfDocument.getPage(viewer.getCurrentPage());
      const width = page.getViewport({ scale: 96 / 72 }).width;
      const expected = viewer.viewport.clientWidth / width;
      assertClose(viewer.getViewState().displayScale, expected, 5);
      const sheet = viewer.pdfViewer.getPageView(viewer.getCurrentPage() - 1).div;
      assert.ok(Math.abs(sheet.getBoundingClientRect().width - viewer.viewport.clientWidth) < 2);
      await conditionPromise(() => !viewer.resizePreview.active, "detached window fit committed");
      assertClose(viewer.pdfViewer.currentScale, expected, 5);
      assert.equal(viewer.captureView().scaleValue, "page-width");

      await workspace.attachWindow(extra);
      assert.equal(viewer.element.ownerDocument, document);
      assert.equal(viewer.resizeObserver instanceof window.ResizeObserver, true);
      assertCalledWith(removeResize, "resize", viewer.onWindowResize);
    } finally {
      await workspace.discardEditorWindows();
    }
  });

  it("keeps build coordination until the shared payload's last edge retires", () => {
    const viewer = createViewer();
    const service = buildService();
    const first = main.consumePdfBuildProvider(service);
    const second = main.consumePdfBuildProvider(service);
    subscriptions.add(first, second);
    const job = service.start("document");
    assert.equal(viewer.builds.size, 1);
    first.dispose();
    assert.equal(viewer.builds.size, 1);
    service.finish(job);
    assert.equal(viewer.builds.size, 0);
    second.dispose();
  });

  it("keeps refresh paused until a provider finishes all work on that PDF", ({ mock }) => {
    const viewer = createViewer();
    const refresh = mock.method(viewer, "scheduleRefresh", () => {});
    const service = buildService();
    subscriptions.add(main.consumePdfBuildProvider(service));
    const unrelated = service.start("unrelated", [path.join(directory, "elsewhere.pdf")]);
    assert.equal(viewer.builds.size, 0);
    assert.equal(refresh.mock.callCount(), 0);
    const first = service.start("latex-custom-output");
    const second = service.start("typst-custom-output");
    assert.equal(viewer.builds.size, 1);
    service.change(first, { state: "collecting" });
    assert.equal(viewer.builds.size, 1);
    service.finish(first, "failed");
    assert.equal(viewer.builds.size, 1);
    service.finish(unrelated);
    assert.equal(viewer.builds.size, 1);
    assert.equal(refresh.mock.callCount(), 1);
    service.finish(second, "cancelled");
    assert.equal(viewer.builds.size, 0);
    assert.equal(refresh.mock.callCount(), 2);
  });

  it("keeps observing the selected PDF while the provider has a live service edge", async ({
    mock,
  }) => {
    const viewer = createViewer();
    const service = buildService();
    const query = mock.method(service, "isBuilding");
    const activityReports = [];
    service.observeBuilding = (pdfPath, callback) => {
      const dispose = mock.fn();
      activityReports.push({ pdfPath, callback, dispose });
      return new Disposable(dispose);
    };
    const first = main.consumePdfBuildProvider(service);
    const second = main.consumePdfBuildProvider(service);
    subscriptions.add(first, second);
    assert.equal(activityReports.length, 1);
    assert.equal(activityReports[0].pdfPath, file);
    assert.equal(viewer.builds.size, 1);
    const original = activityReports[0];
    original.callback(false);
    assert.equal(viewer.builds.size, 0);
    const local = service.start("local");
    assert.equal(viewer.builds.size, 0);
    original.callback(true);
    first.dispose();
    assert.equal(original.dispose.mock.callCount(), 0);
    service.finish(local);
    assert.equal(viewer.builds.size, 1);
    original.callback(false);
    assert.equal(viewer.builds.size, 0);

    const other = path.join(directory, "other.pdf");
    viewer.setPath(other);
    assert.equal(original.dispose.mock.callCount(), 1);
    const replacement = activityReports[1];
    assert.equal(replacement.pdfPath, other);
    replacement.callback(false);
    original.callback(true);
    assert.equal(viewer.builds.size, 0);
    const copy = viewer.copy();
    observations.add(copy.fileObservation);
    const copied = activityReports[2];
    assert.equal(copied.pdfPath, other);
    await copy.destroy();
    assert.equal(copied.dispose.mock.callCount(), 1);
    copied.callback(true);
    second.dispose();
    assert.equal(replacement.dispose.mock.callCount(), 1);
    replacement.callback(true);
    assert.equal(viewer.builds.size, 0);
    assert.equal(query.mock.callCount(), 0);
  });

  it("does not requery unrelated providers when cached activity changes", ({ mock }) => {
    const viewer = createViewer();
    const first = buildService();
    const second = buildService();
    const query = mock.method(second, "isBuilding");
    subscriptions.add(main.consumePdfBuildProvider(first), main.consumePdfBuildProvider(second));
    query.mock.resetCalls();
    const job = first.start("first");
    first.finish(job);
    assert.equal(viewer.builds.size, 0);
    assert.equal(query.mock.callCount(), 0);
  });

  it("attaches active jobs when the service arrives and when a viewer opens later", () => {
    const viewer = createViewer();
    const service = buildService();
    const job = service.start("already-running");
    subscriptions.add(main.consumePdfBuildProvider(service));
    assert.equal(viewer.builds.size, 1);
    const copy = createViewer();
    assert.equal(copy.builds.size, 1);
    service.finish(job);
    assert.equal(viewer.builds.size, 0);
    assert.equal(copy.builds.size, 0);
  });

  it("attaches and releases jobs when the viewed PDF path changes", () => {
    const viewer = createViewer();
    const service = buildService();
    subscriptions.add(main.consumePdfBuildProvider(service));
    const other = path.join(directory, "other.pdf");
    service.start("other", [other]);
    assert.equal(viewer.builds.size, 0);
    viewer.setPath(other);
    assert.equal(viewer.builds.size, 1);
    viewer.setPath(file);
    assert.equal(viewer.builds.size, 0);
  });

  it("keeps SyncTeX until the shared payload's last edge retires", () => {
    const viewer = createViewer();
    const service = { syncToSource() {}, syncToPdf() {} };
    const first = main.consumeLatexSyncTex(service);
    const second = main.consumeLatexSyncTex(service);
    subscriptions.add(first, second);
    assert.equal(viewer.getSyncTex(), service);
    first.dispose();
    assert.equal(viewer.getSyncTex(), service);
    second.dispose();
    assert.equal(viewer.getSyncTex(), undefined);
  });

  it("restores the latest surviving SyncTeX provider in A-B-A registration order", () => {
    const viewer = createViewer();
    const a = { syncToSource() {}, syncToPdf() {} };
    const b = { syncToSource() {}, syncToPdf() {} };
    const first = main.consumeLatexSyncTex(a);
    const middle = main.consumeLatexSyncTex(b);
    const last = main.consumeLatexSyncTex(a);
    subscriptions.add(first, middle, last);
    assert.equal(viewer.getSyncTex(), a);
    last.dispose();
    assert.equal(viewer.getSyncTex(), b);
    middle.dispose();
    assert.equal(viewer.getSyncTex(), a);
  });

  it("aborts the inverse search when its SyncTeX edge retires even if the same service returns", async ({
    mock,
  }) => {
    const viewer = createViewer();
    await lumine.workspace.open(viewer);
    const response = Promise.withResolvers();
    let capturedSignal;
    const service = {
      syncToSource(_file, _page, _x, _y, { signal }) {
        capturedSignal = signal;
        return response.promise;
      },
      syncToPdf() {},
    };
    const inactive = main.consumeLatexSyncTex(service);
    const lease = main.consumeLatexSyncTex(service);
    subscriptions.add(inactive, lease);
    viewer.contextPosition = { page: 1, x: 10, y: 20 };
    const open = mock.method(lumine.workspace, "open", () => {});
    const search = viewer.syncToSource();
    inactive.dispose();
    assert.equal(capturedSignal.aborted, false);
    lease.dispose();
    subscriptions.add(main.consumeLatexSyncTex(service));
    assert.equal(viewer.getSyncTex(), service);
    assert.equal(capturedSignal.aborted, true);
    await search;
    response.resolve({ file: path.join(directory, "source.tex"), line: 2, column: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(open.mock.callCount(), 0);
  });

  it("aborts an inverse search on viewer destruction and consumes a late provider failure", async () => {
    const viewer = createViewer();
    await lumine.workspace.open(viewer);
    const response = Promise.withResolvers();
    let capturedSignal;
    subscriptions.add(
      main.consumeLatexSyncTex({
        syncToSource(_file, _page, _x, _y, { signal }) {
          capturedSignal = signal;
          return response.promise;
        },
      }),
    );
    viewer.contextPosition = { page: 1, x: 10, y: 20 };
    const search = viewer.syncToSource();
    const destroyed = viewer.destroy();
    assert.equal(capturedSignal.aborted, true);
    await search;
    response.reject(new Error("expired inverse lookup"));
    await destroyed;
  });

  it("does not let a retired viewer-observer lease remove the new generation's callback", async ({
    mock,
  }) => {
    const previousViewers = main.viewers;
    const callback = mock.fn();
    const previousLease = main.observeViewers(callback);
    subscriptions.add(previousLease);
    await lumine.packages.deactivatePackage("pdf-view");
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    subscriptions.add(main.observeViewers(callback));
    previousLease.dispose();
    const viewer = createViewer();
    assertCalledWith(callback, viewer);
    assert.equal(previousViewers.size, 0);
  });

  it("declines retained service operations and adapters after package reactivation", async ({
    mock,
  }) => {
    const previous = main.providePdfView();
    const previousNavigation = main.provideNavigationAdapter();
    const previousSearch = main.provideSearchAdapter();
    await lumine.packages.deactivatePackage("pdf-view");
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    const open = mock.method(lumine.workspace, "open", () => {});
    assert.equal(await previous.open(file), null);
    assert.equal(open.mock.callCount(), 0);
    const viewer = createViewer();
    assert.equal(previousNavigation.handlesItem(viewer), false);
    assert.equal(previousSearch.handlesItem(viewer), false);
    assert.equal(previousSearch.getAdapterForItem(viewer), null);
  });

  it("cancels an in-flight placement before retiring the viewer generation", async ({ mock }) => {
    const previous = main.providePdfView();
    subscriptions.add(main.observeViewers((viewer) => observations.add(viewer.fileObservation)));
    const workspaceOpen = lumine.workspace.open.bind(lumine.workspace);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    mock.method(lumine.workspace, "open", async (...args) => {
      await gate;
      return workspaceOpen(...args);
    });
    const pending = previous.open(file);
    const viewer = [...main.viewers][0];
    await lumine.packages.deactivatePackage("pdf-view");
    release();
    assert.equal(await pending, null);
    assert.equal(viewer.destroyed, true);
    assert.ok(!lumine.workspace.getPaneItems().includes(viewer));
  });
});
