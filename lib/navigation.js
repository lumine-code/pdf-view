const { setImmediate: yieldToLoop } = require("node:timers");

// The navigation panel and the overview share the document's bookmark metadata.
// Reading it never requests PDF pages or text contents.
class NavigationAdapter {
  constructor(handlesItem) {
    this.handlesItem = handlesItem;
    this.documents = new WeakMap();
  }

  observeHeaders(item, callback, { trackPosition = true } = {}) {
    let disposed = false;
    let generation = 0;
    let loading = true;
    let document = null;
    let headers = [];
    let entries = [];
    let pages = new Map();
    let pageNumbers = [];
    let active = null;
    let visible = [];
    let scrollBoundary = null;
    let location = item.location || null;
    let lastScrollTop;
    const subscriptions = [];
    const valid = (token, source) =>
      !disposed && !item.destroyed && token === generation && item.pdfDocument === source;

    const publish = (options) => {
      if (!disposed && !item.destroyed) callback(headers, { loading, scrollBoundary, ...options });
    };

    const markState = () => {
      if (disposed || item.destroyed) return [];
      const changed = new Set();
      const setState = (entry, field, value) => {
        if (entry[field] === value) return;
        entry[field] = value;
        changed.add(entry);
      };
      const currentPage = location?.pageNumber || item.getCurrentPage?.() || 1;
      const pageIndex = currentPage - 1;
      const onPage = pages.get(pageIndex);
      let nextActive = null;
      if (onPage) {
        const viewport =
          virtualPosition(item, pageIndex, onPage)?.viewport ??
          item.pdfViewer?.getPageView?.(pageIndex)?.viewport;
        const top =
          Number.isFinite(location?.top) && location.pageNumber === currentPage
            ? pointPosition(location.left || 0, location.top, viewport)
            : -Infinity;
        const positions = sortedPositions(onPage, viewport);
        nextActive = lastMatching(positions, ({ y }) => y <= top + 2)?.entry;
      }
      if (!nextActive) {
        const previousPage = lastMatching(pageNumbers, (page) => page < pageIndex);
        // Earlier pages have no live viewport requirement: document order is
        // the PDF outline's tie-breaker for bookmarks sharing a page.
        nextActive = pages.get(previousPage)?.entries.at(-1) || null;
      }

      // The currently displayed page is reliable even when PDFViewer has not
      // rendered the next page yet. Do not inspect or instantiate other pages.
      const nextVisible = onPage?.entries;
      if (active !== nextActive) {
        if (active) setState(active, "currentCount", 0);
        for (let entry = active; entry; entry = entry.parent) setState(entry, "stackCount", 0);
        active = nextActive;
        if (active) setState(active, "currentCount", 1);
        for (let entry = active; entry; entry = entry.parent) setState(entry, "stackCount", 1);
      }
      if (visible !== nextVisible) {
        for (const entry of visible || []) setState(entry, "visibility", 0);
        for (const entry of nextVisible || []) setState(entry, "visibility", 1);
        visible = nextVisible;
      }
      scrollBoundary = loading
        ? null
        : outlineScrollBoundary(item, pages, pageNumbers, lastScrollTop);
      return [...changed].map((entry) => ({
        path: entry.outlinePath,
        currentCount: entry.currentCount,
        stackCount: entry.stackCount,
        visibility: entry.visibility,
      }));
    };

    const finish = () => {
      loading = false;
      // The overview only needs destinations. Build the navigation panel's
      // index once in outline order, independent of worker completion order.
      if (trackPosition) {
        for (const entry of entries) {
          const index = entry.pageIndex;
          if (index == null) continue;
          let page = pages.get(index);
          if (!page) pages.set(index, (page = { entries: [] }));
          page.entries.push(entry);
        }
        pageNumbers = [...pages.keys()].sort((a, b) => a - b);
        // Reading scrollTop forces layout during tab activation. Only a
        // resolved bookmark needs a position or a starting scroll offset.
        if (pageNumbers.length) {
          lastScrollTop = item.viewport?.scrollTop;
          markState();
        }
      }
      publish();
    };

    const refresh = async () => {
      const source = item.pdfDocument;
      if (disposed || item.destroyed || !source || document === source) return;
      document = source;
      const token = ++generation;
      loading = true;
      headers = [];
      entries = [];
      pages = new Map();
      pageNumbers = [];
      active = null;
      visible = [];
      scrollBoundary = null;
      location = item.location || null;
      const snapshot = this.documents.get(source)?.snapshot;
      if (snapshot) {
        // A focus change must not replay the empty outline and destination
        // resolution already completed by this viewer (or its scrollmap). Rebuild
        // observer-local state before publishing one complete snapshot.
        ({ headers, entries } = buildOutline(
          snapshot.outline,
          item.getPath?.(),
          snapshot.positions,
        ));
        return finish();
      }
      publish();
      try {
        let cache = this.documents.get(source);
        if (!cache) {
          cache = {
            outline: source.getOutline(),
            destinations: new Map(),
            references: new Map(),
          };
          this.documents.set(source, cache);
        }
        const outline = await cache.outline;
        if (!valid(token, source)) return;
        ({ headers, entries } = buildOutline(outline, item.getPath?.()));

        // PDF.js outlines carry either a named or explicit destination. Resolve
        // only bookmark page references, deduplicating worker requests. Four
        // outstanding destinations keep a large outline from flooding it. Keep
        // the tree private until all metadata is ready for one complete snapshot.
        const { destinations, references } = cache;
        for (let offset = 0; offset < entries.length && valid(token, source); offset += 32) {
          const batch = entries.slice(offset, offset + 32);
          let index = 0;
          const worker = async () => {
            while (index < batch.length && valid(token, source)) {
              const entry = batch[index++];
              try {
                const destination = await resolveDestination(source, entry.dest, destinations);
                if (!valid(token, source) || !Array.isArray(destination)) continue;
                const page = await resolvePage(source, destination[0], references);
                if (
                  !valid(token, source) ||
                  !Number.isInteger(page) ||
                  page < 0 ||
                  page >= source.numPages
                )
                  continue;
                resolveEntry(entry, destination, page);
              } catch {
                // A malformed bookmark must not discard usable siblings.
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, batch.length) }, worker));
          if (!valid(token, source)) return;
          if (offset + batch.length < entries.length) await new Promise(yieldToLoop);
        }
        if (valid(token, source)) {
          const snapshot = {
            outline,
            positions: entries.map((entry) =>
              Number.isInteger(entry.pageIndex)
                ? { destination: entry.resolvedDestination, page: entry.pageIndex }
                : null,
            ),
          };
          this.documents.set(source, { snapshot });
        }
      } catch {
        // A missing or unreadable outline still completes this loading cycle.
      } finally {
        if (valid(token, source)) finish();
      }
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      generation++;
      for (const subscription of subscriptions) subscription?.dispose();
      headers = [];
      entries = [];
      pages.clear();
      document = null;
    };

