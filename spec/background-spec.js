const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("./helpers/pdf-fixture");

describe("PDF background and paper edges", () => {
  let main, directory, viewer;

  beforeEach(async () => {
    jasmine.useRealClock();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-background-"));
    main = (await lumine.packages.activatePackage("pdf-view")).mainModule;
    lumine.config.set("pdf-view.autoRefresh", false);
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  it("uses the pane background while loading and the app background behind the white paper", async () => {
    const PdfDocument = require("../lib/document");
    const open = PdfDocument.prototype.open;
    const { promise: waiting, resolve: release } = Promise.withResolvers();
    spyOn(PdfDocument.prototype, "open").and.callFake(async function (...args) {
      await waiting;
      return open.apply(this, args);
    });
    try {
      await mount();
      viewer.element.style.setProperty("--pane-item-background-color", "rgb(65, 43, 21)");
      viewer.element.style.setProperty("--app-background-color", "rgb(12, 34, 56)");
      expect(viewer.statusElement.textContent).toBe("Loading PDF…");
      expect(viewer.statusElement.hidden).toBe(false);
      expect(getComputedStyle(viewer.viewport).backgroundColor).toBe("rgb(65, 43, 21)");
      expect(getComputedStyle(viewer.statusElement).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    } finally {
      release();
    }
    await viewer.whenReady();
    expect(viewer.statusElement.hidden).toBe(true);
    expect(getComputedStyle(viewer.viewport).backgroundColor).toBe("rgb(12, 34, 56)");
    expect(getComputedStyle(viewer.viewport).backgroundImage).toBe("none");
    const page = viewer.pagesElement.querySelector(".page");
    expect(getComputedStyle(page).backgroundImage).toBe("none");
    expect(getComputedStyle(page).backgroundColor).toBe("rgb(255, 255, 255)");
  });

  it("keeps the paper itself border-free without changing canvas geometry", async () => {
    await mount();
    await viewer.whenReady();
    const page = viewer.pagesElement.querySelector(".page");
    const expectNoBorder = () => {
      const style = getComputedStyle(page);
      expect(style.outlineStyle).toBe("none");
      for (const side of ["Top", "Right", "Bottom", "Left"])
        expect(style[`border${side}Width`]).toBe("0px");
    };
    expectNoBorder();
    await conditionPromise(() => page.querySelector("canvas"), "rendered PDF canvas", 10000);
    expectNoBorder();
    // PDF.js rounds the canvas width to a physical pixel.
    expect(
      Math.abs(page.getBoundingClientRect().width - viewer.pdfViewer.getPageView(0).viewport.width),
    ).toBeLessThan(1.1);
  });

  it("limits anchored frames to nearby pages and releases them on jumps and teardown", async () => {
    await mount(1000, 800, 120);
    await viewer.whenReady();
    const { pdfViewer, pageFrames, pagesElement } = viewer;
    const framedPages = () => [...pagesElement.children].filter((page) => page.style.anchorName);
    function checkFrame(page) {
      const pages = framedPages();
      expect(pages.length).toBeLessThanOrEqual(6);
      expect(pages).toContain(page);
      expect([...pageFrames.children].map((frame) => frame.style.positionAnchor)).toEqual(
        pages.map((item) => item.style.anchorName),
      );
      const frame = pageFrames.children[pages.indexOf(page)];
      expect(frame.getBoundingClientRect().toJSON()).toEqual(page.getBoundingClientRect().toJSON());
      return frame;
    }

    const first = pdfViewer.getPageView(0).div;
    const firstFrame = checkFrame(first);
    const middle = pdfViewer.getPageView(59).div;
    expect(middle.style.anchorName).toBe("");
    await viewer.goToPage(60);
    expect(first.style.anchorName).toBe("");
    expect(firstFrame.isConnected).toBeFalse();
    const middleFrame = checkFrame(middle);
    await viewer.goToPage(59);
    checkFrame(pdfViewer.getPageView(58).div);
    expect(checkFrame(middle)).toBe(middleFrame);

    await viewer.destroy();
    expect(middle.style.anchorName).toBe("");
    expect(pageFrames.childElementCount).toBe(0);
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
      expect(observer.takeRecords().length).toBe(0);
    } finally {
      observer.disconnect();
    }
  });

  it("releases hidden anchors and restores the current page when its pane returns", async () => {
    await mount(1000, 800, 12);
    await viewer.whenReady();
    await viewer.goToPage(7);
    const page = viewer.pdfViewer.getPageView(6).div;
    expect(page.style.anchorName).not.toBe("");
    viewer.element.style.display = "none";
    await conditionPromise(
      () => viewer.pageFrames.childElementCount === 0,
      "hidden frames released",
    );
    expect(page.style.anchorName).toBe("");
    viewer.element.style.display = "";
    await conditionPromise(() => page.style.anchorName, "visible frame restored");
    const frame = [...viewer.pageFrames.children].find(
      (item) => item.style.positionAnchor === page.style.anchorName,
    );
    expect(frame.getBoundingClientRect().toJSON()).toEqual(page.getBoundingClientRect().toJSON());
  });

  it("draws the page frame outside the paper so width fitting clips the sides", async () => {
    // A Letter sheet measures exactly 816 CSS pixels wide at 100%.
    await mount(816);
    await viewer.whenReady();
    const { viewport, pageFrames } = viewer;
    const frame = pageFrames.firstElementChild;
    const style = getComputedStyle(frame);
    expect(style.outlineStyle).toBe("solid");
    expect(style.outlineWidth).toBe("1px");
    expect(style.outlineOffset).toBe("0px");

    for (const preset of ["auto-width", "page-width"]) {
      viewer.setScale(0.75);
      const bounds = viewport.getBoundingClientRect();
      const narrow = frame.getBoundingClientRect();
      expect(narrow.left - 1).toBeGreaterThan(bounds.left);
      expect(narrow.right + 1).toBeLessThan(bounds.right);

      await viewer.setScale(preset);
      const fitted = frame.getBoundingClientRect();
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(1);
      expect(fitted.left).toBeCloseTo(bounds.left, 1);
      expect(fitted.right).toBeCloseTo(bounds.right, 1);
      expect(viewport.scrollWidth).toBe(viewport.clientWidth);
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
      expect(frame.getBoundingClientRect().bottom + 1).toBeLessThan(bounds.bottom);

      await viewer.setScale(preset);
      viewport.scrollTop = 0;
      const fitted = frame.getBoundingClientRect();
      expect(viewer.pdfViewer.currentScale).toBeCloseTo(1);
      expect(fitted.top).toBeCloseTo(bounds.top, 1);
      expect(fitted.bottom).toBeCloseTo(bounds.bottom, 1);
      expect(fitted.left - 1).toBeGreaterThan(bounds.left);
      expect(fitted.right + 1).toBeLessThan(bounds.right);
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
    expect(rounded.left - bounds.left).toBeGreaterThan(1);
    expect(bounds.right - rounded.right).toBeGreaterThan(1);
    expect(getComputedStyle(pageFrames.children[1]).clipPath).toBe("inset(-1px 1px)");

    viewer.element.style.width = "1000px";
    viewer.element.style.height = "1055px";
    viewport.scrollTop = 0;
    await viewer.setScale("page-height");
    viewport.scrollTop = 0;
    const first = pdfViewer.getPageView(0).div;
    first.style.setProperty("--scale-round-y", "4px");
    pdfViewer.update();
    expect(
      viewport.getBoundingClientRect().bottom - first.getBoundingClientRect().bottom,
    ).toBeGreaterThan(1);
    expect(getComputedStyle(pageFrames.firstElementChild).clipPath).toBe("inset(1px -1px)");
  });
});
