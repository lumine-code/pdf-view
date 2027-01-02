const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: immediate } = require("node:timers/promises");
const { NavigationAdapter } = require("../../lib/navigation");
const { getLibrary } = require("../../lib/pdfjs");
const { createPdf } = require("../helpers/pdf-fixture");

function fixture(outline) {
  const callbacks = new Map();
  const watch = (event, callback) => {
    if (!callbacks.has(event)) callbacks.set(event, new Set());
    callbacks.get(event).add(callback);
    return { dispose: () => callbacks.get(event).delete(callback) };
  };
  const item = {
    pdfDocument: { numPages: 100, getOutline: async () => outline },
    getCurrentPage: () => 1,
    getPath: () => "document.pdf",
    whenReady: () => Promise.resolve(),
    onDidLoad: (callback) => watch("load", callback),
    onDidChangeView: (callback) => watch("view", callback),
    onDidChangePath: (callback) => watch("path", callback),
    onDidDestroy: (callback) => watch("destroy", callback),
    emit(event, data) {
      for (const callback of callbacks.get(event) || []) callback(data);
    },
  };
  const updates = [];
  const notifications = [];
  const observe = () =>
    new NavigationAdapter((candidate) => candidate === item).observeHeaders(
      item,
      (headers, options) => {
        updates.push(headers);
        notifications.push({ headers, options });
      },
    );
  return { item, updates, notifications, observe };
}

async function until(predicate) {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await immediate();
  }
  assert.fail("Navigation work did not settle");
}

function attachPageGeometry(item, pageOffsets, { height = 1000, convertY = (y) => 1000 - y } = {}) {
  item.viewport = {
    scrollTop: 0,
    clientHeight: 400,
    clientTop: 2,
    getBoundingClientRect: () => ({ top: 100 }),
  };
  item.pdfViewer = {
    getPageView: (index) =>
      pageOffsets[index] === undefined
        ? null
        : {
            viewport: {
              height,
              convertToViewportPoint: (x, y) => [x, convertY(y)],
            },
            div: {
              isConnected: true,
              getBoundingClientRect: () => ({
                top: 102 + pageOffsets[index] - item.viewport.scrollTop,
                height,
              }),
            },
          },
  };
}

test("bookmark resolution is bounded, deduplicated, and does not request pages", async () => {
  const outline = Array.from({ length: 80 }, (_, index) => ({
    title: `Part ${index}`,
    dest: `section-${index % 20}`,
  }));
  const { item, updates, notifications, observe } = fixture(outline);
  let pending = 0;
  let maximum = 0;
  let namedCalls = 0;
  let referenceCalls = 0;
  item.pdfDocument.getPage = () => assert.fail("Navigation must not load PDF pages");
  item.pdfDocument.getDestination = async (name) => {
    namedCalls++;
    maximum = Math.max(maximum, ++pending);
    await immediate();
    pending--;
    return [{ num: Number(name.split("-")[1]), gen: 0 }, { name: "Fit" }];
  };
  item.pdfDocument.getPageIndex = async ({ num }) => {
    referenceCalls++;
    return num;
  };
  const subscription = observe();
  try {
    await until(
      () => updates.at(-1)?.[79]?.badge !== null && updates.at(-1)?.[79]?.badge !== undefined,
    );
    assert.equal(updates.at(-1).length, 80);
    assert.equal(namedCalls, 20);
    assert.equal(referenceCalls, 20);
    assert.ok(maximum <= 4);
    assert.equal(updates.at(-1)[79].badge, 20);
    assert.equal(notifications.length, 2);
    assert.deepEqual(notifications[0].headers, []);
    assert.equal(notifications[0].options.loading, true);
    assert.equal(notifications.at(-1).options.loading, false);
    assert.equal(notifications.at(-1).options.stateChanges, undefined);
    assert.ok(notifications.every(({ options }) => options.instant === undefined));
  } finally {
    subscription.dispose();
  }
});

