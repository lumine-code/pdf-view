const { CompositeDisposable, Disposable, Emitter, watchFile } = require("lumine");
const path = require("node:path");
const fs = require("node:fs");
const { getRuntime, assetURL, acquireStyles } = require("./pdfjs");
const PdfDocument = require("./document");
const PdfSearchAdapter = require("./search");
const Toolbar = require("./toolbar");
const ZoomAnimation = require("./zoom-animation");
const { AdaptiveZoom, adaptiveMode } = require("./adaptive-zoom");
const PageLayout = require("./page-layout");
const PageWindow = require("./page-window");
const PageFrames = require("./page-frames");
const ResizePreview = require("./resize-preview");
const ReloadPreview = require("./reload-preview");
const NavigationPreview = require("./navigation-preview");
const PageRenderScheduler = require("./page-render-scheduler");
const ScrollAnimation = require("./scroll-animation");
const ZOOM_LEVELS = require("./zoom-levels");
const { ZOOM_MODES } = require("./zoom-state");
const PACKAGE_NAME = require("../package.json").name;
const REFRESH_DELAYS = [400, 800, 1600];
const FAILED_REFRESH_CHECK_INTERVAL = 5000;

function namedDestination(fragment, params) {
  if (fragment.includes("=")) return params.get("nameddest");
  try {
    return decodeURIComponent(fragment);
  } catch {
    // A literal percent in a bookmark must not prevent the PDF from loading.
    return fragment;
  }
}

function replacementCancelled() {
  const error = new Error("PDF opening was cancelled.");
  error.name = "AbortError";
  return error;
}

class PdfView {
  constructor(filePath, hash = "", state = {}) {
    this.filePath = filePath;
    this.hash = hash;
    this.integrationTag = state.integrationTag ?? null;
    this.buildTarget =
      typeof state.buildTarget?.providerId === "string" &&
      state.buildTarget.providerId &&
      typeof state.buildTarget.filePath === "string" &&
      state.buildTarget.filePath
        ? { providerId: state.buildTarget.providerId, filePath: state.buildTarget.filePath }
        : null;
    this.initialState = state;
    this.generation = 0;
    this.destinationRevision = 0;
    this.destinations = new WeakMap();
    this.destroyed = false;
    this.loading = false;
    this.tool = "select";
    this.fileOperationDepth = 0;
    this.builds = new Set();
    this.retiringDocuments = new Set();
    this.fileRevision = 0;
    this.loadedFileRevision = 0;
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable(this.emitter);
    this.element = document.createElement("div");
    this.element.className = "pdf-view";
    // Keep the PDF.js page layout when switching tabs. Only the inner
    // viewport owns focus, so an inactive root can skip its entire subtree.
    this.element.setAttribute("data-retain-pane-layout", "");
    this.element.focus = () => this.focus();
    this.viewport = document.createElement("div");
    this.viewport.className = "pdf-view-container";
    // PDF.js links use native hover. Holding a list-style hover path here
    // would invalidate the entire page column on the first wheel pulse.
    this.viewport.dataset.scrollHoverScope = "local";
    this.viewport.tabIndex = -1;
    this.viewport.setAttribute("aria-label", "PDF document");
    this.pagesElement = document.createElement("div");
    this.pagesElement.className = "pdfViewer";
    this.pageFrames = document.createElement("div");
    this.pageFrames.className = "pdf-view-page-frames";
    this.pageFrames.setAttribute("aria-hidden", "true");
    const clip = (this.pageClip = document.createElement("div"));
    clip.className = "pdf-view-page-clip";
    // The viewport owns both scrollbars. Page content and its decorations
    // don't need automatic scrollport discovery on each pane style change.
    clip.dataset.scrollbar = "none";
    clip.append(this.pagesElement, this.pageFrames);
    this.viewport.append(clip);
    this.element.append(this.viewport);
    this.scrollAnimation = new ScrollAnimation(this);
    this.pageLayout = new PageLayout(this);
    this.frames = new PageFrames(this);
    this.resizePreview = new ResizePreview(this);
    this.reloadPreview = new ReloadPreview(this);
    this.navigationPreview = new NavigationPreview(this);
    this.renderScheduler = new PageRenderScheduler(this);
    this.adaptiveZoom = new AdaptiveZoom(this);
    this.pageScroller = lumine.scrollbars.createPageScroller?.(this.element, {
      viewport: this.viewport,
      onStart: () => {
        this.scrollAnimation.finish();
        this.interruptZoom();
        this.preservePageFocus();
      },
      onScroll: () => this.adaptiveZoom.didScroll(),
    });
    if (this.pageScroller) this.disposables.add(this.pageScroller);
    this.statusElement = document.createElement("div");
    this.statusElement.className = "pdf-view-status";
    this.statusElement.setAttribute("role", "status");
    this.element.append(this.statusElement);
    this.toolbar = new Toolbar(this);
    this.element.append(this.toolbar.element);
    this.layoutWaiters = new Set();
    this.abortController = new AbortController();
    this.styleLease = acquireStyles(this.element.ownerDocument);
    this.onWindowResize = () => this.layoutChanged({ native: true });
    this.observeLayout(this.element.ownerDocument.defaultView);
    this.disposables.add(
      new Disposable(() => this.wheelBinding.dispose()),
      new Disposable(() => this.resizeObserver.disconnect()),
      new Disposable(() => this.pageFrameObserver.disconnect()),
      new Disposable(() => this.resizeWindow.removeEventListener("resize", this.onWindowResize)),
      new Disposable(() => this.styleLease?.dispose()),
      lumine.workspace.registerFileDocument({
        owner: this,
        getPath: () => this.filePath,
        setPath: (nextPath) => this.setPath(nextPath),
        beginFileOperation: () => {
          this.cancelPendingReplacement();
          this.fileOperationDepth++;
        },
        endFileOperation: () => {
          this.fileOperationDepth--;
          this.scheduleRefresh();
        },
      }),
      lumine.views.addWindowParticipant(this.element, this),
    );
    const options = { signal: this.abortController.signal };
    this.element.addEventListener("mousedown", (event) => this.activate(event), options);
    this.element.addEventListener("contextmenu", (event) => this.captureContext(event), options);
    // Selection belongs to the focused document, which can change when a
    // pane moves. Background PDFs have no work to do on an editor selection.
    this.invalidateSelection = () =>
      lumine.commands.invalidateAvailability({ target: this.element });
    this.element.addEventListener(
      "focusin",
      () => this.observeSelection(this.element.ownerDocument),
      options,
    );
    this.element.addEventListener(
      "focusout",
      () => {
        this.observeSelection(null);
        this.endPan();
      },
      options,
    );
    this.disposables.add(new Disposable(() => this.observeSelection(null)));
    this.viewport.addEventListener(
      "scroll",
      () => {
        if (
          this.paneInactive ||
          this.resizePreview.active ||
          this.zoomAnimation?.previewScale != null
        )
          return;
        this.navigationPreview.didScroll();
        this.renderScheduler.didScroll();
        this.finishHorizontalScrollGesture();
        this.pageLayout.didScroll();
        this.adaptiveZoom.didScroll();
      },
      options,
    );
    this.viewport.addEventListener("pointerdown", (event) => this.startPan(event), options);
    this.viewport.addEventListener("pointermove", (event) => this.movePan(event), options);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      this.viewport.addEventListener(type, (event) => this.endPan(event), options);
    // Scrollbar chrome is a sibling of the viewport and handles its own pointer events.
    for (const name of ["pointerdown", "pointermove", "pointerup"]) {
      this.element.addEventListener(name, (event) => this.handleScrollbarGesture(event), {
        ...options,
        capture: true,
      });
    }
    this.observeFile();
    this.openPromise = this.load(state);
    this.openPromise.catch(() => {});
  }

