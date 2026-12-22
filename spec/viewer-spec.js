const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("Native PDF view", () => {
  let main, viewer, directory;

  beforeEach(async () => {
    jasmine.useRealClock();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-native-"));
    const pack = await lumine.packages.activatePackage("pdf-view");
    main = pack.mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    jasmine.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    if (viewer) {
      const observation = viewer.fileObservation;
      await viewer.destroy();
      await observation.closed;
      viewer = null;
    }
    await lumine.packages.deactivatePackage("pdf-view");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function open(options = {}, pane = undefined) {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf(options));
    viewer = main.createViewer(file);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer, { pane });
    await viewer.whenReady();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".page canvas"),
      "first PDF canvas",
      15000,
    );
    return viewer;
  }

  function openPageContextMenu() {
    const page = viewer.pagesElement.querySelector(".page");
    const rect = page.getBoundingClientRect();
    const event = new page.ownerDocument.defaultView.MouseEvent("contextmenu", {
      bubbles: true,
      clientX: rect.left + 100,
      clientY: rect.top + 120,
    });
    page.dispatchEvent(event);
    return page;
  }

  it("renders a real PDF with a worker, selectable text and native toolbar", async () => {
    await open({ pages: 3 });
    expect(viewer.element.querySelector("iframe")).toBeNull();
    expect(viewer.element.querySelector(".pdf-view-controls")).not.toBeNull();
    expect(viewer.getPageCount()).toBe(3);
    expect(Object.prototype.toString.call(viewer.document.task._worker.port)).toBe(
      "[object Worker]",
    );
    expect(viewer.pdfViewer.annotationEditorMode).toBe(-1);
    expect(viewer.pdfViewer.enableScripting).toBe(false);
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer span"),
      "PDF text layer",
      15000,
    );
    expect(viewer.pagesElement.textContent).toContain("PDF integration page 1");
  });

  it("routes viewing commands to their own surface and preserves state on reload", async () => {
    await open({ pages: 4 });
    lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
    expect(viewer.getCurrentPage()).toBe(4);
    lumine.commands.dispatch(viewer.viewport, "pdf-view:rotate-clockwise");
    viewer.setScale(1.5);
    const previous = viewer.pdfDocument;
    await viewer.reload();
    expect(viewer.pdfDocument).not.toBe(previous);
    expect(viewer.getCurrentPage()).toBe(4);
    expect(viewer.pdfViewer.pagesRotation).toBe(90);
    expect(viewer.pdfViewer.currentScale).toBeCloseTo(1.5, 2);
  });

  it("preserves scrolling and zoom changed while the replacement is opening", async () => {
    await open({ pages: 5 });
    const PdfDocument = require("../lib/document");
    const original = PdfDocument.prototype.open;
    let release, started;
    const blocked = new Promise((resolve) => (release = resolve));
    const opening = new Promise((resolve) => (started = resolve));
    spyOn(PdfDocument.prototype, "open").and.callFake(async function (...args) {
      const pdf = await original.apply(this, args);
      started();
      await blocked;
      return pdf;
    });
    let publishedView;
    const publication = viewer.onDidLoad(() => {
      publishedView = viewer.captureView();
    });
    const pending = viewer.reload();
    try {
      await opening;
      viewer.setScale(1.25);
      viewer.goToPage(4);
      viewer.viewport.scrollTop += 120;
      viewer.pdfViewer.update();
      await conditionPromise(
        () => viewer.location?.pageNumber === 4,
        "scrolling the previous PDF during reload",
        10000,
      );
      const position = viewer.captureView();
      release();
      await pending;
      expect(viewer.getCurrentPage()).toBe(4);
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(1.25, 5);
      expect(viewer.location.left).toBeCloseTo(position.left, 0);
      expect(viewer.location.top).toBeCloseTo(position.top, 0);
      expect(publishedView?.left).toBeCloseTo(position.left, 0);
      expect(publishedView?.top).toBeCloseTo(position.top, 0);
    } finally {
      publication.dispose();
      release();
      await pending;
    }
  });

  it("settles a zoom started during reload before replacing the old document", async () => {
    await open({ pages: 5 });
    viewer.setScale(1.25);
    const PdfDocument = require("../lib/document");
    const original = PdfDocument.prototype.open;
    const opening = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    spyOn(PdfDocument.prototype, "open").and.callFake(async function (...args) {
      const pdf = await original.apply(this, args);
      opening.resolve();
      await blocked.promise;
      return pdf;
    });
    const pending = viewer.reload();
    const animation = viewer.zoomAnimation;
    try {
      await opening.promise;
      spyOn(animation, "requestFrame").and.stub();
      const matchMedia = animation.window.matchMedia.bind(animation.window);
      spyOn(animation.window, "matchMedia").and.callFake((query) =>
        query === "(prefers-reduced-motion: reduce)" ? { matches: false } : matchMedia(query),
      );
      viewer.setScale(2, { smooth: true });
      animation.tick(animation.duration / 2);
      const scale = animation.previewScale;
      expect(scale).toBeGreaterThan(1.25);
      expect(scale).toBeLessThan(2);
      expect(viewer.pagesElement.style.transform).not.toBe("");
      blocked.resolve();
      await pending;
      expect(animation.active).toBeFalse();
      expect(viewer.pagesElement.style.transform).toBe("");
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(scale, 5);
    } finally {
      blocked.resolve();
      animation.cancel({ redraw: false });
      await pending;
    }
  });

  it("coalesces a repeated explicit reload and still opens the latest file", async () => {
    await open({ pages: 3 });
    const blocked = Promise.withResolvers();
    const positioning = Promise.withResolvers();
    const geometry = viewer.ensurePageGeometry.bind(viewer);
    spyOn(viewer, "ensurePageGeometry").and.callFake(async (page) => {
      positioning.resolve();
      await blocked.promise;
      return geometry(page);
    });
    const loads = [];
    const subscription = viewer.onDidLoad((pdf) => loads.push(pdf.numPages));
    fs.writeFileSync(viewer.getPath(), createPdf({ pages: 4 }));
    const first = viewer.reload();
    try {
      await positioning.promise;
      expect(viewer.reloadPreview.positioning).toBeTrue();
      fs.writeFileSync(viewer.getPath(), createPdf({ pages: 5 }));
      const second = viewer.reload();
      expect(second).not.toBe(first);
      expect(viewer.reload()).toBe(second);
      blocked.resolve();
      await second;
      expect(viewer.getPageCount()).toBe(5);
      expect(loads).toEqual([4, 5]);
    } finally {
      subscription.dispose();
      blocked.resolve();
      await first;
    }
  });

  it("publishes loaded document metadata and retires reload observations", async () => {
    await open({ pages: 3 });
    const changed = jasmine.createSpy("PDF metadata changed");
    const lease = viewer.onDidChangeMetadata(changed);
    try {
      const [section] = await viewer.getMetadata();
      expect(section.id).toBe("pdf");
      expect(section.rows.find((row) => row.id === "pages").value).toBe(3);
      await viewer.reload();
      expect(changed).toHaveBeenCalled();
      lease.dispose();
      changed.calls.reset();
      viewer.emitter.emit("did-load", viewer.pdfDocument);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      lease.dispose();
    }
  });

  it("publishes generic navigation and search adapters without their own panels", async () => {
    await open({
      pages: 3,
      outline: [
        { title: "First", page: 0 },
        { title: "Third", page: 2 },
      ],
    });
    const navigation = main.provideNavigationAdapter();
    let headers = [];
    const subscription = navigation.observeHeaders(viewer, (value) => {
      headers = value;
    });
    try {
      await conditionPromise(() => headers.length === 2, "PDF outline", 10000);
      expect(headers[0].text).toBe("First");
      await navigation.navigateTo(viewer, headers[1], { focus: false });
      expect(viewer.getCurrentPage()).toBe(3);
      const factory = main.provideSearchAdapter();
      expect(factory.handlesItem(viewer)).toBe(true);
      expect(factory.canReplaceItem(viewer)).toBe(false);
      const adapter = factory.getAdapterForItem(viewer);
      await adapter.search({ findPattern: "integration", caseSensitive: false, useRegex: false });
      expect(adapter.getResultCount()).toBe(3);
      await adapter.selectNext();
      expect(adapter.getCurrentResultIndex()).toBeGreaterThanOrEqual(0);
      expect(viewer.element.querySelector("input[type=search]")).toBeNull();
    } finally {
      subscription.dispose();
    }
  });

  it("opens the context menu without invoking SyncTeX and keeps its clicked coordinates", async () => {
    await open();
    const sync = jasmine.createSpy("syncToSource").and.resolveTo(null);
    const service = { syncToSource: sync };
    viewer.getSyncTex = () => service;
    const page = openPageContextMenu();
    expect(sync).not.toHaveBeenCalled();
    expect(viewer.contextPosition.page).toBe(1);
    lumine.commands.dispatch(page, "pdf-view:synctex");
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.calls.mostRecent().args[1]).toBe(1);
  });

  it("opens inverse SyncTeX beside the PDF and reuses a source only in its window", async () => {
    const workspace = lumine.workspace;
    const sourcePath = path.join(directory, "source.tex");
    fs.writeFileSync(sourcePath, "first\nsecond\nthird");
    const primary = await workspace.open(sourcePath);
    const window = await workspace.openEditorWindow({ show: false });
    const container = window.getEditorContainer();
    const pdfPane = container.getActivePane();
    const provider = lumine.packages.serviceHub.provide("latex.synctex", "1.0.0", {
      syncToSource: async () => ({ file: sourcePath, line: 2, column: 1 }),
    });
    try {
      await open({}, pdfPane);
      const page = openPageContextMenu();
      const [source] = await lumine.commands.dispatch(page, "pdf-view:synctex");
      const sourcePane = workspace.paneForItem(source);
      expect(source).not.toBe(primary);
      expect(sourcePane).not.toBe(pdfPane);
      expect(sourcePane).toBe(pdfPane.findLeftmostSibling());
      expect(sourcePane.getContainer()).toBe(container);
      expect(source.getCursorBufferPosition()).toEqual([1, 1]);

      source.setCursorBufferPosition([0, 0]);
      expect(container.getActivePane()).toBe(sourcePane);
      const [reused] = await lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      expect(reused).toBe(source);
      expect(source.getCursorBufferPosition()).toEqual([1, 1]);
      expect(primary.getCursorBufferPosition()).toEqual([0, 0]);
      expect(container.getPanes().length).toBe(2);
    } finally {
      provider.dispose();
      primary.destroy();
      await workspace.discardEditorWindows();
    }
  });

  it("only navigates for the latest inverse SyncTeX click if the provider ignores cancellation", async () => {
    await open();
    const workspace = lumine.workspace;
    const pdfPane = workspace.paneForItem(viewer);
    const oldPath = path.join(directory, "old-source.tex");
    const newPath = path.join(directory, "latest-source.tex");
    for (const file of [oldPath, newPath]) fs.writeFileSync(file, "first\nsecond\nthird");

    const requests = [];
    const provider = lumine.packages.serviceHub.provide("latex.synctex", "1.0.0", {
      syncToSource(_file, _page, _x, _y, { signal }) {
        const response = Promise.withResolvers();
        requests.push({ signal, response });
        return response.promise;
      },
    });
    try {
      const firstSearch = lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      const secondSearch = lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      expect(requests.length).toBe(2);
      expect(requests[0].signal.aborted).toBeTrue();
      expect(requests[1].signal.aborted).toBeFalse();
      expect(await firstSearch).toEqual([undefined]);

      requests[1].response.resolve({ file: newPath, line: 3, column: 1 });
      const [editor] = await secondSearch;
      expect(editor.getPath()).toBe(newPath);
      expect(editor.getCursorBufferPosition()).toEqual([2, 1]);
      expect(workspace.paneForItem(editor)).toBe(pdfPane.findLeftmostSibling());

      requests[0].response.resolve({ file: oldPath, line: 2, column: 1 });
      await new Promise((resolve) => setImmediate(resolve));
      expect(workspace.getActiveTextEditor()).toBe(editor);
      expect(workspace.getTextEditors().map((item) => item.getPath())).not.toContain(oldPath);
    } finally {
      for (const request of requests) request.response.resolve(null);
      provider.dispose();
    }
  });

  it("discards inverse SyncTeX when another window takes focus during the provider request", async () => {
    const workspace = lumine.workspace;
    const primary = workspace.getMainWindow();
    const primaryPane = primary.getEditorContainer().getActivePane();
    const window = await workspace.openEditorWindow({ show: false });
    const container = window.getEditorContainer();
    const pdfPane = container.getActivePane();
    const sourcePath = path.join(directory, "source.tex");
    fs.writeFileSync(sourcePath, "first\nsecond\nthird");
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const provider = lumine.packages.serviceHub.provide("latex.synctex", "1.0.0", {
      syncToSource() {
        started.resolve();
        return response.promise;
      },
    });
    let search;
    try {
      await open({}, pdfPane);
      const focusedWindow = spyOn(workspace, "getFocusedWindow").and.returnValue(window);
      search = lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      await started.promise;
      primaryPane.activate();
      focusedWindow.and.returnValue(primary);
      response.resolve({ file: sourcePath, line: 2, column: 1 });
      await search;
      expect(workspace.getActivePane()).toBe(primaryPane);
      expect(
        workspace.getTextEditors().some((editor) => editor.getPath() === sourcePath),
      ).toBeFalse();
      expect(container.getPanes()).toEqual([pdfPane]);
      expect(pdfPane.getActiveItem()).toBe(viewer);
    } finally {
      response.resolve(null);
      await search;
      provider.dispose();
      await workspace.discardEditorWindows();
    }
  });

  it("aborts inverse SyncTeX when the invoking PDF pane changes its active item", async () => {
    await open();
    const workspace = lumine.workspace;
    const pdfPane = workspace.paneForItem(viewer);
    const sibling = pdfPane.splitLeft();
    const otherPath = path.join(directory, "other.txt");
    fs.writeFileSync(otherPath, "separate tab");
    const other = await workspace.open(otherPath, { pane: pdfPane });
    pdfPane.activateItem(viewer);
    sibling.activate();
    const response = Promise.withResolvers();
    let capturedSignal;
    const provider = lumine.packages.serviceHub.provide("latex.synctex", "1.0.0", {
      syncToSource(_file, _page, _x, _y, { signal }) {
        capturedSignal = signal;
        return response.promise;
      },
    });
    try {
      const search = lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      expect(capturedSignal.aborted).toBeFalse();
      pdfPane.activateItem(other);
      expect(capturedSignal.aborted).toBeTrue();
      expect(await search).toEqual([undefined]);
      expect(pdfPane.getContainer().getActivePane()).toBe(sibling);
    } finally {
      response.resolve(null);
      provider.dispose();
      other.destroy();
    }
  });

  it("keeps the previous page when forward SyncTeX is cancelled during page geometry", async () => {
    await open({ pages: 3 });
    const ensurePageGeometry = viewer.ensurePageGeometry.bind(viewer);
    const geometryStarted = Promise.withResolvers();
    const geometryReady = Promise.withResolvers();
    spyOn(viewer, "ensurePageGeometry").and.callFake(async (page) => {
      if (page === 2) {
        geometryStarted.resolve();
        await geometryReady.promise;
      }
      return ensurePageGeometry(page);
    });
    const scroll = spyOn(viewer.pdfViewer, "scrollPageIntoView").and.callThrough();
    const controller = new AbortController();
    const navigation = viewer.scrollToPosition(2, 20, 700, { signal: controller.signal });
    try {
      await geometryStarted.promise;
      controller.abort();
    } finally {
      geometryReady.resolve();
    }
    expect(await navigation).toBeFalse();
    expect(scroll).not.toHaveBeenCalled();
    expect(viewer.getCurrentPage()).toBe(1);

    expect(await viewer.scrollToPosition(2, 20, 700)).toBeTrue();
    expect(scroll.calls.mostRecent().args[0].pageNumber).toBe(2);
  });

  it("keeps the previous PDF visible when a reload cannot parse the replacement", async () => {
    await open();
    const previous = viewer.pdfDocument;
    fs.writeFileSync(viewer.getPath(), "not a PDF");
    await expectAsync(viewer.reload()).toBeRejected();
    expect(viewer.pdfDocument).toBe(previous);
    expect(viewer.pagesElement.querySelector("canvas")).not.toBeNull();
    expect(viewer.error).not.toBeNull();
    expect(await viewer.whenReady()).toBe(viewer);
  });

  it("restores a reload rejected after the native viewer accepted the replacement", async () => {
    await open({ pages: 3 });
    const previous = viewer.document;
    const previousPdf = viewer.pdfDocument;
    const original = viewer.pdfViewer.setDocument.bind(viewer.pdfViewer);
    const failure = new Error("Native PDF installation failed");
    let candidate;
    spyOn(viewer.pdfViewer, "setDocument").and.callFake((pdf) => {
      original(pdf);
      if (pdf && pdf !== previousPdf) {
        candidate = viewer.document;
        throw failure;
      }
    });

    await expectAsync(viewer.reload()).toBeRejectedWith(failure);

    expect(viewer.document).toBe(previous);
    expect(viewer.pdfDocument).toBe(previousPdf);
    expect(viewer.pdfViewer.pdfDocument).toBe(previousPdf);
    expect(viewer.searchAdapter.document).toBe(previousPdf);
    expect(previous.closed).toBe(false);
    expect(candidate.closed).toBe(true);
    expect(await viewer.whenReady()).toBe(viewer);
    expect(await viewer.scrollToDestination([2, { name: "Fit" }])).toBe(true);
    expect(viewer.getCurrentPage()).toBe(3);
  });

  it("restores the previous live document when reload positioning fails", async () => {
    await open({ pages: 3 });
    await viewer.setAutoWidth();
    await viewer.goToPage(2);
    await conditionPromise(
      () => viewer.pdfViewer.getPageView(1).renderingState === 3,
      "original second page",
    );
    const original = viewer.pdfViewer.getPageView(1).canvas;
    const top = viewer.viewport.scrollTop;
    const previous = viewer.document;
    const failure = new Error("PDF initial positioning failed");
    const position = spyOn(viewer.adaptiveZoom, "update").and.rejectWith(failure);

    await expectAsync(viewer.reload()).toBeRejectedWith(failure);

    expect(viewer.document).toBe(previous);
    expect(viewer.pdfDocument).toBe(previous.pdf);
    expect(viewer.pdfViewer.pdfDocument).toBe(previous.pdf);
    expect(viewer.searchAdapter.document).toBe(previous.pdf);
    expect(previous.closed).toBe(false);
    expect(await viewer.whenReady()).toBe(viewer);
    position.and.callThrough();
    await conditionPromise(
      () => viewer.pdfViewer.getPageView(1).renderingState === 3,
      "restored second page",
    );
    expect(viewer.viewport.scrollTop).toBe(top);
    expect(getComputedStyle(viewer.viewport).opacity).toBe("1");
    expect(original.isConnected).toBeFalse();
    expect(viewer.element.querySelector(".pdf-view-reload-preview")).toBeNull();
    expect(await viewer.scrollToDestination([2, { name: "Fit" }])).toBe(true);
  });

  it("keeps a committed replacement usable when initial positioning fails", async () => {
    await open({ pages: 3 });
    viewer.setScale(1.25);
    const previous = viewer.document;
    const replacement = path.join(directory, "replacement.pdf");
    fs.writeFileSync(replacement, createPdf({ pages: 2 }));
    const failure = new Error("Replacement PDF positioning failed");
    const position = spyOn(viewer, "applyHash").and.rejectWith(failure);

    await expectAsync(viewer.reusePendingDocument(replacement, "#page=2")).toBeRejectedWith(
      failure,
    );

    expect(viewer.getPath()).toBe(replacement);
    expect(viewer.document).not.toBe(previous);
    expect(viewer.document.closed).toBe(false);
    expect(viewer.pdfViewer.pdfDocument).toBe(viewer.pdfDocument);
    expect(viewer.searchAdapter.document).toBe(viewer.pdfDocument);
    expect(previous.closed).toBe(true);
    expect(await viewer.whenReady()).toBe(viewer);
    position.and.callThrough();
    expect(await viewer.scrollToDestination([1, { name: "Fit" }])).toBe(true);
    expect(viewer.getCurrentPage()).toBe(2);
  });

  it("settles an interrupted initialization and releases both document generations", async () => {
    await open();
    const previous = viewer.document;
    const original = viewer.pdfViewer.setDocument.bind(viewer.pdfViewer);
    spyOn(viewer.pdfViewer, "setDocument").and.callFake((pdf) => {
      if (!pdf) original(null);
    });
    const pending = viewer.reload();
    await conditionPromise(
      () => viewer.initializationWait,
      "replacement initialization waiter",
      10000,
    );
    await viewer.destroy();
    await pending;
    expect(viewer.pageClip.classList.contains("is-reloading")).toBeFalse();
    expect(previous.closed).toBe(true);
    expect(viewer.document.closed).toBe(true);
  });
});
