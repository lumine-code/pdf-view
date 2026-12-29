const { EventEmitter } = require("node:events");

const MAX_TEXT_PAGES = 4;
const MAX_TEXT_CHARACTERS = 1024 * 1024;
const MAX_PRESENTED_PAGES = 6;
const MAX_PAGE_HIGHLIGHTS = 200;
const SCAN_SLICE_MS = 6;
const SCAN_SLICE_PAGES = 32;
const pause = () =>
  globalThis.scheduler?.yield?.() ?? new Promise((resolve) => setTimeout(resolve, 0));

// This also implements the small controller interface used by PDF.js's
// TextHighlighter. PDFFindController retains all page text and every match;
// the adapter instead keeps page counts and a bounded presentation window.
class PdfSearchAdapter {
  constructor(view) {
    this.view = view;
    this.canReplace = false;
    this.events = new EventEmitter();
    this.subscriptions = [];
    this.generation = 0;
    this.revision = 0;
    this.navigationGeneration = 0;
    this.cache = new Map();
    this.extractions = new Map();
    this.waiters = new Set();
    this.presentationTasks = new Map();
    this.presentedPages = new Map();
    this.state = { highlightAll: true };
    this.selected = { pageIdx: -1, matchIdx: -1 };
    this.pageMatches = [];
    this.pageMatchesLength = [];
    this.counts = [];
    this.matchedPages = [];
    this.total = 0;
    this.pending = false;
    this.highlightMatches = false;
    const onLoad = () => {
      if (this.options?.findPattern && !this.deactivated && !this.destroyed) {
        this.search(this.options).catch((error) => this.reportError(error));
      }
    };
    if (view.onDidLoad) this.subscriptions.push(view.onDidLoad(onLoad));
    if (view.onDidDestroy) this.subscriptions.push(view.onDidDestroy(() => this.dispose()));
    this.bindEventBus();
  }

  bindEventBus() {
    if (this.bus || !this.view.eventBus) return;
    this.bus = this.view.eventBus;
    const onTextLayer = ({ pageNumber }) => this.requestPresentation(pageNumber - 1);
    this.bus.on("textlayerrendered", onTextLayer);
    this.subscriptions.push({ dispose: () => this.bus.off("textlayerrendered", onTextLayer) });
  }

  setDocument(document) {
    if (this.document === document) return;
    if (this.document) this.visible = null;
    this.document = document;
    this.revision++;
    this.cache.clear();
    this.extractions.clear();
    this.reset();
    this.bindEventBus();
  }

  reset({ notify = true, keepResults = false } = {}) {
    if (this.view.navigationPreview?.searchPage) this.view.navigationPreview.clear();
    this.generation++;
    for (const release of this.waiters) release();
    this.waiters.clear();
    this.navigationGeneration++;
    this.savedResults = keepResults ? this.takeResults() : null;
    this.complete = false;
    this.counts = [];
    this.matchedPages = [];
    this.counting = new Map();
    this.total = 0;
    this.pending = false;
    this.current = null;
    this.selected = { pageIdx: -1, matchIdx: -1 };
    this.highlightMatches = false;
    this.scrollRequest = null;
    this.pageMatches = [];
    this.pageMatchesLength = [];
    this.presentedPages = new Map();
    this.presentationTasks.clear();
    this.bus?.dispatch("updatetextlayermatches", { source: this, pageIndex: -1 });
    if (notify) {
      this.emitUpdate();
      this.events.emit("current");
    }
  }

  takeResults() {
    // A disk snapshot is immutable. Park a single completed scan by
    // reference, without keeping the active selection or a scroll request.
    // A document change, a cleared query or disposal goes through reset().
    this.trimSelection(this.selected.pageIdx);
    return {
      counts: this.counts,
      matchedPages: this.matchedPages,
      total: this.total,
      pageMatches: this.pageMatches,
      pageMatchesLength: this.pageMatchesLength,
      presentedPages: this.presentedPages,
    };
  }