  initializeRuntime() {
    if (this.pdfViewer) return;
    const pdfjs = getRuntime();
    this.eventBus = new pdfjs.EventBus();
    this.linkService = new pdfjs.PDFLinkService({
      eventBus: this.eventBus,
      externalLinkTarget: pdfjs.LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer nofollow",
      ignoreDestinationZoom: true,
    });
    this.findController = this.searchAdapter = new PdfSearchAdapter(this);
    this.pdfViewer = new pdfjs.PDFViewer({
      container: this.viewport,
      viewer: this.pagesElement,
      // Attach localization to the finished column in initializePages.
      l10n: new pdfjs.GenericL10n(),
      eventBus: this.eventBus,
      linkService: this.linkService,
      findController: this.findController,
      annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
      annotationMode: pdfjs.AnnotationMode.ENABLE,
      textLayerMode: 1,
      removePageBorders: true,
      maxCanvasPixels: lumine.config.get(`${PACKAGE_NAME}.maxCanvasPixels`) || 8 * 1024 * 1024,
      enableDetailCanvas: false,
      imageResourcesPath: assetURL("web/images/"),
      abortSignal: this.abortController.signal,
    });
    this.pageWindow = new PageWindow(this, pdfjs);
    this.linkService.setViewer(this.pdfViewer);
    this.zoomAnimation = new ZoomAnimation(this);
    this.linkService.goToDestination = (destination) => this.navigateToDestination(destination);
    // Named PDF actions bypass goToDestination. Let PDF.js calculate the
    // page advance and dispatch its namedaction event, including in spreads.
    const executeAction = this.linkService.executeNamedAction.bind(this.linkService);
    this.linkService.executeNamedAction = (action) => {
      if (!this.pdfDocument || !["FirstPage", "LastPage", "NextPage", "PrevPage"].includes(action))
        return executeAction(action);
      this.renderScheduler.reset();
      this.scrollAnimation.cancel();
      this.interruptZoom({ navigating: true });
      const revision = ++this.destinationRevision;
      this.navigationPreview.begin();
      try {
        executeAction(action);
        if (revision === this.destinationRevision && !this.destroyed) this.pdfViewer.update();
      } finally {
        this.navigationPreview.positioned(revision);
      }
    };
    // pagesinit triggers a synchronous update at the default scale. Defer
    // visibility calculation and render requests until the final scroll.
    const update = this.pdfViewer.update.bind(this.pdfViewer);
    this.pdfViewer.update = () => {
      if (this.destroyed || this.reloadPreview.positioning || this.renderScheduler.suspended)
        return;
      update();
      // PDF.js does not dispatch updateviewarea if no sheets intersect the viewport.
      this.reloadPreview.revealIfReady();
      this.navigationPreview.revealIfReady();
    };
    const queue = this.pdfViewer.renderingQueue;
    // A draw finishing after a tab switch asks for the next page directly.
    // Stop before PDF.js measures the hidden column or fetches a neighbor.
    const forceRendering = this.pdfViewer.forceRendering.bind(this.pdfViewer);
    this.pdfViewer.forceRendering = (visible) => {
      if (this.destroyed || this.reloadPreview.positioning || this.renderScheduler.suspended)
        return false;
      if (visible) this.searchAdapter.setVisiblePages(visible);
      return forceRendering(visible);
    };
    // PDF.js chooses a sheet synchronously, then awaits getPage before
    // entering renderView. A reversal can replace that choice while the
    // worker is busy. Don't let a late sheet take priority from the viewport.
    let requestedPage;
    const getHighestPriority = queue.getHighestPriority.bind(queue);
    queue.getHighestPriority = (visible, ...args) => {
      const next = this.renderScheduler.prioritize(getHighestPriority(visible, ...args), visible);
      if (next && next === requestedPage && !next.pdfPage) return null;
      requestedPage = next;
      return next;
    };
    const renderView = queue.renderView.bind(queue);
    queue.renderView = (pageView) => {
      if (pageView !== requestedPage) return false;
      requestedPage = null;
      // A completed asynchronous page request can outlive setDocument(null).
      // Only views belonging to the current document may enter the queue.
      if (
        this.destroyed ||
        this.renderScheduler.suspended ||
        this.pdfViewer.getPageView(pageView.id - 1) !== pageView
      )
        return false;
      if (this.reloadPreview.positioning || this.resizePreview.active || this.zoomAnimation.active)
        return false;
      this.pageWindow.mount(pageView);
      const rendering = renderView(pageView);
      if (rendering) this.renderScheduler.resumeCanvas(pageView.renderTask);
      return rendering;
    };
    this.eventBus.on("pagesdestroy", () => {
      requestedPage = null;
      this.pdfViewer.l10n.destroy();
      this.reloadPreview.retainPages();
      this.pageWindow.release();
    });
    for (const event of ["pagechanging", "scalechanging", "rotationchanging", "updateviewarea"]) {
      this.eventBus.on(event, (data) => {
        if (this.destroyed || this.reloadPreview.positioning) return;
        if (event === "updateviewarea") {
          if (this.resizePreview.active || this.zoomAnimation.previewScale != null) return;
          if (this.adaptiveZoom.previewScale == null) this.frames.update();
        }
        if (event === "scalechanging" || event === "rotationchanging")
          this.pageLayout.rememberMiddle();
        if (event === "rotationchanging") {
          this.adaptiveZoom.invalidate();
          this.zoomAnimation.cancel();
          this.adaptiveZoom.schedule();
        }
        if (data.location) this.location = data.location;
        this.toolbar.update();
        this.emitter.emit("did-change-view", data);
      });
    }
    this.eventBus.on("pagerender", ({ source }) => {
      this.pageWindow.drawing(source);
      if (this.previewPages) this.blockPreviewPage(source.div);
      this.renderScheduler.prepare(source);
      if (
        this.destroyed ||
        this.loading ||
        this.resizePreview.active ||
        this.zoomAnimation.previewScale != null
      )
        return;
      this.pageLayout.adjustToWidth();
      this.pageLayout.revealVisibleRow();
      this.adaptiveZoom.updateScrollPreview();
    });
    this.eventBus.on("pagerendered", ({ source, pageNumber, error, cssTransform }) => {
      if (this.destroyed || source !== this.pdfViewer.getPageView(pageNumber - 1)) return;
      if (error) {
        this.reloadPreview.clear();
        return this.showError(error);
      }
      if (!cssTransform && this.previewScale == null) this.frames.update();
      if (!cssTransform) {
        this.reloadPreview.revealIfReady();
        this.navigationPreview.revealIfReady();
      }
      if (!cssTransform && !this.loading && !this.firstPaintAt) {
        this.firstPaintAt = performance.now();
        this.emitter.emit("did-first-render", { pageNumber });
      }
    });
    this.eventBus.on("textlayerrendered", ({ source, error }) => {
      if (source !== this.navigationPreview.searchPage) return;
      if (error) this.navigationPreview.interrupt();
      else this.navigationPreview.revealIfReady();
    });
  }

  setPreviewActive(active) {
    // Inertness propagates through the entire tree. A long document has
    // thousands of empty landmarks, but only buffered sheets have links,
    // selectable text or annotations. Hide the column from accessibility
    // and block interaction on those sheets, including new draws.
    if (active && PageWindow.isLarge(this.pdfDocument.numPages)) {
      this.pageClip.setAttribute("aria-hidden", "true");
      this.previewPages = new Set();
      for (const page of this.pdfViewer.getCachedPageViews())
        if (page.div) this.blockPreviewPage(page.div);
    } else if (this.previewPages) {
      this.pageClip.removeAttribute("aria-hidden");
      for (const div of this.previewPages) div.inert = false;
      this.previewPages = null;
    } else this.pageClip.inert = active;
  }

  blockPreviewPage(div) {
    if (div.inert) return;
    div.inert = true;
    this.previewPages.add(div);
  }

  async load(state = this.captureView(), prepared, { captureLatestView = false, refresh } = {}) {
    prepared?.assertCurrent();
    this.clearPointerGestures();
    // Keep an outstanding jump's picture until the new document takes it
    // over. Reading the replacement may still fail or be superseded.
    if (!this.navigationPreview.layer) this.navigationPreview.interrupt();
    if (this.reloadPreview.positioning) this.reloadPreview.clear();
    this.renderScheduler.reset();
    this.cancelPendingReplacement(prepared?.operation);
    this.cancelInverseSearch();
    // A rebuild keeps the requested reading position even when the pane
    // has not yet been visible enough to scroll there. A new file does not.
    if (captureLatestView && this.pendingPage?.revision === this.destinationRevision)
      this.pendingPage.revision++;
    else this.pendingPage = null;
    this.destinationRevision++;
    this.scrollAnimation.cancel();
    this.zoomAnimation?.cancel({ redraw: false });
    this.adaptiveZoom.invalidate();
    this.initializationWait?.cancel();
    const generation = ++this.generation;
    // Hidden tabs may have no layout for a long time. Retire the previous
    // load now, rather than holding its document until the tab is shown.
    this.releaseLayoutWaiters();
    const fileRevision = prepared ? 0 : this.fileRevision;
    this.loading = true;
    this.error = null;
    this.startedAt = performance.now();
    this.firstPaintAt = null;
    this.updateStatus();
    this.closePassword();
    const previousCandidate = this.candidate;
    const candidate = prepared?.candidate ?? new PdfDocument(this.filePath);
    this.candidate = candidate;
    await previousCandidate?.destroy({ abort: Boolean(prepared && !this.pdfDocument) });
    let previousDocument, previousView, previousLocation, previousScroll, previousScale;
    let installed = false;
    let published = false;
    let passwordRequested = false;
    const publish = () => {
      this.searchAdapter.setDocument(candidate.pdf);
      this.loading = false;
      this.diskFingerprint = candidate.fingerprint;
      this.loadedFileRevision = fileRevision;
      this.closePassword();
      this.updateStatus();
      published = true;
      this.emitter.emit("did-load", candidate.pdf);
      this.emitter.emit("did-change-view", { location: this.location });
    };
    try {
      this.initializeRuntime();
      const pdf =
        prepared?.pdf ??
        (await candidate.open((updatePassword, reason) => {
          passwordRequested = true;
          if (generation === this.generation) this.showPassword(updatePassword, reason);
        }));
      if (!prepared) await pdf.getPage(1);
      if (this.destroyed || generation !== this.generation) return;
      await this.waitForLayout(prepared?.operation.controller.signal);
      if (this.destroyed || generation !== this.generation) return;
      // A fast open can finish before automatic scrollport discovery.
      // Install the overlay before PDF.js fits pages to the client width.
      lumine.scrollbars.attach(this.viewport);
      const old = this.document;
      // Another drag can start on the old PDF while its replacement loads.
      this.clearPointerGestures();
      if (captureLatestView && old) {
        // The user can start another gesture while the replacement is opening.
        // Commit the last visible zoom and retire frames while they still own the old PDF.
        this.scrollAnimation.cancel();
        this.adaptiveZoom.invalidate();
        this.zoomAnimation.cancel();
      }
      if (this.destroyed || generation !== this.generation) return;
      previousView = this.captureView();
      previousScale = this.pdfViewer.currentScale;
      previousLocation = this.location;
      previousScroll = { left: this.viewport.scrollLeft, top: this.viewport.scrollTop };
      if (captureLatestView) state = previousView;
      prepared?.assertCurrent();
      previousDocument = old;
      this.document = candidate;
      this.candidate = null;
      this.pdfDocument = pdf;
      this.location = null;
      this.pageLayout.middle = null;
      installed = true;
      this.linkService.setDocument(pdf);
      if (old) this.reloadPreview.begin();
      else this.reloadPreview.positioning = true;
      const initialized = this.initializePages(pdf);
      prepared?.assertCurrent();
      prepared?.commit()?.();
      if (!(await initialized)) return;
      if (this.destroyed || generation !== this.generation) return;
      const pageNumber = Math.max(1, Math.min(state.page || 1, pdf.numPages));
      const hasViewPosition = state.left !== undefined || state.top !== undefined;
      const positionPage = Math.max(1, Math.min(state.positionPage || pageNumber, pdf.numPages));
      await this.ensurePageGeometry(pageNumber);
      if (hasViewPosition && positionPage !== pageNumber)
        await this.ensurePageGeometry(positionPage);
      if (this.destroyed || generation !== this.generation) return;
      this.reloadPreview.releaseLayout();
      this.pdfViewer.pagesRotation = state.rotation || 0;
      const scaleValue =
        state.scaleValue || lumine.config.get(`${PACKAGE_NAME}.defaultZoom`) || "auto";
      this.adaptiveZoom.setMode(adaptiveMode(state.zoomMode || scaleValue), pageNumber);
      this.pageLayout.scrollToPage(pageNumber);
      if (this.adaptiveZoom.mode) await this.adaptiveZoom.update();
      else this.pdfViewer.currentScaleValue = Number(scaleValue) || 1;
      if (this.destroyed || generation !== this.generation) return;
      if (!hasViewPosition && this.hash) await this.applyHash(this.hash);
      if (this.destroyed || generation !== this.generation) return;
      if (hasViewPosition) {
        this.pdfViewer.scrollPageIntoView({
          pageNumber: positionPage,
          destArray: [null, { name: "XYZ" }, state.left ?? 0, state.top ?? 0, null],
          allowNegativeOffset: true,
        });
      } else if (!this.hash) this.pageLayout.alignPage(pageNumber);
      this.pageLayout.rememberMiddle();
      this.adaptiveZoom.rememberScroll();
      this.reloadPreview.positioning = false;
      this.pdfViewer.update();
      publish();
      await this.retireDocument(old);
      this.scheduleRefresh();
      return this;
    } catch (error) {
      if (this.destroyed || generation !== this.generation) return;
      this.initializationWait?.cancel();
      this.reloadPreview.releaseLayout();
      this.loading = false;
      this.candidate = null;
      if (installed && !published && !prepared?.operation.committed) {
        // Installation and initial positioning are one transaction. A reload
        // failure must not leave the native viewer attached to a dead worker.
        this.document = previousDocument;
        this.pdfDocument = previousDocument?.pdf ?? null;
        this.location = previousLocation;
        this.linkService.setDocument(this.pdfDocument);
        if (this.pdfViewer.pdfDocument !== this.pdfDocument) {
          if (previousDocument) await this.initializePages(this.pdfDocument);
          else this.pdfViewer.setDocument(null);
          if (!this.destroyed && generation === this.generation && previousDocument) {
            this.adaptiveZoom.setMode(
              adaptiveMode(previousView.zoomMode || previousView.scaleValue),
              previousView.page,
            );
            this.pdfViewer.pagesRotation = previousView.rotation;
            this.pdfViewer.currentScaleValue = previousScale;
            this.pdfViewer.currentPageNumber = previousView.page;
            this.viewport.scrollTo({ ...previousScroll, behavior: "instant" });
            this.adaptiveZoom.rememberScroll();
            this.reloadPreview.positioning = false;
            this.pdfViewer.update();
          }
        }
        this.searchAdapter.setDocument(this.pdfDocument);
      } else if (installed && !published) {
        // A pending-tab replacement has already published its new address and
        // watcher. Keep that document alive even if initial positioning fails.
        this.reloadPreview.positioning = false;
        this.pdfViewer.update();
        publish();
      }
      if (this.destroyed || generation !== this.generation) return;
      if (
        !prepared ||
        this.pendingReplacement === prepared.operation ||
        prepared.operation.committed
      )
        this.closePassword();
      if (this.document !== candidate)
        await (installed ? this.retireDocument(candidate) : candidate.destroy());
      if (this.destroyed || generation !== this.generation) return;
      if (this.pdfDocument) this.openPromise = Promise.resolve(this);
      const changed = this.fileRevision !== fileRevision;
      if (
        refresh &&
        this.pdfDocument &&
        !installed &&
        !passwordRequested &&
        error.name !== "AbortError"
      ) {
        this.updateStatus();
        this.scheduleRefresh(changed ? undefined : { ...refresh, error });
      } else {
        if (error.name !== "AbortError" && (!prepared || prepared.operation.committed))
          this.showError(error, {
            reloadFailed: captureLatestView && !published && !!this.pdfDocument,
          });
        if (changed) this.scheduleRefresh();
      }
      throw error;
    } finally {
      if (generation === this.generation && this.reloadPreview.positioning)
        this.reloadPreview.clear();
      if (previousDocument && previousDocument !== this.document)
        await this.retireDocument(previousDocument);
      if (this.document !== candidate)
        await (installed ? this.retireDocument(candidate) : candidate.destroy());
    }
  }