    if (!item.pdfDocument) publish();
    subscriptions.push(item.onDidLoad?.(refresh));
    if (trackPosition)
      subscriptions.push(
        item.onDidChangeView?.((event) => {
          const nextLocation = event?.location || event;
          if (Number.isInteger(nextLocation?.pageNumber)) location = nextLocation;
          if (loading || !pageNumbers.length) return;
          const scrollTop = item.viewport?.scrollTop;
          const scrollDirection =
            Number.isFinite(scrollTop) && Number.isFinite(lastScrollTop)
              ? scrollTop - lastScrollTop
              : 0;
          lastScrollTop = scrollTop;
          const previousBoundary = scrollBoundary;
          const stateChanges = markState();
          if (
            stateChanges.length ||
            scrollBoundary !== previousBoundary ||
            scrollBoundary === "start"
          )
            publish({ stateChanges, scrollDirection });
        }),
      );
    subscriptions.push(item.onDidDestroy?.(dispose));
    subscriptions.push(
      item.onDidChangePath?.(() => {
        for (const entry of entries) entry.filePath = item.getPath?.();
        if (!loading) publish();
      }),
    );
    refresh();
    Promise.resolve(item.whenReady()).then(refresh, () => {
      if (!document) {
        loading = false;
        publish();
      }
    });
    return { dispose };
  }

  async navigateTo(item, header, { focus = true } = {}) {
    if (item.destroyed || header?.dest == null) return false;
    if (!item.pdfDocument || !item.linkService) await item.whenReady();
    if (item.destroyed || !item.linkService) return false;
    item.scrollAnimation?.cancel();
    await item.linkService.goToDestination(header.dest);
    if (!item.destroyed && focus) item.focus();
    return !item.destroyed;
  }
}

function resolveEntry(entry, destination, page) {
  entry.resolvedDestination = destination;
  entry.pageIndex = page;
  entry.startPoint = { row: page, column: 0 };
  entry.badge = page + 1;
}

