const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../test/helpers/pdf-fixture");

function measure(tabs) {
  let total = 0,
    spare = 0,
    canvases = 0;
  for (const { viewer, visible } of tabs) {
    for (const { id, canvas } of viewer.pdfViewer.getCachedPageViews()) {
      if (!canvas) continue;
      const pixels = canvas.width * canvas.height;
      total += pixels;
      canvases++;
      if (viewer.paneInactive && !visible.has(id)) spare += pixels;
    }
  }
  return { canvases, total, spare };
}

it(
  "measures retained paper and the first frame across twelve PDF tabs",
  { timeout: 180000 },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-cache-"));
    const tabs = [];
    try {
      const data = createPdf({ pages: 320, pageTreeGroupSize: 20 });
      const pack = await lumine.packages.activatePackage("pdf-view");
      window.attachToDOM(lumine.workspace.getElement());
      let peak = 0;
      for (let index = 0; index < 12; index++) {
        const file = path.join(directory, index + ".pdf");
        fs.writeFileSync(file, data);
        const viewer = pack.mainModule.createViewer(file, "", {
          scaleValue: [1.75, 1.25, 1][index % 3],
        });
        const visible = new Map();
        const tab = { viewer, visible };
        tabs.push(tab);
        viewer.element.style.cssText = "position:absolute;width:860px;height:620px;top:0;left:0";
        await lumine.workspace.open(viewer);
        await viewer.whenReady();
        const { pdfViewer, viewport } = viewer;
        const page = (number) => pdfViewer.getPageView(number - 1);
        const painted = (number) =>
          pdfViewer.renderingQueue.isViewFinished(page(number)) && page(number).canvas?.isConnected;
        for (const number of [1, 9, 15, 23, 31]) {
          if (number !== 1) await viewer.goToPage(number);
          await window.waitForFrames(() => painted(number) && painted(number + 1), {
            description: `sheet ${number} and neighbor in tab ${index}`,
          });
        }
        viewport.scrollLeft = index % 3 === 0 ? 115 : 0;
        viewport.scrollTop =
          index % 2 === 0 ? page(32).div.offsetTop - 300 : page(31).div.offsetTop + 120;
        await window.waitForFrames(
          () => viewer.renderScheduler.visible?.has(index % 2 === 0 ? 32 : 31),
          { description: `final scroll in tab ${index}` },
        );
        for (const { view } of pdfViewer._getVisiblePages().views)
          visible.set(view.id, view.canvas);
        tab.top = viewport.scrollTop;
        tab.left = viewport.scrollLeft;
        peak = Math.max(peak, measure(tabs).total);
      }
      const { cache } = tabs[0].viewer.renderScheduler;
      await window.waitForFrames(
        () =>
          cache.idle == null &&
          tabs.every(({ viewer }) => !viewer.renderScheduler.cacheFrame.pending),
        { description: "idle release of hidden paper" },
      );
      const retained = measure(tabs);
      assert.ok(retained.spare <= cache.limit, "The spare paper fits its pixel budget");
      const returns = [];
      for (const { viewer, visible, top, left } of tabs) {
        const start = performance.now();
        lumine.workspace.paneForItem(viewer).activateItem(viewer);
        await new Promise(requestAnimationFrame);
        returns.push(performance.now() - start);
        assert.equal(viewer.viewport.scrollTop, top);
        assert.equal(viewer.viewport.scrollLeft, left);
        for (const [id, canvas] of visible) {
          assert.ok(
            canvas?.isConnected &&
              canvas.width &&
              canvas === viewer.pdfViewer.getPageView(id - 1).canvas,
            "Reuse every visible sheet on the first frame",
          );
        }
      }
      console.log(
        "PDF canvas cache",
        JSON.stringify({ peakPixels: peak, retained, limit: cache.limit, firstFrameMs: returns }),
      );
    } finally {
      await Promise.all(
        tabs.map(async ({ viewer }) => {
          const observation = viewer.fileObservation;
          await viewer.destroy();
          await observation?.closed;
        }),
      );
      await lumine.packages.deactivatePackage("pdf-view");
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  },
);