test("keeps pending metadata private and publishes the latest view and path in one complete outline", async () => {
  const { item, notifications, observe } = fixture(
    Array.from({ length: 40 }, (_, index) => ({
      title: `Section ${index}`,
      dest: index === 39 ? "last" : [index, { name: "Fit" }],
    })),
  );
  let resolveDestination;
  item.pdfDocument.getDestination = () => new Promise((resolve) => (resolveDestination = resolve));
  const subscription = observe();
  try {
    await until(() => resolveDestination);
    assert.equal(notifications.length, 1);
    item.emit("view", { location: { pageNumber: 5, top: 1000, left: 0 } });
    item.getPath = () => "renamed.pdf";
    item.emit("path");
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0].headers, []);

    resolveDestination([39, { name: "Fit" }]);
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.length, 2);
    const { headers, options } = notifications.at(-1);
    assert.equal(options.stateChanges, undefined);
    assert.deepEqual(
      headers.map((header) => header.badge),
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    assert.ok(headers.every((header) => header.filePath === "renamed.pdf"));
    assert.equal(headers[4].currentCount, 1);
    assert.equal(headers[4].visibility, 1);
    assert.equal(headers[0].currentCount, 0);
  } finally {
    subscription.dispose();
  }
});

test("publishes usable siblings once even when some bookmarks cannot be resolved", async () => {
  const { item, notifications, observe } = fixture([
    { title: "Valid", dest: [4, { name: "Fit" }] },
    { title: "Broken", dest: "missing" },
    { title: "Outside document", dest: [100, { name: "Fit" }] },
    { title: "No destination", dest: null },
  ]);
  item.pdfDocument.getDestination = async () => {
    throw new Error("Missing destination");
  };
  const subscription = observe();
  try {
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.length, 2);
    assert.deepEqual(
      notifications.at(-1).headers.map((header) => header.badge),
      [5, null, null, null],
    );
    assert.equal(notifications.at(-1).options.stateChanges, undefined);
  } finally {
    subscription.dispose();
  }
});

test("returning to a pane synchronously publishes one complete outline without repeating worker requests", async () => {
  const { item } = fixture([{ title: "Chapter", dest: "chapter" }]);
  let outlineCalls = 0;
  let destinationCalls = 0;
  let referenceCalls = 0;
  item.pdfDocument.getOutline = async () => {
    outlineCalls++;
    return [{ title: "Chapter", dest: "chapter" }];
  };
  item.pdfDocument.getDestination = async () => {
    destinationCalls++;
    return [{ num: 3, gen: 0 }, { name: "Fit" }];
  };
  item.pdfDocument.getPageIndex = async () => {
    referenceCalls++;
    return 2;
  };
  const adapter = new NavigationAdapter((candidate) => candidate === item);
  let firstHeaders;
  const first = adapter.observeHeaders(item, (headers) => {
    firstHeaders = headers;
  });
  await until(() => firstHeaders[0]?.badge === 3);
  first.dispose();
  let secondHeaders;
  const notifications = [];
  const second = adapter.observeHeaders(item, (headers, options) => {
    secondHeaders = headers;
    notifications.push({ headers, options });
  });
  try {
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].options.loading, false);
    assert.equal(secondHeaders[0].badge, 3);
    await immediate();
    assert.equal(notifications.length, 1);
    assert.equal(outlineCalls, 1);
    assert.equal(destinationCalls, 1);
    assert.equal(referenceCalls, 1);
    assert.notEqual(firstHeaders, secondHeaders);
    assert.equal(firstHeaders[0].id, secondHeaders[0].id);
  } finally {
    second.dispose();
  }
});

test("cached outlines rebuild observer-local paths and current state without changing another observer", async () => {
  const { item } = fixture([
    {
      title: "Chapter",
      dest: [0, { name: "Fit" }],
      items: [
        { title: "First", dest: [0, { name: "XYZ" }, 0, 700, null] },
        { title: "Second", dest: [0, { name: "XYZ" }, 0, 300, null] },
      ],
    },
  ]);
  item.location = { pageNumber: 1, top: 550, left: 0 };
  const adapter = new NavigationAdapter(() => true);
  let firstHeaders;
  let complete = false;
  const first = adapter.observeHeaders(item, (headers, options) => {
    firstHeaders = headers;
    complete = options.loading === false;
  });
  await until(() => complete);
  item.location = { pageNumber: 1, top: 200, left: 0 };
  item.getPath = () => "renamed.pdf";
  let nextHeaders;
  const next = adapter.observeHeaders(item, (headers) => (nextHeaders = headers));
  try {
    assert.equal(nextHeaders[0].children[1].currentCount, 1);
    assert.equal(nextHeaders[0].children[0].currentCount, 0);
    assert.equal(nextHeaders[0].stackCount, 1);
    assert.equal(nextHeaders[0].children[1].filePath, "renamed.pdf");
    assert.equal(nextHeaders[0].children[1].parent, nextHeaders[0]);
    assert.equal(firstHeaders[0].children[0].currentCount, 1);
    assert.equal(firstHeaders[0].children[1].currentCount, 0);
    assert.equal(firstHeaders[0].children[1].filePath, "document.pdf");
    assert.notEqual(firstHeaders[0].children[1], nextHeaders[0].children[1]);
    assert.doesNotThrow(() => JSON.stringify(nextHeaders));
  } finally {
    first.dispose();
    next.dispose();
  }
});

