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
    // The last match is below the first viewport even with the default scroll zone.
    const pageSizes = new Array(4);
    pageSizes[3] = [612, 1440];
    fs.writeFileSync(file, createPdf({ pageSizes }));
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

  function preview() {
    return viewer.element.querySelector(".pdf-view-navigation-preview");
  }

  async function holdTextLayer(mock, pageNumber) {
    const firstPage = viewer.pdfViewer.getPageView(0);
    await conditionPromise(() => firstPage.textLayer?.div.isConnected, "first PDF text layer");
    const builder = Object.getPrototypeOf(firstPage.textLayer);
    const render = builder.render;
    const gate = Promise.withResolvers();
    let started = false;
    mock.method(builder, "render", async function (options) {
      if (this.pdfPage.pageNumber === pageNumber) {
        started = true;
        await gate.promise;
      }
      return render.call(this, options);
    });
    return { started: () => started, release: gate.resolve };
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

  it("keeps the previous sheet visible until F3 can reveal the match at its final position", async ({
    mock,
  }) => {
    const panel = searchMain.getFindView();
    searchMain.findPanel.show();
    const { viewport, pdfViewer } = viewer;
    const last = pdfViewer.getPageView(3);
    const held = await holdTextLayer(mock, 4);
    const checkReveal = () => {
      if (preview() || viewport.scrollTop === 0) return false;
      const selected = last.div.querySelector(".textLayer .highlight.selected");
      assert.ok(selected);
      const hit = selected.getBoundingClientRect();
      const middle = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      assert.ok(Math.abs(hit.top + hit.height / 2 - middle) <= 1);
      return true;
    };
    try {
      await panel.search("page [14]", { useRegex: true, caseSensitive: true, wholeWord: false });
      await panel.findNext();
      assert.equal(viewport.scrollTop, 0);
      assert.equal(keydown(panel.findEditor.getElement(), "f3").defaultPrevented, true);
      await window.waitForFrames(
        () => {
          if (viewport.scrollTop !== 0) assert.ok(preview()?.querySelector("canvas")?.width);
          return held.started();
        },
        { description: "last page awaiting its text layer" },
      );
      await new Promise(requestAnimationFrame);
      assert.ok(last.canvas.isConnected);
      assert.ok(preview()?.querySelector("canvas")?.checkVisibility({ checkOpacity: true }));
      assert.equal(getComputedStyle(viewport).opacity, "0");
      assert.equal(viewer.pageClip.inert, true);
      held.release();
      await window.waitForFrames(checkReveal, { description: "first reveal at the result" });
      assert.equal(getComputedStyle(viewport).opacity, "1");
      assert.equal(viewer.pageClip.inert, false);
      const top = viewport.scrollTop;

      assert.equal(keydown(viewport, "shift-f3").defaultPrevented, true);
      await window.waitForFrames(() => viewport.scrollTop === 0 && !preview());
      assert.equal(keydown(viewport, "f3").defaultPrevented, true);
      await window.waitForFrames(checkReveal, { description: "cached reveal at the result" });
      assert.equal(viewport.scrollTop, top);
    } finally {
      held.release();
    }
  });

  it("keeps a visible result in its scroll zone on a tall page", async () => {
    const adapter = viewer.getSearchAdapter();
    const { viewport, pdfViewer } = viewer;
    await viewer.goToPage(4);
    await window.waitForFrames(() => pdfViewer.getPageView(3).textLayer?.div.isConnected);
    await adapter.search({ findPattern: "integration page 4" });
    viewport.scrollTop = pdfViewer.getPageView(3).div.offsetTop + 750;
    const top = viewport.scrollTop;
    await adapter.selectNext();
    assert.ok(pdfViewer.getPageView(3).div.querySelector(".highlight.selected"));
    assert.equal(viewport.scrollTop, top);
    assert.equal(preview(), null);
  });

  it("lets a second F3 reveal its match while the previous text layer is pending", async ({
    mock,
  }) => {
    const panel = searchMain.getFindView();
    const { viewport, pdfViewer } = viewer;
    const held = await holdTextLayer(mock, 3);
    try {
      await panel.search("page [34]", { useRegex: true, caseSensitive: true, wholeWord: false });
      viewer.focus();
      assert.equal(keydown(viewport, "f3").defaultPrevented, true);
      await window.waitForFrames(held.started);
      assert.ok(preview());
      assert.equal(keydown(viewport, "f3").defaultPrevented, true);
      await window.waitForFrames(
        () => pdfViewer.getPageView(3).div.querySelector(".highlight.selected") && !preview(),
        { description: "newer match visible before the earlier text layer completes" },
      );
      const top = viewport.scrollTop;
      held.release();
      await window.waitForFrames(() => pdfViewer.getPageView(2).div.querySelector(".highlight"));
      assert.equal(viewport.scrollTop, top);
      assert.equal(viewer.getSearchAdapter().getCurrentResultIndex(), 1);
    } finally {
      held.release();
    }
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
    [
      "a wheel gesture before its scroll event",
      () => viewer.handleWheel(new WheelEvent("wheel", { deltaY: 40 })),
    ],
    ["no intervening movement", null],
  ]) {
    it(`renders a late search highlight after ${description}`, async ({ mock }) => {
      viewer.setScale(1);
      const held = await holdTextLayer(mock, 3);
      const adapter = viewer.getSearchAdapter();
      try {
        await adapter.search({ findPattern: "integration page 3" });
        assert.deepEqual(await adapter.selectNext({ mode: "center" }), {
          found: true,
          wrapped: null,
        });
        await window.waitForFrames(held.started);
        assert.equal(viewer.getCurrentPage(), 3);
        assert.ok(preview());
        if (move) {
          await move();
          await window.waitForFrames(() => !preview(), {
            description: "interrupted search reveal",
          });
        }
        const top = viewer.viewport.scrollTop;
        held.release();
        const page = viewer.pdfViewer.getPageView(2).div;
        await conditionPromise(
          () => page.querySelector(".textLayer .highlight.selected"),
          "the selected search result is highlighted after its real text layer renders",
        );
        assert.equal(adapter.getCurrentResultIndex(), 0);
        if (move) assert.equal(viewer.viewport.scrollTop, top);
        else assert.ok(viewer.viewport.scrollTop < top);
      } finally {
        held.release();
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

  it("restores the count and visible highlights on the first frame back without rescanning", async ({
    mock,
  }) => {
    const panel = searchMain.getFindView();
    const { pdfViewer, viewport, searchAdapter } = viewer;
    fs.writeFileSync(viewer.getPath(), createPdf({ pages: 32 }));
    await viewer.reload();
    searchMain.findPanel.show();
    await panel.search("integration", { useRegex: false, caseSensitive: false, wholeWord: false });
    await viewer.goToPage(17);
    const page = pdfViewer.getPageView(16);
    const highlighted = () => page.div.querySelector(".textLayer .highlight");
    await window.waitForFrames(highlighted, { description: "highlight on page 17" });
    const canvas = page.canvas;
    const top = viewport.scrollTop;
    const reads = mock.method(Object.getPrototypeOf(page.pdfPage), "getTextContent");
    const pane = lumine.workspace.paneForItem(viewer);
    const other = await lumine.workspace.open();
    for (const shown of [true, false]) {
      if (!shown) searchMain.findPanel.hide();
      await new Promise(requestAnimationFrame);
      assert.equal(searchAdapter.getResultCount(), 0);
      assert.equal(highlighted(), null);
      pane.activateItem(viewer);
      await new Promise(requestAnimationFrame);
      assert.equal(searchAdapter.isPending(), false);
      assert.equal(searchAdapter.getResultCount(), 32);
      assert.equal(searchAdapter.getCurrentResultIndex(), -1);
      assert.equal(highlighted()?.textContent, "integration");
      assert.equal(viewport.scrollTop, top);
      assert.ok(page.canvas === canvas, "Keep the original page image");
      assert.equal(reads.mock.callCount(), 0);
      pane.activateItem(other);
    }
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
