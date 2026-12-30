const { AnimationFrame } = require("lumine");
const { getRuntime, guardCanvasTask, resumeCanvasTask } = require("./pdfjs");
const HiddenPageCache = require("./hidden-page-cache");
const hiddenPages = new HiddenPageCache();

// Keep the canvas queue moving during a fling. PDF.js awaits this render for
// the structure tree, link detection and text highlights, but not for its
// next canvas, so the real text builder can safely wait here.
// Match PDF.js's final scroll update. Normal wheel input below the speed
// threshold should leave selection and link discovery at their normal priority.
const SETTLE_MS = 100;
const MAX_VISIBLE_WAIT_MS = 300;
const VIEWPORTS_PER_SECOND = 8;

class PageRenderScheduler {
  constructor(view) {
    this.view = view;
    this.cache = hiddenPages;
    this.cacheFrame = new AnimationFrame();
    this.pending = new Map();
    this.parked = new WeakMap();
    this.frame = new AnimationFrame();
    this.resumeNext = this.resumeNext.bind(this);
  }

  prioritize(next, visible) {
    // Only reconsider a redraw. Leave first paints, paused tasks and
    // in-flight replacements under PDF.js's normal queue discipline.
    if (!next?.canvas?.isConnected) return next;
    const { RenderingStates, ScrollMode, SpreadMode } = getRuntime();
    if (next.renderingState !== RenderingStates.INITIAL) return next;
    if (visible.ids.has(next.id)) {
      // Zooming out exposes new sheets next to scaled images. Fill holes
      // in visibility order before spending another frame sharpening one.
      for (const { view } of visible.views) {
        if (view.renderingState !== RenderingStates.FINISHED && !view.canvas?.isConnected)
          return view;
      }
      return next;
    }

    // A tall sheet can put the prefetched neighbor several screens away.
    // Reuse its scaled image until it comes within one screen. Recheck
    // on every scroll using PDF.js's clip, without another layout read.
    const { pdfViewer } = this.view;
    if (pdfViewer.scrollMode !== ScrollMode.VERTICAL || pdfViewer.spreadMode !== SpreadMode.NONE)
      return next;
    const { first, last } = visible;
    const below = next.id > last.id;
    const edge = below ? last : first;
    const clip = edge.visibleArea;
    if (!clip) return next;
    const distance = below ? edge.view.height - clip.maxY : clip.minY;
    const top = first.y + (first.visibleArea?.minY ?? 0);
    const bottom = last.y + (last.visibleArea?.maxY ?? last.view.height);
    return distance > bottom - top ? null : next;
  }

  didScroll(now = performance.now()) {
    const { viewport, loading, destroyed } = this.view;
    if (destroyed || loading || this.suspended) return;
    const top = viewport.scrollTop;
    const elapsed = this.lastTime == null ? Infinity : now - this.lastTime;
    const delta = top - this.lastTop;
    this.lastTime = now;
    this.lastTop = top;
    // A single jump to a page or search result is not sustained movement.
    if (
      elapsed >= SETTLE_MS ||
      Math.abs(delta) * 1000 <= viewport.clientHeight * VIEWPORTS_PER_SECOND * elapsed
    )
      return;
    this.direction = Math.sign(delta);
    this.frame.cancel();
    // Keep text accessible on a sheet that stays visible during a long
    // gesture, without starting extraction on pages just passing through.
    for (const [layer, { page, since }] of this.pending) {
      if (now - since < MAX_VISIBLE_WAIT_MS) continue;
      const y = page.div.offsetTop;
      if (y < top + viewport.clientHeight && y + page.div.offsetHeight > top) this.resume(layer);
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reset(), SETTLE_MS);
  }

  preloadNeighbor(page) {
    // Warm PDF.js's own page cache one step ahead without mounting a page,
    // allocating a canvas or changing placeholder geometry. A failed request
    // is reported by the normal render path if the page is actually visited.
    const { pdfViewer, pdfDocument } = this.view;
    if (this.preload || pdfViewer.getPageView(page.id - 1) !== page) return;
    const next = pdfViewer.getPageView(page.id - 1 + this.direction);
    if (!next || next.pdfPage) return;
    const request = pdfDocument.getPage(next.id);
    this.preload = request;
    const done = () => {
      if (this.preload === request) this.preload = null;
    };
    request.then(done, done);
  }

  resumeCanvas(task) {
    const next = this.parked.get(task);
    if (!next || this.suspended) return;
    this.parked.delete(task);
    resumeCanvasTask(task, next);
  }

