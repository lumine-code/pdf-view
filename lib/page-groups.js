// PDF.js needs a real div with document-relative offsets for every page. For
// long vertical documents give idle pages shared grid tracks instead of
// resolving the inherited scale and two CSS round() expressions on each one.
const GROUP_SIZE = 64;
const MIN_PAGES = 4 * GROUP_SIZE;
const CSS_UNITS = 96 / 72;

function samePaper(page, reference) {
  const { rawDims, userUnit } = page.viewport;
  const other = reference.viewport;
  return (
    rawDims.pageWidth === other.rawDims.pageWidth &&
    rawDims.pageHeight === other.rawDims.pageHeight &&
    userUnit === other.userUnit &&
    (page.pdfPageRotate - reference.pdfPageRotate) % 180 === 0
  );
}

class PageGroup {
  constructor(pages, reference, scale, rotation, setLayerDimensions) {
    this.pages = pages;
    this.reference = reference;
    this.setLayerDimensions = setLayerDimensions;
    this.individual = new Set();
    this.rounding = new Map();
    this.element = pages[0].div.ownerDocument.createElement("div");
    this.element.className = "pdf-view-page-group";
    this.element.append(...pages.map((page) => page.div));

    // Keep PDF.js's refresh lifecycle, including its rendering queue and
    // timeout cleanup. Only specialize the page instances owned by this view.
    const group = this;
    const { update, setPdfPage, draw, destroy } = Object.getPrototypeOf(pages[0]);
    this.methods = {
      update(options) {
        const resizing = options?.scale || options?.rotation != null;
        if (this === pages[0] && resizing) {
          if (options.rotation != null) group.rotated = true;
          group.resize(options.scale || this.scale, options.rotation ?? this.rotation);
        }
        if (
          resizing &&
          (!this.pdfPage || options.rotation == null) &&
          !options.optionalContentConfigPromise &&
          !group.individual.has(this)
        ) {
          // All unknown sheets start with the cover's coordinates. The grid
          // owns their dimensions until setPdfPage installs a real viewport.
          // Even evicted sheets can have distinct crop boxes, so clone those.
          this.scale = options.scale || this.scale;
          this.rotation = options.rotation ?? this.rotation;
          if (this.pdfPage) this.viewport = this.viewport.clone({ scale: group.factor });
          else
            this.viewport = group.placeholder ??= this.viewport.clone({
              scale: group.factor,
              rotation: (this.rotation + this.pdfPageRotate) % 360,
            });
          this.outputScale = null;
          return;
        }
        return update.call(this, options);
      },
      setPdfPage(pdfPage) {
        setPdfPage.call(this, pdfPage);
        group.learn(this);
      },
      draw() {
        group.activate(this);
        return draw.call(this);
      },
      destroy() {
        destroy.call(this);
        group.sync(this);
      },
    };
    for (const page of pages) {
      Object.assign(page, this.methods);
    }
    this.resize(scale, rotation);
    for (const page of pages) if (page.pdfPage) this.learn(page);
  }

  learn(page) {
    // Unknown pages start at the cover's size. If most of this block turns
    // out to be a different format, share that format instead. No extra
    // pages are fetched and a block can only acquire one strict majority.
    if (
      !samePaper(page, this.reference) &&
      this.pages.filter((other) => other.pdfPage && samePaper(other, page)).length >
        this.pages.length / 2
    ) {
      this.reference = page;
      for (const other of this.pages) this.sync(other, false);
      this.resize(page.scale, page.rotation);
    } else this.sync(page);
  }

  resize(scale, rotation) {
    this.placeholder = null;
    this.factor = scale * CSS_UNITS;
    const { rawDims, userUnit } = this.reference.viewport;
    const { pageWidth, pageHeight } = rawDims;
    const flipped = (rotation + this.reference.pdfPageRotate) % 180 !== 0;
    const length = (points) => `${this.factor} * ${userUnit} * ${points}px`;
    const width = `round(down, ${length(flipped ? pageHeight : pageWidth)}, 1px)`;
    this.height = length(flipped ? pageWidth : pageHeight);
    this.element.style.gridTemplateColumns = `1fr ${width} 1fr`;
    for (const page of this.individual) page.div.style.setProperty("--scale-factor", this.factor);
    this.updateRows();
  }

