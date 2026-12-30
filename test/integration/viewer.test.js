const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("Native PDF view", () => {
  let main, viewer, directory;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-native-"));
    const pack = await lumine.packages.activatePackage("pdf-view");
    main = pack.mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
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
    assert.equal(viewer.element.querySelector("iframe"), null);
    assert.notEqual(viewer.element.querySelector(".pdf-view-controls"), null);
    assert.equal(viewer.getPageCount(), 3);
    assert.equal(
      Object.prototype.toString.call(viewer.document.task._worker.port),
      "[object Worker]",
    );
    assert.equal(viewer.pdfViewer.annotationEditorMode, -1);
    assert.equal(viewer.pdfViewer.enableScripting, false);
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer span"),
      "PDF text layer",
      15000,
    );
    assert.ok(viewer.pagesElement.textContent.includes("PDF integration page 1"));
  });

  it("routes viewing commands to their own surface and preserves state on reload", async () => {
    await open({ pages: 4 });
    lumine.commands.dispatch(viewer.viewport, "pdf-view:last-page");
    assert.equal(viewer.getCurrentPage(), 4);
    lumine.commands.dispatch(viewer.viewport, "pdf-view:rotate-clockwise");
    viewer.setScale(1.5);
    const previous = viewer.pdfDocument;
    await viewer.reload();
    assert.notEqual(viewer.pdfDocument, previous);
    assert.equal(viewer.getCurrentPage(), 4);
    assert.equal(viewer.pdfViewer.pagesRotation, 90);
    assertClose(viewer.pdfViewer.currentScale, 1.5, 2);
  });

  it("preserves scrolling and zoom changed while the replacement is opening", async ({ mock }) => {
    await open({ pages: 5 });
    const PdfDocument = require("../../lib/document");
    const original = PdfDocument.prototype.open;
    let release, started;
    const blocked = new Promise((resolve) => (release = resolve));
    const opening = new Promise((resolve) => (started = resolve));
    mock.method(PdfDocument.prototype, "open", async function (...args) {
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
      assert.equal(viewer.getCurrentPage(), 4);
      assertClose(viewer.pdfViewer.currentScale, 1.25, 5);
      assertClose(viewer.location.left, position.left, 0);
      assertClose(viewer.location.top, position.top, 0);
      assertClose(publishedView?.left, position.left, 0);
      assertClose(publishedView?.top, position.top, 0);
    } finally {
      publication.dispose();
      release();
      await pending;
    }
  });

  it("settles a zoom started during reload before replacing the old document", async ({ mock }) => {
    await open({ pages: 5 });
    viewer.setScale(1.25);
    const PdfDocument = require("../../lib/document");
    const original = PdfDocument.prototype.open;
    const opening = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    mock.method(PdfDocument.prototype, "open", async function (...args) {
      const pdf = await original.apply(this, args);
      opening.resolve();
      await blocked.promise;
      return pdf;
    });
    const pending = viewer.reload();
    const animation = viewer.zoomAnimation;
    try {
      await opening.promise;
      mock.method(animation, "requestFrame", () => {});
      const matchMedia = animation.window.matchMedia.bind(animation.window);
      mock.method(animation.window, "matchMedia", (query) =>
        query === "(prefers-reduced-motion: reduce)" ? { matches: false } : matchMedia(query),
      );
      viewer.setScale(2, { smooth: true });
      animation.tick(animation.duration / 2);
      const scale = animation.previewScale;
      assert.ok(scale > 1.25);
      assert.ok(scale < 2);
      assert.notEqual(viewer.pagesElement.style.transform, "");
      blocked.resolve();
      await pending;
      assert.equal(animation.active, false);
      assert.equal(viewer.pagesElement.style.transform, "");
      assertClose(viewer.pdfViewer.currentScale, scale, 5);
    } finally {
      blocked.resolve();
      animation.cancel({ redraw: false });
      await pending;
    }
  });

  it("coalesces a repeated explicit reload and still opens the latest file", async ({ mock }) => {
    await open({ pages: 3 });
    const blocked = Promise.withResolvers();
    const positioning = Promise.withResolvers();
    const geometry = viewer.ensurePageGeometry.bind(viewer);
    mock.method(viewer, "ensurePageGeometry", async (page) => {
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
      assert.equal(viewer.reloadPreview.positioning, true);
      fs.writeFileSync(viewer.getPath(), createPdf({ pages: 5 }));
      const second = viewer.reload();
      assert.notEqual(second, first);
      assert.equal(viewer.reload(), second);
      blocked.resolve();
      await second;
      assert.equal(viewer.getPageCount(), 5);
      assert.deepEqual(loads, [4, 5]);
    } finally {
      subscription.dispose();
      blocked.resolve();
      await first;
    }
  });

  it("publishes loaded document metadata and retires reload observations", async ({ mock }) => {
    await open({ pages: 3 });
    const changed = mock.fn();
    const lease = viewer.onDidChangeMetadata(changed);
    try {
      const [section] = await viewer.getMetadata();
      assert.equal(section.id, "pdf");
      assert.equal(section.rows.find((row) => row.id === "pages").value, 3);
      await viewer.reload();
      assert.ok(changed.mock.callCount() > 0);
      lease.dispose();
      changed.mock.resetCalls();
      viewer.emitter.emit("did-load", viewer.pdfDocument);
      assert.equal(changed.mock.callCount(), 0);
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
      assert.equal(headers[0].text, "First");
      await navigation.navigateTo(viewer, headers[1], { focus: false });
      assert.equal(viewer.getCurrentPage(), 3);
      const factory = main.provideSearchAdapter();
      assert.equal(factory.handlesItem(viewer), true);
      assert.equal(factory.canReplaceItem(viewer), false);
      const adapter = factory.getAdapterForItem(viewer);
      await adapter.search({ findPattern: "integration", caseSensitive: false, useRegex: false });
      assert.equal(adapter.getResultCount(), 3);
      await adapter.selectNext();
      assert.ok(adapter.getCurrentResultIndex() >= 0);
      assert.equal(viewer.element.querySelector("input[type=search]"), null);
    } finally {
      subscription.dispose();
    }
  });

  it("opens the context menu without invoking SyncTeX and keeps its clicked coordinates", async ({
    mock,
  }) => {
    await open();
    const sync = mock.fn(async () => null);
    const service = { syncToSource: sync };
    viewer.getSyncTex = () => service;
    const page = openPageContextMenu();
    assert.equal(sync.mock.callCount(), 0);
    assert.equal(viewer.contextPosition.page, 1);
    lumine.commands.dispatch(page, "pdf-view:synctex");
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(sync.mock.calls.at(-1).arguments[1], 1);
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
      assert.notEqual(source, primary);
      assert.notEqual(sourcePane, pdfPane);
      assert.equal(sourcePane, pdfPane.findLeftmostSibling());
      assert.equal(sourcePane.getContainer(), container);
      assert.deepEqual(source.getCursorBufferPosition().toArray(), [1, 1]);

      source.setCursorBufferPosition([0, 0]);
      assert.equal(container.getActivePane(), sourcePane);
      const [reused] = await lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      assert.equal(reused, source);
      assert.deepEqual(source.getCursorBufferPosition().toArray(), [1, 1]);
      assert.deepEqual(primary.getCursorBufferPosition().toArray(), [0, 0]);
      assert.equal(container.getPanes().length, 2);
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
      assert.equal(requests.length, 2);
      assert.equal(requests[0].signal.aborted, true);
      assert.equal(requests[1].signal.aborted, false);
      assert.deepEqual(await firstSearch, [undefined]);

      requests[1].response.resolve({ file: newPath, line: 3, column: 1 });
      const [editor] = await secondSearch;
      assert.equal(editor.getPath(), newPath);
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [2, 1]);
      assert.equal(workspace.paneForItem(editor), pdfPane.findLeftmostSibling());

      requests[0].response.resolve({ file: oldPath, line: 2, column: 1 });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(workspace.getActiveTextEditor(), editor);
      assert.ok(
        !workspace
          .getTextEditors()
          .map((item) => item.getPath())
          .includes(oldPath),
      );
    } finally {
      for (const request of requests) request.response.resolve(null);
      provider.dispose();
    }
  });

  it("discards inverse SyncTeX when another window takes focus during the provider request", async ({
    mock,
  }) => {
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
      const focusedWindow = mock.method(workspace, "getFocusedWindow", () => window);
      search = lumine.commands.dispatch(openPageContextMenu(), "pdf-view:synctex");
      await started.promise;
      primaryPane.activate();
      focusedWindow.mock.mockImplementation(() => primary);
      response.resolve({ file: sourcePath, line: 2, column: 1 });
      await search;
      assert.equal(workspace.getActivePane(), primaryPane);
      assert.equal(
        workspace.getTextEditors().some((editor) => editor.getPath() === sourcePath),
        false,
      );
      assert.deepEqual(container.getPanes(), [pdfPane]);
      assert.equal(pdfPane.getActiveItem(), viewer);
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
      assert.equal(capturedSignal.aborted, false);
      pdfPane.activateItem(other);
      assert.equal(capturedSignal.aborted, true);
      assert.deepEqual(await search, [undefined]);
      assert.equal(pdfPane.getContainer().getActivePane(), sibling);
    } finally {
      response.resolve(null);
      provider.dispose();
      other.destroy();
    }
  });

  for (const [description, jump, delayedPage, destination = 5] of [
    ["a page jump", () => viewer.goToPage(5), 5],
    ["a named action", () => viewer.linkService.executeNamedAction("LastPage"), 8, 8],
    ["a zoom link", () => viewer.applyHash("#page=5&zoom=125"), 5],
    // At this destination the bottom of page 5 and the top of page 6 share the viewport.
    ["a destination across two sheets", () => viewer.scrollToPosition(5, 20, 400), 6],
    ["a buffered destination with a new neighbor", () => viewer.scrollToPosition(2, 20, 400), 3, 2],
  ]) {
    it(`keeps the last picture until every visible sheet paints after ${description}`, async ({
      mock,
    }) => {
      await open({ pages: 8 });
      const { pdfViewer, viewport } = viewer;
      const queue = pdfViewer.renderingQueue;
      const held = pdfViewer.getPageView(delayedPage - 1);
      if (destination === 2)
        await window.waitForFrames(() => queue.isViewFinished(pdfViewer.getPageView(1)), {
          description: "prefetched second sheet",
        });
      const render = queue.renderView.bind(queue);
      const gate = mock.method(queue, "renderView", (page) =>
        page === held ? false : render(page),
      );
      const preview = () => viewer.element.querySelector(".pdf-view-navigation-preview");
      await jump();
      await window.waitForFrames(() => gate.mock.calls.some((call) => call.arguments[0] === held), {
        description: `waiting to draw page ${delayedPage}`,
      });
      assert.equal(viewer.getCurrentPage(), destination);
      assert.ok(pdfViewer._getVisiblePages().ids.has(delayedPage));
      if (delayedPage !== destination)
        assert.ok(queue.isViewFinished(pdfViewer.getPageView(destination - 1)));
      assert.ok(preview()?.querySelector("canvas")?.width);
      assert.equal(preview().nextElementSibling, viewport);
      assert.equal(getComputedStyle(viewport).opacity, "0");
      assert.equal(viewer.pageClip.inert, true);

      gate.mock.restore();
      pdfViewer.update();
      await window.waitForFrames(() => queue.isViewFinished(held), {
        description: `page ${delayedPage} rendered`,
      });
      assert.equal(preview(), null);
      assert.equal(getComputedStyle(viewport).opacity, "1");
      assert.equal(viewer.pageClip.inert, false);
    });
  }

  for (const first of [5, 7]) {
    it(`keeps one picture through consecutive jumps when page ${first} arrives first`, async ({
      mock,
    }) => {
      await open({ pages: 8 });
      viewer.setScale(1);
      const { pdfViewer, pdfDocument, viewport } = viewer;
      const sheets = await Promise.all([pdfDocument.getPage(5), pdfDocument.getPage(7)]);
      const gates = new Map([
        [5, Promise.withResolvers()],
        [7, Promise.withResolvers()],
      ]);
      const transport = pdfDocument._transport;
      const getPage = transport.getPage.bind(transport);
      mock.method(transport, "getPage", (number) => gates.get(number)?.promise ?? getPage(number));
      const release = (number) => gates.get(number).resolve(sheets[number === 5 ? 0 : 1]);
      const painted = (number) =>
        pdfViewer.renderingQueue.isViewFinished(pdfViewer.getPageView(number - 1));
      try {
        const old = viewer.goToPage(5);
        const picture = viewer.navigationPreview.layer?.querySelector("canvas");
        assert.ok(picture?.width);
        const latest = viewer.applyHash("#page=7");
        if (first === 5) {
          release(5);
          await old;
          await window.waitForFrames(() => painted(5), { description: "intermediate page ready" });
          assert.ok(picture.checkVisibility({ checkOpacity: true }), "Keep the original picture");
          assert.equal(getComputedStyle(viewport).opacity, "0");
        }
        release(7);
        await latest;
        await window.waitForFrames(() => painted(7), { description: "final page ready" });
        release(5);
        await old;
        assert.equal(viewer.getCurrentPage(), 7);
        assert.equal(picture.isConnected, false);
        assert.equal(getComputedStyle(viewport).opacity, "1");
      } finally {
        release(5);
        release(7);
      }
    });
  }

  it("keeps the previous picture through a tab switch during a page jump", async ({ mock }) => {
    const other = await lumine.workspace.open();
    await open({ pages: 8 });
    const pane = lumine.workspace.paneForItem(viewer);
    const { pdfViewer, navigationPreview, viewport } = viewer;
    const target = pdfViewer.getPageView(5);
    const hold = mock.method(pdfViewer.renderingQueue, "renderView", () => false);
    await viewer.goToPage(6);
    const image = navigationPreview.layer.querySelector("canvas");
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    assert.ok(image.isConnected && image.width, "Keep the last painted viewport");
    assert.equal(navigationPreview.timer, null);
    pane.activateItem(viewer);
    await new Promise(requestAnimationFrame);
    assert.ok(image.isConnected && image.width, "Cover the first frame after return");
    assert.equal(getComputedStyle(viewport).opacity, "0");
    assert.ok(navigationPreview.timer != null);
    hold.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(() => pdfViewer.renderingQueue.isViewFinished(target), {
      description: "destination sheet after tab return",
    });
    assert.equal(image.width, 0);
    assert.equal(viewer.pageClip.inert, false);
    assert.equal(viewer.getCurrentPage(), 6);
  });

  it("lets a newer jump take over the picture retained by a hidden tab", async ({ mock }) => {
    const other = await lumine.workspace.open();
    await open({ pages: 320 });
    const pane = lumine.workspace.paneForItem(viewer);
    const { pdfViewer, navigationPreview } = viewer;
    const hold = mock.method(pdfViewer.renderingQueue, "renderView", () => false);
    await viewer.goToPage(170);
    const image = navigationPreview.layer.querySelector("canvas");
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    viewer.goToPage(260);
    pane.activateItem(viewer);
    await new Promise(requestAnimationFrame);
    assert.ok(image.isConnected && image.width, "Keep one picture across the two jumps");
    assert.equal(viewer.getCurrentPage(), 260);
    viewer.handleWheel(new WheelEvent("wheel", { deltaY: 40 }));
    assert.equal(image.width, 0);
    assert.equal(navigationPreview.layer, null);
    assert.equal(navigationPreview.timer, null);
    assert.equal(viewer.pageClip.hasAttribute("aria-hidden"), false);
    hold.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(
      () => pdfViewer.renderingQueue.isViewFinished(pdfViewer.getPageView(259)),
      {
        description: "last selected page after manual interruption",
      },
    );
  });

  for (const action of ["invalid", "aborted", "interrupted"]) {
    it(`releases a held picture when the next destination is ${action}`, async () => {
      await open({ pages: 8 });
      const { pdfViewer, viewport } = viewer;
      const pending = Promise.withResolvers();
      const controller = new AbortController();
      const old = viewer.goToPage(5);
      const latest = viewer.navigateToDestination(pending.promise, { signal: controller.signal });
      await old;
      await window.waitForFrames(
        () => pdfViewer.renderingQueue.isViewFinished(pdfViewer.getPageView(4)),
        {
          description: "intermediate page behind a pending destination",
        },
      );
      assert.ok(viewer.navigationPreview.layer);
      if (action === "aborted") {
        controller.abort();
        assert.equal(viewer.navigationPreview.layer, null);
      }
      if (action === "interrupted") {
        viewer.handleWheel(new WheelEvent("wheel", { deltaY: 40 }));
        assert.equal(viewer.navigationPreview.layer, null);
      }
      pending.resolve(action === "invalid" ? null : [6, { name: "Fit" }]);
      assert.equal(await latest, false);
      assert.equal(viewer.getCurrentPage(), 5);
      assert.equal(viewer.navigationPreview.layer, null);
      assert.equal(viewer.pageClip.inert, false);
      assert.equal(getComputedStyle(viewport).opacity, "1");
    });
  }

  it("ignores an abort after a newer destination takes over the picture", async () => {
    await open({ pages: 8 });
    const controller = new AbortController();
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const old = viewer.goToPage(5);
    const picture = viewer.navigationPreview.layer;
    assert.ok(picture);
    const cancelled = viewer.navigateToDestination(first.promise, { signal: controller.signal });
    const latest = viewer.navigateToDestination(second.promise);
    controller.abort();
    first.resolve([5, { name: "Fit" }]);
    assert.equal(await cancelled, false);
    await old;
    assert.ok(viewer.navigationPreview.layer === picture, "New destination owns the picture");
    second.resolve([6, { name: "Fit" }]);
    assert.equal(await latest, true);
    await window.waitForFrames(() => !picture.isConnected, {
      description: "last destination painted",
    });
    assert.equal(viewer.getCurrentPage(), 7);
  });

  for (const [rotation, x, y] of [
    [90, 0.68, 0.3],
    [180, 0.7, 0.68],
    [270, 0.32, 0.7],
  ]) {
    it(`retains a clipped image during a ${rotation} degree page redraw`, async ({ mock }) => {
      await open({ pages: 8 });
      const { pdfViewer, viewport } = viewer;
      const page = pdfViewer.getPageView(0);
      const queue = pdfViewer.renderingQueue;
      await window.waitForFrames(() => queue.isViewFinished(page), {
        description: "original canvas",
      });
      // Mark an asymmetric position, independent of font and raster density.
      const source = page.canvas;
      const context = source.getContext("2d");
      context.save();
      context.resetTransform();
      context.fillStyle = "red";
      context.fillRect(
        source.width * 0.28,
        source.height * 0.3,
        source.width * 0.04,
        source.height * 0.04,
      );
      context.restore();
      mock.method(queue, "renderView", () => false);
      viewer.setScale(1.5);
      await viewer.rotate(rotation);
      viewport.scrollTo(
        page.div.offsetLeft + (page.div.offsetWidth - viewport.clientWidth) / 2,
        page.div.offsetTop + (page.div.offsetHeight - viewport.clientHeight) / 2,
      );
      const rect = source.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      assert.ok(rect.left < bounds.left && rect.top < bounds.top, "Both axes are cropped");
      await viewer.goToPage(5);
      const copy = viewer.navigationPreview.layer.querySelector("canvas");
      const cut = copy.getBoundingClientRect();
      assert.ok(cut.width <= bounds.width && cut.height <= bounds.height);
      const pixel = copy
        .getContext("2d")
        .getImageData(
          ((rect.left + x * rect.width - cut.left) * copy.width) / cut.width,
          ((rect.top + y * rect.height - cut.top) * copy.height) / cut.height,
          1,
          1,
        );
      assert.deepEqual([...pixel.data], [255, 0, 0, 255]);
    });
  }

  it("holds the last complete picture when reloading during a page jump", async ({ mock }) => {
    await open({ pages: 8 });
    const { pdfViewer, viewport } = viewer;
    const queue = pdfViewer.renderingQueue;
    const pending = mock.method(queue, "renderView", () => false);
    await viewer.goToPage(5);
    const picture = viewer.navigationPreview.layer?.querySelector("canvas");
    assert.ok(picture?.width);
    const reloading = viewer.reload();
    viewer.navigationPreview.expire();
    assert.ok(picture.isConnected, "Keep the last painted sheet during the read");
    await reloading;
    for (let frame = 0; frame < 3; frame++) {
      await new Promise(requestAnimationFrame);
      assert.ok(picture.width && picture.checkVisibility({ checkOpacity: true }));
      assert.equal(getComputedStyle(viewport).opacity, "0");
    }
    pending.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(() => queue.isViewFinished(pdfViewer.getPageView(4)), {
      description: "new fifth page after the interrupted jump",
    });
    assert.equal(picture.isConnected, false);
    assert.equal(viewer.pageClip.inert, false);
    assert.equal(getComputedStyle(viewport).opacity, "1");
  });

  it("gives a newer page jump precedence over a destination awaiting readiness", async () => {
    await open({ pages: 6 });
    const pending = viewer.scrollToPosition(3, 20, 400);
    await viewer.goToPage(5);
    assert.equal(await pending, false);
    assert.equal(viewer.getCurrentPage(), 5);
  });

  it("keeps the previous page when forward SyncTeX is cancelled during page geometry", async ({
    mock,
  }) => {
    await open({ pages: 3 });
    const ensurePageGeometry = viewer.ensurePageGeometry.bind(viewer);
    const geometryStarted = Promise.withResolvers();
    const geometryReady = Promise.withResolvers();
    mock.method(viewer, "ensurePageGeometry", async (page) => {
      if (page === 2) {
        geometryStarted.resolve();
        await geometryReady.promise;
      }
      return ensurePageGeometry(page);
    });
    const scroll = mock.method(viewer.pdfViewer, "scrollPageIntoView");
    const controller = new AbortController();
    const navigation = viewer.scrollToPosition(2, 20, 700, { signal: controller.signal });
    try {
      await geometryStarted.promise;
      controller.abort();
    } finally {
      geometryReady.resolve();
    }
    assert.equal(await navigation, false);
    assert.equal(scroll.mock.callCount(), 0);
    assert.equal(viewer.getCurrentPage(), 1);

    assert.equal(await viewer.scrollToPosition(2, 20, 700), true);
    assert.equal(scroll.mock.calls.at(-1).arguments[0].pageNumber, 2);
  });

  it("keeps the previous PDF visible when a reload cannot parse the replacement", async () => {
    await open();
    const previous = viewer.pdfDocument;
    fs.writeFileSync(viewer.getPath(), "not a PDF");
    await assert.rejects(viewer.reload());
    assert.equal(viewer.pdfDocument, previous);
    assert.notEqual(viewer.pagesElement.querySelector("canvas"), null);
    assert.notEqual(viewer.error, null);
    assert.equal(await viewer.whenReady(), viewer);
  });

  it("restores a reload rejected after the native viewer accepted the replacement", async ({
    mock,
  }) => {
    await open({ pages: 3 });
    const previous = viewer.document;
    const previousPdf = viewer.pdfDocument;
    const original = viewer.pdfViewer.setDocument.bind(viewer.pdfViewer);
    const failure = new Error("Native PDF installation failed");
    let candidate;
    mock.method(viewer.pdfViewer, "setDocument", (pdf) => {
      original(pdf);
      if (pdf && pdf !== previousPdf) {
        candidate = viewer.document;
        throw failure;
      }
    });

    await assert.rejects(viewer.reload(), failure);

    assert.equal(viewer.document, previous);
    assert.equal(viewer.pdfDocument, previousPdf);
    assert.equal(viewer.pdfViewer.pdfDocument, previousPdf);
    assert.equal(viewer.searchAdapter.document, previousPdf);
    assert.equal(previous.closed, false);
    assert.equal(candidate.closed, true);
    assert.equal(await viewer.whenReady(), viewer);
    assert.equal(await viewer.scrollToDestination([2, { name: "Fit" }]), true);
    assert.equal(viewer.getCurrentPage(), 3);
  });

  it("restores the previous live document when reload positioning fails", async ({ mock }) => {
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
    const position = mock.method(viewer.adaptiveZoom, "update", async () => {
      throw failure;
    });

    await assert.rejects(viewer.reload(), failure);

    assert.equal(viewer.document, previous);
    assert.equal(viewer.pdfDocument, previous.pdf);
    assert.equal(viewer.pdfViewer.pdfDocument, previous.pdf);
    assert.equal(viewer.searchAdapter.document, previous.pdf);
    assert.equal(previous.closed, false);
    assert.equal(await viewer.whenReady(), viewer);
    position.mock.restore();
    await conditionPromise(
      () => viewer.pdfViewer.getPageView(1).renderingState === 3,
      "restored second page",
    );
    assert.equal(viewer.viewport.scrollTop, top);
    assert.equal(getComputedStyle(viewer.viewport).opacity, "1");
    assert.equal(original.isConnected, false);
    assert.equal(viewer.element.querySelector(".pdf-view-reload-preview"), null);
    assert.equal(await viewer.scrollToDestination([2, { name: "Fit" }]), true);
  });

  it("keeps a committed replacement usable when initial positioning fails", async ({ mock }) => {
    await open({ pages: 3 });
    viewer.setScale(1.25);
    const previous = viewer.document;
    const replacement = path.join(directory, "replacement.pdf");
    fs.writeFileSync(replacement, createPdf({ pages: 2 }));
    const failure = new Error("Replacement PDF positioning failed");
    const position = mock.method(viewer, "applyHash", async () => {
      throw failure;
    });

    await assert.rejects(viewer.reusePendingDocument(replacement, "#page=2"), failure);

    assert.equal(viewer.getPath(), replacement);
    assert.notEqual(viewer.document, previous);
    assert.equal(viewer.document.closed, false);
    assert.equal(viewer.pdfViewer.pdfDocument, viewer.pdfDocument);
    assert.equal(viewer.searchAdapter.document, viewer.pdfDocument);
    assert.equal(previous.closed, true);
    assert.equal(await viewer.whenReady(), viewer);
    position.mock.restore();
    assert.equal(await viewer.scrollToDestination([1, { name: "Fit" }]), true);
    assert.equal(viewer.getCurrentPage(), 2);
  });

  it("settles an interrupted initialization and releases both document generations", async ({
    mock,
  }) => {
    await open();
    const previous = viewer.document;
    const original = viewer.pdfViewer.setDocument.bind(viewer.pdfViewer);
    mock.method(viewer.pdfViewer, "setDocument", (pdf) => {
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
    assert.equal(viewer.pageClip.classList.contains("is-reloading"), false);
    assert.equal(previous.closed, true);
    assert.equal(viewer.document.closed, true);
  });
});
