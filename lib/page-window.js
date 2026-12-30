const PageGeometry = require("./page-geometry");

const CSS_UNITS = 96 / 72;
const EXTRA_PAGES = 3;

// Keep PDF.js page identities, its rendering queue and its canvas buffer.
// Only the paper elements are virtual. Their document coordinates exist
// before the first layout and survive eviction, even for mixed page sizes.
class PageWindow {
  static isLarge(count) {
    return count >= 256;
  }

  constructor(view, { ScrollMode, SpreadMode, PDFPageView, setLayerDimensions }) {
    this.view = view;
    const viewer = (this.viewer = view.pdfViewer);
    this.column = viewer.viewer;
    this.setLayerDimensions = setLayerDimensions;
    this.mounted = new Set();
    this.rounding = new WeakMap();
    this.revision = 0;
    if (!PDFPageView.prototype.createLuminePageElement) return;
    this.enabled = () =>
      PageWindow.isLarge(viewer.pdfDocument?.numPages) &&
      viewer.scrollMode === ScrollMode.VERTICAL &&
      viewer.spreadMode === SpreadMode.NONE;
    viewer.renderingQueue.pageWindow = this;
    viewer.eventBus.on("pagesinit", () => this.attach());
    const changeMode = () => {
      // PDF.js rebuilds the column synchronously after sending the event.
      if (this.enabled()) queueMicrotask(() => this.attach());
      else this.release(true);
    };
    viewer.eventBus.on("scrollmodechanged", changeMode);
    viewer.eventBus.on("spreadmodechanged", changeMode);
  }

  get active() {
    return !!this.geometry;
  }

  deferElement(page, container) {
    if (container !== this.column) return false;
    if (page.id === 1) this.starting = this.enabled();
    // The cover supplies PDF.js's initial estimate for every other sheet.
    return this.starting && page.id !== 1;
  }

  attach() {
    this.starting = false;
    const { viewer, column } = this;
    if (this.active || !this.enabled() || !viewer.pagesCount) return;
    const first = viewer.getPageView(0);
    const geometry = (this.geometry = new PageGeometry(viewer.pagesCount));
    const owner = this;
    const proto = Object.getPrototypeOf(first);
    // Specialize only this document's pages. The original methods still
    // handle all live layers, cancellation and renderer state transitions.
    this.methods = {
      setPdfPage(pdfPage) {
        if (owner.geometry !== geometry) return;
        const previous = this.viewport;
        owner.ensureElement(this);
        proto.setPdfPage.call(this, pdfPage);
        owner.learn(this, previous);
        if (!owner.mounted.has(this)) this.div = null;
      },
      update(options) {
        const resizing = options?.scale || options?.rotation != null;
        if (this.div) proto.update.call(this, options);
        else if (resizing) {
          this.scale = options.scale || this.scale;
          this.rotation = options.rotation ?? this.rotation;
          this.outputScale = null;
          this.viewport = this.pdfPage
            ? this.viewport.clone({
                scale: this.scale * CSS_UNITS,
                rotation: (this.rotation + this.pdfPageRotate) % 360,
              })
            : first.viewport;
        }
        if (resizing && this.id === geometry.count && geometry === owner.geometry) owner.resize();
      },
      reset(options) {
        if (this.div) return proto.reset.call(this, options);
      },
      setPageLabel(label) {
        if (this.div) return proto.setPageLabel.call(this, label);
        this.pageLabel = typeof label === "string" ? label : null;
      },
    };
    column.classList.add("pdf-view-window");
    const cached = viewer.getCachedPageViews();
    for (let i = 0; i < geometry.count; i++) {
      const page = viewer.getPageView(i);
      Object.assign(page, this.methods);
      if (!page.div) continue;
      if (page === first || cached.has(page)) {
        this.mounted.add(page);
      } else {
        page.div.remove();
        page.div = null;
      }
    }
    this.resize();
    if (!column.hidden) viewer.update();
  }

  // PDF.js rounds raster dimensions down to multiples of the output
  // scale's denominator. Preserve the step when a sheet leaves the DOM.
  measure(page) {
    const { width, height } = page.viewport;
    const { x = 1, y = 1 } = this.rounding.get(page) ?? {};
    return this.geometry.set(page.id - 1, Math.floor(width / x) * x, Math.floor(height / y) * y);
  }

  resize() {
    const { viewer, geometry } = this;
    const cover = viewer.getPageView(0).viewport;
    geometry.reset(Math.floor(cover.width), Math.floor(cover.height));
    for (let i = 0; i < geometry.count; i++) {
      const page = viewer.getPageView(i);
      if (page.pdfPage) this.measure(page);
    }
    this.publish();
  }