  updateRows() {
    // Consecutive placeholders share one track definition. PDF.js picks a
    // different rounding step for fractional display scales and large canvases.
    // Preserve it across eviction, even when the canvas itself is gone.
    const rows = [];
    let step;
    let count = 0;
    const flush = () => {
      if (!count) return;
      const pitch = step
        ? `calc(round(down, ${this.height}, ${step}) + var(--pdf-view-page-gap))`
        : "auto";
      rows.push(`repeat(${count}, ${pitch})`);
    };
    for (const page of this.pages) {
      const next = this.individual.has(page) ? null : (this.rounding.get(page) ?? "1px");
      if (next !== step) {
        flush();
        step = next;
        count = 0;
      }
      count++;
    }
    flush();
    this.element.style.gridTemplateRows = rows.join(" ");
  }

  restoreDimensions(page) {
    // Rotation changed the grid tracks only. Restore inline dimensions if
    // mode switching or a different local paper size removes that override.
    if (!page.pdfPage && this.rotated)
      this.setLayerDimensions(page.div, page.viewport, true, false);
  }

  activate(page, update = true) {
    if (this.individual.has(page)) return;
    this.restoreDimensions(page);
    this.individual.add(page);
    page.div.classList.add("pdf-view-individual-page");
    page.div.style.setProperty("--scale-factor", this.factor);
    if (update) this.updateRows();
  }

  sync(page, update = true) {
    const { div } = page;
    if (div.firstChild || page.canvas || !samePaper(page, this.reference))
      return this.activate(page, update);
    const step = div.style.getPropertyValue("--scale-round-y") || "1px";
    const changed = step !== (this.rounding.get(page) ?? "1px");
    if (changed) this.rounding.set(page, step);
    const inactive = this.individual.delete(page);
    if (inactive) {
      div.classList.remove("pdf-view-individual-page");
      div.style.removeProperty("--scale-factor");
    }
    if (update && (inactive || changed)) this.updateRows();
  }

  release(unwrap) {
    const methods = Object.entries(this.methods);
    for (const page of this.pages) {
      for (const [key, fn] of methods) if (page[key] === fn) delete page[key];
      if (unwrap && !this.individual.has(page)) this.restoreDimensions(page);
    }
    if (!unwrap) return;
    for (const page of this.individual) {
      page.div.classList.remove("pdf-view-individual-page");
      page.div.style.removeProperty("--scale-factor");
    }
    this.element.replaceWith(...this.pages.map((page) => page.div));
  }
}

class PageGroups {
  static isLarge(count) {
    return count >= MIN_PAGES;
  }

  constructor(viewer, { ScrollMode, SpreadMode, setLayerDimensions }) {
    this.blocks = [];
    const enabled = () =>
      PageGroups.isLarge(viewer.pagesCount) &&
      viewer.scrollMode === ScrollMode.VERTICAL &&
      viewer.spreadMode === SpreadMode.NONE;
    const attach = () => {
      if (!enabled() || this.active) return;
      const { pagesCount, currentScale, pagesRotation, viewer: column } = viewer;
      const first = viewer.getPageView(0);
      if (!first?.pdfPage || first.div.parentElement !== column) return;
      const fragment = column.ownerDocument.createDocumentFragment();
      for (let i = 0; i < pagesCount; i += GROUP_SIZE) {
        const pages = [];
        for (let j = i; j < Math.min(pagesCount, i + GROUP_SIZE); j++)
          pages.push(viewer.getPageView(j));
        const group = new PageGroup(pages, first, currentScale, pagesRotation, setLayerDimensions);
        this.blocks.push(group);
        fragment.append(group.element);
      }
      column.append(fragment);
    };
    const detach = (unwrap) => {
      for (const block of this.blocks) block.release(unwrap);
      this.blocks.length = 0;
    };
    const modeChanged = () => {
      // The mode event precedes PDF.js's own synchronous DOM rebuild.
      if (enabled()) queueMicrotask(attach);
      else detach(true);
    };
    viewer.eventBus.on("pagesinit", attach);
    viewer.eventBus.on("pagesdestroy", () => detach(false));
    viewer.eventBus.on("scrollmodechanged", modeChanged);
    viewer.eventBus.on("spreadmodechanged", modeChanged);
  }

  get active() {
    return this.blocks.length > 0;
  }
}

module.exports = PageGroups;
