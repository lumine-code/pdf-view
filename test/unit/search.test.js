const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const PdfSearchAdapter = require("../../lib/search");

function makeView(pages, options = {}) {
  const events = new EventEmitter();
  const bus = new EventEmitter();
  const reads = [];
  const view = {
    destroyed: false,
    destinationRevision: 0,
    viewport: { scrollLeft: 0, scrollTop: 0 },
    eventBus: {
      on: (event, callback) => bus.on(event, callback),
      off: (event, callback) => bus.off(event, callback),
      dispatch: (event, value) => bus.emit(event, value),
    },
    pdfViewer: { currentPageNumber: options.page || 1 },
    goToPage(page) {
      this.destinationRevision++;
      this.pdfViewer.currentPageNumber = page;
    },
    getSelectedText: () => "selection",
    whenReady: () => Promise.resolve(),
    onDidLoad: (callback) => subscribe(events, "load", callback),
    onDidDestroy: (callback) => subscribe(events, "destroy", callback),
  };
  const document = {
    numPages: pages.length,
    async getPage(number) {
      reads.push(number);
      await options.beforePage?.(number);
      return {
        getTextContent: async () => ({
          items:
            typeof pages[number - 1] === "string"
              ? [{ str: pages[number - 1] }]
              : pages[number - 1],
        }),
      };
    },
  };
  const adapter = new PdfSearchAdapter(view);
  view.pdfDocument = document;
  adapter.setDocument(document);
  const reveal = (...ids) =>
    adapter.setVisiblePages({ ids: new Set(ids), views: ids.map((id) => ({ id })) });
  return { adapter, document, view, reads, events, bus, reveal };
}

function subscribe(events, event, callback) {
  events.on(event, callback);
  return { dispose: () => events.off(event, callback) };
}

test("opening does not extract text; scanning keeps exact counts without occurrence arrays", async () => {
  const { adapter, reads } = makeView(Array.from({ length: 12 }, () => "match ".repeat(1200)));
  assert.deepEqual(reads, []);
  try {
    await adapter.search({ findPattern: "match" });
    assert.equal(adapter.getResultCount(), 14400);
    assert.equal(adapter.isPending(), false);
    assert.equal(adapter.counts.length, 12);
    assert.equal(adapter.counting.size, 0);
    assert.ok(adapter.cache.size <= 4);
    assert.ok(adapter.pageMatches.filter(Boolean).length <= 6);
    assert.ok(adapter.pageMatches.every((matches) => matches.length <= 201));
  } finally {
    adapter.dispose();
  }
});

test("short pages share progress updates and reuse the render queue's visibility pass", async (t) => {
  const { adapter, reads, reveal, bus } = makeView(Array(80).fill("hit"));
  t.after(() => adapter.dispose());
  const updates = [];
  adapter.onDidUpdate(() => updates.push([adapter.isPending(), adapter.getResultCount()]));
  adapter.onIsPageVisible = t.mock.fn();
  reveal(1, 2);
  await adapter.search({ findPattern: "hit" });
  await Promise.all(adapter.presentationTasks.values());
  assert.deepEqual(updates[0], [true, 0]);
  assert.deepEqual(updates.at(-1), [false, 80]);
  assert.ok(updates[1][1] > 0 && updates[1][1] < 80, "Report progress before the scan completes");
  assert.ok(updates.length < 80, "Batch short pages");
  assert.deepEqual([...adapter.presentedPages.keys()], [0, 1]);
  reveal(1, 2);
  bus.emit("textlayerrendered", { pageNumber: 1 });
  assert.equal(adapter.onIsPageVisible.mock.callCount(), 0);
  assert.equal(reads.length, 80, "A rebuilt layer reuses existing highlights after cache eviction");
  await adapter.selectNext();
  const repainted = [];
  bus.on("updatetextlayermatches", ({ pageIndex }) => repainted.push(pageIndex));
  await adapter.selectNext();
  assert.deepEqual(repainted, [0, 1], "Moving the selection updates both text layers together");
  assert.equal(reads.length, 80, "F3 reuses visible highlights without extracting the text again");

  await adapter.search({ findPattern: "absent" });
  reveal(2);
  bus.emit("textlayerrendered", { pageNumber: 2 });
  assert.equal(reads.length, 160, "Empty results do not need another text extraction");
  assert.deepEqual(adapter.matchedPages, []);
});

