const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let runtime;
let library;
let workerURL;
let stylesheet;
const styles = new WeakMap();
const root = path.dirname(require.resolve("pdfjs-dist/package.json"));

function assetURL(relative) {
  return `lumine://pdf-view/node_modules/pdfjs-dist/${relative}`;
}

function getRuntime() {
  if (!runtime) {
    const library = getLibrary();
    const components = loadViewerComponents();
    runtime = { ...library, ...components };
  }
  return runtime;
}

// PDF.js 6.5.438 has no public hooks for TextLayerBuilder's private selection
// handlers or PDFPageView's previous canvas. Adapt the pinned viewer only
// during its synchronous first load. Retire each workaround when upstream
// passes text-selection.test.js and the interrupted redraw in zoom.test.js.
function loadViewerComponents() {
  // Node's loader still identifies modules by their filesystem URL.
  const directory = pathToFileURL(path.join(root, "web/")).href;
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Lumine uses Node 24.
  const hooks = require("node:module").registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      // Lumine can prefix the filename with a package generation on reload.
      if (!url.startsWith(directory) || !url.endsWith("pdf_viewer.mjs")) return result;
      const { source } = result;
      const code = typeof source === "string" ? source : Buffer.from(source).toString("utf8");
      return {
        ...result,
        source: adaptPageWindow(adaptCanvasCancellation(adaptTextSelection(code))),
      };
    },
  });
  try {
    return require("pdfjs-dist/web/pdf_viewer.mjs");
  } finally {
    hooks.deregister();
  }
}

// PDF.js 6.5.438 has no factory for the paper element, and its visibility
// search assumes every div participates in layout. Keep the native page
// objects, ordering, rendering queue and visibility algorithm. Only split
// out the original element initializer and provide its two layout callers
// with mounted pages. An unfamiliar build falls back to the full column.
function adaptPageWindow(source) {
  return adaptViewer(source, "page window", [
    [
      'const div = document.createElement("div");\n    div.className = "page";',
      [
        "if (!this.renderingQueue?.pageWindow?.deferElement(this, container))",
        "this.createLuminePageElement(options); }",
        "createLuminePageElement(options = {}) { const { container } = options;",
        "this.#previousRotation = null; this.#userUnit = 1;",
        'const div = document.createElement("div");\n    div.className = "page";',
      ].join(" "),
    ],
    [
      "this.#scrollModePageState.pages : this._pages,",
      "this.#scrollModePageState.pages : this.renderingQueue.pageWindow?.visibleViews() ?? this._pages,",
    ],
    [
      "#scrollIntoView(pageView, pageSpot = null) {",
      "#scrollIntoView(pageView, pageSpot = null) { this.renderingQueue.pageWindow?.mount(pageView);",
    ],
  ]);
}

function adaptCanvasCancellation(source) {
  // An interrupted redraw discards both canvases, leaving a blank sheet.
  // Keep the mounted one with its original transform until the next draw
  // replaces it. Normal eviction still resets the entire canvas wrapper.
  return adaptViewer(source, "canvas cancellation", [
    // On the very first paint PDF.js can already have presented a copy
    // while drawing into a temporary canvas. Free only the scratch pixels.
    // Redraws use a detached replacement and still need onCancel below.
    [
      "onCancel();",
      "if (this instanceof PDFPageView && this.canvas?.parentNode) this.#resetTempCanvas(); else onCancel();",
    ],
    [
      "this.#originalViewport = viewport;",
      "const previousViewport = this.#originalViewport; this.#originalViewport = viewport;",
    ],
    [
      "prevCanvas.remove();",
      [
        "if (previousViewport && prevCanvas.parentNode) {",
        "this._resetCanvas(); this.canvas = prevCanvas;",
        "this.#originalViewport = previousViewport; this.cssTransform({}); return;",
        "} prevCanvas.remove();",
      ].join(" "),
    ],
  ]);
}

function adaptTextSelection(source) {
  return adaptViewer(source, "text selection", [
    // The shared listener already retires with the last layer. The first
    // viewer's abort signal should only own its local mouse and copy handlers.
    [
      "TextLayerBuilder.#enableGlobalSelectionListener(abortSignal);",
      "TextLayerBuilder.#enableGlobalSelectionListener(); /* Lumine selection lifetime */",
    ],
    // A drag can move the marker. In the usual case nothing needs resetting
    // on layers outside the selection, including those in background tabs.
    [
      "textLayer.append(end);",
      'if (textLayer.lastChild !== end) textLayer.append(end); else if (!textLayer.classList.contains("selecting")) return;',
    ],
    [
      'textLayerDiv.classList.add("selecting");',
      'textLayerDiv.classList.toggle("selecting", true);',
    ],
  ]);
}

function adaptViewer(source, name, edits) {
  // Keep upstream line numbers. If an upgrade changes the relevant code,
  // leave the viewer usable and let the integration specs flag the regression.
  for (const [before] of edits) {
    const offset = source.indexOf(before);
    if (offset === -1 || offset !== source.lastIndexOf(before)) {
      console.warn(`PDF View skipped the ${name} adapter for an unfamiliar PDF.js build.`);
      return source;
    }
  }
  for (const [before, after] of edits) source = source.replace(before, after);
  return source;
}

function getLibrary() {
  if (!library) {
    const build = process.versions.electron ? "build" : "legacy/build";
    library = require(path.join(root, build, "pdf.mjs"));
    if (!process.versions.electron)
      library.GlobalWorkerOptions.workerSrc = pathToFileURL(
        path.join(root, build, "pdf.worker.mjs"),
      ).href;
  }
  if (process.versions.electron && !workerURL) {
    // Load the installed module inside PDF.js's own worker. Only the small
    // bootstrap crosses the renderer, and the worker inherits document isolation.
    const entry = path.join(root, "build", "pdf.worker.mjs");
    const source = `require(${JSON.stringify(entry)});`;
    workerURL = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    library.GlobalWorkerOptions.workerSrc = workerURL;
  }
  return library;
}

function releaseWorkerSource() {
  if (!workerURL) return;
  URL.revokeObjectURL(workerURL);
  if (library.GlobalWorkerOptions.workerSrc === workerURL)
    library.GlobalWorkerOptions.workerSrc = "";
  workerURL = null;
}

function acquireStyles(document) {
  let entry = styles.get(document);
  if (!entry) {
    stylesheet ||= fs
      .readFileSync(path.join(root, "web/pdf_viewer.css"), "utf8")
      .replace(/:root\b/g, ":scope")
      .replace(
        /url\((["']?)(images\/[^)"']+)\1\)/g,
        (_, _quote, relative) => `url("${assetURL(`web/${relative}`)}")`,
      );
    const element = document.createElement("style");
    element.dataset.pdfViewStyles = "";
    element.textContent = `@scope (.pdf-view) {\n${stylesheet}\n}`;
    document.head.appendChild(element);
    entry = { element, count: 0 };
    styles.set(document, entry);
  }
  entry.count++;
  return {
    dispose() {
      if (!entry) return;
      if (--entry.count === 0) {
        entry.element.remove();
        styles.delete(document);
      }
      entry = null;
    },
  };
}

module.exports = { getRuntime, getLibrary, assetURL, acquireStyles, releaseWorkerSource };