test("nested bookmarks keep document order, paths and destinations on a synchronous return", async (t) => {
  const { item } = fixture([
    {
      title: "Chapter",
      items: [
        {
          title: "Section",
          dest: [1, { name: "Fit" }],
          items: [{ title: "Example", dest: [2, { name: "Fit" }] }],
        },
        { title: "Sibling", dest: [3, { name: "Fit" }] },
      ],
    },
    { title: "Appendix", dest: [4, { name: "Fit" }] },
  ]);
  const adapter = new NavigationAdapter(() => true);
  const snapshots = [];
  const observe = () => {
    const sub = adapter.observeHeaders(item, (headers, { loading }) => {
      if (loading) return;
      const [chapter, appendix] = headers;
      const [section, sibling] = chapter.children;
      snapshots.push([chapter, section, section.children[0], sibling, appendix]);
    });
    t.after(() => sub.dispose());
  };
  observe();
  await until(() => snapshots.length === 1);
  observe();
  assert.equal(snapshots.length, 2);
  for (const entries of snapshots) {
    assert.deepEqual(
      entries.map((entry) => entry.outlineIndex),
      [0, 1, 2, 3, 4],
    );
    assert.deepEqual(
      entries.map((entry) => entry.badge),
      [null, 2, 3, 4, 5],
    );
    assert.deepEqual(
      entries.map((entry) => entry.outlinePath),
      [[0], [0, 0], [0, 0, 0], [0, 1], [1]],
    );
    assert.equal(entries[2].id, "pdf-view:outline:0.0.0");
    assert.equal(entries[2].level, 3);
    assert.ok(entries[2].parent === entries[1], "The example belongs to this observer's section");
  }
});

test("successful empty outlines are restored synchronously", async () => {
  const { item } = fixture([]);
  let reads = 0;
  item.viewport = {
    get scrollTop() {
      reads++;
      return 0;
    },
  };
  const adapter = new NavigationAdapter(() => true);
  let complete = false;
  const first = adapter.observeHeaders(item, (_headers, options) => {
    complete = options.loading === false;
  });
  item.emit("view", { location: { pageNumber: 2 } });
  await until(() => complete);
  item.emit("view", { location: { pageNumber: 3 } });
  assert.equal(reads, 0, "an empty outline never needs the scroll offset");
  first.dispose();
  const notifications = [];
  const next = adapter.observeHeaders(item, (headers, options) =>
    notifications.push({ headers, options }),
  );
  try {
    item.emit("view", { location: { pageNumber: 4 } });
    assert.equal(reads, 0, "returning to this tab does not force layout");
    assert.deepEqual(notifications, [
      { headers: [], options: { loading: false, scrollBoundary: null } },
    ]);
  } finally {
    next.dispose();
  }
});

test("a replacement PDF cannot reuse the completed outline of its previous document", async () => {
  const { item } = fixture([{ title: "Original", dest: [0, { name: "Fit" }] }]);
  const adapter = new NavigationAdapter(() => true);
  let complete = false;
  const first = adapter.observeHeaders(item, (_headers, options) => {
    complete = options.loading === false;
  });
  await until(() => complete);
  first.dispose();
  let resolveOutline;
  item.pdfDocument = {
    numPages: 2,
    getOutline: () => new Promise((resolve) => (resolveOutline = resolve)),
  };
  const notifications = [];
  const next = adapter.observeHeaders(item, (headers, options) =>
    notifications.push({ headers, options }),
  );
  try {
    assert.deepEqual(notifications, [
      { headers: [], options: { loading: true, scrollBoundary: null } },
    ]);
    resolveOutline([{ title: "Replacement", dest: [1, { name: "Fit" }] }]);
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).headers[0].text, "Replacement");
    assert.equal(notifications.at(-1).headers[0].badge, 2);
    assert.ok(notifications.every(({ headers }) => headers[0]?.text !== "Original"));
  } finally {
    next.dispose();
  }
});