test("the overview sees each matching page once when F3 overtakes the scan", async (t) => {
  const gate = Promise.withResolvers();
  const { adapter } = makeView(["hit", "miss", "hit hit"], {
    page: 3,
    beforePage: (page) => (page === 1 ? gate.promise : null),
  });
  t.after(() => adapter.dispose());
  const scan = adapter.search({ findPattern: "hit" });
  await adapter.selectNext();
  assert.deepEqual(adapter.matchedPages, [2]);
  assert.equal(adapter.getCurrentResultIndex(), -1);
  gate.resolve();
  await scan;
  assert.deepEqual(adapter.matchedPages, [2, 0]);
  assert.equal(adapter.getCurrentResultIndex(), 1);
  assert.equal(adapter.getResultCount(), 3);
});

test("the scan bounds outstanding text requests and drops a cancelled batch", async (t) => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { adapter, reads } = makeView(Array(100).fill("hit"), {
    beforePage: (page) => {
      if (page === 1) return;
      started.resolve();
      return gate.promise;
    },
  });
  t.after(() => adapter.dispose());
  const scan = adapter.search({ findPattern: "hit" });
  try {
    await started.promise;
    assert.deepEqual(reads, [1, 2, 3, 4, 5]);
    assert.equal(adapter.extractions.size, 4);
    adapter.deactivate();
    await scan;
    assert.equal(adapter.waiters.size, 0);
    assert.equal(adapter.counting.size, 0);
  } finally {
    gate.resolve();
  }
  await new Promise(setImmediate);
  assert.equal(adapter.getResultCount(), 0);
  assert.equal(adapter.extractions.size, 0);
  assert.deepEqual(reads, [1, 2, 3, 4, 5]);
});

test("case, literal, regex and whole-word options match the panel's meanings", async () => {
  const { adapter } = makeView(["Cat cat scatter cat. c.t"]);
  try {
    await adapter.search({ findPattern: "cat", caseSensitive: true, wholeWord: true });
    assert.equal(adapter.getResultCount(), 2);
    await adapter.search({ findPattern: "cat", wholeWord: true });
    assert.equal(adapter.getResultCount(), 3);
    await adapter.search({ findPattern: "c.t" });
    assert.equal(adapter.getResultCount(), 1);
    await adapter.search({ findPattern: "c.t", useRegex: true });
    assert.equal(adapter.getResultCount(), 5);
    let compilations = 0;
    await adapter.search({
      findPattern: "panel-compiled",
      getFindPatternRegex() {
        compilations++;
        return /scatter/gm;
      },
    });
    assert.equal(compilations, 1);
    assert.equal(adapter.getResultCount(), 1);
    await assert.rejects(adapter.search({ findPattern: "[", useRegex: true }), SyntaxError);
    assert.equal(adapter.isPending(), false);
  } finally {
    adapter.dispose();
  }
});

test("empty regular-expression matches terminate and advance by Unicode code points", async () => {
  const { adapter } = makeView(["😀x"]);
  try {
    await adapter.search({
      findPattern: "(?=.)",
      useRegex: true,
      getFindPatternRegex: () => /(?=.)/gu,
    });
    assert.equal(adapter.getResultCount(), 2);
    assert.equal((await adapter.selectNext()).found, true);
    assert.equal(adapter.getCurrentResultIndex(), 0);
    assert.equal(adapter.pageMatchesLength[0][0], 0);
    await adapter.search({
      findPattern: "(?=[\\p{Any}])",
      useRegex: true,
      getFindPatternRegex: () => /(?=[\p{Any}])/gv,
    });
    assert.equal(adapter.getResultCount(), 2);
    await adapter.search({ findPattern: "$", useRegex: true });
    assert.equal(adapter.getResultCount(), 1);
  } finally {
    adapter.dispose();
  }
});