function buildOutline(outline, filePath, positions) {
  const headers = [];
  const entries = [];
  // Keep one frame per nesting level. The output length is the next sibling
  // index, so cached destinations and the flat list share depth-first order.
  const stack = [{ source: Array.isArray(outline) ? outline : [], parent: null }];
  while (stack.length) {
    const { source, parent } = stack[stack.length - 1];
    const target = parent ? parent.children : headers;
    const index = target.length;
    if (index === source.length) {
      stack.pop();
      continue;
    }
    const original = source[index];
    const entry = {
      id: parent ? `${parent.id}.${index}` : `pdf-view:outline:${index}`,
      text: String(original.title || ""),
      dest: original.dest,
      level: parent ? parent.level + 1 : 1,
      children: [],
      classList: [],
      filePath,
      currentCount: 0,
      stackCount: 0,
      visibility: 0,
      badge: null,
      outlineIndex: entries.length,
    };
    // Keep internal ancestry non-enumerable so the public tree stays acyclic.
    Object.defineProperty(entry, "parent", { value: parent });
    Object.defineProperty(entry, "outlinePath", {
      value: parent ? [...parent.outlinePath, index] : [index],
    });
    const resolved = positions?.[entry.outlineIndex];
    if (resolved) resolveEntry(entry, resolved.destination, resolved.page);
    target.push(entry);
    entries.push(entry);
    if (original.items?.length) stack.push({ source: original.items, parent: entry });
  }
  return { headers, entries };
}

function resolveDestination(document, destination, cache) {
  if (typeof destination !== "string") return destination;
  if (!cache.has(destination)) cache.set(destination, document.getDestination(destination));
  return cache.get(destination);
}

function resolvePage(document, reference, cache) {
  if (Number.isInteger(reference)) return reference;
  if (!reference || !Number.isInteger(reference.num) || !Number.isInteger(reference.gen))
    return null;
  const key = `${reference.num}:${reference.gen}`;
  if (!cache.has(key)) cache.set(key, document.getPageIndex(reference));
  return cache.get(key);
}

// PDF.js replaces a page's viewport when its dimensions, rotation or scale
// change. Until then both the boundary and the current section use this index.
function sortedPositions(page, viewport) {
  if (!page.positions || page.viewport !== viewport) {
    page.viewport = viewport;
    page.positions = page.entries
      .map((entry) => ({ entry, y: destinationPosition(entry.resolvedDestination, viewport) }))
      .sort(
        (a, b) =>
          a.y - b.y || a.entry.level - b.entry.level || b.entry.outlineIndex - a.entry.outlineIndex,
      );
  }
  return page.positions;
}

function destinationPosition(destination, viewport) {
  const kind = destination?.[1]?.name;
  let top;
  let left = 0;
  if (kind === "XYZ") {
    left = destination[2] || 0;
    top = destination[3];
  } else if (kind === "FitH" || kind === "FitBH") top = destination[2];
  else if (kind === "FitR") {
    if (destination.length < 6 || !destination.slice(2, 6).every(Number.isFinite)) return -Infinity;
    // Rotation can make either opposite corner the rectangle's rendered top.
    return Math.min(
      pointPosition(destination[2], destination[3], viewport),
      pointPosition(destination[4], destination[5], viewport),
    );
  }
  return Number.isFinite(left) && Number.isFinite(top)
    ? pointPosition(left, top, viewport)
    : -Infinity;
}

function pointPosition(left, top, viewport) {
  return viewport?.convertToViewportPoint ? viewport.convertToViewportPoint(left, top)[1] : -top;
}

// A bookmark can precede the mounted range by thousands of pages. Reuse its
// document coordinates while the window moves across the same layout.
function virtualPosition(item, index, page) {
  const layout = item.pageWindow;
  if (!layout?.active) return null;
  if (page.layout !== layout || page.revision !== layout.revision) {
    page.position = layout.position(index);
    page.layout = layout;
    page.revision = layout.revision;
  }
  return page.position;
}

function outlineScrollBoundary(item, pages, pageNumbers, scrollTop) {
  const firstPage = pageNumbers[0];
  if (firstPage === undefined) return null;
  const scroller = item.viewport;
  let viewportBottom = scroller?.clientHeight;
  if (!(viewportBottom > 0)) return null;
  const page = pages.get(firstPage);
  const position = virtualPosition(item, firstPage, page);
  const view = position ?? item.pdfViewer?.getPageView?.(firstPage);
  const viewport = view?.viewport;
  if (!viewport?.convertToViewportPoint || !(viewport.height > 0)) return null;
  let bounds = position;
  if (position) {
    viewportBottom += scrollTop ?? 0;
  } else {
    if (!view.div?.isConnected) return null;
    bounds = view.div.getBoundingClientRect();
    viewportBottom += scroller.getBoundingClientRect().top + (scroller.clientTop || 0);
  }
  const { top, height } = bounds;
  if (!(height > 0)) return null;
  if (top > viewportBottom) return "start";
  if (top + height <= viewportBottom) return null;
  const first = sortedPositions(page, viewport)[0];
  const firstPosition = Math.max(0, Math.min(viewport.height, first.y));
  const headerTop = top + (firstPosition * height) / viewport.height;
  return headerTop > viewportBottom ? "start" : null;
}

function lastMatching(entries, matches) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (matches(entries[middle])) low = middle + 1;
    else high = middle;
  }
  return entries[low - 1];
}

module.exports = { NavigationAdapter, destinationPosition };
