const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Emitter } = require("lumine");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF source builds through registered compiler providers", () => {
  let mock;
  let main, directory, subscriptions, observations, gates;
  beforeEach(async (t) => {
    mock = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-source-build-")));
    subscriptions = new CompositeDisposable();
    observations = new Set();
    gates = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    lumine.workspace.getBottomDock().hide();
  });
  afterEach(async () => {
    for (const release of gates) release(null);
    subscriptions.dispose();
    for (const viewer of main.viewers || []) observations.add(viewer.fileObservation);
    await lumine.packages.deactivatePackage("pdf-view");
    for (const editor of lumine.workspace.getTextEditors())
      if (editor.getPath()?.startsWith(directory + path.sep)) editor.destroy();
    await Promise.all([...observations].map((observation) => observation.closed));
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Unsafe PDF build fixture cleanup.");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  function source(name) {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, "source\n");
    return filePath;
  }
  function pdf(name = "document.pdf") {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, createPdf());
    return filePath;
  }
  function provider(id, entries = []) {
    const events = new Emitter(),
      sources = new Map(entries),
      building = new Set(),
      observed = new Set();
    subscriptions.add(events);
    return {
      id,
      name: id,
      sources,
      resolveSource: mock.fn(async (pdfPath) => sources.get(pdfPath) || null),
      canBuild: (sourcePath) =>
        [...sources.values()].includes(sourcePath) && !building.has(sourcePath),
      build: mock.fn((sourcePath) => {
        building.add(sourcePath);
        events.emit("builds");
        return { sourcePath };
      }),
      canToggleCompileOnSave: (sourcePath) => [...sources.values()].includes(sourcePath),
      isCompileOnSaveEnabled: (sourcePath) => observed.has(sourcePath),
      toggleCompileOnSave: mock.fn((sourcePath) => {
        if (observed.has(sourcePath)) observed.delete(sourcePath);
        else observed.add(sourcePath);
        events.emit("builds");
        return true;
      }),
      isBuilding: (pdfPath) => building.has(sources.get(pdfPath)),
      onDidChangeBuilds: mock.fn((callback) => events.on("builds", callback)),
      onDidChangeSources: (callback) => events.on("sources", callback),
      changed(pdfPath) {
        events.emit("sources", pdfPath ? { pdfPath } : undefined);
      },
      finish(sourcePath) {
        building.delete(sourcePath);
        events.emit("builds");
      },
    };
  }
  function register(payload) {
    const edge = main.consumePdfBuildProvider(payload);
    subscriptions.add(edge);
    return edge;
  }
  function createViewer(filePath, state = {}) {
    const viewer = main.createViewer(filePath, "", state);
    observations.add(viewer.fileObservation);
    return viewer;
  }
  async function open(filePath) {
    const viewer = createViewer(filePath);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await window.conditionPromise(
      () => viewer.pagesElement.querySelector(".page"),
      "a PDF page",
      15000,
    );
    await main.updateBuildSource(viewer);
    return viewer;
  }
  it("routes F12 and Alt-F12 to the inactive PDF's source without opening Tasks", async () => {
    const firstPath = pdf("first.pdf"),
      secondPath = pdf("second.pdf");
    const firstSource = source("first.tex"),
      secondSource = source("second.typ");
    const latex = provider("latex", [[firstPath, firstSource]]),
      typst = provider("typst", [[secondPath, secondSource]]);
    register(latex);
    register(typst);
    const first = await open(firstPath),
      second = await open(secondPath);
    const editor = await lumine.workspace.open(secondSource);
    editor.getElement().focus();
    const action = mock.method(main, "compileSource");
    const observe = mock.method(main, "toggleCompileOnSave");
    for (const [viewer, selected, other, expected] of [
      [first, latex, typst, firstSource],
      [second, typst, latex, secondSource],
    ]) {
      selected.resolveSource.mock.resetCalls();
      other.resolveSource.mock.resetCalls();
      selected.toggleCompileOnSave.mock.resetCalls();
      other.toggleCompileOnSave.mock.resetCalls();
      const target = viewer.pagesElement.querySelector(".page");
      lumine.keymaps.handleKeyboardEvent(
        lumine.keymaps.constructor.buildKeydownEvent("f12", { target }),
      );
      await action.mock.calls.at(-1).result;
      assert.deepEqual(
        selected.build.mock.calls.map((call) => call.arguments),
        [[expected]],
      );
      assert.ok(selected.resolveSource.mock.callCount() > 0);
      assert.ok(other.resolveSource.mock.callCount() > 0);
      assert.equal(lumine.commands.canDispatch(target, "pdf-view:compile"), false);
      const resolves = selected.resolveSource.mock.callCount();
      selected.finish(expected);
      assert.equal(lumine.commands.canDispatch(target, "pdf-view:compile"), true);
      assert.equal(selected.resolveSource.mock.callCount(), resolves);
      for (const enabled of [true, false]) {
        lumine.keymaps.handleKeyboardEvent(
          lumine.keymaps.constructor.buildKeydownEvent("alt-f12", { target }),
        );
        await observe.mock.calls.at(-1).result;
        assertCalledWith(selected.toggleCompileOnSave, expected);
        assert.equal(
          lumine.commands.getCommandState("pdf-view:toggle-compile-on-save", { target }).checked,
          enabled,
        );
        assert.equal(other.toggleCompileOnSave.mock.callCount(), 0);
      }
      assert.equal(lumine.commands.canDispatch(target, "pdf-view:build"), false);
    }
    assert.equal(lumine.workspace.getBottomDock().isVisible(), false);
    assert.equal(editor.getElement().contains(document.activeElement), true);
    assert.equal(main.consumeTasks, undefined);
  });
  it("keeps availability pure and accepts provider-owned source discovery without rendered pages or history", async () => {
    const output = pdf(),
      sourcePath = source("unrelated-name.tex");
    const payload = provider("compiler", [[output, sourcePath]]);
    register(payload);
    const viewer = createViewer(output);
    await main.updateBuildSource(viewer);
    const resolves = payload.resolveSource.mock.callCount();
    assert.ok(!viewer.pdfDocument);
    for (let index = 0; index < 3; index++) {
      assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), true);
      assert.equal(
        lumine.commands.canDispatch(viewer.viewport, "pdf-view:toggle-compile-on-save"),
        true,
      );
      assert.equal(
        lumine.commands.getCommandState("pdf-view:toggle-compile-on-save", {
          target: viewer.viewport,
        }).checked,
        false,
      );
      assert.deepEqual(viewer.getBuildTarget(), { providerId: payload.id, filePath: sourcePath });
    }
    assert.equal(payload.resolveSource.mock.callCount(), resolves);
    assert.equal(payload.build.mock.callCount(), 0);
    assert.equal(payload.toggleCompileOnSave.mock.callCount(), 0);
    const refresh = mock.method(viewer, "scheduleRefresh", () => {});
    payload.changed(output);
    await main.updateBuildSource(viewer);
    assert.equal(refresh.mock.callCount(), 0);
  });
  it("passes saved hints only to their matching provider and carries validated metadata through copy and restore", async () => {
    const output = pdf(),
      sourcePath = source("source.tex"),
      hint = { providerId: "latex", filePath: sourcePath };
    const viewer = createViewer(output, { buildTarget: hint });
    const other = provider("typst");
    register(other);
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), false);
    assert.deepEqual(viewer.getBuildTarget(), hint);
    assert.equal(viewer.getResolvedBuildTarget(), null);
    assert.equal(other.resolveSource.mock.calls.at(-1).arguments[1].sourcePath, undefined);
    const payload = provider("latex", [[output, sourcePath]]);
    register(payload);
    await main.updateBuildSource(viewer);
    assert.equal(payload.resolveSource.mock.calls.at(-1).arguments[1].sourcePath, sourcePath);
    assert.deepEqual(viewer.getResolvedBuildTarget(), hint);
    const copy = viewer.copy(),
      restored = main.deserialize(viewer.serialize());
    observations.add(copy.fileObservation);
    observations.add(restored.fileObservation);
    for (const item of [copy, restored]) {
      await main.updateBuildSource(item);
      assert.deepEqual(item.getBuildTarget(), hint);
      assert.equal(lumine.commands.canDispatch(item.viewport, "pdf-view:compile"), true);
    }
    assert.equal(payload.build.mock.callCount(), 0);
  });
  it("rejects ambiguous ownership and shares subscriptions across identical provider payload leases", async () => {
    const output = pdf(),
      first = provider("first", [[output, source("first.tex")]]),
      second = provider("second", [[output, source("second.typ")]]);
    const a = register(first),
      b = register(second),
      again = register(first),
      viewer = createViewer(output);
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), false);
    assert.equal(await main.compileSource(viewer), null);
    assert.equal(
      lumine.commands.canDispatch(viewer.viewport, "pdf-view:toggle-compile-on-save"),
      false,
    );
    assert.equal(await main.toggleCompileOnSave(viewer), null);
    assert.equal(first.build.mock.callCount(), 0);
    assert.equal(second.build.mock.callCount(), 0);
    assert.equal(first.onDidChangeBuilds.mock.callCount(), 1);
    again.dispose();
    b.dispose();
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), true);
    a.dispose();
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), false);
  });
  it("cancels an F12 query on a PDF path change and discards its late reply", async () => {
    const output = pdf(),
      other = pdf("other.pdf"),
      firstSource = source("first.tex"),
      otherSource = source("other.tex");
    const payload = provider("latex", [
      [output, firstSource],
      [other, otherSource],
    ]);
    register(payload);
    const viewer = createViewer(output);
    await main.updateBuildSource(viewer);
    const requests = [];
    payload.resolveSource.mock.mockImplementation(
      (pdfPath, options) =>
        new Promise((release) => {
          gates.push(release);
          requests.push({ pdfPath, signal: options.signal, release });
        }),
    );
    const pending = main.compileSource(viewer),
      old = requests[0];
    viewer.setPath(other);
    assert.equal(old.signal.aborted, true);
    old.release(firstSource);
    assert.equal(await pending, null);
    requests.at(-1).release(otherSource);
    await window.conditionPromise(
      () => main.getBuildBinding(viewer)?.target.filePath === otherSource,
      "the replacement PDF's source",
    );
    assert.equal(payload.build.mock.callCount(), 0);
  });
  it("cancels pending ownership on provider withdrawal and ignores stale source events", async () => {
    const output = pdf(),
      sourcePath = source("source.tex"),
      payload = provider("latex", [[output, sourcePath]]);
    const edge = register(payload),
      viewer = createViewer(output);
    await main.updateBuildSource(viewer);
    let release;
    payload.resolveSource.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
          gates.push(resolve);
        }),
    );
    const pending = main.compileSource(viewer);
    edge.dispose();
    assert.equal(await pending, null);
    release(sourcePath);
    payload.changed(output);
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), false);
    assert.equal(payload.build.mock.callCount(), 0);
  });

  it("rechecks ownership after actual PDF file changes while automatic refresh is disabled", async () => {
    const output = pdf(),
      sourcePath = source("source.tex");
    const payload = provider("latex", [[output, sourcePath]]);
    register(payload);
    const viewer = await open(output);
    await viewer.fileObservation.ready;
    payload.resolveSource.mock.resetCalls();
    fs.writeFileSync(output, createPdf({ prefix: "changed" }));
    await window.conditionPromise(
      () => payload.resolveSource.mock.callCount() > 0,
      "a file change to recheck PDF ownership",
    );
    await main.updateBuildSource(viewer);
    assert.equal(lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"), true);
    assert.equal(payload.build.mock.callCount(), 0);
  });

  for (const [command, action] of [
    ["compileSource", "build"],
    ["toggleCompileOnSave", "toggleCompileOnSave"],
  ]) {
    it(`keeps ${command} pending through a write to the same PDF`, async () => {
      const output = pdf(),
        sourcePath = source("source.tex");
      const payload = provider("latex", [[output, sourcePath]]);
      register(payload);
      const viewer = await open(output);
      await viewer.fileObservation.ready;
      const changed = new Promise((resolve) => subscriptions.add(viewer.onDidChangeFile(resolve)));
      let signal, release;
      payload.resolveSource.mock.mockImplementation((filePath, options) => {
        if (release) return Promise.resolve(payload.sources.get(filePath));
        signal = options.signal;
        return new Promise((resolve) => {
          release = resolve;
          gates.push(resolve);
        });
      });

      const pending = main[command](viewer);
      fs.writeFileSync(output, createPdf({ prefix: "changed during source lookup" }));
      await changed;
      assert.equal(signal.aborted, false);
      assert.equal(payload[action].mock.callCount(), 0);
      release(sourcePath);
      await pending;
      assert.deepEqual(
        payload[action].mock.calls.map((call) => call.arguments),
        [[sourcePath]],
      );
    });
  }

  it("revalidates a reported source change before an existing request dispatches", async () => {
    const output = pdf(),
      oldSource = source("old.tex"),
      newSource = source("new.tex");
    const payload = provider("latex", [[output, oldSource]]);
    register(payload);
    const viewer = createViewer(output);
    await main.updateBuildSource(viewer);
    let release;
    payload.resolveSource.mock.mockImplementation((filePath) => {
      if (release) return Promise.resolve(payload.sources.get(filePath));
      return new Promise((resolve) => {
        release = resolve;
        gates.push(resolve);
      });
    });

    const pending = main.compileSource(viewer);
    payload.sources.set(output, newSource);
    payload.changed(output);
    release(oldSource);
    await pending;
    assert.deepEqual(
      payload.build.mock.calls.map((call) => call.arguments),
      [[newSource]],
    );
  });

  it(
    "routes F12 and Alt-F12 through the actual LaTeX and Typst service registrations",
    { timeout: 20000 },
    async () => {
      const output = pdf(),
        tex = source("document.tex"),
        typ = source("document.typ");
      fs.writeFileSync(tex, "\\documentclass{article}\n\\begin{document}Text\\end{document}\n");
      const activate = async (name) => (await lumine.packages.activatePackage(name)).mainModule;
      const backend = await activate("tasks");
      try {
        const latex = await activate("latex-tools");
        const typst = await activate("typst-tools");
        const run = mock.method(backend.manager, "run", () => ({}));
        const action = mock.method(main, "compileSource");
        const observe = mock.method(main, "toggleCompileOnSave");
        for (const [tools, sourcePath, providerId] of [
          [latex, tex, "latex-tools"],
          [typst, typ, "typst-tools"],
        ]) {
          const viewer =
            tools === latex
              ? await tools._openPdfDirect(output, {}, sourcePath)
              : await tools._openPdfDirect(output, sourcePath);
          observations.add(viewer.fileObservation);
          viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
          await viewer.whenReady();
          await main.updateBuildSource(viewer);
          await window.conditionPromise(
            () =>
              main.getBuildBinding(viewer)?.target.providerId === providerId &&
              lumine.commands.canDispatch(viewer.viewport, "pdf-view:compile"),
            "the compiler's registered PDF ownership",
          );
          run.mock.resetCalls();
          lumine.keymaps.handleKeyboardEvent(
            lumine.keymaps.constructor.buildKeydownEvent("f12", {
              target: viewer.pagesElement.querySelector(".page") || viewer.viewport,
            }),
          );
          await action.mock.calls.at(-1).result;
          assert.equal(run.mock.callCount(), 1);
          assert.equal(run.mock.calls.at(-1).arguments[0].providerId, providerId);
          assert.equal(run.mock.calls.at(-1).arguments[0].filePath, sourcePath);
          for (const enabled of [true, false]) {
            const requests = observe.mock.callCount();
            lumine.keymaps.handleKeyboardEvent(
              lumine.keymaps.constructor.buildKeydownEvent("alt-f12", { target: viewer.viewport }),
            );
            assert.equal(observe.mock.callCount(), requests + 1);
            await observe.mock.calls.at(-1).result;
            assert.equal(tools.isCompileOnSaveEnabledForFile(sourcePath), enabled);
            assert.deepEqual(
              backend.manager.getObserved({ providerId }).map((entry) => entry.filePath),
              enabled ? [sourcePath] : [],
            );
            assert.equal(
              lumine.commands.getCommandState("pdf-view:toggle-compile-on-save", {
                target: viewer.viewport,
              }).checked,
              enabled,
            );
          }
          assert.equal(run.mock.callCount(), 1);
          assert.equal(lumine.workspace.getBottomDock().isVisible(), false);
        }
      } finally {
        await lumine.packages.deactivatePackage("latex-tools");
        await lumine.packages.deactivatePackage("typst-tools");
        await lumine.packages.deactivatePackage("tasks");
      }
    },
  );
});
