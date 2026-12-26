const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF text selection", () => {
  let main, directory, observations;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-selection-"));
    observations = [];
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    document.getSelection().removeAllRanges();
    await lumine.packages.deactivatePackage("pdf-view");
    await Promise.all(observations.map((observation) => observation.closed));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function open(name) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, createPdf());
    const viewer = main.createViewer(file);
    observations.push(viewer.fileObservation);
    viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await lumine.workspace.open(viewer);
    await viewer.whenReady();
    await conditionPromise(
      () => viewer.pagesElement.querySelector(".textLayer .endOfContent"),
      "rendered PDF text layer",
      15000,
    );
    return { viewer, layer: viewer.pagesElement.querySelector(".textLayer") };
  }

  it("leaves visible and hidden text layers untouched by unrelated selections and clicks", async () => {
    const hidden = await open("first.pdf");
    const visible = await open("second.pdf");
    assert.equal(hidden.layer.isConnected, true);
    assert.equal(hidden.viewer.hasLayout(), false);
    assert.equal(visible.viewer.hasLayout(), true);
    const outside = document.createElement("div");
    outside.textContent = "Other content";
    window.attachToDOM(outside);
    const observer = new MutationObserver(() => {});
    for (const { layer } of [hidden, visible])
      observer.observe(layer, { childList: true, attributes: true, subtree: true });
    try {
      document.getSelection().selectAllChildren(outside);
      document.dispatchEvent(new Event("selectionchange"));
      assert.equal(observer.takeRecords().length, 0);
      document.getSelection().removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      assert.equal(observer.takeRecords().length, 0);
      outside.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      assert.equal(observer.takeRecords().length, 0);
    } finally {
      observer.disconnect();
      outside.remove();
    }
  });

  it("only updates a selected layer when its selection state changes", async () => {
    const { layer } = await open("active.pdf");
    const text = layer.querySelector("span");
    const selection = document.getSelection();
    selection.selectAllChildren(text);
    document.dispatchEvent(new Event("selectionchange"));
    assert.equal(layer.classList.contains("selecting"), true);
    const observer = new MutationObserver(() => {});
    observer.observe(layer, { attributes: true, childList: true, subtree: true });
    try {
      selection.setBaseAndExtent(text.firstChild, 0, text.firstChild, 3);
      document.dispatchEvent(new Event("selectionchange"));
      assert.equal(observer.takeRecords().length, 0);
      document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      assert.equal(layer.classList.contains("selecting"), false);
      assert.deepEqual(
        observer.takeRecords().map((record) => record.attributeName),
        ["class"],
      );
    } finally {
      observer.disconnect();
    }
  });

  it("restores a displaced end marker when a PDF selection ends outside the page", async () => {
    const { viewer, layer } = await open("document.pdf");
    const end = layer.querySelector(".endOfContent");
    document.getSelection().selectAllChildren(layer.querySelector("span"));
    document.dispatchEvent(new Event("selectionchange"));
    assert.equal(layer.classList.contains("selecting"), true);
    // PDF.js can move and size this marker during a drag on older Chromium builds.
    layer.prepend(end);
    end.style.width = "50px";
    end.style.height = "30px";
    document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    assert.equal(layer.lastChild, end);
    assert.equal(end.style.width, "");
    assert.equal(end.style.height, "");
    assert.equal(layer.classList.contains("selecting"), false);
    assert.ok(viewer.getSelectedText().includes("PDF integration page 1"));
  });

  it("keeps handling selections in the remaining PDF after the first viewer closes", async () => {
    const first = await open("first.pdf");
    const { layer } = await open("second.pdf");
    await lumine.workspace.paneForItem(first.viewer).destroyItem(first.viewer);
    await first.viewer.destroy();
    document.getSelection().selectAllChildren(layer.querySelector("span"));
    document.dispatchEvent(new Event("selectionchange"));
    assert.equal(layer.classList.contains("selecting"), true);
    document.getSelection().removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    assert.equal(layer.classList.contains("selecting"), false);
  });
});
