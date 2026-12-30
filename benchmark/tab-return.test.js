const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../test/helpers/pdf-fixture");

function summary(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.ceil(sorted.length * p) - 1] * 100) / 100;
  return { median: at(0.5), p95: at(0.95), max: at(1) };
}

it("measures tab return during a page jump", { timeout: 120000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-return-"));
  const file = path.join(directory, "sheets.pdf");
  const graphics = Array.from(
    { length: 4500 },
    (_, i) => ` ${(i % 9) / 10} g ${15 + ((i * 29) % 562)} ${30 + ((i * 7) % 650)} 8 3 re f`,
  ).join("");
  let viewer;
  try {
    fs.writeFileSync(
      file,
      createPdf({
        pages: 320,
        pageTreeGroupSize: 20,
        pageGraphics: (number) => (number % 20 === 6 ? graphics : ""),
      }),
    );
    const pack = await lumine.packages.activatePackage("pdf-view");
    window.attachToDOM(lumine.workspace.getElement());
    const other = await lumine.workspace.open();
    viewer = pack.mainModule.createViewer(file, "", { scaleValue: 1 });
    viewer.element.style.cssText = "position:absolute;width:1000px;height:680px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    const pane = lumine.workspace.paneForItem(viewer);
    const { pdfViewer, eventBus, navigationPreview } = viewer;
    const ready = (page) =>
      !navigationPreview.layer &&
      page.canvas?.isConnected &&
      pdfViewer.renderingQueue.isViewFinished(page);
    await window.waitForFrames(() => ready(pdfViewer.getPageView(0)), {
      description: "first sheet",
    });
    let target,
      hiddenPaints = 0,
      draws = 0;
    eventBus.on("pagerender", ({ source }) => {
      if (source !== target) return;
      draws++;
      pane.activateItem(other);
    });
    eventBus.on("pagerendered", ({ source, cssTransform }) => {
      if (source === target && !cssTransform && viewer.paneInactive) hiddenPaints++;
    });
    for (const [kind, start] of [
      ["text", 16],
      ["vector", 6],
    ]) {
      const first = [],
        complete = [];
      // Use distinct sheets beyond the canvas buffer for every sample.
      for (let number = start; number < 240; number += 20) {
        target = pdfViewer.getPageView(number - 1);
        await viewer.goToPage(number);
        await window.waitForFrames(() => viewer.paneInactive, {
          description: `cover page ${number}`,
        });
        const image = navigationPreview.layer?.querySelector("canvas");
        for (let i = 0; i < 24; i++) await new Promise(requestAnimationFrame);
        const from = performance.now();
        pane.activateItem(viewer);
        await window.waitForFrames(
          () => {
            const elapsed = performance.now() - from;
            if (first.length === complete.length) first.push(elapsed);
            if (ready(target)) {
              complete.push(elapsed);
              return true;
            }
            assert.ok(
              image?.isConnected && image.width,
              "Keep the last picture until the new sheet paints",
            );
            return false;
          },
          { description: `show page ${number} on return` },
        );
        assert.equal(viewer.getCurrentPage(), number);
        await window.waitForFrames(() => target.div.querySelector(".endOfContent"), {
          description: `selectable text on page ${number}`,
        });
      }
      console.log(
        "PDF tab return",
        JSON.stringify({ kind, firstMs: summary(first), completeMs: summary(complete) }),
      );
    }
    assert.equal(draws, 24);
    assert.equal(hiddenPaints, 0);
  } finally {
    const observation = viewer?.fileObservation;
    await viewer?.destroy();
    await observation?.closed;
    await lumine.packages.deactivatePackage("pdf-view");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