  async retireDocument(document) {
    if (!document) return;
    if (this.destroyed) return document.retireOnClose();
    this.retiringDocuments.add(document);
    try {
      await document.retire();
    } finally {
      this.retiringDocuments.delete(document);
    }
  }

  reload({ refresh } = {}) {
    if (this.reloadPreview.positioning) {
      const { generation, filePath, hash } = this;
      const previous = this.queuedReload;
      if (
        previous?.generation === generation &&
        previous.filePath === filePath &&
        previous.hash === hash
      )
        return previous.promise;
      const request = { generation, filePath, hash };
      const continueReload = () => {
        if (this.queuedReload === request) this.queuedReload = null;
        if (
          this.destroyed ||
          this.generation !== generation ||
          this.filePath !== filePath ||
          this.hash !== hash ||
          this.pendingReplacement ||
          this.fileOperationDepth
        )
          return;
        return this.reload({ refresh });
      };
      request.promise = this.openPromise.then(continueReload, continueReload);
      request.promise.catch(() => {});
      this.queuedReload = request;
      return request.promise;
    }
    clearTimeout(this.refreshTimer);
    this.openPromise = this.load(this.captureView(), undefined, {
      captureLatestView: true,
      refresh,
    });
    this.openPromise.catch(() => {});
    return this.openPromise;
  }

  whenReady() {
    return this.openPromise;
  }

  cancelPendingReplacement(except) {
    const pending = this.pendingReplacement;
    if (pending && pending !== except && !pending.committed) pending.controller.abort();
  }