  learn(page, previous) {
    const { geometry, view } = this;
    const oldHeight = geometry.height;
    if (!this.measure(page)) {
      if (previous?.transform.some((value, i) => value !== page.viewport.transform[i]))
        this.revision++;
      return;
    }
    // A worker request from before a jump can finish above the new view.
    // Keep the reading point fixed through both growth and shrinkage. Read
    // the old offset before writing the shorter column can clamp it.
    const delta = geometry.height - oldHeight;
    const top =
      delta && !view.loading ? (view.paneInactive ? this.lastTop : view.viewport.scrollTop) : null;
    this.publish();
    if (top == null || top < geometry.top(page.id) - geometry.gap - delta) return;
    this.lastTop = top + delta;
    if (view.paneInactive) this.pendingRevision = view.destinationRevision;
    else view.pageLayout.shiftVertical(top, this.lastTop);
  }

  resume() {
    if (this.pendingRevision === this.view.destinationRevision)
      this.view.pageLayout.shiftVertical(this.view.viewport.scrollTop, this.lastTop);
    this.pendingRevision = null;
  }

  drawing(page) {
    if (!this.active) return;
    const { style } = page.div;
    const x = parseFloat(style.getPropertyValue("--scale-round-x")) || 1;
    const y = parseFloat(style.getPropertyValue("--scale-round-y")) || 1;
    this.rounding.set(page, { x, y });
    this.learn(page);
  }

  publish() {
    this.revision++;
    const { column, geometry } = this;
    column.style.width = `${geometry.width}px`;
    column.style.height = `${geometry.height}px`;
    for (const page of this.mounted) this.place(page);
  }

  position(index) {
    if (!this.active || index < 0 || index >= this.geometry.count) return null;
    return {
      ...this.geometry.size(index),
      top: this.geometry.top(index),
      viewport: this.viewer.getPageView(index).viewport,
    };
  }

  place(page) {
    const { top, width, height } = this.position(page.id - 1);
    const { style } = page.div;
    style.top = `${top}px`;
    style.width = `${width}px`;
    style.height = `${height}px`;
  }

  ensureElement(page) {
    if (page.div) return;
    page.createLuminePageElement();
    // A layer toggle refreshes every page in PDF.js. Let cold sheets
    // consume the latest configuration once, when they acquire a div.
    const config = this.viewer.optionalContentConfigPromise;
    if (config && page._optionalContentConfigPromise !== config)
      page.update({ optionalContentConfigPromise: config });
    if (page.pageLabel != null) page.setPageLabel(page.pageLabel);
    const step = this.rounding.get(page);
    if (step) {
      page.div.style.setProperty("--scale-round-x", `${step.x}px`);
      page.div.style.setProperty("--scale-round-y", `${step.y}px`);
    }
  }

  mount(page) {
    if (!this.active || !page || this.mounted.has(page)) return;
    this.ensureElement(page);
    this.place(page);
    // Inserting around an existing selection preserves its DOM ranges.
    let before = this.column.firstElementChild;
    while (before && Number(before.dataset.pageNumber) < page.id)
      before = before.nextElementSibling;
    this.column.insertBefore(page.div, before);
    this.mounted.add(page);
  }

  *rows(top, bottom, margin = 0) {
    const start = Math.max(0, this.geometry.first(top) - margin);
    for (let i = start; i < this.geometry.count; i++) {
      if (this.geometry.top(i) >= bottom && margin-- === 0) break;
      const page = this.viewer.getPageView(i);
      this.mount(page);
      yield page.div;
    }
  }

  visibleViews() {
    if (this.starting) return [];
    if (!this.active) return null;
    const { viewer, geometry } = this;
    const { scrollTop, clientHeight } = viewer.container;
    this.lastTop = scrollTop;
    const start = Math.max(0, geometry.first(scrollTop) - EXTRA_PAGES);
    const end = Math.min(
      geometry.count,
      geometry.first(scrollTop + clientHeight) + EXTRA_PAGES + 1,
    );
    const pages = [];
    for (let i = start; i < end; i++) {
      const page = viewer.getPageView(i);
      this.mount(page);
      pages.push(page);
    }
    for (const page of this.mounted) {
      // Never detach a live canvas, selection or annotation. The PDF.js
      // page buffer retires its own layers before we release their div.
      if ((page.id > start && page.id <= end) || page.canvas || page.div.firstChild) continue;
      page.div.remove();
      page.div = null;
      this.mounted.delete(page);
    }
    return pages;
  }

  release(unwrap = false) {
    this.starting = false;
    this.pendingRevision = this.lastTop = null;
    if (!this.active) return;
    const { viewer, column } = this;
    this.geometry = null;
    column.classList.remove("pdf-view-window");
    column.style.removeProperty("width");
    column.style.removeProperty("height");
    this.mounted.clear();
    const methods = Object.entries(this.methods);
    this.methods = null;
    if (!unwrap) return;
    const fragment = column.ownerDocument.createDocumentFragment();
    for (let i = 0; i < viewer.pagesCount; i++) {
      const page = viewer.getPageView(i);
      this.ensureElement(page);
      for (const [key, fn] of methods) if (page[key] === fn) delete page[key];
      page.div.style.removeProperty("top");
      this.setLayerDimensions(page.div, page.viewport, true, false);
      fragment.append(page.div);
    }
    column.append(fragment);
  }
}

module.exports = PageWindow;