test("a regex can navigate to a textless page without asking PDF.js to mark a missing text div", async (t) => {
  const { adapter } = makeView([[]]);
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "^$", useRegex: true });
  assert.equal(adapter.getResultCount(), 1);
  assert.equal((await adapter.selectNext()).found, true);
  assert.equal(adapter.getCurrentResultIndex(), 0);
  assert.deepEqual(adapter.pageMatches[0], []);
  assert.equal(adapter.selected.matchIdx, -1);
  assert.equal(adapter.scrollRequest, null);
});

test("navigation starts at the visible page, reports exact ordinals and wraps", async () => {
  const { adapter, view } = makeView(["hit", "hit hit", "nothing"], { page: 2 });
  try {
    await adapter.search({ findPattern: "hit" });
    assert.deepEqual(await adapter.selectFirstFromCursor(), { found: true, wrapped: null });
    assert.equal(adapter.getCurrentResultIndex(), 1);
    await adapter.selectNext();
    assert.equal(adapter.getCurrentResultIndex(), 2);
    assert.deepEqual(await adapter.selectNext(), { found: true, wrapped: "up" });
    assert.equal(view.pdfViewer.currentPageNumber, 1);
    assert.equal(adapter.getCurrentResultIndex(), 0);
    assert.deepEqual(await adapter.selectPrevious(), { found: true, wrapped: "down" });
    assert.equal(adapter.getCurrentResultIndex(), 2);
    assert.equal(adapter.canReplace, false);
    assert.equal(adapter.getSelectedText(), "selection");
  } finally {
    adapter.dispose();
  }
});

test("a page jump supersedes F3 while it is still looking up the result", async () => {
  const { adapter, view } = makeView(["", "hit", ""]);
  try {
    await adapter.search({ findPattern: "hit" });
    const pending = adapter.selectNext();
    view.goToPage(3);
    assert.deepEqual(await pending, { found: false, wrapped: null });
    assert.equal(view.pdfViewer.currentPageNumber, 3);
    assert.equal(adapter.getCurrentResultIndex(), -1);
  } finally {
    adapter.dispose();
  }
});

test("a selected occurrence beyond the highlight budget remains highlighted", async () => {
  const { adapter } = makeView(["hit ".repeat(10000), "hit"]);
  try {
    await adapter.search({ findPattern: "hit" });
    adapter.current = { page: 0, ordinal: 9998, index: 39992, length: 3 };
    await adapter.selectNext();
    assert.equal(adapter.getCurrentResultIndex(), 9999);
    assert.equal(adapter.getResultCount(), 10001);
    assert.equal(adapter.pageMatches[0].length, 201);
    assert.equal(adapter.pageMatches[0][adapter.selected.matchIdx], 39996);
    await adapter.selectNext();
    assert.equal(adapter.getCurrentResultIndex(), 10000);
    assert.equal(adapter.pageMatches[0].length, 200);
    assert.equal(adapter.pageMatchesLength[0].length, 200);
  } finally {
    adapter.dispose();
  }
});

test("returning to cached sheets restores neighboring highlights and keeps the selection pinned", async (t) => {
  const { adapter, view, reveal } = makeView(Array(9).fill("hit"));
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "hit" });
  await adapter.selectNext();
  for (let page = 2; page <= 9; page++) {
    view.goToPage(page);
    reveal(page);
    await adapter.presentationTasks.get(page - 1);
  }
  assert.equal(adapter.presentedPages.size, 6);
  assert.deepEqual(adapter.pageMatches[0], [0]);
  assert.equal(adapter.pageMatches[1], undefined);
  reveal(3, 2);
  await Promise.all(adapter.presentationTasks.values());
  assert.deepEqual(adapter.pageMatches[1], [0]);
  assert.deepEqual(adapter.pageMatches[2], [0]);
  assert.deepEqual(adapter.pageMatches[0], [0]);
  await adapter.selectNext();
  assert.equal(view.pdfViewer.currentPageNumber, 2);
  assert.deepEqual(adapter.pageMatches[1], [0]);
  assert.equal(adapter.getCurrentResultIndex(), 1);
  assert.equal(adapter.presentedPages.size, 6);
});

