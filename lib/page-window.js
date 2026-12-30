const PageGeometry = require("./page-geometry");

const CSS_UNITS = 96 / 72;
// Keep one more sheet than the frames need on either side. An ordinary
// scroll then consumes the reserve without writing DOM in PDF.js's read pass.
const EXTRA_PAGES = 1;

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
    viewer.container.classList.add("pdf-view-window");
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
    this.deferred = null;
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
    const bottom = geometry.top(page.id) - geometry.gap - delta;
    if (view.paneInactive || this.deferred) {
      // The final scroll may not have reached PDF.js when the tab was
      // covered. Leave the old extent in place until we can read that
      // offset, especially when the new column will be shorter.
      this.deferred ??= [];
      if (delta && !view.loading)
        this.deferred.push({ bottom, delta, revision: view.destinationRevision });
      return;
    }
    const top = delta && !view.loading ? view.viewport.scrollTop : null;
    this.publish();
    if (top != null && top >= bottom) view.pageLayout.shiftVertical(top, top + delta);
    // Both the paper and the native offset moved by delta, but the
    // transformed column magnifies only the former. Reproject this frame.
    const { zoomAnimation, resizePreview, adaptiveZoom } = view;
    if (zoomAnimation?.previewScale != null)
      zoomAnimation.apply(zoomAnimation.previewScale, false, zoomAnimation.progress);
    else if (resizePreview.active) resizePreview.update();
    else if (adaptiveZoom.previewScale != null) adaptiveZoom.updateScrollPreview();
  }

  resume() {
    if (!this.deferred) return;
    const { viewport, destinationRevision, pageLayout } = this.view;
    const top = viewport.scrollTop;
    let next = top;
    for (const change of this.deferred) {
      if (change.revision === destinationRevision && next >= change.bottom) next += change.delta;
    }
    this.deferred = null;
    this.publish();
    if (next !== top) pageLayout.shiftVertical(top, next);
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
    const first = geometry.first(scrollTop);
    const last = Math.min(geometry.count - 1, geometry.first(scrollTop + clientHeight));
    const range = this.range;
    if (range && first >= range.start && last < range.end) return range.pages;
    // On a distant jump, prepare the frame margins in the same batch so
    // the frame measurement never has to insert a missing sheet.
    const margin = this.view.frames.margin;
    return this.fill(first - margin, last + 1 + margin);
  }

  // Called after the frame measurements. Keep the projected range intact
  // even when a late render asks for the unscaled viewport during zoom.
  fill(first, endExclusive) {
    const start = Math.max(0, first - EXTRA_PAGES);
    const end = Math.min(this.geometry.count, endExclusive + EXTRA_PAGES);
    if (!this.range || start !== this.range.start || end !== this.range.end) {
      const pages = [];
      for (let i = start; i < end; i++) {
        const page = this.viewer.getPageView(i);
        this.mount(page);
        pages.push(page);
      }
      this.range = { start, end, pages };
    }
    for (const page of this.mounted) {
      // Never detach a live canvas, selection or annotation. The PDF.js
      // page buffer retires its own layers before we release their div.
      if (
        (page.id > start && page.id <= end) ||
        page.canvas ||
        page.div.firstChild ||
        this.view.frames.has(page)
      )
        continue;
      page.div.remove();
      page.div = null;
      this.mounted.delete(page);
    }
    return this.range.pages;
  }

  release(unwrap = false) {
    this.starting = false;
    this.deferred = this.range = null;
    if (!this.active) return;
    const { viewer, column } = this;
    this.geometry = null;
    viewer.container.classList.remove("pdf-view-window");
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