test("disposing an unfinished outline does not cache a partial snapshot", async () => {
  const { item } = fixture([{ title: "Chapter", dest: "chapter" }]);
  let resolveDestination;
  item.pdfDocument.getDestination = () => new Promise((resolve) => (resolveDestination = resolve));
  const adapter = new NavigationAdapter(() => true);
  const first = adapter.observeHeaders(item, () => {});
  await until(() => resolveDestination);
  first.dispose();
  const notifications = [];
  const next = adapter.observeHeaders(item, (headers, options) =>
    notifications.push({ headers, options }),
  );
  try {
    assert.deepEqual(notifications, [
      { headers: [], options: { loading: true, scrollBoundary: null } },
    ]);
    resolveDestination([4, { name: "Fit" }]);
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).headers[0].badge, 5);
    const count = notifications.length;
    item.destroyed = true;
    item.emit("destroy");
    item.emit("view", { pageNumber: 5 });
    await immediate();
    assert.equal(notifications.length, count);
  } finally {
    next.dispose();
  }
});

test("reload invalidates old resolutions and does not schedule their remaining bookmarks", async () => {
  const { item, updates, notifications, observe } = fixture(
    Array.from({ length: 80 }, (_, index) => ({ title: `Old ${index}`, dest: `old-${index}` })),
  );
  const waiting = [];
  item.pdfDocument.getDestination = () => new Promise((resolve) => waiting.push(resolve));
  const subscription = observe();
  try {
    await until(() => waiting.length === 4);
    item.pdfDocument = {
      numPages: 2,
      getOutline: async () => [{ title: "Replacement", dest: [1, { name: "Fit" }] }],
    };
    item.emit("load");
    await until(() => updates.at(-1)?.[0]?.badge === 2);
    const count = notifications.length;
    for (const resolve of waiting) resolve([0, { name: "Fit" }]);
    await immediate();
    assert.equal(waiting.length, 4);
    assert.equal(updates.at(-1)[0].text, "Replacement");
    assert.equal(notifications.length, count);
    assert.equal(notifications.at(-1).options.loading, false);
  } finally {
    subscription.dispose();
  }
});

for (const failure of [false, true]) {
  test(`completes outline loading after ${failure ? "a worker failure" : "an empty outline"}`, async () => {
    const { item, notifications, observe } = fixture([]);
    item.pdfDocument.getOutline = async () => {
      if (failure) throw new Error("Unreadable outline");
      return null;
    };
    const subscription = observe();
    try {
      assert.equal(notifications[0].options.loading, true);
      await until(() => notifications.at(-1).options.loading === false);
      assert.deepEqual(notifications.at(-1).headers, []);
      assert.ok(notifications.slice(0, -1).every(({ options }) => options.loading === true));
    } finally {
      subscription.dispose();
    }
  });
}

test("destroy invalidates worker results and subscriptions", async () => {
  let resolveOutline;
  const { item, updates, observe } = fixture([]);
  item.pdfDocument.getOutline = () =>
    new Promise((resolve) => {
      resolveOutline = resolve;
    });
  const subscription = observe();
  item.destroyed = true;
  item.emit("destroy");
  const count = updates.length;
  resolveOutline([{ title: "Late", dest: [0, { name: "Fit" }] }]);
  await immediate();
  item.emit("load");
  assert.equal(updates.length, count);
  subscription.dispose();
});

test("named destination navigation waits for readiness and retains panel focus", async () => {
  let resolveReady;
  const { item } = fixture([]);
  item.pdfDocument = null;
  item.whenReady = () =>
    new Promise((resolve) => {
      resolveReady = resolve;
    });
  const destinations = [];
  let focused = 0;
  item.focus = () => focused++;
  const adapter = new NavigationAdapter(() => true);
  const task = adapter.navigateTo(item, { dest: "chapter" }, { focus: false });
  item.pdfDocument = {};
  item.linkService = { goToDestination: async (destination) => destinations.push(destination) };
  resolveReady();
  assert.equal(await task, true);
  assert.deepEqual(destinations, ["chapter"]);
  assert.equal(focused, 0);
});