test("sheets without matches leave room for a distant visible result", async (t) => {
  const { adapter, reveal } = makeView([...Array(8).fill("miss"), "hit"]);
  t.after(() => adapter.dispose());
  reveal(1, 2, 3, 4, 5, 6, 7, 8, 9);
  await adapter.search({ findPattern: "hit" });
  await Promise.all(adapter.presentationTasks.values());
  assert.deepEqual([...adapter.presentedPages.keys()], [8]);
  assert.deepEqual(adapter.pageMatches[8], [0]);
});

test("a crowded viewport keeps visible highlights stable across repeated paints", async (t) => {
  const { adapter, reveal, reads, bus } = makeView(Array(10).fill("hit"));
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "hit" });
  await adapter.selectNext();
  const pages = [4, 5, 6, 7, 8, 9, 10];
  reveal(...pages);
  await Promise.all(adapter.presentationTasks.values());
  const before = reads.length;
  const repainted = [];
  bus.on("updatetextlayermatches", ({ pageIndex }) => repainted.push(pageIndex));
  for (const pageNumber of pages) bus.emit("textlayerrendered", { pageNumber });
  reveal(...pages);
  await Promise.all(adapter.presentationTasks.values());
  assert.equal(reads.length, before);
  assert.deepEqual(repainted, []);
  assert.deepEqual([...adapter.presentedPages.keys()].sort(), [0, 3, 4, 5, 6, 7]);
  // The next exposed sheet should displace the one that left, even if a
  // still visible sheet is older in the presentation cache.
  reveal(4, 5, 6, 7, 9);
  await Promise.all(adapter.presentationTasks.values());
  assert.deepEqual(repainted, [7, 8]);
});

test("deactivation during a page jump cancels the cached selection before publication", async (t) => {
  const { adapter, view } = makeView(["hit"]);
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "hit" });
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  view.goToPage = () => {
    entered.resolve();
    return gate.promise;
  };
  const next = adapter.selectNext();
  await entered.promise;
  adapter.deactivate();
  gate.resolve();
  assert.deepEqual(await next, { found: false, wrapped: null });
  assert.equal(adapter.getCurrentResultIndex(), -1);
  assert.equal(adapter.presentedPages.size, 0);
  assert.equal(adapter.scrollRequest, null);
});

test("search newlines map to original PDF text item offsets for highlighting", async () => {
  const { adapter } = makeView([[{ str: "hello", hasEOL: true }, { str: "world" }]]);
  try {
    await adapter.search({ findPattern: "hello\\nworld", useRegex: true });
    assert.equal(adapter.getResultCount(), 1);
    await adapter.selectNext();
    assert.deepEqual(adapter.pageMatches[0], [0]);
    assert.deepEqual(adapter.pageMatchesLength[0], [10]);
  } finally {
    adapter.dispose();
  }
});

test("only inserted newlines shift the original offsets, including consecutive and trailing breaks", async (t) => {
  const { adapter } = makeView([
    [
      { str: "", hasEOL: true },
      { str: "ab" },
      { str: "c", hasEOL: true },
      { str: "", hasEOL: true },
      { str: "x\ny", hasEOL: true },
    ],
  ]);
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "\\n|abc|x|y", useRegex: true });
  await adapter.selectNext();
  assert.deepEqual(adapter.pageMatches[0], [0, 0, 3, 3, 3, 4, 5, 6]);
  assert.deepEqual(adapter.pageMatchesLength[0], [0, 3, 0, 0, 1, 1, 1, 0]);
});

test("a new query cancels obsolete scanning without restarting in-flight text extraction", async () => {
  let resume;
  const blocked = new Promise((resolve) => {
    resume = resolve;
  });
  const { adapter, reads } = makeView(["old new new", "new", "old"], {
    beforePage: (number) => (number === 1 ? blocked : null),
  });
  const updates = [];
  adapter.onDidUpdate(() => updates.push([adapter.isPending(), adapter.getResultCount()]));
  try {
    const first = adapter.search({ findPattern: "old" });
    assert.equal(adapter.isPending(), true);
    const second = adapter.search({ findPattern: "new" });
    await first;
    assert.equal(adapter.isPending(), true);
    assert.deepEqual(updates, [
      [true, 0],
      [true, 0],
    ]);
    resume();
    await second;
    assert.equal(adapter.getResultCount(), 3);
    assert.equal(reads.filter((number) => number === 1).length, 1);
    assert.equal(adapter.isPending(), false);
    assert.deepEqual(
      updates.filter(([pending]) => !pending),
      [[false, 3]],
    );
    await adapter.search({ findPattern: "" });
    assert.deepEqual(updates.at(-1), [false, 0]);
  } finally {
    adapter.dispose();
  }
});