  prepare(page) {
    if (!page) return;
    const task = page.renderTask;
    let parkedViewport;
    if (task?.onContinue) {
      guardCanvasTask(task, (next) => {
        if (page.renderTask !== task || this.view.destroyed) return true;
        if (!this.suspended) return false;
        // Resume only when the queue selects this exact task again.
        parkedViewport = page.viewport;
        this.parked.set(task, next);
        return true;
      });
    }
    if (this.timer != null) this.preloadNeighbor(page);
    const layer = page.textLayer;
    // At pagerender PDF.js has created this page's builder. Only intercept its
    // first render, leaving already mounted layers and all prototypes alone.
    if (
      !layer ||
      layer.div.parentNode ||
      Object.hasOwn(layer, "render") ||
      Object.hasOwn(layer, "cancel")
    )
      return;
    layer.render = async (options) => {
      delete layer.render;
      // Give a resumed canvas one frame before building selectable text.
      // A search or selection still needs its text immediately.
      let defer =
        (this.timer != null || parkedViewport === options.viewport) &&
        !this.view.searchAdapter?.highlightMatches;
      // A tab switch can also land between resume() and this continuation.
      // Recheck visibility without postponing a layer released by the wait limit.
      while (this.suspended || (defer && !this.hasSelection())) {
        defer = false;
        const { promise, resolve } = Promise.withResolvers();
        this.pending.set(layer, { page, resolve, since: performance.now() });
        if (!this.suspended && this.timer == null)
          this.frame.schedule(this.view.viewport.ownerDocument.defaultView, this.resumeNext);
        // Eviction cancels the waiter immediately. The queue stays bounded
        // by the live PDF.js page buffer even on a very long scroll.
        layer.cancel = () => {
          this.resume(layer, false);
          layer.cancel();
        };
        if (
          !(await promise) ||
          this.view.destroyed ||
          page.textLayer !== layer ||
          page.viewport !== options.viewport
        ) {
          const { AbortException } = getRuntime();
          throw new AbortException("PDF text layer retired");
        }
      }
      return layer.render(options);
    };
  }

  hasSelection() {
    const { pagesElement } = this.view;
    const selection = pagesElement.ownerDocument.getSelection();
    return selection && !selection.isCollapsed && pagesElement.contains(selection.anchorNode);
  }

  resume(layer, render = true) {
    const entry = this.pending.get(layer);
    if (!entry) return;
    this.pending.delete(layer);
    delete layer.cancel;
    entry.resolve(render);
  }

  resumeNext() {
    if (!this.pending.size || this.suspended) return;
    // Releasing the entire page buffer at once stalls the first frames after
    // a fling. Start the closest sheet now, then admit one more per frame.
    const current = this.view.pdfViewer.currentPageNumber;
    let nearest;
    let distance = Infinity;
    for (const [layer, { page }] of this.pending) {
      const delta = Math.abs(page.id - current);
      if (delta < distance) {
        nearest = layer;
        distance = delta;
      }
    }
    this.resume(nearest);
    if (this.pending.size)
      this.frame.schedule(this.view.viewport.ownerDocument.defaultView, this.resumeNext);
  }

  get suspended() {
    return this.hidden || this.view.paneInactive;
  }

  invalidateVisiblePages() {
    this.visible = null;
    this.cacheFrame.cancel();
    if (this.hidden) this.cache.release(this.view);
  }

  setHidden(hidden) {
    if (hidden && !this.hidden && this.visible?.size && this.view.paneInactive) {
      // The final native scroll can arrive after hiding this pane. Wait
      // for that event before treating the last visible range as current.
      this.cacheFrame.schedule(this.view.viewport.ownerDocument.defaultView, () => {
        if (this.hidden && !this.view.destroyed) this.cache.retain(this.view, this.visible);
      });
    } else if (!hidden && this.hidden) {
      this.cacheFrame.cancel();
      this.cache.release(this.view);
    }
    this.hidden = hidden;
    if (hidden) this.reset();
    else if (!this.frame.pending && this.timer == null) this.resumeNext();
  }

  releaseDocument() {
    this.cacheFrame.cancel();
    this.cache.release(this.view);
    this.visible = null;
    this.preload = null;
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = this.lastTime = null;
    this.frame.cancel();
    if (this.view.destroyed) {
      this.releaseDocument();
      for (const layer of this.pending.keys()) this.resume(layer, false);
    } else this.resumeNext();
  }
}

module.exports = PageRenderScheduler;