  async search(options = {}) {
    const refreshing = options === this.options;
    const snapshot = {
      findPattern: String(options.findPattern || ""),
      caseSensitive: Boolean(options.caseSensitive),
      wholeWord: Boolean(options.wholeWord),
      useRegex: Boolean(options.useRegex),
    };
    const key = JSON.stringify(snapshot);
    this.deactivated = false;
    this.options = snapshot;
    if (!snapshot.findPattern || this.destroyed) return this.reset();
    // Prefer the panel's compiler so newline escapes and word boundaries have
    // exactly the same meaning as they do in editor searches.
    let expression;
    try {
      const regex =
        typeof options.getFindPatternRegex === "function"
          ? options.getFindPatternRegex()
          : refreshing && this.compiledKey === key
            ? this.expression
            : compilePattern(snapshot);
      expression = new RegExp(regex.source, regex.flags.replace(/[gy]/g, "") + "g");
    } catch (error) {
      this.reset({ notify: false });
      throw error;
    }
    if (
      this.compiledKey === key &&
      expression.source === this.expression.source &&
      expression.flags === this.expression.flags
    ) {
      if (this.pending || this.complete) return this.searchPromise;
      if (this.savedResults) {
        const generation = this.generation;
        Object.assign(this, this.savedResults);
        this.savedResults = null;
        this.highlightMatches = this.complete = true;
        // Repaint synchronously, before the tab's first frame. The overview
        // can also keep its existing locations when the layout is unchanged.
        this.bus?.dispatch("updatetextlayermatches", { source: this, pageIndex: -1 });
        if (generation !== this.generation) return;
        if (this.visible) this.setVisiblePages(this.visible);
        this.emitUpdate();
        if (generation === this.generation) this.events.emit("current");
        return;
      }
    }
    // Publish the reset together with the new scan. A completed zero count
    // would briefly tell the panel that this query has no matches.
    this.reset({ notify: false });
    this.expression = expression;
    this.compiledKey = key;
    this.counts = new Array(this.document?.numPages || 0).fill(-1);
    const generation = this.generation;
    this.highlightMatches = true;
    this.pending = true;
    const scan = async () => {
      try {
        if (!this.document) await this.waitFor(this.view.whenReady?.(), generation);
        this.check(generation);
        if (!this.document) return;
        // A timer per sheet dominates scans of short pages. Bound each slice
        // even when all text reads resolve synchronously, and publish progress
        // together so the find panel and overview can update once per slice.
        let deadline = performance.now() + SCAN_SLICE_MS;
        let pages = 0;
        for (let index = 0; index < this.counts.length;) {
          // Give the first sheet priority, then overlap worker round trips
          // within the text cache budget. Drain the batch even on failure
          // so no late count can be published after the final notification.
          const batch = [];
          const end = Math.min(this.counts.length, index ? index + MAX_TEXT_PAGES : 1);
          for (let page = index; page < end; page++) batch.push(this.ensureCount(page, generation));
          const results = await Promise.allSettled(batch);
          this.check(generation);
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            if (result.value) this.requestPresentation(index);
            index++;
          }
          if (index === this.counts.length) break;
          pages += batch.length;
          if (pages < SCAN_SLICE_PAGES && performance.now() < deadline) continue;
          this.emitUpdate();
          await pause();
          deadline = performance.now() + SCAN_SLICE_MS;
          pages = 0;
        }
        if (generation === this.generation) this.complete = true;
      } catch (error) {
        if (error.name !== "AbortError") throw error;
      } finally {
        if (generation === this.generation) {
          this.pending = false;
          this.emitUpdate();
          this.events.emit("current");
        }
      }
    };
    const promise = (this.searchPromise = scan());
    this.emitUpdate();
    if (generation === this.generation) this.events.emit("current");
    return promise;
  }

  check(generation) {
    if (this.destroyed || this.view.destroyed || generation !== this.generation) {
      const error = new Error("Obsolete PDF search.");
      error.name = "AbortError";
      throw error;
    }
  }

  // PDF.js can keep resolving the same page for a later query. Stop waiting
  // on behalf of this one without cancelling that shared extraction.
  async waitFor(request, generation) {
    const { promise, resolve, reject } = Promise.withResolvers();
    Promise.resolve(request).then(resolve, reject);
    this.waiters.add(resolve);
    if (generation !== this.generation) resolve();
    try {
      return await promise;
    } finally {
      this.waiters.delete(resolve);
      this.check(generation);
    }
  }

  async pageData(index, generation) {
    this.check(generation);
    if (this.cache.has(index)) {
      const data = this.cache.get(index);
      this.cache.delete(index);
      this.cache.set(index, data);
      return data;
    }
    let request = this.extractions.get(index);
    if (!request) {
      const document = this.document;
      const revision = this.revision;
      request = (async () => {
        const page = await document.getPage(index + 1);
        if (this.destroyed || revision !== this.revision) return;
        const content = await page.getTextContent({ disableNormalization: true });
        if (this.destroyed || revision !== this.revision) return;
        const data = pageText(content.items);
        if (data.size <= MAX_TEXT_CHARACTERS) this.cache.set(index, data);
        let characters = 0;
        for (const cached of this.cache.values()) characters += cached.size;
        while (this.cache.size > MAX_TEXT_PAGES || characters > MAX_TEXT_CHARACTERS) {
          const oldest = this.cache.keys().next().value;
          characters -= this.cache.get(oldest).size;
          this.cache.delete(oldest);
        }
        return data;
      })();
      this.extractions.set(index, request);
      request
        .finally(() => {
          if (this.extractions.get(index) === request) this.extractions.delete(index);
        })
        .catch(() => {});
    }
    return this.waitFor(request, generation);
  }

  async iterate(data, generation, visitor) {
    this.check(generation);
    const expression = new RegExp(this.expression.source, this.expression.flags);
    let match;
    let ordinal = 0;
    while ((match = expression.exec(data.text))) {
      if (visitor(match, ordinal++) === false) break;
      // RegExp.exec does not advance after an empty match. Advance one code
      // point with the Unicode flag, including at the end of the page.
      if (!match[0].length) {
        const point = data.text.codePointAt(expression.lastIndex);
        expression.lastIndex +=
          (expression.unicode || expression.unicodeSets) && point > 0xffff ? 2 : 1;
      }
      if (ordinal % 1024 === 0) {
        await pause();
        this.check(generation);
      }
    }
    this.check(generation);
    return ordinal;
  }

  async ensureCount(index, generation) {
    this.check(generation);
    if (this.counts[index] >= 0) return this.counts[index];
    if (this.counting.has(index)) return this.counting.get(index);
    const request = (async () => {
      const data = await this.pageData(index, generation);
      const count = await this.iterate(data, generation, () => {});
      this.check(generation);
      if (this.counts[index] < 0) {
        this.counts[index] = count;
        this.total += count;
        // F3 can reach a page ahead of the scanner. Append its index once so
        // the overview only has to consume newly discovered matching pages.
        if (count) this.matchedPages.push(index);
      }
      return count;
    })();
    const counting = this.counting;
    counting.set(index, request);
    try {
      return await request;
    } finally {
      counting.delete(index);
    }
  }

  getResultCount() {
    return this.total;
  }
  isPending() {
    return this.pending;
  }

  getCurrentResultIndex() {
    if (!this.current) return -1;
    let index = this.current.ordinal;
    for (let page = 0; page < this.current.page; page++) {
      if (this.counts[page] < 0) return -1;
      index += this.counts[page];
    }
    return index;
  }

  selectNext(options) {
    return this.navigate(1, options);
  }
  selectPrevious(options) {
    return this.navigate(-1, options);
  }
  selectFirstFromCursor(options) {
    return this.navigate(1, options, true);
  }

  async navigate(direction, { mode = "zone" } = {}, fromCursor = false) {
    const generation = this.generation;
    const navigation = ++this.navigationGeneration;
    const origin = this.view.destinationRevision;
    this.scrollRequest = null;
    try {
      if (!this.highlightMatches || !this.document) return { found: false, wrapped: null };
      let page =
        fromCursor || !this.current
          ? Math.max(0, (this.view.pdfViewer?.currentPageNumber || 1) - 1)
          : this.current.page;
      let ordinal =
        fromCursor || !this.current
          ? direction > 0
            ? 0
            : Infinity
          : this.current.ordinal + direction;
      let wrapped = null;
      for (let visited = 0; visited <= this.counts.length; visited++) {
        const count = await this.ensureCount(page, generation);
        this.check(generation);
        if (navigation !== this.navigationGeneration || origin !== this.view.destinationRevision)
          return { found: false, wrapped: null };
        if (ordinal === Infinity) ordinal = count - 1;
        if (ordinal >= 0 && ordinal < count) {
          // Finish even a yielding scan before moving the viewport. A cached
          // text layer can then apply the selection in the same frame.
          const matches = await this.collectMatches(page, generation, ordinal);
          this.check(generation);
          if (navigation !== this.navigationGeneration || origin !== this.view.destinationRevision)
            return { found: false, wrapped: null };
          const matchIdx = matches.indices.length ? Math.min(ordinal, MAX_PAGE_HIGHLIGHTS) : -1;
          this.current = {
            page,
            ordinal,
            index: matches.indices[matchIdx],
            length: matches.lengths[matchIdx],
          };
          const pageReady = this.view.goToPage(page + 1, { search: true });
          const { destinationRevision } = this.view;
          await this.waitFor(pageReady, generation);
          this.check(generation);
          if (navigation !== this.navigationGeneration) return { found: false, wrapped: null };
          const { scrollLeft, scrollTop } = this.view.viewport;
          if (matchIdx >= 0 && this.view.destinationRevision === destinationRevision)
            this.scrollRequest = { page, mode, destinationRevision, scrollLeft, scrollTop };
          this.publishMatches(page, matches, matchIdx);
          this.view.navigationPreview?.positioned(destinationRevision);
          this.check(generation);
          if (navigation !== this.navigationGeneration) return { found: false, wrapped: null };
          this.events.emit("current");
          return { found: true, wrapped };
        }
        page += direction;
        if (page < 0 || page >= this.counts.length) {
          page = direction > 0 ? 0 : this.counts.length - 1;
          wrapped = direction > 0 ? "up" : "down";
        }
        ordinal = direction > 0 ? 0 : Infinity;
      }
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    }
    return { found: false, wrapped: null };
  }

  wantsHighlights(index) {
    if (this.view.paneInactive) return false;
    if (!this.visible) return index === (this.view.pdfViewer?.currentPageNumber || 1) - 1;
    if (!this.visible.ids.has(index + 1)) return false;
    if (this.visible.views.length < MAX_PRESENTED_PAGES) return true;
    // At low zoom, pages with no results must not consume the budget.
    // Reserve a slot for a selected occurrence even when it is offscreen.
    if (!(this.counts[index] > 0)) return false;
    let remaining = MAX_PRESENTED_PAGES - (this.current ? 1 : 0);
    for (const { id } of this.visible.views) {
      if (id === index + 1) return true;
      if (id - 1 !== this.current?.page && this.counts[id - 1] > 0 && --remaining === 0) break;
    }
    return false;
  }

  setVisiblePages(visible) {
    // Reuse the render queue's visibility pass. PDF.js keeps more text
    // layers than we keep highlights, so returning to a cached neighbor
    // may never produce another textlayerrendered event.
    this.visible = visible;
    if (!this.highlightMatches) return;
    let remaining = MAX_PRESENTED_PAGES;
    for (const { id } of visible.views) {
      if (!(this.counts[id - 1] > 0)) continue;
      this.requestPresentation(id - 1);
      if (--remaining === 0) break;
    }
  }

  requestPresentation(index) {
    if (!this.highlightMatches || index < 0 || index >= this.counts.length) return;
    // PDF.js applies existing matches when enabling a rebuilt layer. During
    // navigation the selected page already has a publication in progress.
    if (this.pageMatches[index] || this.current?.page === index) return;
    if (
      this.counts[index] === 0 ||
      this.presentationTasks.has(index) ||
      !this.wantsHighlights(index)
    )
      return;
    const generation = this.generation;
    const task = this.presentPage(index, generation);
    this.presentationTasks.set(index, task);
    task
      .catch((error) => this.reportError(error))
      .finally(() => {
        if (this.presentationTasks.get(index) === task) this.presentationTasks.delete(index);
      });
  }

  async presentPage(index, generation) {
    const matches = await this.collectMatches(index, generation);
    this.check(generation);
    if (this.current?.page === index || this.pageMatches[index] || !this.wantsHighlights(index))
      return;
    this.publishMatches(index, matches);
  }

  async collectMatches(index, generation, selected) {
    // Keep using the highlighted offsets even after the text cache turns over.
    const cached = this.pageMatches[index];
    if (cached && selected < cached.length && cached.length <= MAX_PAGE_HIGHLIGHTS)
      return { indices: cached, lengths: this.pageMatchesLength[index] };
    const data = await this.pageData(index, generation);
    const indices = [];
    const lengths = [];
    // A regex can match an empty page. PDF.js has no text div to highlight.
    if (!data.text.length) return { indices, lengths };
    await this.iterate(data, generation, (match, ordinal) => {
      if (indices.length < MAX_PAGE_HIGHLIGHTS || ordinal === selected) {
        const start = originalOffset(data, match.index);
        indices.push(start);
        lengths.push(originalOffset(data, match.index + match[0].length) - start);
      }
      // The selected occurrence may be beyond the presentation budget.
      if (indices.length >= MAX_PAGE_HIGHLIGHTS && (selected == null || ordinal >= selected))
        return false;
    });
    return { indices, lengths };
  }

  trimSelection(index) {
    if (this.pageMatches[index]?.length > MAX_PAGE_HIGHLIGHTS) {
      this.pageMatches[index].length = MAX_PAGE_HIGHLIGHTS;
      this.pageMatchesLength[index].length = MAX_PAGE_HIGHLIGHTS;
    }
  }

  publishMatches(index, { indices, lengths }, matchIdx) {
    this.pageMatches[index] = indices;
    this.pageMatchesLength[index] = lengths;
    const previous = this.selected.pageIdx;
    if (matchIdx != null) this.selected = { pageIdx: index, matchIdx };
    this.presentedPages.delete(index);
    this.presentedPages.set(index, true);
    while (this.presentedPages.size > MAX_PRESENTED_PAGES) {
      const victim = this.presentedPages
        .keys()
        .find((page) => page !== this.current?.page && !this.wantsHighlights(page));
      this.presentedPages.delete(victim);
      delete this.pageMatches[victim];
      delete this.pageMatchesLength[victim];
      this.bus?.dispatch("updatetextlayermatches", { source: this, pageIndex: victim });
    }
    // Clear the previous selection in the same turn. Only an occurrence
    // beyond the normal highlight budget needs to be removed.
    if (matchIdx != null && previous !== index && this.pageMatches[previous]) {
      this.trimSelection(previous);
      this.bus?.dispatch("updatetextlayermatches", { source: this, pageIndex: previous });
    }
    this.bus?.dispatch("updatetextlayermatches", { source: this, pageIndex: index });
  }

  scrollMatchIntoView({ element, pageIndex, matchIndex }) {
    const request = this.scrollRequest;
    if (
      !element ||
      !request ||
      request.page !== pageIndex ||
      this.selected.pageIdx !== pageIndex ||
      this.selected.matchIdx !== matchIndex
    )
      return;
    this.scrollRequest = null;
    const { viewport, destinationRevision } = this.view;
    // The text layer can paint after the user has moved on from the result.
    if (
      request.destinationRevision !== destinationRevision ||
      request.scrollLeft !== viewport.scrollLeft ||
      request.scrollTop !== viewport.scrollTop ||
      this.view.scrollAnimation?.active ||
      this.view.zoomAnimation?.active
    )
      return;
    this.view.scrollAnimation?.cancel();
    this.view.interruptZoom?.({ navigating: true });
    const bounds = viewport.getBoundingClientRect();
    const match = element.getBoundingClientRect();
    const height = viewport.clientHeight || bounds.height;
    const top = match.top - bounds.top;
    let mode = request.mode;
    if (mode === "zone") mode = global.lumine?.config.get("editor.scrollZone") ?? [0, 50];
    if (mode === "nearest") mode = [0, 100];
    if (mode === "center") mode = 50;
    const values = Array.isArray(mode) ? mode : [typeof mode === "number" ? mode : 0];
    const first = Math.max(0, Math.min(100, values[0] ?? 0)) / 100;
    const last = Math.max(0, Math.min(100, values[1] ?? values[0] ?? 0)) / 100;
    const travel = Math.max(0, height - match.height);
    if (first === last || top < Math.min(first, last) * travel) {
      viewport.scrollTop += top - first * travel;
    } else if (top > Math.max(first, last) * travel) {
      viewport.scrollTop += top - last * travel;
    }
    if (match.left < bounds.left) viewport.scrollLeft += match.left - bounds.left;
    else if (match.right > bounds.right) viewport.scrollLeft += match.right - bounds.right;
    this.view.adaptiveZoom?.rememberScroll();
    this.view.navigationPreview?.positioned(destinationRevision);
  }

  hasSelectionMatchingResult() {
    return Boolean(this.current);
  }
  getSelectedText(options) {
    return this.view.getSelectedText?.(options) || "";
  }
  isSelectionEmpty() {
    return !this.getSelectedText();
  }
  getWordUnderCursor() {
    return "";
  }
  getWrapIconHost() {
    return this.view.viewport;
  }
  refresh() {
    return this.search(this.options);
  }
  deactivate() {
    if (this.deactivated) return;
    this.deactivated = true;
    this.reset({ keepResults: this.complete });
  }
  onDidUpdate(callback) {
    return this.subscribe("update", callback);
  }
  onDidChangeCurrentResult(callback) {
    return this.subscribe("current", callback);
  }
  onDidError(callback) {
    return this.subscribe("did-error", callback);
  }
  subscribe(event, callback) {
    this.events.on(event, callback);
    return { dispose: () => this.events.off(event, callback) };
  }
  emitUpdate() {
    this.events.emit("update");
  }
  reportError(error) {
    if (!this.destroyed && error.name !== "AbortError") this.events.emit("did-error", error);
  }
  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = null;
    this.reset();
    this.cache.clear();
    this.extractions.clear();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions = [];
    this.events.removeAllListeners();
  }
}

function compilePattern(options) {
  let pattern = options.useRegex
    ? options.findPattern
    : options.findPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (options.wholeWord) pattern = `\\b(?:${pattern})\\b`;
  const unicode = Array.from(pattern).some((character) => character.codePointAt(0) > 127);
  return new RegExp(pattern, `gm${options.caseSensitive ? "" : "i"}${unicode ? "u" : ""}`);
}

function pageText(items) {
  const parts = [];
  const breaks = [];
  let offset = 0;
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    parts.push(item.str);
    offset += item.str.length;
    if (item.hasEOL) {
      breaks.push(offset++);
      parts.push("\n");
    }
  }
  return { text: parts.join(""), breaks, size: offset + breaks.length * 4 };
}

// PDF.js concatenates the original strings. Only line breaks inserted for
// searching shift its offsets, even when a line contains thousands of items.
function originalOffset({ breaks }, offset) {
  let lower = 0;
  let upper = breaks.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (breaks[middle] < offset) lower = middle + 1;
    else upper = middle;
  }
  return offset - lower;
}

module.exports = PdfSearchAdapter;
