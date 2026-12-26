const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF help navigation integration", () => {
  let main,
    directory,
    source,
    sourceElement,
    sourcePane,
    service,
    viewer,
    observations,
    textRenders;
  let viewerSubscription, workspaceOpen, openWorkspace, workspaceStyle;

  beforeEach(async ({ mock }) => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-help-navigation-"));
    observations = new Set();
    textRenders = new Map();
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
    workspaceStyle = lumine.workspace.getElement().style.cssText;
    lumine.workspace.getElement().style.cssText = "width:1400px;height:850px";
    const sourcePath = path.join(directory, "source.dat");
    fs.writeFileSync(sourcePath, "+PROG AQUA\nHEAD Manual navigation\nEND\n");
    source = await lumine.workspace.open(sourcePath);
    sourceElement = lumine.views.getView(source);
    sourcePane = lumine.workspace.paneForItem(source);
    sourceElement.focus();
    service = main.providePdfView();
    viewerSubscription = main.observeViewers((item) => {
      viewer = item;
      observations.add(item.fileObservation);
      item.element.style.cssText = "position:absolute;width:600px;height:650px;top:0;left:0";
      let observedBus;
      const observeRuntime = () => {
        if (item.eventBus === observedBus) return;
        observedBus = item.eventBus;
        observedBus.on("textlayerrendered", ({ source: pageView }) => {
          textRenders.set(pageView, (textRenders.get(pageView) || 0) + 1);
        });
      };
      if (item.eventBus) observeRuntime();
      else {
        // A fresh viewer yields before initializing its runtime. Subscribe
        // immediately after that initialization, before the first PDF opens.
        const initializeRuntime = item.initializeRuntime.bind(item);
        mock.method(item, "initializeRuntime", () => {
          initializeRuntime();
          observeRuntime();
        });
      }
    });
    mock.method(service, "open");
    openWorkspace = lumine.workspace.open.bind(lumine.workspace);
    workspaceOpen = mock.method(lumine.workspace, "open");
  });

  afterEach(async () => {
    viewerSubscription?.dispose();
    if (viewer?.fileObservation) observations.add(viewer.fileObservation);
    await lumine.packages.deactivatePackage("pdf-view");
    await Promise.all([...observations].map((observation) => observation.closed));
    source?.destroy();
    lumine.workspace.getElement().style.cssText = workspaceStyle;
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error("Unsafe PDF help fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    viewer = null;
  });

  function manual(name) {
    const file = path.join(directory, `${name}.pdf`);
    fs.writeFileSync(
      file,
      createPdf({
        pages: 3,
        outline: [
          { title: "First command", page: 0, dest: "first", mode: "FitH", top: 700 },
          {
            title: "Current command",
            page: 2,
            dest: "command",
            mode: "XYZ",
            coordinates: "10 650 2.5",
          },
        ],
      }),
    );
    return file;
  }

  async function help(file, destination) {
    // Explicit test orchestration selects the actual SOFiSTiK consumer without
    // activating the package or requiring an installed SOFiSTiK environment.
    const { getViewer } = require(
      path.join(lumine.packages.resolvePackagePath("sofistik-tools"), "lib", "manual-navigation"),
    );
    viewer = await getViewer.call({ pdfViewService: service }, file, destination, true);
    assert.notEqual(viewer, null);
    return viewer;
  }

  async function frames() {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  async function rendered(pageNumber = viewer.getCurrentPage(), afterTextRender = 0) {
    await conditionPromise(
      () => {
        const page = viewer.pdfViewer.getPageView(pageNumber - 1);
        return (
          viewer.getCurrentPage() === pageNumber &&
          page?.renderingState === 3 &&
          page.canvas &&
          (textRenders.get(page) || 0) > afterTextRender
        );
      },
      "help PDF canvas and late text layer",
      15000,
    );
    await frames();
  }

  function expectSourceFocus() {
    assert.equal(lumine.workspace.getActivePane(), sourcePane);
    assert.equal(sourceElement.contains(document.activeElement), true);
  }

  function expectPageTop(pageNumber) {
    const page = viewer.pdfViewer.getPageView(pageNumber - 1).div.getBoundingClientRect();
    const viewport = viewer.viewport.getBoundingClientRect();
    assert.ok(Math.abs(page.top - viewport.top) < 1.1);
  }

  async function helpPicker(file) {
    const launcher = (await lumine.packages.activatePackage("launcher")).mainModule;
    const HelpList = require(
      path.join(lumine.packages.resolvePackagePath("sofistik-tools"), "lib", "help-list"),
    );
    const list = new HelpList({
      isActive: () => true,
      pdfViewService: service,
      launcherService: launcher.provideLauncher(),
    });
    return list.performAction({ filePath: file }, "choose-opener", "command");
  }

  function pickerManual() {
    const file = path.join(directory, "picker-help.pdf");
    fs.writeFileSync(
      file,
      createPdf({
        pages: 3,
        outline: [
          { title: "First command", page: 0, dest: "FIRST" },
          {
            title: "Current command",
            page: 2,
            dest: "COMMAND",
            mode: "XYZ",
            coordinates: "10 650 2.5",
          },
        ],
      }),
    );
    return file;
  }

  it(
    "opens the PDF choice from the real help picker through the service at the destination's page top",
    { timeout: 30000 },
    async () => {
      const file = pickerManual();
      await help(file, "FIRST");
      await viewer.setScale(1.25);
      await rendered(1);
      const original = viewer;
      const pdf = viewer.pdfDocument;
      const host = await helpPicker(file);
      try {
        const list = host.getModel();
        await list.selectItemById(service.openerId);
        const opensBefore = service.open.mock.callCount();
        const workspaceBefore = workspaceOpen.mock.callCount();
        assert.ok(
          !list
            .getAvailableActions()
            .map(({ command }) => command)
            .includes("launcher:open-in-new-window"),
        );

        assert.equal((await list.confirmSelection()).status, "success");
        assert.equal(service.open.mock.callCount(), opensBefore + 1);
        const [openedPath, options] = service.open.mock.calls.at(-1).arguments;
        assert.equal(openedPath, file);
        assert.equal(options.dest, "COMMAND");
        assert.equal(options.destinationMode, "page");
        assert.equal(options.activatePane, true);
        assert.equal(options.pane, sourcePane);
        assert.equal(
          workspaceOpen.mock.calls
            .slice(workspaceBefore)
            .every(({ arguments: [item] }) => item === original),
          true,
        );
        assert.equal(viewer, original);
        assert.equal(viewer.pdfDocument, pdf);
        await rendered(3);
        expectPageTop(3);
        assertClose(viewer.pdfViewer.currentScale, 1.25, 5);
        assert.equal(lumine.workspace.getActivePane(), lumine.workspace.paneForItem(viewer));
      } finally {
        await host.destroy();
        await lumine.packages.deactivatePackage("launcher");
      }
    },
  );

  it(
    "keeps the help picker's text-editor choice on the ordinary opener path",
    { timeout: 30000 },
    async () => {
      const file = pickerManual();
      const host = await helpPicker(file);
      try {
        const list = host.getModel();
        await list.selectItemById("text-editor");
        const opensBefore = service.open.mock.callCount();
        assert.ok(
          list
            .getAvailableActions()
            .map(({ command }) => command)
            .includes("launcher:open-in-new-window"),
        );
        assert.equal((await list.confirmSelection()).status, "success");
        assert.equal(service.open.mock.callCount(), opensBefore);
        const [openedPath, options] = workspaceOpen.mock.calls.at(-1).arguments;
        assert.equal(openedPath, file);
        assert.equal(options.opener, "text-editor");
        assert.equal(options.uriFragment, "nameddest=COMMAND");
        assert.equal(sourcePane.getActiveItem().getPath(), file);
      } finally {
        await host.destroy();
        for (const editor of lumine.workspace.getTextEditors()) {
          if (editor.getPath() === file) editor.destroy();
        }
        await lumine.packages.deactivatePackage("launcher");
      }
    },
  );

  for (const scale of ["page-width", 1.25]) {
    it(
      `keeps source focus and ${scale} when a reused help viewer changes manuals`,
      { timeout: 30000 },
      async () => {
        const first = manual("aqua");
        const second = manual("ase");
        await help(first, "first");
        await rendered(1);
        expectSourceFocus();
        assert.notEqual(lumine.workspace.paneForItem(viewer), sourcePane);
        await viewer.setScale(scale);
        const original = viewer;
        const previousDocument = viewer.pdfDocument;
        await help(second, "command");
        await rendered(3);
        expectPageTop(3);
        assert.equal(viewer, original);
        assert.notEqual(viewer.pdfDocument, previousDocument);
        assert.equal(viewer.getPath(), second);
        assert.equal(viewer.getViewState().scaleValue, String(scale));
        assert.equal(viewer.getViewState().zoomMode, null);
        if (typeof scale === "number") assertClose(viewer.pdfViewer.currentScale, scale, 5);
        expectSourceFocus();
        const [openedPath, options] = service.open.mock.calls.at(-1).arguments;
        assert.equal(openedPath, second);
        assert.equal(options.dest, "command");
        assert.equal(options.tag, "SOFiSTiK");
        assert.equal(options.destinationMode, "page");
      },
    );
  }

  it(
    "repeats the current help address without replacing its rendered canvas or stealing focus",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = manual("current-help");
      await help(file, "command");
      await rendered(3);
      expectPageTop(3);
      await viewer.setScale(1.25);
      await rendered(3);
      const pdf = viewer.pdfDocument;
      const page = viewer.pdfViewer.getPageView(2);
      const canvas = page.canvas;
      const renderCount = textRenders.get(page);
      const draw = mock.method(page, "draw");
      const clear = mock.method(viewer.pdfViewer, "setDocument");
      for (let index = 0; index < 3; index++) {
        await help(file, "command");
        await frames();
        assert.equal(viewer.pdfDocument, pdf);
        assert.equal(page.canvas, canvas);
        assert.equal(page.renderingState, 3);
        assertClose(viewer.pdfViewer.currentScale, 1.25, 5);
        expectPageTop(3);
        expectSourceFocus();
      }
      assert.equal(clear.mock.callCount(), 0);
      assert.equal(textRenders.get(page), renderCount);
      assert.equal(draw.mock.callCount(), 0);
      // PDF.js can leave a one-shot text-layer focus listener after navigating
      // to an already rendered page. Force a later real layer render to catch it.
      await viewer.setScale(1.5);
      await rendered(3, renderCount);
      expectSourceFocus();
    },
  );

  it(
    "keeps an identical open request rendered and resolves its live tab icon from the path",
    { timeout: 30000 },
    async ({ mock }) => {
      const first = manual("first-manual");
      const second = manual("second-manual");
      await help(first, "command");
      await rendered(3);
      const icon = document.createElement("span");
      viewer.element.append(icon);
      const binding = lumine.icons.applyTo(icon, { item: viewer });
      try {
        assert.equal(icon.dataset.name, "first-manual.pdf");
        assert.equal(icon.dataset.path, first);
        const pdf = viewer.pdfDocument;
        const page = viewer.pdfViewer.getPageView(2);
        const canvas = page.canvas;
        const clear = mock.method(viewer.pdfViewer, "setDocument");
        assert.equal(
          await service.open(first, {
            tag: "SOFiSTiK",
            dest: "command",
            destinationMode: "page",
          }),
          viewer,
        );
        await frames();
        assert.equal(viewer.pdfDocument, pdf);
        assert.equal(page.canvas, canvas);
        assert.equal(page.renderingState, 3);
        assert.equal(clear.mock.callCount(), 0);
        expectSourceFocus();
        await help(second, "command");
        await rendered(3);
        assert.equal(icon.dataset.name, "second-manual.pdf");
        assert.equal(icon.dataset.path, second);
        expectSourceFocus();
      } finally {
        binding.dispose();
        icon.remove();
      }
    },
  );

  it(
    "ignores an obsolete destination failure after replacing its manual",
    { timeout: 30000 },
    async ({ mock }) => {
      await help(manual("old-help"), "first");
      await rendered(1);
      let rejectDestination;
      const delayed = new Promise((_resolve, reject) => {
        rejectDestination = reject;
      });
      const prototype = Object.getPrototypeOf(viewer.pdfDocument);
      const original = prototype.getDestination;
      mock.method(prototype, "getDestination", function (name) {
        return name === "delayed" ? delayed : original.call(this, name);
      });
      const pending = service.open(viewer.getPath(), {
        tag: "SOFiSTiK",
        dest: "delayed",
        destinationMode: "page",
      });
      await conditionPromise(
        () =>
          prototype.getDestination.mock.calls
            .map((call) => call.arguments)
            .some(([name]) => name === "delayed"),
        "obsolete help destination lookup",
        5000,
      );
      const next = manual("new-help");
      await help(next, "command");
      rejectDestination(new Error("Obsolete PDF worker"));
      assert.equal(await pending, null);
      await rendered(3);
      assert.equal(viewer.getPath(), next);
      expectSourceFocus();
    },
  );

  it(
    "coalesces concurrent opens with the same tag and follows the latest destination",
    { timeout: 30000 },
    async () => {
      const oldFile = manual("parallel-old-help");
      const file = manual("parallel-help");
      const options = { tag: "SOFiSTiK", destinationMode: "page" };
      const first = service.open(oldFile, { ...options, dest: "first" });
      const second = service.open(file, { ...options, dest: "command" });
      const [obsolete, current] = await Promise.all([first, second]);
      assert.equal(obsolete, null);
      assert.notEqual(current, null);
      viewer = current;
      await rendered(3);
      expectPageTop(3);
      assert.equal(viewer.getPath(), file);
      assert.deepEqual([...main.viewers], [current]);
      expectSourceFocus();
    },
  );

  it(
    "keeps the newest same-file request after an older destination resolves",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = manual("overlapping-help");
      await help(file, "first");
      await rendered(1);
      const pdf = viewer.pdfDocument;
      const prototype = Object.getPrototypeOf(pdf);
      const original = prototype.getDestination;
      let releaseDestination;
      const delayed = new Promise((resolve) => {
        releaseDestination = resolve;
      });
      const lookup = mock.method(prototype, "getDestination", function (name) {
        return name === "delayed" ? delayed : original.call(this, name);
      });
      const pending = service.open(file, {
        tag: "SOFiSTiK",
        dest: "delayed",
        destinationMode: "page",
      });
      await conditionPromise(
        () => lookup.mock.calls.map((call) => call.arguments).some(([name]) => name === "delayed"),
        "delayed same-file help destination",
        5000,
      );
      await help(file, "command");
      releaseDestination(await original.call(pdf, "first"));
      assert.equal(await pending, null);
      await rendered(3);
      expectPageTop(3);
      assert.equal(viewer.pdfDocument, pdf);
      expectSourceFocus();
    },
  );

  it(
    "opens separate viewers when reuse is disabled for the same tag",
    { timeout: 30000 },
    async () => {
      const file = manual("separate-help");
      const first = await service.open(file, { tag: "SOFiSTiK", reuse: false });
      const second = await service.open(file, { tag: "SOFiSTiK", reuse: false });
      assert.notEqual(second, first);
      assert.deepEqual([...main.viewers], [first, second]);
      assert.notEqual(lumine.workspace.paneForItem(first), null);
      assert.notEqual(lumine.workspace.paneForItem(second), null);
      expectSourceFocus();
    },
  );

  it(
    "reuses a file without a tag and activates its pane only when requested",
    { timeout: 30000 },
    async () => {
      const file = manual("file-reuse-help");
      await help(file, "first");
      const original = viewer;
      await rendered(1);
      viewer = await service.open(file, {
        dest: "command",
        destinationMode: "page",
        activatePane: true,
      });
      assert.equal(viewer, original);
      assert.deepEqual([...main.viewers], [original]);
      assert.equal(lumine.workspace.getActivePane(), lumine.workspace.paneForItem(original));
      assert.equal(sourceElement.contains(document.activeElement), false);
      await rendered(3);
      expectPageTop(3);
    },
  );

  it(
    "restores a reusable tag from session state and leaves split copies independent",
    { timeout: 30000 },
    async () => {
      const file = manual("restored-help");
      await help(file, "first");
      await rendered(1);
      const original = viewer;
      const state = original.serialize();
      assert.equal(state.tag, "SOFiSTiK");
      assert.equal(original.getURI(), file);
      await original.destroy();
      const restored = main.deserialize(state);
      await lumine.workspace.open(restored, { split: "right", activatePane: false });
      await restored.whenReady();
      const { item: copy } = await lumine.workspace.copyPaneItem(restored, {
        splitDirection: "right",
        activatePane: false,
      });
      await copy.whenReady();
      assert.equal(copy.serialize().tag, null);
      assert.notEqual(copy, restored);
      viewer = await service.open(file, {
        tag: "SOFiSTiK",
        dest: "command",
        destinationMode: "page",
      });
      assert.equal(viewer, restored);
      assert.equal(restored.getURI(), file);
      await rendered(3);
      expectPageTop(3);
      expectSourceFocus();
    },
  );

  it(
    "preserves the current scroll position when a reused request has no destination",
    { timeout: 30000 },
    async () => {
      const file = manual("positioned-help");
      await help(file, "command");
      await rendered(3);
      viewer.viewport.scrollTop -= 150;
      await frames();
      const position = viewer.viewport.scrollTop;
      const pdf = viewer.pdfDocument;
      const canvas = viewer.pdfViewer.getPageView(2).canvas;
      assert.equal(await service.open(file, { tag: "SOFiSTiK", dest: "" }), viewer);
      await frames();
      assertClose(viewer.viewport.scrollTop, position, 1);
      assert.equal(viewer.pdfDocument, pdf);
      assert.equal(viewer.pdfViewer.getPageView(2).canvas, canvas);
      expectSourceFocus();
    },
  );

  it(
    "removes a newly opened viewer when its request is aborted before presentation",
    { timeout: 30000 },
    async () => {
      let releaseOpen;
      const delayed = new Promise((resolve) => {
        releaseOpen = resolve;
      });
      workspaceOpen.mock.mockImplementation(async (item, options) => {
        await delayed;
        return openWorkspace(item, options);
      });
      const controller = new AbortController();
      const operation = service.open(manual("aborted-help"), {
        tag: "SOFiSTiK",
        signal: controller.signal,
      });
      const result = operation.catch((error) => error);
      await conditionPromise(() => Boolean(viewer), "aborted help viewer creation", 5000);
      const canceledViewer = viewer;
      controller.abort();
      releaseOpen();
      assert.equal((await result).name, "AbortError");
      await frames();
      assert.equal(canceledViewer.destroyed, true);
      assert.equal(main.viewers.has(canceledViewer), false);
      assert.ok(!lumine.workspace.getPaneItems().includes(canceledViewer));
      expectSourceFocus();
    },
  );

  it(
    "finishes a refused workspace open without waiting for an unattached PDF to become ready",
    { timeout: 10000 },
    async () => {
      workspaceOpen.mock.mockImplementation(async () => undefined);
      let outcome;
      service.open(manual("refused-help"), { tag: "SOFiSTiK" }).then(
        (value) => (outcome = { value }),
        (error) => (outcome = { error }),
      );
      const refused = viewer;
      assert.equal(refused.element.isConnected, false);
      assert.equal(refused.hasLayout(), false);
      await conditionPromise(() => Boolean(outcome), "refused PDF request cleanup", 5000);
      assert.equal(outcome.error, undefined);
      assert.equal(outcome.value, null);
      assert.equal(refused.destroyed, true);
      assert.equal(main.viewers.size, 0);
      assert.ok(!lumine.workspace.getPaneItems().includes(refused));
      expectSourceFocus();
    },
  );

  it(
    "opens a live replacement when a tagged request follows an abort before its cleanup",
    { timeout: 15000 },
    async () => {
      let releaseOpen;
      const delayed = new Promise((resolve) => {
        releaseOpen = resolve;
      });
      let firstPlacement = true;
      workspaceOpen.mock.mockImplementation(async (item, options) => {
        if (firstPlacement) {
          firstPlacement = false;
          await delayed;
        }
        return openWorkspace(item, options);
      });
      const file = manual("replacement-help");
      const controller = new AbortController();
      const first = service.open(file, { tag: "SOFiSTiK", signal: controller.signal });
      const canceled = viewer;
      controller.abort();
      const second = service.open(file, {
        tag: "SOFiSTiK",
        dest: "command",
        destinationMode: "page",
      });
      let outcomes;
      Promise.allSettled([first, second]).then((results) => (outcomes = results));
      releaseOpen();
      await conditionPromise(() => Boolean(outcomes), "replacement PDF request cleanup", 5000);
      assert.equal(outcomes[0].status, "rejected");
      assert.equal(outcomes[0].reason.name, "AbortError");
      assert.equal(outcomes[1].status, "fulfilled");
      viewer = outcomes[1].value;
      assert.notEqual(viewer, null);
      assert.equal(viewer.destroyed, false);
      assert.deepEqual([...main.viewers], [viewer]);
      assert.deepEqual(
        lumine.workspace.getPaneItems().filter((item) => item === canceled || item === viewer),
        [viewer],
      );
      await rendered(3);
      expectPageTop(3);
      expectSourceFocus();
    },
  );

  it(
    "keeps an existing viewer in place when aborted navigation resolves late",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = manual("aborted-navigation");
      await help(file, "first");
      await rendered(1);
      const pdf = viewer.pdfDocument;
      const prototype = Object.getPrototypeOf(pdf);
      const original = prototype.getDestination;
      let releaseDestination;
      const delayed = new Promise((resolve) => {
        releaseDestination = resolve;
      });
      const lookup = mock.method(prototype, "getDestination", function (name) {
        return name === "delayed" ? delayed : original.call(this, name);
      });
      const controller = new AbortController();
      const operation = service.open(file, {
        tag: "SOFiSTiK",
        dest: "delayed",
        destinationMode: "page",
        signal: controller.signal,
      });
      const result = operation.catch((error) => error);
      await conditionPromise(
        () => lookup.mock.calls.map((call) => call.arguments).some(([name]) => name === "delayed"),
        "abortable help destination lookup",
        5000,
      );
      controller.abort();
      assert.equal((await result).name, "AbortError");
      releaseDestination(await original.call(pdf, "command"));
      await frames();
      assert.equal(viewer.destroyed, false);
      assert.equal(main.viewers.has(viewer), true);
      assert.notEqual(lumine.workspace.paneForItem(viewer), null);
      assert.equal(viewer.getCurrentPage(), 1);
      expectPageTop(1);
      expectSourceFocus();
    },
  );
});
