const { destinationPosition } = require("./navigation");
const MAX_SEARCH_MARKERS = 400;
const MAX_DEPTH_CONFIG = `${require("../package.json").name}.scrollmap.maxDepth`;

class PdfScrollmap {
  constructor(viewer, SimplemapClass, navigationAdapter) {
    this.viewer = viewer;
    this.destroyed = false;
    this.subscriptions = [];
    this.runtimeSubscriptions = [];
    this.headers = null;
    this.entries = [];
    this.headingItems = [];
    this.geometryDirty = true;
    this.maxDepth = 1;
    this.simplemap = new SimplemapClass();
    this.simplemap.element.classList.add("pdf-view-scrollmap");
    this.simplemap.element.setAttribute("aria-hidden", "true");
    if (this.simplemap.setScrollElement) this.simplemap.setScrollElement(viewer.viewport);
    else viewer.element.appendChild(this.simplemap.element);
    this.subscriptions.push(lumine.scrollbars.observe(viewer.viewport, () => this.schedule()));
    this.subscriptions.push(
      lumine.config.observe(MAX_DEPTH_CONFIG, (value) => {
        const next = Number.isInteger(value) && value >= 0 ? value : 1;
        if (next === this.maxDepth) return;
        this.maxDepth = next;
        this.geometryDirty = true;
        this.schedule();
      }),
    );
    this.subscriptions.push(
      navigationAdapter.observeHeaders(
        viewer,
        (headers, options) => {
          if (this.destroyed) return;
          if (headers !== this.headers) {
            this.headers = headers;
            this.entries = flatten(headers);
            this.geometryDirty = true;
          } else if (!options?.instant && !options?.stateChanges) this.geometryDirty = true;
          this.headersDocument = viewer.pdfDocument;
          this.schedule();
        },
        { trackPosition: false },
      ),
    );
    this.subscriptions.push(
      viewer.onDidLoad?.(() => {
        this.geometryDirty = true;
        this.bindRuntime();
        this.bindSearch();
        this.schedule();
      }),
    );
    this.subscriptions.push(viewer.onDidChangeView?.(() => this.schedule()));
    this.subscriptions.push(viewer.onDidDestroy?.(() => this.destroy()));
    this.bindRuntime();
    this.bindSearch();
    this.schedule();
  }

  bindRuntime() {
    const bus = this.viewer.eventBus;
    if (this.bus === bus) return;
    for (const subscription of this.runtimeSubscriptions) subscription.dispose();
    this.runtimeSubscriptions = [];
    this.bus = bus;
    if (!bus) return;
    const refresh = ({ pageNumber, source } = {}) => {
      if (this.viewer.pageWindow?.active) return this.schedule();
      // Rasterizing a sheet doesn't move bookmarks. A lazy page can replace
      // its placeholder with a different PDF coordinate system at the same
      // height, though. Compare only that sheet, without a DOM measurement.
      const previous = this.pageGeometry?.get(pageNumber - 1)?.viewport;
      const current = source?.viewport;
      if (
        previous &&
        current &&
        previous !== current &&
        (previous.height !== current.height ||
          !sameSignature(previous.transform, current.transform))
      )
        this.geometryDirty = true;
      this.schedule();
    };
    for (const name of ["pagerendered", "pagesloaded", "scalechanging", "rotationchanging"]) {
      bus.on(name, refresh);
      this.runtimeSubscriptions.push({ dispose: () => bus.off(name, refresh) });
    }
  }

  bindSearch() {
    // Merely observe the package's existing search controller. The overview
    // never starts a search, asks for page text, or expands its text cache.
    const adapter = this.viewer.searchAdapter;
    if (this.searchAdapter === adapter) return;
    this.searchSubscription?.dispose();
    this.searchSubscription = null;
    this.searchAdapter = adapter;
    if (!adapter) return;
    this.searchSubscription = adapter.onDidUpdate(() => {
      if (
        adapter.highlightMatches &&
        this.search &&
        this.search.pages === adapter.matchedPages &&
        this.search.cursor === adapter.matchedPages.length
      )
        return;
      this.schedule();
    });
  }

  get deferLayout() {
    return (
      this.viewer.previewScale != null ||
      this.viewer.zoomAnimation?.active ||
      this.viewer.element.hasAttribute("data-pane-layout-inactive")
    );
  }

  schedule() {
    if (this.destroyed || this.viewer.destroyed || this.frame || this.deferLayout) return;
    this.frame = lumine.views.readDocument(() => {
      this.frame = null;
      if (!this.destroyed && !this.viewer.destroyed) this.render();
    });
  }

