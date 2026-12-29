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

// PDF.js 6.5.438 has no public hook for TextLayerBuilder's private selection
// handlers. Adapt the pinned viewer only during its synchronous first load.
// Remove this bridge when the upstream viewer passes text-selection.test.js.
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
      return { ...result, source: adaptTextSelection(code) };
    },
  });
  try {
    return require("pdfjs-dist/web/pdf_viewer.mjs");
  } finally {
    hooks.deregister();
  }
}

function adaptTextSelection(source) {
  // Keep the upstream line numbers. If an upgrade changes the relevant code,
  // leave the viewer usable and let the selection specs flag any regression.
  const edits = [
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
  ];
  for (const [before] of edits) {
    const offset = source.indexOf(before);
    if (offset === -1 || offset !== source.lastIndexOf(before)) {
      console.warn("PDF View skipped the text selection adapter for an unfamiliar PDF.js build.");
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
