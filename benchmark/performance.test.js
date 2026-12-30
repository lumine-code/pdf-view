const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Private inputs remain outside the package. The report records counts and
// timings only, never the document path, search query or extracted text.
if (!process.env.PDF_VIEW_BENCH_FILE)
  throw new Error("Set PDF_VIEW_BENCH_FILE to a local PDF for this benchmark.");
describe("PDF viewing performance", () => {
  it(
    "measures real rendering and bounded search on the supplied document",
    { timeout: 180000 },
    async () => {
      await lumine.packages.activatePackage("marker");
      await lumine.packages.activatePackage("scrollmap");
      const pack = await lumine.packages.activatePackage("pdf-view");
      lumine.config.set("pdf-view.autoRefresh", false);
      window.attachToDOM(lumine.workspace.getElement());
      const rssBeforeBytes = process.memoryUsage().rss;
      const viewer = pack.mainModule.createViewer(process.env.PDF_VIEW_BENCH_FILE);
      viewer.element.style.cssText = "position:absolute;width:1200px;height:850px;top:0;left:0";
      const started = performance.now();
      await lumine.workspace.open(viewer);
      try {
        await viewer.whenReady();
        const loaded = performance.now();
        const { pdfViewer } = viewer;
        const ready = (number) => {
          const sheet = pdfViewer.getPageView(number - 1);
          return (
            !viewer.navigationPreview.layer &&
            !viewer.reloadPreview.layer &&
            sheet?.canvas?.isConnected &&
            pdfViewer.renderingQueue.isViewFinished(sheet)
          );
        };
        // A 100 ms timer hides the difference between a one-frame jump and
        // several blank frames. Wait for the requested image to replace the
        // preview, including on a return to a buffered page.
        await window.waitForFrames(() => viewer.firstPaintAt && ready(1), {
          frames: 3600,
          description: "first PDF sheet",
        });
        const firstFrameMs = performance.now() - started;
        const initialBytes = viewer.document.bytesRead;
        const mounted = () => viewer.pagesElement.querySelectorAll(".page").length;
        const initialMountedPages = mounted();
        const jumps = [];
        for (const page of [viewer.getPageCount(), Math.ceil(viewer.getPageCount() / 2), 1]) {
          const from = performance.now();
          viewer.goToPage(page);
          let frames = 0;
          await window.waitForFrames(
            () => {
              frames++;
              return ready(page);
            },
            { frames: 3600, description: `PDF sheet ${page} after navigation` },
          );
          jumps.push({ page, ms: performance.now() - from, frames, mountedPages: mounted() });
        }
        const searchStarted = performance.now();
        const adapter = viewer.getSearchAdapter();
        await adapter.search({ findPattern: "a", caseSensitive: false, useRegex: false });
        const searchMs = performance.now() - searchStarted;
        const viewportBounds = viewer.viewport.getBoundingClientRect();
        let zoomDraws = 0;
        let zoomDrawPixels = 0;
        const countDraw = ({ source }) => {
          if (!source.canvas) return;
          zoomDraws++;
          zoomDrawPixels += source.canvas.width * source.canvas.height;
        };
        viewer.eventBus.on("pagerender", countDraw);
        const zoomStarted = performance.now();
        let zoomFrames = 0;
        let maxFrameGapMs = 0;
        let lastFrame;
        let frame;
        const sampleFrame = (time) => {
          if (lastFrame !== undefined) maxFrameGapMs = Math.max(maxFrameGapMs, time - lastFrame);
          lastFrame = time;
          zoomFrames++;
          frame = requestAnimationFrame(sampleFrame);
        };
        frame = requestAnimationFrame(sampleFrame);
        for (let tick = 0; tick < 8; tick++)
          viewer.viewport.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY: -10,
              clientX: viewportBounds.left + viewer.viewport.clientWidth * 0.65,
              clientY: viewportBounds.top + viewer.viewport.clientHeight * 0.4,
            }),
          );
        await viewer.zoomAnimation.promise;
        cancelAnimationFrame(frame);
        const zoomMs = performance.now() - zoomStarted;
        // The animation ends with a scaled preview. Measure through the
        // first frame with the final raster on every visible sheet as well.
        await window.waitForFrames(
          () => {
            const { views } = pdfViewer._getVisiblePages();
            return views.length > 0 && views.every(({ id }) => ready(id));
          },
          { frames: 3600, description: "visible PDF sheets after zoom" },
        );
        const zoomPaintMs = performance.now() - zoomStarted;
        viewer.eventBus.off("pagerender", countDraw);
        const report = {
          measuredOn: new Date().toISOString().slice(0, 10),
          platform: process.platform,
          cpu: os.cpus()[0]?.model,
          electron: process.versions.electron,
          pdfjs: require("pdfjs-dist/package.json").version,
          fileBytes: viewer.document.size,
          pages: viewer.getPageCount(),
          loadMs: loaded - started,
          firstPaintMs: viewer.firstPaintAt - started,
          firstFrameMs,
          initialMountedPages,
          virtualPages: viewer.pageWindow.active,
          bytesReadAtFirstPaint: initialBytes,
          jumps,
          searchMs,
          zoomMs,
          zoomPaintMs,
          zoomDraws,
          zoomDrawPixels,
          zoomFrames,
          maxFrameGapMs,
          overviewMarkers:
            pack.mainModule.owner.scrollmaps.get(viewer)?.simplemap.items.length || 0,
          matches: adapter.getResultCount(),
          pending: adapter.isPending(),
          renderedCanvases: viewer.pagesElement.querySelectorAll("canvas").length,
          canvasPixels: [...viewer.pagesElement.querySelectorAll("canvas")].reduce(
            (sum, canvas) => sum + canvas.width * canvas.height,
            0,
          ),
          rssBeforeBytes,
          rssDeltaBytes: process.memoryUsage().rss - rssBeforeBytes,
          retainedSearchPages: adapter.cache.size,
          presentedSearchPages: adapter.presentedPages.size,
          retainedSearchHighlights: adapter.pageMatches.reduce(
            (sum, matches) => sum + (matches?.length || 0),
            0,
          ),
          rendererMemory: process.memoryUsage(),
        };
        const output =
          process.env.PDF_VIEW_BENCH_OUTPUT ||
          path.join(
            fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-benchmark-")),
            "performance.json",
          );
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
        console.log("PDF benchmark", JSON.stringify(report));
        console.log(`PDF benchmark report at ${output}`);
        assert.ok(report.pages > 0);
        assert.equal(report.pending, false);
        assert.ok(report.renderedCanvases < 20);
        assert.ok(report.retainedSearchPages <= 4);
        assert.ok(report.presentedSearchPages <= 6);
        assert.ok(report.retainedSearchHighlights <= 1206);
      } finally {
        const observation = viewer.fileObservation;
        await viewer.destroy();
        await observation.closed;
        await lumine.packages.deactivatePackage("pdf-view");
      }
    },
  );
});
