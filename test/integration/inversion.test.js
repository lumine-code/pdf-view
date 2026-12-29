const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF color inversion through a display provider", () => {
  let main, inversion, directory, viewer, copy;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-inversion-"));
    inversion = (await lumine.packages.activatePackage("invert-colors")).mainModule;
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    lumine.config.set("invert-colors.pdfViewState", true);
    window.attachToDOM(lumine.workspace.getElement());
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: 3 }));
    viewer = main.createViewer(file);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".page canvas"),
      "PDF color target",
      15000,
    );
  });

  afterEach(async () => {
    lumine.config.set("invert-colors.pdfViewState", false);
    const observations = [viewer?.fileObservation, copy?.fileObservation].filter(Boolean);
    await lumine.packages.deactivatePackage("pdf-view");
    await lumine.packages.deactivatePackage("invert-colors");
    await Promise.all(observations.map((observation) => observation.closed));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    viewer = copy = null;
  });

  it("inverts a newly opened PDF through the provider while keeping its frame and controls", async () => {
    const page = viewer.pagesElement.querySelector(".page");
    const frame = getComputedStyle(viewer.pageFrames.firstElementChild);
    const frameColor = frame.outlineColor;
    assert.equal(viewer.setColorInverted, undefined);
    assert.equal(inversion.inversionTargets.size, 1);
    assert.equal(viewer.element.classList.contains("pdf-view-colors-inverted"), true);
    assert.equal(getComputedStyle(page).filter, "invert(1)");
    assert.equal(frame.outlineStyle, "solid");
    assert.equal(frame.outlineWidth, "1px");
    assert.equal(getComputedStyle(page).borderTopWidth, "0px");
    assert.equal(frame.filter, "none");
    assert.equal(getComputedStyle(viewer.toolbar.group).filter, "none");
    lumine.config.set("invert-colors.pdfViewState", false);
    await conditionPromise(() => getComputedStyle(page).filter === "none", "normal PDF colors");
    assert.equal(frame.outlineColor, frameColor);
  });

  it("animates inversion in both directions while retaining the rendered page canvas", async () => {
    const page = viewer.pagesElement.querySelector(".page");
    const canvas = page.querySelector("canvas");
    const document = viewer.pdfDocument;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    assert.equal(getComputedStyle(page).filter, "invert(1)");
    for (const inverted of [false, true]) {
      lumine.config.set("invert-colors.pdfViewState", inverted);
      const transition = page
        .getAnimations()
        .find((animation) => animation.transitionProperty === "filter");
      if (reduced) {
        assert.equal(transition, undefined);
      } else {
        assert.notEqual(transition, undefined);
        assert.equal(transition.effect.getTiming().duration, 200);
        assert.equal(transition.effect.getTiming().easing, "ease-in-out");
        transition.pause();
        await transition.ready;
        transition.currentTime = 100;
        const value = Number(getComputedStyle(page).filter.match(/invert\(([\d.]+)\)/)?.[1]);
        assert.ok(value > 0);
        assert.ok(value < 1);
        transition.finish();
        await transition.finished;
      }
      assert.equal(getComputedStyle(page).filter, inverted ? "invert(1)" : "none");
      assert.equal(page.querySelector("canvas"), canvas);
      assert.equal(viewer.pdfDocument, document);
      assert.equal(getComputedStyle(viewer.toolbar.group).filter, "none");
    }
  });

  it("transitions the navigation picture and its replacement together", async ({ mock }) => {
    const { pdfViewer } = viewer;
    const destination = pdfViewer.getPageView(2);
    const queue = pdfViewer.renderingQueue;
    const hold = mock.method(queue, "renderView", () => false);
    await viewer.goToPage(3);
    const canvas = viewer.navigationPreview.layer.querySelector("canvas");
    const targets = [canvas, destination.div];
    for (const target of targets) assert.equal(getComputedStyle(target).filter, "invert(1)");
    lumine.config.set("invert-colors.pdfViewState", false);
    for (const target of targets) {
      const transition = target
        .getAnimations()
        .find((animation) => animation.transitionProperty === "filter");
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        assert.equal(transition, undefined);
      } else {
        assert.ok(transition, "Both surfaces animate the inversion change");
        transition.pause();
        transition.currentTime = 100;
      }
    }
    assert.equal(getComputedStyle(canvas).filter, getComputedStyle(destination.div).filter);
    hold.mock.restore();
    pdfViewer.update();
    await window.waitForFrames(() => queue.isViewFinished(destination), {
      description: "replacement canvas",
    });
    assert.equal(canvas.isConnected, false);
    assert.equal(getComputedStyle(viewer.toolbar.group).filter, "none");
  });

  it("keeps frames aligned with attached pages without extending the scroll area", async () => {
    const { ScrollMode } = require("../../lib/pdfjs").getRuntime();
    assert.equal(viewer.pageFrames.childElementCount, 3);
    const firstFrame = viewer.pageFrames.firstElementChild;
    viewer.pdfViewer.scrollMode = ScrollMode.PAGE;
    viewer.pdfViewer.currentPageNumber = 2;
    await conditionPromise(() => !firstFrame.isConnected, "replacement page frame");
    assert.equal(viewer.pageFrames.childElementCount, 1);
    const page = viewer.pagesElement.querySelector(".page");
    const frame = viewer.pageFrames.firstElementChild;
    assert.equal(page.dataset.pageNumber, "2");
    assert.deepEqual(frame.getBoundingClientRect().toJSON(), page.getBoundingClientRect().toJSON());

    viewer.pdfViewer.currentScaleValue = 2;
    viewer.viewport.scrollTop = 100;
    viewer.viewport.scrollLeft = 100;
    assert.deepEqual(frame.getBoundingClientRect().toJSON(), page.getBoundingClientRect().toJSON());
    const { scrollWidth, scrollHeight } = viewer.viewport;
    viewer.pageFrames.style.display = "none";
    assert.equal(viewer.viewport.scrollWidth, scrollWidth);
    assert.equal(viewer.viewport.scrollHeight, scrollHeight);
    viewer.pageFrames.style.removeProperty("display");
    viewer.pdfViewer.scrollMode = ScrollMode.VERTICAL;
    await conditionPromise(() => viewer.pageFrames.childElementCount === 3, "all page frames");
    // Page two survives the mode switch, so its frame should also survive.
    assert.equal(viewer.pageFrames.children[1], frame);
    assert.deepEqual(frame.getBoundingClientRect().toJSON(), page.getBoundingClientRect().toJSON());
  });

  it("keeps inversion across document reloads and tracks copied panes", async () => {
    const previous = viewer.pdfDocument;
    const originalFrame = viewer.pageFrames.firstElementChild;
    await viewer.reload();
    assert.notEqual(viewer.pdfDocument, previous);
    assert.equal(originalFrame.isConnected, false);
    assert.equal(viewer.pageFrames.childElementCount, 3);
    assert.equal(viewer.element.classList.contains("pdf-view-colors-inverted"), true);
    copy = (await lumine.workspace.copyPaneItem(viewer, { splitDirection: "right" })).item;
    copy.element.style.cssText = viewer.element.style.cssText;
    copy.layoutChanged();
    await copy.whenReady();
    assert.equal(inversion.inversionTargets.size, 2);
    assert.equal(copy.pageFrames.childElementCount, 3);
    assert.equal(copy.element.classList.contains("pdf-view-colors-inverted"), true);
    await viewer.destroy();
    assert.equal(inversion.inversionTargets.size, 1);
  });

  it("resets display state on consumer withdrawal and reapplies it on reactivation", async () => {
    await lumine.packages.deactivatePackage("invert-colors");
    assert.equal(viewer.element.classList.contains("pdf-view-colors-inverted"), false);
    inversion = (await lumine.packages.activatePackage("invert-colors")).mainModule;
    assert.equal(inversion.inversionTargets.size, 1);
    assert.equal(viewer.element.classList.contains("pdf-view-colors-inverted"), true);
  });
});
