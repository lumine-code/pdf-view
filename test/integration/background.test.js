const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertClose } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF background and paper edges", () => {
  let main, directory, viewer;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-background-"));
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    const observation = viewer?.fileObservation;
    await lumine.packages.deactivatePackage("pdf-view");
    await observation?.closed;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    viewer = null;
  });

  async function mount(width = 1000, height = 800, pages = 2) {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages }));
    viewer = main.createViewer(file);
    viewer.element.style.cssText = `position:absolute;width:${width}px;height:${height}px;top:0;left:0`;
    await lumine.workspace.open(viewer);
  }

  it("uses the pane background while loading and the app background behind the white paper", async ({
    mock,
  }) => {
    const PdfDocument = require("../../lib/document");
    const open = PdfDocument.prototype.open;
    const { promise: waiting, resolve: release } = Promise.withResolvers();
    mock.method(PdfDocument.prototype, "open", async function (...args) {
      await waiting;
      return open.apply(this, args);
    });
    try {
      await mount();
      viewer.element.style.setProperty("--pane-item-background-color", "rgb(65, 43, 21)");
      viewer.element.style.setProperty("--app-background-color", "rgb(12, 34, 56)");
      assert.equal(viewer.statusElement.textContent, "Loading PDF…");
      assert.equal(viewer.statusElement.hidden, false);
      assert.equal(getComputedStyle(viewer.viewport).backgroundColor, "rgb(65, 43, 21)");
      assert.equal(getComputedStyle(viewer.statusElement).backgroundColor, "rgba(0, 0, 0, 0)");
    } finally {
      release();
    }
    await viewer.whenReady();
    assert.equal(viewer.statusElement.hidden, true);
    assert.equal(getComputedStyle(viewer.viewport).backgroundColor, "rgb(12, 34, 56)");
    assert.equal(getComputedStyle(viewer.viewport).backgroundImage, "none");
    const page = viewer.pagesElement.querySelector(".page");
    assert.equal(getComputedStyle(page).backgroundImage, "none");
    assert.equal(getComputedStyle(page).backgroundColor, "rgb(255, 255, 255)");
  });

  it("marks a sheet reached by a fast scroll until PDF.js presents its canvas", async () => {
    await mount(816, 800, 17);
    await viewer.whenReady();
    const { viewport, pdfViewer } = viewer;
    assert.equal(viewport.clientWidth, 816);
    const page = pdfViewer.getPageView(9);
    const sheet = page.div;
    const placeholder = () => getComputedStyle(sheet, "::after");
    const scrollHeight = viewport.scrollHeight;
    viewport.scrollTop = sheet.offsetTop;
    // The native scroll can reach a sheet before PDF.js updates its queue.
    assert.equal(sheet.style.anchorName, "");
    assert.equal(sheet.querySelector("canvas"), null);
    assert.equal(placeholder().content, '"Loading page 10…"');
    assert.doesNotMatch(getComputedStyle(sheet).boxShadow, /inset/);
    assert.equal(placeholder().pointerEvents, "none");

    viewer.frames.update();
    const frame = viewer.frames.frames.get(sheet);
    const expectFittedEdges = () => {
      const bounds = viewport.getBoundingClientRect();
      for (const element of [sheet, frame]) {
        const rect = element.getBoundingClientRect();
        assert.equal(rect.left, bounds.left);
        assert.equal(rect.right, bounds.right);
      }
      assert.equal(getComputedStyle(sheet).boxShadow, "none");
      assert.equal(getComputedStyle(frame).clipPath, "inset(1px)");
    };
    expectFittedEdges();

    // PDF.js marks the sheet loaded when drawing starts, before the first paint.
    let started;
    viewer.eventBus.on("pagerender", ({ source }) => {
      if (source !== page) return;
      started = {
        canvas: sheet.querySelector("canvas"),
        content: placeholder().content,
        background: placeholder().backgroundImage,
      };
    });
    pdfViewer.update();
    await conditionPromise(() => page.renderingState === 3, "tenth sheet rendered");
    assert.deepEqual(started, {
      canvas: null,
      content: '"Loading page 10…"',
      background: "none",
    });
    assert.ok(sheet.querySelector(".canvasWrapper > canvas"));
    assert.equal(placeholder().content, "none");
    expectFittedEdges();
    assert.equal(viewport.scrollHeight, scrollHeight);
    assert.equal(viewport.scrollWidth, viewport.clientWidth);
  });

  it("keeps the paper itself border-free without changing canvas geometry", async () => {
    await mount();
    await viewer.whenReady();
    const page = viewer.pagesElement.querySelector(".page");
    const expectNoBorder = () => {
      const style = getComputedStyle(page);
      assert.equal(style.outlineStyle, "none");
      for (const side of ["Top", "Right", "Bottom", "Left"])
        assert.equal(style[`border${side}Width`], "0px");
    };
    expectNoBorder();
    await conditionPromise(() => page.querySelector("canvas"), "rendered PDF canvas", 10000);
    expectNoBorder();
    // PDF.js rounds the canvas width to a physical pixel.
    assert.ok(
      Math.abs(
        page.getBoundingClientRect().width - viewer.pdfViewer.getPageView(0).viewport.width,
      ) < 1.1,
    );
  });

  it("limits anchored frames to nearby pages and releases them on jumps and teardown", async () => {
    await mount(1000, 800, 120);
    await viewer.whenReady();
    const { pdfViewer, pageFrames, pagesElement } = viewer;
    const framedPages = () => [...pagesElement.children].filter((page) => page.style.anchorName);
    function checkFrame(page) {
      const pages = framedPages();
      assert.ok(pages.length <= 6);
      assert.ok(pages.includes(page));
      assert.deepEqual(
        [...pageFrames.children].map((frame) => frame.style.positionAnchor),
        pages.map((item) => item.style.anchorName),
      );
      const frame = pageFrames.children[pages.indexOf(page)];
      assert.deepEqual(
        frame.getBoundingClientRect().toJSON(),
        page.getBoundingClientRect().toJSON(),
      );
      return frame;
    }

    const first = pdfViewer.getPageView(0).div;
    const firstFrame = checkFrame(first);
    const middle = pdfViewer.getPageView(59).div;
    assert.equal(middle.style.anchorName, "");
    await viewer.goToPage(60);
    assert.equal(first.style.anchorName, "");
    assert.equal(firstFrame.isConnected, false);
    const middleFrame = checkFrame(middle);
    await viewer.goToPage(59);
    checkFrame(pdfViewer.getPageView(58).div);
    assert.equal(checkFrame(middle), middleFrame);

    await viewer.destroy();
    assert.equal(middle.style.anchorName, "");
    assert.equal(pageFrames.childElementCount, 0);
  });

  it("leaves anchors and clips untouched when the visible rows have not changed", async () => {
    await mount(1000, 800, 12);
    await viewer.whenReady();
    const { pdfViewer, pageFrames, pagesElement } = viewer;
    pdfViewer.update();
    const observer = new MutationObserver(() => {});
    try {
      observer.observe(pageFrames, { subtree: true, childList: true, attributes: true });
      for (const page of pagesElement.children)
        observer.observe(page, { attributeFilter: ["style"] });
      pdfViewer.update();
      assert.equal(observer.takeRecords().length, 0);
    } finally {
      observer.disconnect();
    }
  });

  it("releases a superseded reload while the tab is still hidden", async () => {
    await mount();
    await viewer.whenReady();
    const original = viewer.pdfDocument;
    viewer.element.style.display = "none";
    try {
      const first = viewer.reload();
      await conditionPromise(
        () => viewer.layoutWaiters.size === 1,
        "first hidden layout wait",
        15000,
      );
      const latest = viewer.reload();
      await first;
      await conditionPromise(
        () => viewer.layoutWaiters.size === 1,
        "only the current layout wait",
        15000,
      );
      assert.equal(viewer.pdfDocument, original);
      viewer.element.style.display = "";
      viewer.layoutChanged();
      await latest;
      assert.notEqual(viewer.pdfDocument, original);
      assert.equal(viewer.layoutWaiters.size, 0);
    } finally {
      viewer.element.style.display = "";
    }
  });

  it("releases hidden anchors and restores the current page when its pane returns", async () => {
    await mount(1000, 800, 12);
    await viewer.whenReady();
    await viewer.goToPage(7);
    const page = viewer.pdfViewer.getPageView(6).div;
    assert.notEqual(page.style.anchorName, "");
    viewer.element.style.display = "none";
    await conditionPromise(
      () => viewer.pageFrames.childElementCount === 0,
      "hidden frames released",
    );
    assert.equal(page.style.anchorName, "");
    viewer.element.style.display = "";
    await conditionPromise(() => page.style.anchorName, "visible frame restored");
    const frame = [...viewer.pageFrames.children].find(
      (item) => item.style.positionAnchor === page.style.anchorName,
    );
    assert.deepEqual(frame.getBoundingClientRect().toJSON(), page.getBoundingClientRect().toJSON());
  });

  it("draws the page frame outside the paper so width fitting clips the sides", async () => {
    // A Letter sheet measures exactly 816 CSS pixels wide at 100%.
    await mount(816);
    await viewer.whenReady();
    const { viewport, pageFrames } = viewer;
    const frame = pageFrames.firstElementChild;
    const style = getComputedStyle(frame);
    assert.equal(style.outlineStyle, "solid");
    assert.equal(style.outlineWidth, "1px");
    assert.equal(style.outlineOffset, "0px");

    for (const preset of ["auto-width", "page-width"]) {
      viewer.setScale(0.75);
      const bounds = viewport.getBoundingClientRect();
      const narrow = frame.getBoundingClientRect();
      assert.ok(narrow.left - 1 > bounds.left);
      assert.ok(narrow.right + 1 < bounds.right);

      await viewer.setScale(preset);
      const fitted = frame.getBoundingClientRect();
      assertClose(viewer.pdfViewer.currentScale, 1, 2);
      assertClose(fitted.left, bounds.left, 1);
      assertClose(fitted.right, bounds.right, 1);
      assert.equal(viewport.scrollWidth, viewport.clientWidth);
    }
  });

  it("fits the unframed paper height in both height-limited presets", async () => {
    // A Letter sheet measures exactly 1056 CSS pixels tall at 100%.
    await mount(1000, 1056);
    await viewer.whenReady();
    const { viewport, pageFrames } = viewer;
    const frame = pageFrames.firstElementChild;
    const bounds = viewport.getBoundingClientRect();

    for (const preset of ["page-height", "page-fit"]) {
      viewer.setScale(0.75);
      viewport.scrollTop = 0;
      assert.ok(frame.getBoundingClientRect().bottom + 1 < bounds.bottom);

      await viewer.setScale(preset);
      viewport.scrollTop = 0;
      const fitted = frame.getBoundingClientRect();
      assertClose(viewer.pdfViewer.currentScale, 1, 2);
      assertClose(fitted.top, bounds.top, 1);
      assertClose(fitted.bottom, bounds.bottom, 1);
      assert.ok(fitted.left - 1 > bounds.left);
      assert.ok(fitted.right + 1 < bounds.right);
    }
  });

  it("clips fitted edges even when PDF.js rounds the paper away from the viewport", async () => {
    await mount(815, 1100, 3);
    await viewer.whenReady();
    const { viewport, pageFrames, pdfViewer } = viewer;
    const second = pdfViewer.getPageView(1).div;
    viewport.scrollTop = second.offsetTop - 12;
    await conditionPromise(() => second.querySelector("canvas"), "rendered second PDF page", 10000);

    // PDF.js rounds in steps determined by the output scale and pixel ratio.
    second.style.setProperty("--scale-round-x", "4px");
    pdfViewer.update();
    const bounds = viewport.getBoundingClientRect();
    const rounded = second.getBoundingClientRect();
    assert.ok(rounded.left - bounds.left > 1);
    assert.ok(bounds.right - rounded.right > 1);
    assert.equal(getComputedStyle(pageFrames.children[1]).clipPath, "inset(-1px 1px)");

    viewer.element.style.width = "1000px";
    viewer.element.style.height = "1055px";
    viewport.scrollTop = 0;
    await viewer.setScale("page-height");
    viewport.scrollTop = 0;
    const first = pdfViewer.getPageView(0).div;
    first.style.setProperty("--scale-round-y", "4px");
    pdfViewer.update();
    assert.ok(viewport.getBoundingClientRect().bottom - first.getBoundingClientRect().bottom > 1);
    assert.equal(getComputedStyle(pageFrames.firstElementChild).clipPath, "inset(1px -1px)");
  });
});
