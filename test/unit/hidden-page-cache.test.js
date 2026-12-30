const { it } = require("node:test");
const assert = require("node:assert/strict");
const HiddenPageCache = require("../../lib/hidden-page-cache");

function fixture(limit = 0) {
  const callbacks = new Map();
  let id = 0;
  const cache = new HiddenPageCache(limit, {
    requestIdleCallback(callback) {
      callbacks.set(++id, callback);
      return id;
    },
    cancelIdleCallback(handle) {
      callbacks.delete(handle);
    },
  });
  const flush = (time = 10) => {
    const [handle, callback] = callbacks.entries().next().value;
    callbacks.delete(handle);
    callback({ timeRemaining: () => time });
  };
  return { cache, callbacks, flush };
}

function tab(...widths) {
  const pages = widths.map((width, i) => ({
    id: i + 1,
    canvas: { width, height: 10, isConnected: true },
    finished: true,
    destroy() {
      this.canvas = null;
    },
  }));
  return {
    pages,
    paneInactive: true,
    element: { ownerDocument: { getSelection: () => null } },
    pdfViewer: {
      getCachedPageViews: () => new Set(pages),
      getPageView: (index) => pages[index],
      renderingQueue: { isViewFinished: (page) => page.finished },
    },
  };
}

it("charges actual pixels across tabs and trims oldest spare canvases first", () => {
  const { cache, callbacks, flush } = fixture(60);
  const a = tab(2, 20, 3, 5);
  const b = tab(3, 50, 2);
  const visible = new Set([2]);
  a.pages[3].finished = false;
  cache.retain(a, visible);
  cache.retain(a, visible);
  assert.equal(cache.pixels, 50);
  assert.equal(callbacks.size, 0);
  cache.retain(b, visible);
  assert.equal(callbacks.size, 1);
  flush(0);
  assert.equal(cache.pixels, 100);
  flush();
  assert.equal(cache.pixels, 50);
  assert.deepEqual(
    a.pages.map((p) => p.canvas?.width),
    [undefined, 20, undefined, 5],
  );
  assert.deepEqual(
    b.pages.map((p) => p.canvas?.width),
    [3, 50, 2],
  );
  cache.release(b);
  assert.equal(cache.pixels, 0);
  assert.equal(callbacks.size, 0);
});

it("charges unfinished prefetches without touching the visible task or a newer draw", () => {
  const { cache, flush } = fixture();
  const view = tab(2, 4, 8);
  for (const page of view.pages) {
    page.finished = false;
    page.canvas.isConnected = false;
    page.renderTask = {};
  }
  cache.retain(view, new Set([1]));
  assert.equal(cache.pixels, 120);
  view.pages[2].renderTask = {};
  flush();
  assert.equal(view.pages[0].canvas.width, 2);
  assert.equal(view.pages[1].canvas, null);
  assert.equal(view.pages[2].canvas.width, 8);
  assert.equal(cache.pixels, 0);
});

it("bounds cleanup and ignores a retired idle callback after returning and hiding again", () => {
  const { cache, callbacks, flush } = fixture();
  const a = tab(1, 1, 1, 1, 1, 1);
  cache.retain(a, new Set([6]));
  const stale = callbacks.values().next().value;
  cache.release(a);
  assert.equal(callbacks.size, 0);
  cache.retain(a, new Set([1]));
  stale({ timeRemaining: () => 10 });
  assert.equal(cache.pixels, 50);
  flush();
  assert.equal(cache.pixels, 20);
  assert.equal(a.pages[0].canvas.width, 1);
  flush();
  assert.equal(cache.pages.size, 0);
});

it("rechecks the tab, document, canvas and selection before each eviction", () => {
  for (const change of [
    (a) => {
      a.paneInactive = false;
    },
    (a) => {
      a.destroyed = true;
    },
    (a) => {
      a.pdfViewer.getPageView = () => null;
    },
    (a) => {
      a.pages[0].canvas = { width: 3 };
    },
    (a) => {
      a.pages[0].finished = false;
    },
    (a) => {
      a.element.ownerDocument.getSelection = () => ({ focusNode: 1 });
      a.pagesElement = { contains: (n) => n === 1 };
    },
  ]) {
    const { cache, flush } = fixture();
    const a = tab(3, 4);
    cache.retain(a, new Set([2]));
    change(a);
    flush();
    assert.equal(a.pages[0].canvas.width, 3);
    assert.equal(cache.pixels, 0);
  }
});
