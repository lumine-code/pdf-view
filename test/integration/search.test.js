const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF search adapter with the shared find panel", () => {
  let viewer, directory, searchMain, main;

  beforeEach(async () => {
    lumine.config.set("pdf-view.autoRefresh", false);
    lumine.config.set("search-panel.scrollToResultOnLiveSearch", false);
    lumine.config.set("search-panel.cleanOnHide", false);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-search-"));
    const pack = await lumine.packages.activatePackage("pdf-view");
    main = pack.mainModule;
    window.attachToDOM(lumine.workspace.getElement());
    const file = path.join(directory, "search.pdf");
    fs.writeFileSync(file, createPdf({ pages: 4 }));
    viewer = main.createViewer(file);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await lumine.packages.activatePackage("language-regex");
    const searchPackage = await lumine.packages.activatePackage("search-panel");
    searchMain = searchPackage.mainModule;
    searchMain.getFindView();
    await conditionPromise(
      () => searchMain.activeTarget?.adapter === viewer.getSearchAdapter(),
      "PDF adapter consumed through search.adapter",
      10000,
    );
  });

  afterEach(async () => {
    searchMain?.findPanel?.hide();
    if (viewer) {
      const observation = viewer.fileObservation;
      await viewer.destroy();
      await observation.closed;
      viewer = null;
    }
    await lumine.packages.deactivatePackage("pdf-view");
    await lumine.packages.deactivatePackage("search-panel");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function keydown(target, key) {
    const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target });
    lumine.keymaps.handleKeyboardEvent(event);
    return event;
  }

  it("uses the real panel options, count, navigation and PDF.js text highlights", async () => {
    const panel = searchMain.getFindView();
    const adapter = main.provideSearchAdapter().getAdapterForItem(viewer);
    assert.equal(panel.target.adapter, adapter);
    await panel.search("integration", { useRegex: false, caseSensitive: false, wholeWord: true });
    assert.equal(adapter.getResultCount(), 4);
    assert.equal(adapter.isPending(), false);
    assert.equal(panel.target.canReplace(), false);
    await panel.findNext();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer .highlight.selected"),
      "selected native PDF text highlight",
      15000,
    );
    assert.equal(
      viewer.pagesElement.querySelector(".textLayer .highlight.selected").textContent,
      "integration",
    );
    assert.equal(adapter.getCurrentResultIndex(), 0);
    await panel.search("page [24]", { useRegex: true, caseSensitive: true, wholeWord: false });
    assert.equal(adapter.getResultCount(), 2);
    await panel.findNext();
    assert.equal(viewer.getCurrentPage(), 2);
    await panel.findNext();
    assert.equal(viewer.getCurrentPage(), 4);
    assert.equal(adapter.getCurrentResultIndex(), 1);
    await panel.search("pdf", { useRegex: false, caseSensitive: true, wholeWord: true });
    assert.equal(adapter.getResultCount(), 0);
    await panel.search("pdf", { caseSensitive: false });
    assert.equal(adapter.getResultCount(), 4);
    assert.equal(viewer.element.querySelector("input[type=search]"), null);
  });

  for (const [description, move] of [
    ["a later page jump", () => viewer.goToPage(4)],
    [
      "leaving and returning to the same page",
      async () => {
        await viewer.goToPage(4);
        await viewer.goToPage(3);
      },
    ],
    ["manual scrolling on the selected page", () => (viewer.viewport.scrollTop += 200)],
    ["no intervening movement", null],
  ]) {
    it(`renders a late search highlight after ${description}`, async ({ mock }) => {
      viewer.setScale(1);
      const firstPage = viewer.pdfViewer.getPageView(0);
      await conditionPromise(() => firstPage.textLayer, "PDF.js started the first text layer");
      const builder = Object.getPrototypeOf(firstPage.textLayer);
      const render = builder.render;
      const rendering = Promise.withResolvers();
      const release = Promise.withResolvers();
      mock.method(builder, "render", async function (options) {
        if (this.pdfPage.pageNumber === 3) {
          rendering.resolve();
          await release.promise;
        }
        return render.call(this, options);
      });

      const adapter = viewer.getSearchAdapter();
      try {
        await adapter.search({ findPattern: "integration page 3" });
        assert.deepEqual(await adapter.selectNext({ mode: "center" }), {
          found: true,
          wrapped: null,
        });
        await rendering.promise;
        assert.equal(viewer.getCurrentPage(), 3);
        if (move) await move();
        const top = viewer.viewport.scrollTop;
        release.resolve();
        const page = viewer.pdfViewer.getPageView(2).div;
        await conditionPromise(
          () => page.querySelector(".textLayer .highlight.selected"),
          "the selected search result is highlighted after its real text layer renders",
        );
        assert.equal(adapter.getCurrentResultIndex(), 0);
        if (move) assert.equal(viewer.viewport.scrollTop, top);
        else assert.ok(viewer.viewport.scrollTop < top);
      } finally {
        release.resolve();
      }
    });
  }

  it("refreshes results after document reload and clears highlights on item changes", async () => {
    const panel = searchMain.getFindView();
    const adapter = viewer.getSearchAdapter();
    await panel.search("integration", { useRegex: false, caseSensitive: false, wholeWord: false });
    await panel.findNext();
    const previous = viewer.pdfDocument;
    await viewer.reload();
    await adapter.searchPromise;
    assert.notEqual(viewer.pdfDocument, previous);
    assert.equal(adapter.getResultCount(), 4);
    await lumine.workspace.open();
    assert.equal(adapter.highlightMatches, false);
    assert.equal(adapter.getCurrentResultIndex(), -1);
    assert.equal(adapter.isPending(), false);
  });

  it("navigates a PDF with the shared search shortcuts while the panel is hidden", async () => {
    const panel = searchMain.getFindView();
    const adapter = viewer.getSearchAdapter();
    searchMain.findPanel.show();
    await panel.search("integration", { useRegex: false, caseSensitive: false, wholeWord: false });
    await panel.findNext();
    searchMain.findPanel.hide();
    viewer.focus();
    assert.equal(searchMain.findPanel.isVisible(), false);
    assert.equal(document.activeElement, viewer.viewport);

    for (const [key, index] of [
      ["f3", 1],
      ["shift-f3", 0],
      ["shift-f3", 3],
      ["f3", 0],
    ]) {
      assert.equal(keydown(viewer.viewport, key).defaultPrevented, true);
      await conditionPromise(
        () => adapter.getCurrentResultIndex() === index,
        `PDF result ${index + 1} selected with ${key}`,
        10000,
      );
      assert.equal(viewer.getCurrentPage(), index + 1);
      assert.equal(searchMain.findPanel.isVisible(), false);
    }

    const unrelated = document.createElement("button");
    lumine.workspace.getElement().appendChild(unrelated);
    try {
      unrelated.focus();
      assert.equal(keydown(unrelated, "f3").defaultPrevented, false);
      assert.equal(adapter.getCurrentResultIndex(), 0);
    } finally {
      unrelated.remove();
    }
  });

  it("clears PDF results with the shared shortcut and keeps replacement unavailable", async () => {
    const panel = searchMain.getFindView();
    const adapter = viewer.getSearchAdapter();
    searchMain.findPanel.show();
    await panel.search("integration", { useRegex: false, caseSensitive: false, wholeWord: false });
    await panel.findNext();
    searchMain.findPanel.hide();
    viewer.focus();
    for (const command of ["replace-current", "replace-next", "replace-previous", "replace-all"])
      assert.equal(lumine.commands.canDispatch(viewer.viewport, `search-panel:${command}`), false);

    const key = process.platform === "darwin" ? "cmd-f3" : "ctrl-f3";
    assert.equal(keydown(viewer.viewport, key).defaultPrevented, true);
    assert.equal(panel.findEditor.getText(), "");
    await conditionPromise(
      () => adapter.getResultCount() === 0 && !adapter.highlightMatches,
      "PDF results cleared with the shared search shortcut",
      10000,
    );
    assert.equal(adapter.getCurrentResultIndex(), -1);
    assert.equal(viewer.pagesElement.querySelector(".textLayer .highlight"), null);
    assert.equal(searchMain.findPanel.isVisible(), false);
  });
});