test("the overview observes bookmark metadata without reading the pane's layout", async (t) => {
  const { item } = fixture([{ title: "Chapter", dest: [1, { name: "Fit" }] }]);
  const adapter = new NavigationAdapter(() => true);
  let reads = 0;
  item.viewport = {
    get scrollTop() {
      reads++;
      return 0;
    },
  };
  item.pdfViewer = { getPageView: () => reads++ };
  const publications = [];
  const observation = adapter.observeHeaders(
    item,
    (headers, options) => publications.push({ headers, options }),
    { trackPosition: false },
  );
  t.after(() => observation.dispose());
  await until(() => publications.at(-1)?.options.loading === false);
  assert.equal(publications.at(-1).headers[0].badge, 2);
  item.emit("view", { location: { pageNumber: 2, top: 100 } });
  assert.equal(publications.length, 2);
  assert.equal(reads, 0);

  // The navigation panel can still use the snapshot and track the current page.
  item.location = { pageNumber: 2, top: 100 };
  let current;
  const panel = adapter.observeHeaders(item, (headers) => (current = headers[0]));
  t.after(() => panel.dispose());
  assert.equal(current?.currentCount, 1);
});

test("reuses dense bookmark positions until the PDF page viewport changes", async (t) => {
  const outline = Array.from({ length: 128 }, (_, index) => ({
    title: `Section ${index}`,
    dest: [0, { name: "XYZ" }, 0, 995 - 4 * index, null],
  }));
  outline[20].items = [
    { title: "First child", dest: outline[20].dest },
    { title: "Second child", dest: outline[20].dest },
  ];
  const { item, updates, observe } = fixture(outline);
  let conversions = 0;
  attachPageGeometry(item, [0], {
    convertY: (y) => {
      conversions++;
      return 1000 - y;
    },
  });
  const page = item.pdfViewer.getPageView(0);
  item.pdfViewer.getPageView = (index) => (index === 0 ? page : null);
  item.location = { pageNumber: 1, top: 1000 };
  const subscription = observe();
  t.after(() => subscription.dispose());
  await until(() => updates.at(-1)?.[127]?.badge === 1);
  const headers = updates.at(-1);
  const initial = conversions;
  for (let index = 1; index <= 20; index++) {
    item.viewport.scrollTop = 5 + 4 * index;
    item.emit("view", { location: { pageNumber: 1, top: 1000 - item.viewport.scrollTop } });
  }
  assert.equal(conversions - initial, 20);
  assert.equal(headers[20].children[0].currentCount, 1);
  assert.equal(headers[20].children[1].currentCount, 0);
  page.viewport = { ...page.viewport, convertToViewportPoint: (x, y) => [x, y] };
  item.emit("view", { location: { pageNumber: 1, top: 500 } });
  assert.equal(headers[20].children[0].currentCount, 0);
  assert.equal(headers[124].currentCount, 1);
  item.emit("view", { location: { pageNumber: 2, top: 1000 } });
  assert.equal(headers[127].currentCount, 1);
});

test("current and ancestor markers follow PDF coordinates, avoiding redundant scroll publications", async () => {
  const { item, updates, notifications, observe } = fixture([
    {
      title: "Chapter",
      dest: [0, { name: "Fit" }],
      items: [
        { title: "First", dest: [0, { name: "XYZ" }, 0, 700, null] },
        { title: "Second", dest: [0, { name: "XYZ" }, 0, 300, null] },
      ],
    },
  ]);
  item.location = { pageNumber: 1, top: 550, left: 0 };
  item.viewport = { scrollTop: 0 };
  const subscription = observe();
  try {
    await until(() => updates.at(-1)?.[0]?.children[1]?.badge === 1);
    const chapter = updates.at(-1)[0];
    assert.equal(chapter.stackCount, 1);
    assert.equal(chapter.children[0].currentCount, 1);
    const count = updates.length;
    item.emit("view", { location: { pageNumber: 1, top: 500, left: 0 } });
    assert.equal(updates.length, count);
    item.viewport.scrollTop = 300;
    item.emit("view", { location: { pageNumber: 1, top: 200, left: 0 } });
    assert.equal(chapter.children[0].currentCount, 0);
    assert.equal(chapter.children[1].currentCount, 1);
    assert.equal(chapter.stackCount, 1);
    const options = notifications.at(-1).options;
    assert.equal(options.instant, undefined);
    assert.equal(options.scrollDirection, 300);
    assert.ok(
      options.stateChanges.some(
        (change) => change.currentCount === 1 && change.path.join(".") === "0.1",
      ),
    );
    assert.doesNotThrow(() => JSON.stringify(updates.at(-1)));
  } finally {
    subscription.dispose();
  }
});