test("replacing a document releases the old search before the page arrives and skips its text", async () => {
  const { adapter, document } = makeView(["old"]);
  const page = Promise.withResolvers();
  let reads = 0;
  document.getPage = () => page.promise;
  try {
    const obsolete = adapter.search({ findPattern: "old" });
    adapter.setDocument(null);
    await obsolete;
    assert.equal(adapter.extractions.size, 0);
    page.resolve({
      getTextContent() {
        reads++;
        return { items: [] };
      },
    });
    await new Promise(setImmediate);
    assert.equal(reads, 0);
    assert.equal(adapter.getResultCount(), 0);
  } finally {
    adapter.dispose();
  }
});

test("a reset between matching and publication cannot restore old highlights", async () => {
  const { adapter } = makeView(["hit"]);
  try {
    await adapter.search({ findPattern: "hit" });
    const painting = adapter.presentPage(0, adapter.generation);
    queueMicrotask(() => adapter.deactivate());
    await assert.rejects(painting, { name: "AbortError" });
    assert.equal(adapter.presentedPages.size, 0);
    assert.deepEqual(adapter.pageMatches, []);
    assert.deepEqual(adapter.pageMatchesLength, []);
  } finally {
    adapter.dispose();
  }
});

test("document replacement invalidates old results and repeated setDocument is passive", async () => {
  const { adapter, document } = makeView(["old old"]);
  try {
    await adapter.search({ findPattern: "old" });
    await adapter.selectNext();
    adapter.setDocument(document);
    assert.equal(adapter.getResultCount(), 2);
    assert.equal(adapter.getCurrentResultIndex(), 0);
    adapter.setDocument({
      numPages: 1,
      getPage: async () => ({ getTextContent: async () => ({ items: [{ str: "new" }] }) }),
    });
    assert.equal(adapter.getResultCount(), 0);
    assert.equal(adapter.getCurrentResultIndex(), -1);
    await adapter.search({ findPattern: "new" });
    assert.equal(adapter.getResultCount(), 1);
  } finally {
    adapter.dispose();
  }
});

test("deactivation and disposal stop obsolete work and release listeners", async () => {
  let resume;
  const blocked = new Promise((resolve) => {
    resume = resolve;
  });
  const { adapter, reads, events, bus } = makeView(["hit", "hit"], { beforePage: () => blocked });
  const searching = adapter.search({ findPattern: "hit" });
  adapter.deactivate();
  resume();
  await searching;
  assert.equal(adapter.getResultCount(), 0);
  assert.equal(adapter.highlightMatches, false);
  assert.deepEqual(reads, [1]);
  adapter.dispose();
  assert.equal(events.eventNames().length, 0);
  assert.equal(bus.eventNames().length, 0);
});

test("a background reload does not restart a deactivated search, but refresh can resume it", async (t) => {
  const { adapter, events, document, reads } = makeView(["hit"]);
  t.after(() => adapter.dispose());
  await adapter.search({ findPattern: "hit" });
  adapter.deactivate();
  adapter.setDocument({ ...document });
  events.emit("load");
  assert.equal(adapter.highlightMatches, false);
  assert.deepEqual(reads, [1]);
  await adapter.refresh();
  assert.equal(adapter.getResultCount(), 1);
  assert.deepEqual(reads, [1, 1]);
});