  render() {
    if (this.destroyed || this.viewer.destroyed || this.deferLayout) return;
    const { viewport, pdfViewer, pdfDocument, pageWindow } = this.viewer;
    const geometry = lumine.scrollbars.getGeometry(viewport);
    const height = geometry.verticalTrackSize ?? geometry.viewportHeight;
    // Measure against the same layout as the page rectangles after a fit changes scale.
    const { clientWidth: width, scrollHeight: total } = viewport;
    if (
      !this.viewer.element.isConnected ||
      !pdfDocument ||
      height <= 0 ||
      width <= 0 ||
      total <= 0
    ) {
      this.simplemap.element.style.visibility = "hidden";
      this.simplemap.setItems([]);
      this.geometryDirty = true;
      return;
    }
    this.simplemap.element.style.visibility = "";
    // At a fixed scale a horizontal resize only recenters the page column.
    // Single-page mode swaps the attached sheet even at identical dimensions.
    // Virtual rows can be replaced without moving any bookmark.
    const signature = [
      pdfDocument,
      total,
      height,
      pdfViewer.currentScale,
      pdfViewer.pagesRotation,
      pdfViewer.scrollMode,
      pageWindow?.active ? pageWindow : null,
      pageWindow?.active ? pageWindow.revision : this.viewer.pagesElement?.firstElementChild,
    ];
    if (!sameSignature(signature, this.signature)) this.geometryDirty = true;
    const rebuilt = this.geometryDirty;
    this.pageOrigin = null;
    if (rebuilt) {
      this.signature = signature;
      this.pageGeometry = new Map();
      this.search = null;
      this.headingItems = [];
      if (this.headersDocument === pdfDocument) {
        for (const header of this.entries) {
          if (this.maxDepth > 0 && (header.level || 1) > this.maxDepth) continue;
          const page = this.pagePosition(header.pageIndex);
          if (!page) continue;
          const offset = destinationOffset(header.resolvedDestination, page);
          this.headingItems.push({
            prc: percent(page.top + offset, total),
            cls: `marker-pdf-h${Math.max(1, Math.min(header.level || 1, 6))}`,
          });
        }
      }
      this.geometryDirty = false;
    }
    const changed = this.updateSearch(total, height);
    if (rebuilt || changed) {
      const markers = this.search?.buckets.flatMap(({ marker }) => marker) || [];
      this.simplemap.setItems([...this.headingItems, ...markers]);
    }
  }

  pagePosition(index) {
    if (!Number.isInteger(index) || index < 0) return null;
    if (this.pageGeometry.has(index)) return this.pageGeometry.get(index);
    const layout = this.viewer.pageWindow;
    if (layout?.active) {
      const position = layout.position(index);
      if (!position || !(position.height > 0)) return null;
      this.pageGeometry.set(index, position);
      return position;
    }
    const pageView = this.viewer.pdfViewer.getPageView(index);
    if (!pageView?.div?.isConnected) return null;
    const rect = pageView.div.getBoundingClientRect();
    if (rect.height <= 0) return null;
    // A dock can move the viewport between batches without resizing it.
    const { viewport } = this.viewer;
    this.pageOrigin ??=
      viewport.getBoundingClientRect().top + viewport.clientTop - viewport.scrollTop;
    const value = {
      top: rect.top - this.pageOrigin,
      height: rect.height,
      viewport: pageView.viewport,
    };
    this.pageGeometry.set(index, value);
    return value;
  }

  updateSearch(total, height) {
    const adapter = this.searchAdapter;
    const pages =
      adapter?.highlightMatches && adapter.document === this.viewer.pdfDocument
        ? adapter.matchedPages
        : null;
    let changed = false;
    if (pages !== (this.search?.pages ?? null)) {
      changed = this.search?.buckets.length > 0;
      this.search = pages ? { pages, cursor: 0, buckets: [] } : null;
    }
    if (!pages || this.search.cursor === pages.length) return changed;
    // Each search appends matching pages once. Result navigation can discover
    // a later page before the scan, so retain the first page in document order.
    const budget = Math.max(1, Math.min(MAX_SEARCH_MARKERS, Math.floor(height)));
    const { buckets } = this.search;
    while (this.search.cursor < pages.length) {
      const index = pages[this.search.cursor++];
      const bucket = Math.floor((index * budget) / adapter.document.numPages);
      if (buckets[bucket]?.index <= index) continue;
      const page = this.pagePosition(index);
      if (!page) continue;
      buckets[bucket] = {
        index,
        marker: { prc: percent(page.top, total), cls: "marker-pdf-search" },
      };
      changed = true;
    }
    return changed;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.frame?.dispose();
    this.frame = null;
    this.searchSubscription?.dispose();
    this.searchSubscription = null;
    for (const subscription of [...this.subscriptions, ...this.runtimeSubscriptions])
      subscription?.dispose();
    this.subscriptions = this.runtimeSubscriptions = [];
    this.simplemap.destroy();
    this.entries = [];
    this.headers = null;
    this.headingItems = [];
    this.search = null;
    this.pageGeometry?.clear();
    this.searchAdapter = null;
    this.bus = null;
  }
}

function flatten(headers) {
  const pending = [...(headers || [])].reverse();
  const result = [];
  while (pending.length) {
    const header = pending.pop();
    result.push(header);
    for (let index = (header.children?.length || 0) - 1; index >= 0; index--)
      pending.push(header.children[index]);
  }
  return result;
}

function destinationOffset(destination, page) {
  if (!page.viewport?.convertToViewportPoint) return 0;
  const y = destinationPosition(destination, page.viewport);
  const ratio = page.viewport.height > 0 ? page.height / page.viewport.height : 1;
  return Math.max(0, Math.min(page.height, y * ratio));
}

function percent(value, total) {
  return Math.max(0, Math.min(100, (value / total) * 100));
}

function sameSignature(left, right) {
  return (
    left &&
    right &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

module.exports = PdfScrollmap;