test("tracks leading pages through empty state changes and clears the boundary when the first bookmark enters view", async () => {
  const { item, notifications, observe } = fixture([
    { title: "Chapter", dest: [2, { name: "Fit" }] },
  ]);
  attachPageGeometry(item, [0, 1000, 2000]);
  item.pdfDocument.getPage = () => assert.fail("Navigation must not load PDF pages");
  const subscription = observe();
  try {
    await until(() => notifications.at(-1).options.loading === false);
    const headers = notifications.at(-1).headers;
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    assert.equal(headers[0].currentCount, 0);
    assert.equal(headers[0].visibility, 0);
    for (const scrollTop of [100, 500, 1000]) {
      const count = notifications.length;
      item.viewport.scrollTop = scrollTop;
      item.emit("view", { location: { pageNumber: 1, top: 1000, left: 0 } });
      assert.equal(notifications.length, count + 1);
      assert.equal(notifications.at(-1).headers, headers);
      assert.deepEqual(notifications.at(-1).options.stateChanges, []);
      assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    }
    item.viewport.scrollTop = 1600;
    item.emit("view", { location: { pageNumber: 2, top: 400, left: 0 } });
    assert.deepEqual(notifications.at(-1).options.stateChanges, []);
    assert.equal(notifications.at(-1).options.scrollBoundary, null);
    assert.equal(headers[0].currentCount, 0);
    assert.equal(headers[0].visibility, 0);
    const count = notifications.length;
    item.viewport.scrollTop = 1700;
    item.emit("view", { location: { pageNumber: 2, top: 300, left: 0 } });
    assert.equal(notifications.length, count);
  } finally {
    subscription.dispose();
  }
});

test("tracks a distant bookmark without mounting its sheet or remeasuring on scroll", async (t) => {
  const { item, notifications, observe } = fixture([
    { title: "Distant chapter", dest: [386, { name: "XYZ" }, 0, 300, null] },
  ]);
  item.pdfDocument.numPages = 500;
  attachPageGeometry(item, { 386: 386000 });
  const sheet = item.pdfViewer.getPageView(386);
  const lookup = t.mock.method(item.pdfViewer, "getPageView");
  const bounds = t.mock.method(item.viewport, "getBoundingClientRect");
  let geometry = { top: 386000, height: 500, width: 400, viewport: sheet.viewport };
  item.pageWindow = {
    active: true,
    revision: 1,
    position: t.mock.fn((index) => (index === 386 ? geometry : null)),
  };
  const subscription = observe();
  t.after(() => subscription.dispose());
  await until(() => notifications.at(-1)?.options.loading === false);
  const boundary = () => notifications.at(-1).options.scrollBoundary;
  assert.equal(boundary(), "start");
  // The destination is 700 viewport units down, or 350 layout pixels.
  item.viewport.scrollTop = 385949;
  item.emit("view", { location: { pageNumber: 386 } });
  assert.equal(boundary(), "start");
  item.viewport.scrollTop++;
  item.emit("view", { location: { pageNumber: 386 } });
  assert.equal(boundary(), null);
  geometry = { ...geometry, top: 386100 };
  item.pageWindow.revision++;
  item.emit("view", { location: { pageNumber: 386 } });
  assert.equal(boundary(), "start");
  item.viewport.scrollTop = 386450;
  item.emit("view", { location: { pageNumber: 387, top: 300 } });
  assert.equal(boundary(), null);
  assert.equal(notifications.at(-1).headers[0].currentCount, 1);
  assert.equal(item.pageWindow.position.mock.callCount(), 2);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(bounds.mock.callCount(), 0);

  item.pageWindow.active = false;
  item.emit("view", { location: { pageNumber: 386 } });
  assert.equal(item.pageWindow.position.mock.callCount(), 2);
  assert.equal(bounds.mock.callCount(), 1);
});

test("uses real destination coordinates for a preamble on the first bookmarked page", async () => {
  const { item, notifications, observe } = fixture([
    { title: "Late", dest: [0, { name: "XYZ" }, 0, 100, null] },
    { title: "Earlier", dest: [0, { name: "XYZ" }, 0, 300, null] },
  ]);
  attachPageGeometry(item, [0]);
  item.location = { pageNumber: 1, top: 1000, left: 0 };
  const subscription = observe();
  try {
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    assert.ok(notifications.at(-1).headers.every((header) => header.visibility === 1));
    item.viewport.scrollTop = 300;
    item.emit("view", { location: { pageNumber: 1, top: 700, left: 0 } });
    assert.equal(notifications.at(-1).options.scrollBoundary, null);
    assert.deepEqual(notifications.at(-1).options.stateChanges, []);
    assert.ok(notifications.at(-1).headers.every((header) => header.currentCount === 0));
    item.viewport.scrollTop = 250;
    item.emit("view", { location: { pageNumber: 1, top: 750, left: 0 } });
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    assert.deepEqual(notifications.at(-1).options.stateChanges, []);
  } finally {
    subscription.dispose();
  }
});