test("returning reuses a completed search without retaining the selected occurrence", async (t) => {
  const { adapter, reads, reveal } = makeView(["hit ".repeat(250), ...Array(12).fill("hit")]);
  t.after(() => adapter.dispose());
  reveal(1);
  const query = { findPattern: "hit" };
  await adapter.search(query);
  await adapter.selectPrevious();
  assert.equal(adapter.pageMatches[0].length, 201);
  const previous = reads.length;
  const matches = adapter.matchedPages;
  adapter.deactivate();
  assert.equal(adapter.getResultCount(), 0);
  assert.equal(adapter.highlightMatches, false);
  const updates = [];
  adapter.onDidUpdate(() => updates.push([adapter.isPending(), adapter.getResultCount()]));
  await adapter.search(query);
  assert.deepEqual(updates, [[false, 262]]);
  assert.ok(matches === adapter.matchedPages, "Reuse the overview positions");
  assert.equal(adapter.pageMatches[0].length, 200);
  assert.equal(adapter.pageMatchesLength[0].length, 200);
  assert.equal(adapter.getCurrentResultIndex(), -1);
  await adapter.selectNext();
  assert.equal(adapter.getCurrentResultIndex(), 0);
  assert.equal(reads.length, previous);
});

test("a changed compiler, query or document invalidates inactive PDF results", async (t) => {
  const { adapter, document, reads } = makeView(Array(9).fill("one two two"));
  t.after(() => adapter.dispose());
  const query = { findPattern: "value", getFindPatternRegex: () => /one/g };
  await adapter.search(query);
  assert.equal(adapter.total, 9);
  adapter.deactivate();
  await adapter.search({ ...query, getFindPatternRegex: () => /two/g });
  assert.equal(adapter.total, 18);
  adapter.deactivate();
  await adapter.search({ findPattern: "value" });
  assert.equal(adapter.total, 0);
  adapter.deactivate();
  await adapter.refresh();
  assert.equal(reads.length, 27);
  await adapter.search({ findPattern: "one" });
  assert.equal(adapter.total, 9);
  adapter.deactivate();
  adapter.setDocument({ ...document });
  await adapter.refresh();
  assert.equal(reads.length, 45);
});

test("failed and interrupted scans are never reported as complete on return", async (t) => {
  let fail = true;
  const { adapter } = makeView(Array(12).fill("hit"), {
    beforePage(page) {
      if (page === 2 && fail) throw new Error("text unavailable");
    },
  });
  t.after(() => adapter.dispose());
  await assert.rejects(adapter.search({ findPattern: "hit" }), /text unavailable/);
  adapter.deactivate();
  fail = false;
  const pending = adapter.refresh();
  assert.equal(adapter.isPending(), true);
  adapter.deactivate();
  await pending;
  await adapter.refresh();
  assert.equal(adapter.total, 12);
});

test("destroying a replaced PDF worker does not report a stale extraction error", async () => {
  let rejectOld;
  const blocked = new Promise((_resolve, reject) => {
    rejectOld = reject;
  });
  const { adapter } = makeView(["old"], { beforePage: () => blocked });
  const errors = [];
  adapter.onDidError((error) => errors.push(error));
  try {
    const oldSearch = adapter.search({ findPattern: "old" });
    adapter.setDocument({
      numPages: 1,
      getPage: async () => ({ getTextContent: async () => ({ items: [{ str: "new" }] }) }),
    });
    const newSearch = adapter.search({ findPattern: "new" });
    rejectOld(new Error("Worker terminated"));
    await Promise.all([oldSearch, newSearch]);
    assert.equal(adapter.getResultCount(), 1);
    assert.deepEqual(errors, []);
  } finally {
    adapter.dispose();
  }
});

test("scroll modes preserve visible matches and honor percentage zones", async () => {
  const { adapter, view } = makeView(["hit"]);
  view.viewport = {
    scrollTop: 100,
    scrollLeft: 0,
    clientHeight: 200,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 300, height: 200 }),
  };
  const element = { getBoundingClientRect: () => ({ top: 80, height: 20, left: 10, right: 30 }) };
  try {
    await adapter.search({ findPattern: "hit" });
    await adapter.selectNext({ mode: "nearest" });
    adapter.scrollMatchIntoView({ element, pageIndex: 0, matchIndex: 0 });
    assert.equal(view.viewport.scrollTop, 100);
    await adapter.selectNext({ mode: 50 });
    adapter.scrollMatchIntoView({ element, pageIndex: 0, matchIndex: 0 });
    assert.equal(view.viewport.scrollTop, 90);
  } finally {
    adapter.dispose();
  }
});