  async reusePendingDocument(filePath, hash = "", { signal } = {}) {
    if (this.destroyed || this.fileOperationDepth) return false;
    this.cancelPendingReplacement();
    clearTimeout(this.refreshTimer);
    const operation = {
      controller: new AbortController(),
      candidate: new PdfDocument(filePath),
      committed: false,
    };
    this.pendingReplacement = operation;
    const { controller, candidate } = operation;
    const forwardAbort = () => controller.abort();
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    let rejectAbort;
    const aborted = new Promise((_, reject) => (rejectAbort = reject));
    const abort = () => {
      void candidate.destroy({ abort: true }).catch(() => {});
      operation.observation?.dispose();
      rejectAbort(replacementCancelled());
    };
    controller.signal.addEventListener("abort", abort, { once: true });
    if (controller.signal.aborted) abort();
    const assertCurrent = () => {
      if (
        controller.signal.aborted ||
        this.destroyed ||
        this.pendingReplacement !== operation ||
        this.fileOperationDepth
      )
        throw replacementCancelled();
    };
    const wait = (promise) => Promise.race([promise, aborted]);
    const previousReady = this.whenReady();
    try {
      // The current document, canvas and file subscription remain live until
      // the replacement's worker, first page and file watcher are ready.
      const pdf = await wait(
        candidate.open((updatePassword, reason) => {
          if (controller.signal.aborted || this.destroyed || this.pendingReplacement !== operation)
            return;
          operation.passwordElement = this.showPassword(updatePassword, reason, forwardAbort);
        }),
      );
      await wait(
        Promise.all([
          pdf.getPage(1),
          pdf.getPermissions(),
          pdf.getOptionalContentConfig({ intent: "display" }),
        ]),
      );
      const fragment = hash.replace(/^#/, "");
      const params = new URLSearchParams(fragment);
      const named = namedDestination(fragment, params);
      let explicit;
      if (named) {
        explicit = await wait(pdf.getDestination(named));
        this.destinations.set(pdf, new Map([[named, Promise.resolve(explicit)]]));
      }
      let pageNumber = Number(params.get("page"));
      if (Array.isArray(explicit)) {
        const reference = explicit[0];
        pageNumber = Number.isInteger(reference)
          ? reference + 1
          : pdf.cachedPageNumber(reference) || (await wait(pdf.getPageIndex(reference))) + 1;
      }
      if (Number.isInteger(pageNumber) && pageNumber > 1 && pageNumber <= pdf.numPages)
        await wait(pdf.getPage(pageNumber));
      assertCurrent();
      operation.observation = watchFile(filePath);
      await wait(operation.observation.ready);
      if (this.pdfDocument) await wait(previousReady.catch(() => {}));
      await this.waitForLayout(controller.signal);
      assertCurrent();
      const { rotation } = this.captureView();
      operation.installPromise = Promise.resolve().then(() => {
        assertCurrent();
        return this.load(
          { rotation },
          {
            operation,
            assertCurrent,
            candidate,
            pdf,
            commit: () => {
              assertCurrent();
              operation.committed = true;
              signal?.removeEventListener("abort", forwardAbort);
              const oldURI = this.getURI();
              this.filePath = filePath;
              this.hash = hash;
              this.contextPosition = null;
              this.integrationTag = null;
              this.buildTarget = null;
              this.fileRevision = 0;
              this.observeFile(operation.observation);
              this.openPromise = operation.installPromise;
              return () => this.publishAddress(oldURI, true);
            },
          },
        );
      });
      await operation.installPromise;
      if (this.destroyed || (!operation.committed && controller.signal.aborted))
        throw replacementCancelled();
      return this;
    } catch (error) {
      if (
        !operation.committed &&
        (controller.signal.aborted || this.pendingReplacement !== operation)
      )
        throw replacementCancelled();
      throw error;
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      controller.signal.removeEventListener("abort", abort);
      if (!operation.committed) {
        operation.observation?.dispose();
        void candidate.destroy({ abort: true }).catch(() => {});
      }
      if (operation.passwordElement && this.passwordElement === operation.passwordElement)
        this.closePassword();
      if (this.pendingReplacement === operation) {
        this.pendingReplacement = null;
        if (!this.destroyed) this.scheduleRefresh();
      }
    }
  }

  initializePages(pdf) {
    const large = PageWindow.isLarge(pdf.numPages);
    const { promise, resolve, reject } = Promise.withResolvers();
    const finish = (ready, error) => {
      if (this.initializationWait !== wait) return;
      this.eventBus.off("pagesinit", onInitialized);
      this.initializationWait = null;
      if (large) this.pagesElement.hidden = false;
      if (error) reject(error);
      else resolve(ready);
    };
    const onInitialized = () => {
      // PDF.js normally labels all inserted page landmarks on the next
      // animation frame. Translate them while the column is still hidden
      // to avoid a second style pass over thousands of pages.
      this.pdfViewer.l10n.translate(this.viewport).then(
        () => finish(true),
        (error) => finish(false, error),
      );
    };
    const wait = { cancel: () => finish(false) };
    this.initializationWait = wait;
    this.eventBus.on("pagesinit", onInitialized);
    this.pdfViewer.setDocument(pdf);
    // setDocument synchronously releases the old pages before building
    // the new ones asynchronously. Skip layout of the temporary flat
    // column when PDF.js probes visibility just before pagesinit.
    if (this.initializationWait === wait && large) this.pagesElement.hidden = true;
    this.pdfViewer.pagesPromise?.catch((error) => finish(false, error));
    return promise;
  }

  waitForLayout(signal) {
    if (signal?.aborted) return Promise.reject(replacementCancelled());
    if (this.destroyed || this.hasLayout()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.layoutWaiters.delete(finish);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.layoutWaiters.delete(finish);
        reject(replacementCancelled());
      };
      this.layoutWaiters.add(finish);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  releaseLayoutWaiters() {
    for (const resolve of this.layoutWaiters) resolve();
    this.layoutWaiters.clear();
  }

  get paneInactive() {
    return this.element.hasAttribute("data-pane-layout-inactive");
  }

  hasLayout() {
    return (
      this.element.isConnected &&
      !this.paneInactive &&
      this.viewport.clientWidth > 0 &&
      this.viewport.clientHeight > 0
    );
  }

  get previewScale() {
    return (
      this.resizePreview.scale ?? this.adaptiveZoom.previewScale ?? this.zoomAnimation?.previewScale
    );
  }

  layoutChanged({ native = false, commitResize = false, resizeAnchor } = {}) {
    if (this.destroyed) return;
    if (!this.hasLayout()) {
      this.renderScheduler.setHidden(true);
      this.clearPointerGestures();
      this.scrollAnimation.cancel();
      this.zoomAnimation?.cancel({ redraw: false });
      this.navigationPreview.interrupt({ keepImage: this.paneInactive });
      this.adaptiveZoom.cancelScrollFit();
      this.resizePreview.cancel();
      this.frames.update();
      return;
    }
    this.pageWindow?.resume();
    this.renderScheduler.setHidden(false);
    this.navigationPreview.resume();
    this.releaseLayoutWaiters();
    if (this.resizePreview.active) return this.resizePreview.update();
    const width = this.viewport.clientWidth;
    const height = this.viewport.clientHeight;
    const resized =
      this.layoutHeight && (this.layoutWidth !== width || this.layoutHeight !== height);
    if (resized) {
      this.navigationPreview.interrupt();
      this.scrollAnimation.cancel();
      this.adaptiveZoom.didResize();
      this.zoomAnimation?.cancel();
      if (
        this.pdfDocument &&
        !this.loading &&
        this.adaptiveZoom.mode &&
        this.resizePreview.start(native)
      )
        return;
    }
    this.layoutWidth = width;
    this.layoutHeight = height;
    const shifted = this.pageLayout.adjustToWidth();
    if (!this.pdfDocument) return;
    const pending = this.pendingPage;
    this.pendingPage = null;
    if (pending?.revision === this.destinationRevision) return this.goToPage(pending.number);
    // A wheel gesture can end a window resize. Commit the visible scale
    // before calculating the next zoom factor or pointer anchor.
    if (commitResize && resized && !this.loading && this.adaptiveZoom.mode)
      return this.adaptiveZoom.update({ resizeAnchor })?.catch((error) => this.showError(error));
    this.adaptiveZoom.schedule();
    // Both a fit and a native horizontal scroll already drive PDF.js's
    // updateviewarea event. Only update explicitly if neither will do so.
    if (resized && !this.loading && (this.adaptiveZoom.mode || shifted)) return;
    this.pdfViewer.update();
  }

  observeLayout(window) {
    if (this.resizeWindow === window) return;
    this.wheelBinding?.dispose();
    this.wheelBinding = lumine.scrollbars.bindWheelInput(this.viewport, (event, canCancel) =>
      this.handleWheel(event, canCancel),
    );
    this.resizeObserver?.disconnect();
    this.pageFrameObserver?.disconnect();
    this.resizeWindow?.removeEventListener("resize", this.onWindowResize);
    this.resizeWindow = window;
    this.resizeObserver = new window.ResizeObserver((entries) => {
      if (this.resizePreview.active || entries.some(({ target }) => target !== this.pagesElement))
        this.layoutChanged();
      else if (this.zoomAnimation?.previewScale == null && this.hasLayout()) {
        this.pageLayout.adjustToWidth();
        this.adaptiveZoom.updateScrollPreview();
        this.adaptiveZoom.schedule();
      }
    });
    this.resizeObserver.observe(this.element);
    this.resizeObserver.observe(this.viewport);
    this.resizeObserver.observe(this.pagesElement);
    this.pageFrameObserver = new window.MutationObserver((records) => {
      // Reusing the same size need not produce a ResizeObserver delivery.
      // Resume pending document loads when the tab becomes visible again.
      if (records.some(({ target }) => target === this.element)) this.layoutChanged();
      else if (!this.reloadPreview.positioning && !this.pageWindow?.active) this.frames.update();
    });
    this.pageFrameObserver.observe(this.pagesElement, { childList: true });
    this.pageFrameObserver.observe(this.element, {
      attributeFilter: ["data-pane-layout-inactive"],
    });
    this.frames.update();
    // Native resizing must not wait for the pane's ResizeObserver delivery.
    window.addEventListener("resize", this.onWindowResize);
  }

  didAttachToWindow({ document }) {
    this.observeSelection(this.element.contains(document.activeElement) ? document : null);
    this.renderScheduler.reset();
    this.adaptiveZoom.cancelScrollFit();
    this.resizePreview.cancel();
    this.observeLayout(document.defaultView);
    this.styleLease?.dispose();
    this.styleLease = acquireStyles(document);
    this.layoutChanged();
    // A zoom preview suppresses PDF.js viewport notifications. Resume its
    // clock explicitly if the original window can no longer deliver frames.
    if (this.zoomAnimation?.active)
      this.emitter.emit("did-change-view", { location: this.location });
  }

  prepareWindowChange() {
    this.clearPointerGestures();
    this.navigationPreview.interrupt();
    this.adaptiveZoom.cancelScrollFit();
    this.resizePreview.cancel();
    this.cancelPendingReplacement();
    this.scrollAnimation.cancel();
    return this.captureView();
  }

  didChangeWindow() {
    this.didAttachToWindow({ document: this.element.ownerDocument });
  }

  observeFile(observation = watchFile(this.filePath)) {
    const previous = this.fileSubscriptions;
    this.fileObservation = observation;
    this.fileSubscriptions = new CompositeDisposable(
      observation,
      observation.onDidChange(() => {
        this.fileRevision++;
        this.emitter.emit("did-change-file", {
          filePath: this.filePath,
          revision: this.fileRevision,
        });
        this.scheduleRefresh();
      }),
      observation.onDidInvalidate(() => {
        this.fileRevision++;
        this.emitter.emit("did-change-file", {
          filePath: this.filePath,
          revision: this.fileRevision,
        });
        this.scheduleRefresh();
      }),
      observation.onDidError((error) => this.showError(error)),
    );
    previous?.dispose();
    observation.ready.then(
      () => {
        if (observation === this.fileObservation) this.scheduleRefresh();
      },
      () => {},
    );
  }

  getDiskFingerprint() {
    try {
      const stat = fs.statSync(this.filePath);
      return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
    } catch {
      return null;
    }
  }

  canAutoRefresh() {
    return (
      !this.destroyed &&
      !this.fileOperationDepth &&
      !this.builds.size &&
      !this.loading &&
      !this.pendingReplacement &&
      lumine.config.get(`${PACKAGE_NAME}.autoRefresh`)
    );
  }

  scheduleRefresh(failure) {
    clearTimeout(this.refreshTimer);
    if (!this.canAutoRefresh()) return;
    const fingerprint = this.getDiskFingerprint();
    if (fingerprint === this.diskFingerprint && this.fileRevision === this.loadedFileRevision)
      return;
    // A compiler can pause mid-write longer than the debounce interval.
    // Retry an unchanged output even if the final write sends no event.
    const attempt = failure?.fingerprint === fingerprint ? failure.attempt + 1 : 0;
    const delay = REFRESH_DELAYS[attempt];
    if (delay === undefined) this.showError(failure.error, { reloadFailed: true });
    const check = () => {
      if (!this.canAutoRefresh()) return;
      if (this.getDiskFingerprint() !== fingerprint) return this.scheduleRefresh();
      // Stop parsing a persistently invalid snapshot. Only check its metadata
      // until the output changes or the watcher takes over again.
      if (delay === undefined) {
        this.refreshTimer = setTimeout(check, FAILED_REFRESH_CHECK_INTERVAL);
        return;
      }
      if (fingerprint) void this.reload({ refresh: { fingerprint, attempt } }).catch(() => {});
      else {
        this.emitter.emit("did-change-file-state", "removed");
        this.statusElement.textContent =
          "The PDF file was removed. The loaded document remains open.";
        this.statusElement.hidden = false;
      }
    };
    this.refreshTimer = setTimeout(check, delay ?? FAILED_REFRESH_CHECK_INTERVAL);
  }

  publishAddress(oldURI, pathChanged) {
    const newURI = this.getURI();
    if (pathChanged) {
      this.emitter.emit("did-change-path", this.filePath);
      this.emitter.emit("did-change-title");
    }
    if (!this.destroyed && this.getURI() === newURI)
      this.emitter.emit("did-change-uri", { oldURI, newURI });
  }

  setPath(nextPath, hash = this.hash) {
    if (this.destroyed) return;
    this.cancelPendingReplacement();
    if (this.filePath === nextPath) return;
    const oldURI = this.getURI();
    this.cancelInverseSearch();
    this.observeFile(watchFile(nextPath));
    this.filePath = nextPath;
    this.hash = hash;
    this.buildTarget = null;
    this.publishAddress(oldURI, true);
  }

  isSameFile(nextPath) {
    return process.platform === "win32"
      ? path.resolve(this.filePath).toLowerCase() === path.resolve(nextPath).toLowerCase()
      : path.resolve(this.filePath) === path.resolve(nextPath);
  }

  setFile(nextPath, hash = "") {
    if (this.destroyed) return Promise.resolve();
    if (this.isSameFile(nextPath)) {
      this.cancelPendingReplacement();
      if (hash === this.hash) return this.whenReady();
      const oldURI = this.getURI();
      const revision = ++this.destinationRevision;
      this.hash = hash;
      this.publishAddress(oldURI, false);
      return this.whenReady().then(() => {
        // A URI observer can select another fragment before readiness settles.
        if (!this.destroyed && this.destinationRevision === revision) return this.applyHash(hash);
      });
    }
    const { scaleValue, zoomMode, rotation } = this.captureView();
    this.setPath(nextPath, hash);
    if (this.destroyed || this.filePath !== nextPath) return Promise.resolve();
    this.openPromise = this.load({ scaleValue, zoomMode, rotation });
    this.openPromise.catch(() => {});
    return this.openPromise;
  }

  captureView() {
    const buildTarget = this.getBuildTarget?.() ?? this.buildTarget;
    const location = this.pendingPage?.revision === this.destinationRevision ? null : this.location;
    return {
      page: this.getCurrentPage(),
      scaleValue:
        this.adaptiveZoom.mode || this.pdfViewer?.currentScaleValue || this.initialState.scaleValue,
      zoomMode: this.zoomMode,
      rotation: this.pdfViewer?.pagesRotation || 0,
      positionPage: location?.pageNumber,
      left: location?.left,
      top: location?.top,
      buildTarget: buildTarget
        ? { providerId: buildTarget.providerId, filePath: buildTarget.filePath }
        : null,
    };
  }

  getViewState() {
    return {
      page: this.getCurrentPage(),
      pageCount: this.getPageCount(),
      scale: this.pdfViewer?.currentScale || 1,
      displayScale:
        this.resizePreview.scale ??
        this.adaptiveZoom.previewScale ??
        this.zoomAnimation?.targetScale ??
        this.pdfViewer?.currentScale ??
        1,
      scaleValue: this.adaptiveZoom.mode || this.pdfViewer?.currentScaleValue || "auto-width",
      zoomMode: this.zoomMode,
      rotation: this.pdfViewer?.pagesRotation || 0,
      loading: this.loading,
      error: this.error,
      tool: this.tool,
    };
  }

  getCurrentPage() {
    if (this.pendingPage?.revision === this.destinationRevision) return this.pendingPage.number;
    return this.adaptiveZoom.pageNumber ?? (this.pdfViewer?.currentPageNumber || 1);
  }

  get zoomMode() {
    return this.adaptiveZoom.mode === "auto-width" ? "auto-width" : null;
  }
  getPageCount() {
    return this.pdfDocument?.numPages || 0;
  }
  getMetadata(options) {
    return require("./metadata").getMetadata(this, options);
  }
  onDidChangeMetadata(callback) {
    const invalidate = () => callback();
    return new CompositeDisposable(this.onDidLoad(invalidate), this.onDidChangePath(invalidate));
  }
  getPath() {
    return this.filePath;
  }
  getURI() {
    return `${this.filePath}${this.hash}`;
  }
  getTitle() {
    return path.basename(this.filePath);
  }
  getElement() {
    return this.element;
  }
  getFileState() {
    return this.getDiskFingerprint() ? "unmodified" : "removed";
  }
  isModified() {
    return false;
  }
  getPaneItemCopyState() {
    return { ...this.serialize(), tag: null };
  }
  copy() {
    return this.createCopy
      ? this.createCopy(this.captureView())
      : new PdfView(this.filePath, this.hash, this.captureView());
  }
  serialize() {
    return {
      deserializer: "pdf-view",
      filePath: this.filePath,
      hash: this.hash,
      tag: this.integrationTag,
      state: this.captureView(),
    };
  }
  onDidLoad(callback) {
    return this.emitter.on("did-load", callback);
  }
  onDidChangeView(callback) {
    return this.emitter.on("did-change-view", callback);
  }
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }
  onDidDispose(callback) {
    return this.onDidDestroy(callback);
  }
  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }
  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }
  onDidChangeURI(callback) {
    return this.emitter.on("did-change-uri", callback);
  }
  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }
  onDidChangeFile(callback) {
    return this.emitter.on("did-change-file", callback);
  }
  getSearchAdapter() {
    this.initializeRuntime();
    return this.searchAdapter;
  }

  observeSelection(document) {
    if (this.selectionDocument === document) return;
    this.selectionDocument?.removeEventListener("selectionchange", this.invalidateSelection);
    this.selectionDocument = document;
    document?.addEventListener("selectionchange", this.invalidateSelection);
  }

  focus() {
    if (this.destroyed || this.paneInactive) return;
    this.viewport.focus({ preventScroll: true });
  }

  preservePageFocus() {
    // PDF.js replaces focused text and annotation layers while scaling.
    // Keep document focus on the stable viewport before removing those nodes.
    if (this.pagesElement.contains(this.element.ownerDocument.activeElement)) this.focus();
  }

  activate(event) {
    const pane = lumine.workspace.paneForItem(this);
    pane?.activate();
    pane?.activateItem(this);
    if (!event.target.closest("button, input, select, textarea, a")) this.focus();
  }

  goToPage(page, { search = false } = {}) {
    const value = Number(page);
    if (!this.pdfDocument || !Number.isInteger(value)) return;
    const pdf = this.pdfDocument;
    const pageNumber = Math.max(1, Math.min(value, pdf.numPages));
    const pageView = this.pdfViewer.getPageView(pageNumber - 1);
    if (!pageView) return;
    // A hidden pane has no usable offsets. Its suppressed render queue
    // cannot retire placeholder elements either. Keep only the last jump.
    if (this.renderScheduler.suspended && this.pageWindow.active && !search) {
      this.pendingPage = { number: pageNumber, revision: ++this.destinationRevision };
      return;
    }
    this.renderScheduler.reset();
    this.scrollAnimation.cancel();
    const revision = ++this.destinationRevision;
    this.interruptZoom({ navigating: true });
    this.navigationPreview.begin(pageNumber, { search });
    // Resetting currentPageNumber scrolls even a mounted result to page top.
    // Let the highlighter apply the requested scroll zone from the live offset.
    if (search && pageNumber === this.getCurrentPage() && pageView.textLayer?.highlighter.enabled)
      return;
    this.adaptiveZoom.selectPage(pageNumber);
    const offset = this.pageLayout.scrollToPage(pageNumber);
    this.adaptiveZoom.rememberScroll();
    if (this.adaptiveZoom.mode) {
      // A manual zoom can supersede a fit while the page geometry is pending.
      // Publish the jump before PDF.js reuses its location on the next scale.
      this.pdfViewer.update();
      const position = this.adaptiveZoom.update()?.catch((error) => {
        if (this.destinationRevision === revision) this.showError(error);
      });
      this.navigationPreview.pageMoved(revision, position);
      return position;
    }
    const { scrollLeft, scrollTop } = this.viewport;
    const valid = () =>
      !this.destroyed && this.pdfDocument === pdf && this.destinationRevision === revision;
    // Scroll immediately to the placeholder. When the real size arrives, use
    // the horizontal offset from before the jump if the user is still there.
    const position = pageView.pdfPage
      ? undefined
      : pdf
          .getPage(pageNumber)
          .then((pdfPage) => {
            if (!valid()) return;
            const stayed =
              this.viewport.scrollTop === scrollTop && this.viewport.scrollLeft === scrollLeft;
            if (!pageView.pdfPage) pageView.setPdfPage(pdfPage);
            if (
              !stayed ||
              this.zoomAnimation.active ||
              this.scrollAnimation.active ||
              this.pageScroller?.active
            )
              return;
            this.pageLayout.adjustToWidth();
            this.pageLayout.alignPage(pageNumber, this.pageLayout.middle + offset);
            this.pdfViewer.update();
          })
          .catch((error) => {
            if (valid()) this.showError(error);
          });
    this.pdfViewer.update();
    this.navigationPreview.pageMoved(revision, position);
    return position;
  }

  async ensurePageGeometry(pageNumber) {
    const view = this.pdfViewer.getPageView(pageNumber - 1);
    if (!view || view.pdfPage) return view?.pdfPage;
    const page = await this.pdfDocument.getPage(pageNumber);
    if (view !== this.pdfViewer.getPageView(pageNumber - 1)) return;
    if (!view.pdfPage) view.setPdfPage(page);
    return page;
  }

  setScale(value, { smooth = false, origin } = {}) {
    if (!this.pdfDocument || this.destroyed) return;
    const mode = adaptiveMode(value);
    const scale = value === "page-actual" ? 1 : Number(value);
    if (!mode && (!Number.isFinite(scale) || scale < 0.1 || scale > 10)) return;
    this.navigationPreview.interrupt();
    this.renderScheduler.reset();
    this.scrollAnimation.cancel();
    if (smooth && this.adaptiveZoom.previewScale != null) this.adaptiveZoom.update();
    this.preservePageFocus();
    const previewing = this.previewScale != null;
    if (mode || !smooth) this.zoomAnimation.cancel({ redraw: false });
    this.adaptiveZoom.setMode(mode, this.getCurrentPage(), { followingFocus: Boolean(mode) });
    let result;
    if (mode) result = this.adaptiveZoom.update({ smooth, recenter: true });
    else if (smooth) result = this.zoomAnimation.to(scale, { origin });
    else {
      const previous = this.pdfViewer.currentScale;
      this.pdfViewer.currentScaleValue = scale;
      // PDF.js skips update() for an unchanged scale, but the preview may
      // have exposed a different set of pages and suspended their rendering.
      if (previewing && previous === this.pdfViewer.currentScale) this.pdfViewer.update();
    }
    this.toolbar.update();
    this.emitter.emit("did-change-view", { zoomMode: this.zoomMode });
    return result;
  }

  setAutoWidth(options) {
    return this.setScale("auto-width", options);
  }

  stopAdaptiveZoom() {
    if (!this.pdfDocument || this.destroyed || !this.adaptiveZoom.mode) return;
    if (this.adaptiveZoom.previewScale != null) this.adaptiveZoom.update();
    this.clearMiddleScrollGesture();
    this.adaptiveZoom.setMode(null);
    this.zoomAnimation.cancel();
    this.toolbar.update();
    this.emitter.emit("did-change-view", { zoomMode: null });
  }

  canScrollHorizontally(delta) {
    if (!Number.isFinite(delta) || delta === 0) return false;
    const { scrollLeft, scrollWidth, clientWidth } = this.viewport;
    return delta < 0 ? scrollLeft > 0 : scrollLeft < scrollWidth - clientWidth;
  }

  watchHorizontalScrollGesture() {
    this.finishHorizontalScrollGesture();
    if (!this.adaptiveZoom.mode) return;
    this.clearHorizontalScrollGesture();
    const window = this.viewport.ownerDocument.defaultView;
    const gesture = {
      left: this.viewport.scrollLeft,
      revision: this.adaptiveZoom.revision,
      window,
    };
    this.horizontalScrollGesture = gesture;
    // Native wheel movement may arrive after the first visual frame.
    gesture.timeout = window.setTimeout(() => {
      if (this.horizontalScrollGesture === gesture) this.horizontalScrollGesture = null;
    }, 250);
  }

  clearHorizontalScrollGesture() {
    const gesture = this.horizontalScrollGesture;
    if (!gesture) return;
    gesture.window.clearTimeout(gesture.timeout);
    this.horizontalScrollGesture = null;
  }

  finishHorizontalScrollGesture() {
    const gesture = this.horizontalScrollGesture;
    if (!gesture) return;
    if (this.destroyed || gesture.revision !== this.adaptiveZoom.revision) {
      this.clearHorizontalScrollGesture();
      return;
    }
    if (this.viewport.scrollLeft === gesture.left) return;
    this.clearHorizontalScrollGesture();
    this.stopAdaptiveZoom();
  }

  watchMiddleScrollGesture(event) {
    this.clearMiddleScrollGesture();
    const document = this.viewport.ownerDocument;
    const controller = new AbortController();
    this.middleScrollController = controller;
    const options = { capture: true, signal: controller.signal };
    const { pointerId, clientX } = event;
    const { scrollLeft, scrollTop } = this.viewport;
    let released = false;
    const finish = () => {
      this.finishHorizontalScrollGesture();
      this.clearMiddleScrollGesture();
    };

    // Chromium can keep autoscrolling after the first middle-button release.
    // Observe later pointer moves because native autoscroll sends no wheel events.
    document.addEventListener(
      "pointermove",
      (move) => {
        if (move.pointerId === pointerId && this.canScrollHorizontally(move.clientX - clientX))
          this.watchHorizontalScrollGesture();
      },
      options,
    );
    document.addEventListener("pointerdown", finish, options);
    document.addEventListener(
      "pointerup",
      (up) => {
        if (up.pointerId !== pointerId) return;
        if (
          up.button !== 1 ||
          released ||
          this.viewport.scrollLeft !== scrollLeft ||
          this.viewport.scrollTop !== scrollTop
        )
          finish();
        else released = true;
      },
      options,
    );
    document.addEventListener("pointercancel", finish, options);
    document.addEventListener(
      "keydown",
      (key) => {
        if (key.key === "Escape") finish();
      },
      options,
    );
    document.defaultView.addEventListener("blur", finish, { signal: controller.signal });
  }

  clearMiddleScrollGesture() {
    this.middleScrollController?.abort();
    this.middleScrollController = null;
  }

  clearPointerGestures() {
    this.endPan();
    this.clearMiddleScrollGesture();
    this.clearHorizontalScrollGesture();
  }

  executeCommand(command, event) {
    if (command === "refresh") return this.reload();
    if (command === "synctex") return this.syncToSource();
    if (command === "copy") return this.copyText();
    if (!this.pdfDocument) return;
    if (command.startsWith("scroll-step-")) {
      return this.pageScroller?.scroll(event, command.startsWith("scroll-step-up") ? -1 : 1, {
        precise: command.endsWith("-precisely"),
      });
    }
    const preset = ZOOM_MODES.find((candidate) => candidate.command === command);
    if (preset) {
      if (this.adaptiveZoom.mode !== preset.value)
        return this.setScale(preset.value, { smooth: true });
      return;
    }
    const previousTool = this.tool;
    switch (command) {
      case "previous-page":
        return this.goToPage(this.getCurrentPage() - 1);
      case "next-page":
        return this.goToPage(this.getCurrentPage() + 1);
      case "first-page":
        return this.goToPage(1);
      case "last-page":
        return this.goToPage(this.getPageCount());
      case "zoom-in":
        return this.zoomBy(1.1);
      case "zoom-out":
        return this.zoomBy(1 / 1.1);
      case "zoom-next-level":
        return this.zoomToLevel(1);
      case "zoom-previous-level":
        return this.zoomToLevel(-1);
      case "zoom-100":
        return this.setScale(1, { smooth: true });
      case "rotate-clockwise":
        return this.rotate(90);
      case "rotate-counterclockwise":
        return this.rotate(270);
      case "select-tool":
        this.endPan();
        this.tool = "select";
        break;
      case "hand-tool":
        this.tool = "hand";
        break;
      case "scroll-up":
        return this.scrollBy({ top: -this.viewport.clientHeight / 10 });
      case "scroll-down":
        return this.scrollBy({ top: this.viewport.clientHeight / 10 });
      case "scroll-left":
        return this.scrollBy({ left: -this.viewport.clientWidth / 10 });
      case "scroll-right":
        return this.scrollBy({ left: this.viewport.clientWidth / 10 });
      case "page-up":
        this.interruptZoom();
        this.scrollAnimation.cancel();
        return this.viewport.scrollBy({ top: -this.viewport.clientHeight * 0.9 });
      case "page-down":
        this.interruptZoom();
        this.scrollAnimation.cancel();
        return this.viewport.scrollBy({ top: this.viewport.clientHeight * 0.9 });
    }
    this.element.dataset.tool = this.tool;
    this.toolbar.update();
    if (this.tool !== previousTool) this.emitter.emit("did-change-view", { tool: this.tool });
  }

  handleWheel(event, canCancel = event.cancelable) {
    const zoom = event.ctrlKey || event.metaKey;
    if (event.defaultPrevented || (!event.deltaY && (zoom || !event.deltaX))) return;
    if (!zoom) {
      this.finishHorizontalScrollGesture?.();
      this.interruptZoom?.();
      const multiplier = event.altKey
        ? (lumine.config.get("core.altWheelScrollMultiplier") ?? 8)
        : 1;
      if (event.altKey && multiplier > 1 && canCancel && this.pdfDocument && !this.destroyed) {
        return this.fastScroll(event, multiplier);
      }
      if (this.adaptiveZoom?.mode) {
        const horizontal =
          event.deltaX || (event.shiftKey && process.platform !== "darwin" ? event.deltaY : 0);
        if (this.canScrollHorizontally(horizontal)) this.watchHorizontalScrollGesture();
      }
      this.scrollAnimation?.cancel();
      return;
    }
    if (!canCancel || !this.pdfDocument || this.destroyed) return;
    const pixels =
      event.deltaY *
      (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1);
    // Applying a factor of one would drop Auto Width and reset pending renders.
    if (!Number.isFinite(pixels) || pixels === 0) return;
    event.preventDefault();
    return this.zoomBy(Math.exp(-pixels * 0.002), [event.clientX, event.clientY]);
  }

  fastScroll(event, multiplier) {
    const viewport = this.viewport;
    let left = event.deltaX;
    let top = event.deltaY;
    if (event.deltaMode === 1) {
      left *= 16;
      top *= 16;
    } else if (event.deltaMode === 2) {
      left *= viewport.clientWidth;
      top *= viewport.clientHeight;
    }
    // Match Chromium's unmodified path for horizontal and diagonal gestures.
    if (process.platform !== "darwin" && event.shiftKey && !left) [left, top] = [top, 0];
    const animation = this.scrollAnimation;
    const canScroll = (delta, position, target, maximum) =>
      (delta < 0 && (position > 0 || (animation.active && target > 0))) ||
      (delta > 0 && (position < maximum || (animation.active && target < maximum)));
    if (
      !canScroll(
        left,
        viewport.scrollLeft,
        animation.targetLeft,
        viewport.scrollWidth - viewport.clientWidth,
      ) &&
      !canScroll(
        top,
        viewport.scrollTop,
        animation.targetTop,
        viewport.scrollHeight - viewport.clientHeight,
      )
    ) {
      this.scrollAnimation.cancel();
      return;
    }
    event.preventDefault();
    return this.scrollBy({ left: left * multiplier, top: top * multiplier }, { fractional: true });
  }

  zoomBy(factor, origin) {
    this.resizePreview.finishWindowResize();
    const scale =
      this.zoomAnimation.targetScale ??
      this.adaptiveZoom.previewScale ??
      this.pdfViewer.currentScale;
    return this.setScale(Math.max(0.1, Math.min(10, scale * factor)), { smooth: true, origin });
  }

  scrollBy(delta, options) {
    this.pageScroller?.interrupt();
    this.interruptZoom();
    if (this.adaptiveZoom.mode && this.canScrollHorizontally(delta.left)) this.stopAdaptiveZoom();
    this.preservePageFocus();
    return this.scrollAnimation.by(delta, options);
  }

  interruptZoom({ navigating = false } = {}) {
    if (!navigating) {
      this.resizePreview.finishWindowResize();
      this.navigationPreview.interrupt();
    }
    const interruptedFit =
      this.adaptiveZoom.mode && (this.zoomAnimation?.active || this.resizePreview.active);
    // A final wheel event at the scroll limit may not cause another scroll.
    this.adaptiveZoom.invalidate({ scrolling: true });
    this.zoomAnimation?.cancel();
    if (interruptedFit) this.adaptiveZoom.schedule();
  }

  rotate(increment) {
    this.scrollAnimation.cancel();
    if (this.adaptiveZoom.previewScale != null) this.adaptiveZoom.update();
    this.interruptZoom();
    const pageNumber = this.getCurrentPage();
    const page = this.pdfViewer.getPageView(pageNumber - 1);
    const anchor =
      this.adaptiveZoom.mode && page?.pdfPage
        ? this.adaptiveZoom.captureAnchor(page, pageNumber)
        : null;
    this.pdfViewer.pagesRotation = (this.pdfViewer.pagesRotation + increment) % 360;
    if (anchor) this.zoomAnimation.restoreAnchor(anchor);
    this.adaptiveZoom.rememberScroll();
    return this.adaptiveZoom.update();
  }

  zoomToLevel(direction) {
    this.resizePreview.finishWindowResize();
    const scale =
      this.zoomAnimation.targetScale ??
      this.adaptiveZoom.previewScale ??
      this.pdfViewer.currentScale;
    const next =
      direction > 0
        ? ZOOM_LEVELS.find((value) => value > scale + 1e-8)
        : ZOOM_LEVELS.findLast((value) => value < scale - 1e-8);
    if (next !== undefined) return this.setScale(next, { smooth: true });
  }

  startPan(event) {
    if (this.pan || this.destroyed || event.defaultPrevented) return;
    const owner = this.viewport.ownerDocument.defaultView;
    const generation = this.generation;
    const current = () =>
      !this.destroyed &&
      this.generation === generation &&
      this.viewport.ownerDocument.defaultView === owner &&
      this.hasLayout();
    this.scrollAnimation.cancel();
    this.interruptZoom();
    if (!current()) return;
    if (
      event.button === 1 &&
      this.adaptiveZoom.mode &&
      !event.defaultPrevented &&
      !event.target.closest("a, button, input, select, textarea, [contenteditable]")
    )
      this.watchMiddleScrollGesture(event);
    if (
      event.button !== 0 ||
      this.tool !== "hand" ||
      event.target.closest("a, input, button, select, textarea, [contenteditable]")
    )
      return;
    // Cancelling pointerdown suppresses mousedown, including pane activation.
    event.preventDefault();
    this.activate(event);
    if (!current() || this.tool !== "hand") return;
    try {
      this.viewport.setPointerCapture(event.pointerId);
    } catch (error) {
      // The pointer can be retired while a pending zoom settles.
      if (error.name === "NotFoundError") return;
      throw error;
    }
    if (!current() || this.tool !== "hand") {
      if (this.viewport.hasPointerCapture(event.pointerId))
        this.viewport.releasePointerCapture(event.pointerId);
      return;
    }
    const stop = () => this.endPan();
    const { scrollLeft: left, scrollTop: top } = this.viewport;
    this.pan = {
      owner,
      stop,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left,
      top,
      lastLeft: left,
      lastTop: top,
    };
    owner.addEventListener("blur", stop);
    this.element.classList.add("is-panning");
  }

  movePan(event) {
    const pan = this.pan;
    if (!pan || pan.pointerId !== event.pointerId) return;
    if (
      !(event.buttons & 1) ||
      !this.element.isConnected ||
      this.paneInactive ||
      pan.owner !== this.viewport.ownerDocument.defaultView
    )
      return this.endPan();
    this.applyPan(pan, event);
  }

  applyPan(pan, event) {
    // Wheel and keyboard scrolling can move the page under a held hand.
    // Rebase at the last pointer on each changed axis. Never write the
    // stationary axis: even a same-position write can interrupt native motion.
    const dx = pan.x - event.clientX;
    const dy = pan.y - event.clientY;
    if (!dx && !dy) return;
    const { scrollLeft: left, scrollTop: top } = this.viewport;
    if (dx) {
      pan.x = event.clientX;
      pan.left = (left === pan.lastLeft ? pan.left : left) + dx;
      this.viewport.scrollLeft = pan.left;
      pan.lastLeft = this.viewport.scrollLeft;
    }
    if (dy) {
      pan.y = event.clientY;
      pan.top = (top === pan.lastTop ? pan.top : top) + dy;
      this.viewport.scrollTop = pan.top;
      pan.lastTop = this.viewport.scrollTop;
    }
    if (dx && pan.lastLeft !== left) this.stopAdaptiveZoom();
  }

  handleScrollbarGesture(event) {
    if (!this.adaptiveZoom.mode) return;
    const track = event.target.closest?.(".lumine-scrollbar.horizontal");
    if (
      !track ||
      (event.type === "pointerdown" ? event.button !== 0 : !track.classList.contains("is-dragging"))
    )
      return;
    this.watchHorizontalScrollGesture();
  }

  endPan(event) {
    const pan = this.pan;
    if (!pan || (event && event.pointerId !== pan.pointerId)) return;
    if (event?.type === "lostpointercapture" && event.target !== this.viewport) return;
    if (event?.type === "pointerup") {
      if (event.button !== 0 && event.buttons & 1) return;
      if (event.button === 0 && this.hasLayout()) this.applyPan(pan, event);
      if (this.pan !== pan) return;
    }
    this.pan = null;
    pan.owner.removeEventListener("blur", pan.stop);
    this.element.classList.remove("is-panning");
    if (this.viewport.hasPointerCapture(pan.pointerId))
      this.viewport.releasePointerCapture(pan.pointerId);
  }

  getSelectedText() {
    const selection = this.element.ownerDocument.getSelection();
    if (!selection?.anchorNode || !this.pagesElement.contains(selection.anchorNode)) return "";
    return selection.toString();
  }

  copyText() {
    const text = this.getSelectedText();
    if (text) lumine.clipboard.write(text);
  }

  captureContext(event) {
    this.contextPosition = null;
    if (this.previewPages) return;
    const page = event.target.closest(".page[data-page-number]");
    if (!page || !this.pagesElement.contains(page)) return;
    const pageNumber = Number(page.dataset.pageNumber);
    const viewport = this.pdfViewer.getPageView(pageNumber - 1)?.viewport;
    if (!viewport) return;
    const bounds = page.getBoundingClientRect();
    const [x, y] = viewport.convertToPdfPoint(
      ((event.clientX - bounds.left) * viewport.width) / bounds.width,
      ((event.clientY - bounds.top) * viewport.height) / bounds.height,
    );
    this.contextPosition = {
      page: pageNumber,
      x: x - viewport.viewBox[0],
      y: viewport.viewBox[3] - y,
    };
    lumine.commands.invalidateAvailability();
  }

  canSyncToSource() {
    return Boolean(this.contextPosition && this.getSyncTex?.()?.syncToSource);
  }

  cancelInverseSearch() {
    this.inverseSearch?.abort();
  }

  async syncToSource() {
    const position = this.contextPosition;
    const service = this.getSyncTex?.();
    if (!position || !service?.syncToSource) return;
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(this);
    if (pane?.getActiveItem() !== this) return;
    this.cancelInverseSearch();
    const controller = new AbortController();
    this.inverseSearch = controller;
    const container = pane.getContainer();
    const focus = workspace.capturePaneActivation(container.getActivePane());
    const signal = AbortSignal.any([controller.signal, focus.signal]);
    const generation = this.generation;
    const isCurrent = () =>
      !signal.aborted &&
      !this.destroyed &&
      this.inverseSearch === controller &&
      this.generation === generation &&
      this.getSyncTex?.() === service &&
      pane.getContainer() === container &&
      pane.getActiveItem() === this &&
      focus.isCurrent();
    // The active pane used for workspace presentation can be the source
    // sibling. The PDF still has to remain active in its own invoking pane.
    const ownership = new CompositeDisposable(
      pane.onDidChangeActiveItem((item) => {
        if (item !== this) controller.abort();
      }),
      pane.onDidChangeWindow(() => controller.abort()),
      pane.onWillDestroy(() => controller.abort()),
    );
    const cancelled = Promise.withResolvers();
    const onAbort = () => cancelled.resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!isCurrent()) return;
      const result = await Promise.race([
        service.syncToSource(this.filePath, position.page, position.x, position.y, { signal }),
        cancelled.promise,
      ]);
      if (!result?.file || !isCurrent()) return;
      return await workspace.open(result.file, {
        pane,
        split: "left",
        searchAllPanes: "window",
        reuseSplitSibling: true,
        initialLine: Math.max(0, result.line - 1),
        initialColumn: Math.max(0, result.column || 0),
        activation: { signal, isCurrent },
      });
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      if (this.inverseSearch === controller) this.inverseSearch = null;
      signal.removeEventListener("abort", onAbort);
      ownership.dispose();
      focus.dispose();
    }
  }

  scrollToDestination(destination, options) {
    const { signal } = options ?? {};
    if (signal?.aborted) return Promise.resolve(false);
    const dest = destination?.dest ?? destination;
    const generation = this.generation;
    const revision = ++this.destinationRevision;
    return this.whenReady().then(() => {
      if (
        signal?.aborted ||
        this.destroyed ||
        generation !== this.generation ||
        revision !== this.destinationRevision
      )
        return false;
      this.scrollAnimation.cancel();
      return this.navigateToDestination(dest, options);
    });
  }

  async applyHash(hash) {
    const value = hash.replace(/^#/, "");
    if (!value) return;
    const params = new URLSearchParams(value);
    const destination = namedDestination(value, params);
    if (!value.includes("=")) return this.navigateToDestination(destination);
    params.delete("nameddest");
    if (params.has("zoom") || params.has("page")) {
      this.scrollAnimation.cancel();
      const pdf = this.pdfDocument;
      const revision = ++this.destinationRevision;
      const pageNumber = params.has("page")
        ? Number(params.get("page")) | 0 || 1
        : this.getCurrentPage();
      this.navigationPreview.hold(revision);
      try {
        if (pageNumber > 0 && pageNumber <= this.getPageCount())
          await this.ensurePageGeometry(pageNumber);
        if (this.destroyed || this.pdfDocument !== pdf || this.destinationRevision !== revision)
          return;
        this.interruptZoom({ navigating: true });
        const explicitZoom = params.has("zoom");
        this.navigationPreview.begin(pageNumber);
        if (explicitZoom) this.adaptiveZoom.setMode(null);
        else if (pageNumber > 0 && pageNumber <= this.getPageCount())
          this.adaptiveZoom.selectPage(pageNumber);
        this.pageLayout.adjustToWidth();
        const { scrollLeft } = this.viewport;
        this.linkService.setHash(params.toString());
        if (!explicitZoom) this.pageLayout.alignPage(pageNumber, scrollLeft);
        this.adaptiveZoom.rememberScroll();
        await this.adaptiveZoom.update();
        if (this.destroyed || this.pdfDocument !== pdf || this.destinationRevision !== revision)
          return;
        this.pdfViewer.update();
      } finally {
        this.navigationPreview.positioned(revision);
      }
    }
    if (destination) return this.navigateToDestination(destination);
  }

  async navigateToDestination(destination, { destinationMode, signal } = {}) {
    const pdf = this.pdfDocument;
    if (!pdf || this.destroyed || signal?.aborted) return false;
    const generation = this.generation;
    const revision = ++this.destinationRevision;
    const valid = () =>
      !signal?.aborted &&
      !this.destroyed &&
      this.pdfDocument === pdf &&
      this.generation === generation &&
      this.destinationRevision === revision;
    this.navigationPreview.hold(revision, signal);
    this.interruptZoom({ navigating: true });
    this.scrollAnimation.cancel();
    try {
      let destinations = this.destinations.get(pdf);
      if (!destinations) this.destinations.set(pdf, (destinations = new Map()));
      let explicit;
      if (typeof destination === "string") {
        if (!destinations.has(destination))
          destinations.set(destination, pdf.getDestination(destination));
        explicit = await destinations.get(destination);
      } else explicit = await destination;
      if (!valid() || !Array.isArray(explicit)) return false;
      const reference = explicit[0];
      let pageNumber;
      if (Number.isInteger(reference)) pageNumber = reference + 1;
      else if (reference && typeof reference === "object")
        pageNumber = pdf.cachedPageNumber(reference) || (await pdf.getPageIndex(reference)) + 1;
      if (!valid() || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages)
        return false;
      await this.ensurePageGeometry(pageNumber);
      if (!valid()) return false;
      this.renderScheduler.reset();
      this.navigationPreview.begin(pageNumber);
      this.pageLayout.adjustToWidth();
      if (this.adaptiveZoom.mode) {
        this.adaptiveZoom.selectPage(pageNumber);
        this.pageLayout.scrollToPage(pageNumber);
        this.adaptiveZoom.rememberScroll();
        await this.adaptiveZoom.update();
        if (!valid()) return false;
      } else if (destinationMode === "page") this.pageLayout.scrollToPage(pageNumber);
      if (destinationMode !== "page") {
        this.pdfViewer.scrollPageIntoView({
          pageNumber,
          destArray: explicit,
          ignoreDestinationZoom: true,
        });
        if (this.adaptiveZoom.mode && this.adaptiveZoom.mode !== "page-height")
          this.pageLayout.alignPage(pageNumber);
      }
      this.adaptiveZoom.rememberScroll();
      this.pdfViewer.update();
      return valid();
    } catch (error) {
      if (valid()) throw error;
      return false;
    } finally {
      this.navigationPreview.positioned(revision, signal);
    }
  }

  scrollToPosition(page, x, y, { signal } = {}) {
    if (!Number.isInteger(page) || page < 1) return;
    return this.scrollToDestination([page - 1, { name: "XYZ" }, x, y, null], { signal });
  }

  showPassword(updatePassword, reason, cancelOpening) {
    this.closePassword();
    const doc = this.element.ownerDocument;
    const form = doc.createElement("form");
    form.className = "pdf-view-password";
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-label", "PDF password");
    const dialog = doc.createElement("div");
    dialog.className = "pdf-view-password-dialog dialog-form";
    const header = doc.createElement("header");
    header.className = "dialog-header";
    const title = doc.createElement("h2");
    title.className = "dialog-title";
    title.textContent = "PDF Password";
    header.append(title);
    const status = doc.createElement("div");
    status.className = `dialog-status${reason === 2 ? " text-error" : ""}`;
    status.setAttribute("role", reason === 2 ? "alert" : "status");
    status.textContent =
      reason === 2 ? "Incorrect password. Try again." : "Enter the document password.";
    const field = doc.createElement("div");
    field.className = "dialog-field";
    const label = doc.createElement("label");
    label.className = "dialog-label";
    label.textContent = "Document password";
    const editor = lumine.workspace.buildTextEditor({ mini: true });
    const input = editor.getElement();
    input.setAttribute("aria-label", "Document password");
    const updateMask = () => {
      input.style.webkitTextSecurity = editor.getBuffer().getLength() > 0 ? "disc" : "none";
    };
    updateMask();
    label.addEventListener("click", () => input.focus());
    field.append(label, input);
    const footer = doc.createElement("div");
    footer.className = "dialog-footer dialog-actions";
    const submit = doc.createElement("button");
    submit.className = "btn btn-primary";
    submit.textContent = "Open";
    submit.type = "submit";
    const cancel = doc.createElement("button");
    cancel.className = "btn";
    cancel.textContent = "Cancel";
    cancel.type = "button";
    const cancelPassword = () => {
      if (this.passwordElement !== form) return;
      if (cancelOpening) cancelOpening();
      else void this.candidate?.destroy();
      this.closePassword();
    };
    const confirmPassword = () => {
      if (this.passwordElement !== form) return;
      const password = editor.getText();
      this.closePassword();
      updatePassword(password);
    };
    cancel.addEventListener("click", cancelPassword);
    footer.append(cancel, submit);
    dialog.append(header, status, field, footer);
    form.append(dialog);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      confirmPassword();
    });
    this.passwordElement = form;
    this.passwordEditor = editor;
    this.passwordDisposables = new CompositeDisposable(
      lumine.textEditors.add(editor, { role: "input" }),
      editor.getBuffer().onDidChangeText(updateMask),
      lumine.commands.add(form, {
        "core:confirm": (event) => {
          event.stopPropagation();
          confirmPassword();
        },
        "core:cancel": (event) => {
          event.stopPropagation();
          cancelPassword();
        },
      }),
    );
    this.element.append(form);
    input.focus();
    return form;
  }

  closePassword() {
    this.passwordDisposables?.dispose();
    this.passwordDisposables = null;
    this.passwordEditor?.destroy();
    this.passwordEditor = null;
    this.passwordElement?.remove();
    this.passwordElement = null;
  }

  showError(error, options) {
    this.navigationPreview.interrupt();
    this.error = error;
    this.updateStatus(options);
  }

  updateStatus({ reloadFailed = false } = {}) {
    const showLoading = !this.error && this.loading && !this.pdfDocument;
    // Generic loading selectors from other packages can invalidate every
    // page when this state changes. Scope it to the PDF surface.
    this.element.toggleAttribute("data-pdf-view-loading", showLoading);
    if (showLoading) this.pageClip.setAttribute("aria-hidden", "true");
    else if (!this.previewPages) this.pageClip.removeAttribute("aria-hidden");
    this.statusElement.textContent = this.error
      ? reloadFailed
        ? `Could not reload PDF. Showing the previous version.\n${this.error.message}`
        : `Could not load PDF: ${this.error.message}`
      : showLoading
        ? "Loading PDF…"
        : "";
    this.statusElement.hidden = !this.statusElement.textContent;
    this.toolbar.update();
    lumine.commands.invalidateAvailability();
  }

  destroy() {
    if (this.destroyed) return this.destroyPromise;
    const pending = this.pendingReplacement;
    this.cancelPendingReplacement();
    this.destroyed = true;
    this.navigationPreview.clear();
    this.reloadPreview.clear();
    this.adaptiveZoom.cancelScrollFit();
    this.renderScheduler.reset();
    this.resizePreview.cancel();
    this.frames.destroy();
    this.cancelInverseSearch();
    this.clearPointerGestures();
    this.scrollAnimation.cancel();
    this.zoomAnimation?.cancel({ redraw: false });
    this.initializationWait?.cancel();
    ++this.generation;
    clearTimeout(this.refreshTimer);
    this.emitter.emit("did-destroy");
    this.releaseLayoutWaiters();
    this.closePassword();
    this.pdfViewer?.setDocument(null);
    this.linkService?.setDocument(null);
    this.searchAdapter?.dispose();
    this.abortController.abort();
    this.fileSubscriptions?.dispose();
    this.toolbar.destroy();
    this.disposables.dispose();
    this.element.remove();
    this.destroyPromise = Promise.all([
      this.candidate?.destroy(),
      this.document?.retireOnClose(),
      ...[...this.retiringDocuments].map((document) => document.retireOnClose()),
      pending && !pending.committed ? pending.candidate.destroy({ abort: true }) : null,
      pending?.installPromise?.catch(() => {}),
      pending && !pending.committed ? pending.observation?.closed : null,
    ]).then(() => {});
    return this.destroyPromise;
  }
}

module.exports = PdfView;