test("scales and rotates bookmark positions with the PDF page viewport", async () => {
  const { item, notifications, observe } = fixture([
    { title: "Chapter", dest: [0, { name: "XYZ" }, 0, 300, null] },
  ]);
  attachPageGeometry(item, [0], { height: 2000, convertY: (y) => 2 * y });
  const subscription = observe();
  try {
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    item.viewport.scrollTop = 200;
    item.emit("view", { location: { pageNumber: 1, top: 0, left: 0 } });
    assert.equal(notifications.at(-1).options.scrollBoundary, null);
  } finally {
    subscription.dispose();
  }
});

for (const [rotation, regionTop] of [
  [180, 100],
  [270, 112],
]) {
  test(`uses the rendered FitR rectangle top with a real ${rotation}-degree PDF viewport`, async () => {
    const document = getLibrary().getDocument({
      data: Uint8Array.from(createPdf()),
      verbosity: 0,
    });
    let subscription;
    try {
      const page = await (await document.promise).getPage(1);
      const viewport = page.getViewport({ scale: 1, rotation });
      const { item, notifications, observe } = fixture([
        { title: "Region", dest: [0, { name: "FitR" }, 100, 100, 500, 700] },
      ]);
      attachPageGeometry(item, [0], { height: viewport.height });
      const pageView = item.pdfViewer.getPageView(0);
      pageView.viewport = viewport;
      item.pdfViewer.getPageView = () => pageView;
      item.viewport.clientHeight = 50;
      const [left, top] = viewport.convertToPdfPoint(0, 0);
      item.location = { pageNumber: 1, left, top };
      subscription = observe();
      await until(() => notifications.at(-1).options.loading === false);
      assert.equal(notifications.at(-1).options.scrollBoundary, "start");
      item.viewport.scrollTop = regionTop;
      const [nextLeft, nextTop] = viewport.convertToPdfPoint(0, regionTop);
      item.emit("view", { location: { pageNumber: 1, left: nextLeft, top: nextTop } });
      assert.equal(notifications.at(-1).options.scrollBoundary, null);
      assert.equal(notifications.at(-1).headers[0].currentCount, 1);
    } finally {
      subscription?.dispose();
      await document.destroy();
    }
  });
}

test("does not scan first-page destinations while the viewport ends outside that page", async () => {
  const { item, notifications, observe } = fixture(
    Array.from({ length: 100 }, (_, index) => ({
      title: `Section ${index}`,
      dest: [1, { name: "XYZ" }, 0, 700, null],
    })),
  );
  attachPageGeometry(item, [0, 1000, 2000]);
  let conversions = 0;
  const getPageView = item.pdfViewer.getPageView;
  item.pdfViewer.getPageView = (index) => {
    const pageView = getPageView(index);
    if (pageView) {
      pageView.viewport.convertToViewportPoint = (x, y) => {
        if (index === 1) conversions++;
        return [x, 1000 - y];
      };
    }
    return pageView;
  };
  const subscription = observe();
  try {
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    assert.equal(conversions, 0);
    item.viewport.scrollTop = 2200;
    item.emit("view", { location: { pageNumber: 3, top: 800, left: 0 } });
    assert.equal(notifications.at(-1).options.scrollBoundary, null);
    assert.equal(conversions, 0);
  } finally {
    subscription.dispose();
  }
});

test("does not infer a boundary from partial destinations or unavailable page geometry", async () => {
  const { item, notifications, observe } = fixture([
    { title: "Resolved", dest: [2, { name: "Fit" }] },
    { title: "Pending", dest: "chapter" },
  ]);
  attachPageGeometry(item, [0, 1000, 2000]);
  let resolveDestination;
  item.pdfDocument.getDestination = () => new Promise((resolve) => (resolveDestination = resolve));
  const subscription = observe();
  try {
    await until(() => resolveDestination);
    item.emit("view", { location: { pageNumber: 1, top: 1000, left: 0 } });
    assert.ok(notifications.every(({ options }) => options.scrollBoundary === null));
    resolveDestination([4, { name: "Fit" }]);
    await until(() => notifications.at(-1).options.loading === false);
    assert.equal(notifications.at(-1).options.scrollBoundary, "start");
    item.pdfViewer.getPageView = () => null;
    item.emit("view", { location: { pageNumber: 1, top: 1000, left: 0 } });
    assert.equal(notifications.at(-1).options.scrollBoundary, null);
    assert.deepEqual(notifications.at(-1).options.stateChanges, []);
  } finally {
    subscription.dispose();
  }
});

test("publishes the original destinations and nested identities without inventing text rows", async (t) => {
  const { item, updates, notifications, observe } = fixture([]);
  const explicit = [2, { name: "Fit" }];
  item.pdfDocument.getOutline = async () => [
    { title: "Chapter", dest: "chapter", items: [{ title: "Repeated", dest: explicit }] },
    { title: "Repeated", dest: explicit },
  ];
  item.pdfDocument.getDestination = async () => [0, { name: "Fit" }];
  const subscription = observe();
  t.after(() => subscription.dispose());
  await until(() => notifications.at(-1)?.options.loading === false);
  const headers = updates.at(-1);
  assert.equal(headers[0].children[0].level, 2);
  assert.notEqual(headers[0].children[0].id, headers[1].id);
  assert.equal(headers[0].children[0].dest, explicit);
  assert.equal(headers[0].dest, "chapter");
  assert.deepEqual(headers[0].startPoint, { row: 0, column: 0 });
  assert.equal(headers[0].children[0].badge, 3);
  assert.doesNotThrow(() => JSON.stringify(headers));
});

test("ignores an old document's outline after replacement", async (t) => {
  const { item, updates, notifications, observe } = fixture([]);
  let resolveOld;
  item.pdfDocument.getOutline = () =>
    new Promise((resolve) => {
      resolveOld = resolve;
    });
  const subscription = observe();
  t.after(() => subscription.dispose());
  item.pdfDocument = {
    numPages: 1,
    getOutline: async () => [{ title: "New", dest: [0, { name: "Fit" }] }],
  };
  item.emit("load");
  await until(() => notifications.at(-1)?.options.loading === false);
  resolveOld([{ title: "Stale", dest: [0, { name: "Fit" }] }]);
  await immediate();
  assert.equal(updates.at(-1)[0].text, "New");
  assert.equal(
    updates.some((headers) => headers[0]?.text === "Stale"),
    false,
  );
});

test("marks the current bookmark and its ancestors from the visible PDF coordinates", async (t) => {
  const { item, updates, notifications, observe } = fixture([]);
  item.location = { pageNumber: 1, left: 0, top: 550 };
  item.pdfDocument.getOutline = async () => [
    {
      title: "Chapter",
      dest: [0, { name: "Fit" }],
      items: [
        { title: "Earlier", dest: [0, { name: "XYZ" }, 0, 700, null] },
        { title: "Later", dest: [0, { name: "XYZ" }, 0, 300, null] },
      ],
    },
  ];
  const subscription = observe();
  t.after(() => subscription.dispose());
  await until(() => notifications.at(-1)?.options.loading === false);
  const chapter = updates.at(-1)[0];
  assert.equal(chapter.stackCount, 1);
  assert.equal(chapter.currentCount, 0);
  assert.equal(chapter.children[0].currentCount, 1);
  assert.equal(chapter.children[1].currentCount, 0);
  item.emit("view", { location: { pageNumber: 1, left: 0, top: 200 } });
  assert.equal(chapter.children[0].currentCount, 0);
  assert.equal(chapter.children[1].currentCount, 1);
});

test("does not publish pending work after its observer is disposed", async () => {
  const { item, updates, observe } = fixture([]);
  let resolveOutline;
  item.pdfDocument.getOutline = () =>
    new Promise((resolve) => {
      resolveOutline = resolve;
    });
  const subscription = observe();
  subscription.dispose();
  const previousUpdates = updates.length;
  resolveOutline([{ title: "Too late", dest: [0, { name: "Fit" }] }]);
  await immediate();
  assert.equal(updates.length, previousUpdates);
});

test("keeps focus in navigation-panel when requested", async ({ mock }) => {
  const { item } = fixture([]);
  item.focus = mock.fn();
  item.linkService = { goToDestination: mock.fn(async () => {}) };
  const adapter = new NavigationAdapter(() => true);
  await adapter.navigateTo(item, { dest: "chapter" }, { focus: false });
  assert.deepEqual(
    item.linkService.goToDestination.mock.calls.map((call) => call.arguments),
    [["chapter"]],
  );
  assert.equal(item.focus.mock.callCount(), 0);
  await adapter.navigateTo(item, { dest: "chapter" });
  assert.equal(item.focus.mock.callCount(), 1);
});
