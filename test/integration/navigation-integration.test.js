const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertCalledWith } = require("../helpers/assertions");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF navigation-panel service integration", () => {
  let directory, viewer, navigation;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-native-navigation-"));
    await lumine.packages.deactivatePackage("navigation-panel");
    navigation = (await lumine.packages.activatePackage("navigation-panel")).mainModule;
    await lumine.packages.activatePackage("pdf-view");
    lumine.config.set("pdf-view.autoRefresh", false);
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("navigation-panel");
    const observation = viewer?.fileObservation;
    await lumine.packages.deactivatePackage("pdf-view");
    await observation?.closed;
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error("Unsafe PDF navigation fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    viewer = null;
  });

  it(
    "shows real bookmarks via the registered adapter and opens the chosen named destination",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = path.join(directory, "document.pdf");
      fs.writeFileSync(
        file,
        createPdf({
          pages: 3,
          outline: [
            { title: "Introduction", page: 0, dest: "intro" },
            { title: "Methods", page: 1, dest: "methods" },
            { title: "Results", page: 2, dest: "results" },
          ],
        }),
      );
      const main = lumine.packages.getActivePackage("pdf-view").mainModule;
      viewer = main.createViewer(file);
      viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
      await lumine.workspace.open(viewer);
      await viewer.whenReady();

      // Test orchestration may select named implementations. Production code
      // publishes only navigation.adapter and never opens or looks up this panel.
      lumine.commands.dispatch(viewer.viewport, "navigation-panel:open");
      await conditionPromise(
        () => navigation.navigationTree?.element.querySelectorAll(".navigation-text").length === 3,
        "PDF bookmarks in navigation-panel",
        15000,
      );
      const tree = navigation.navigationTree;
      const service = navigation.provideNavigationHeaders();
      assert.equal(service.getEditor(), viewer);
      assert.deepEqual(
        service.getFlattenHeaders().map((header) => header.text),
        ["Introduction", "Methods", "Results"],
      );
      assert.equal(service.getFlattenHeaders()[2].dest, "results");
      assert.deepEqual(
        [...tree.element.querySelectorAll(".navigation-text")].map((element) =>
          element.textContent.trim(),
        ),
        ["Introduction", "Methods", "Results"],
      );
      assert.equal(viewer.element.querySelector(".navigation-panel"), null);

      const navigate = mock.method(viewer.linkService, "goToDestination");
      tree.element.querySelectorAll(".navigation-text")[2].click();
      await conditionPromise(
        () => viewer.getCurrentPage() === 3,
        "navigation-panel PDF destination",
        10000,
      );
      assertCalledWith(navigate, "results");
      await conditionPromise(
        () =>
          service.getFlattenHeaders().find((header) => header.text === "Results")?.currentCount ===
          1,
        "navigation-panel active PDF bookmark",
        10000,
      );
    },
  );

  it(
    "publishes a complete long PDF outline and follows it without rebuilding rows on scroll",
    { timeout: 30000 },
    async ({ mock }) => {
      const file = path.join(directory, "long-outline.pdf");
      fs.writeFileSync(
        file,
        createPdf({
          pages: 64,
          outline: Array.from({ length: 64 }, (_, index) => ({
            title: `Section ${index + 1}`,
            page: index,
          })),
        }),
      );
      const main = lumine.packages.getActivePackage("pdf-view").mainModule;
      const service = navigation.provideNavigationHeaders();
      const publications = [];
      const observation = service.onDidUpdateHeaders((item) => {
        if (item !== viewer) return;
        publications.push(
          service.getFlattenHeaders().map((header) => ({
            text: header.text,
            badge: header.badge,
            row: header.startPoint?.row,
          })),
        );
      });
      try {
        viewer = main.createViewer(file);
        viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
        await lumine.workspace.open(viewer);
        await viewer.whenReady();
        lumine.commands.dispatch(viewer.viewport, "navigation-panel:open");
        await conditionPromise(
          () =>
            service.getFlattenHeaders().length === 64 &&
            service.getFlattenHeaders().every((header) => header.badge !== null),
          "resolved long PDF outline",
          15000,
        );
      } finally {
        observation.dispose();
      }
      assert.deepEqual(publications[0], []);
      const completed = publications.filter((headers) => headers.length > 0);
      assert.ok(completed.length > 0);
      const expected = Array.from({ length: 64 }, (_, index) => ({
        text: `Section ${index + 1}`,
        badge: index + 1,
        row: index,
      }));
      for (const headers of completed) assert.deepEqual(headers, expected);
      const tree = navigation.navigationTree;
      tree.element.style.height = "240px";
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await conditionPromise(
        () => tree.element.querySelectorAll(".navigation-text").length === 64,
        "long outline rows",
        10000,
      );
      const scroller = tree.refs.navigationScroller;
      scroller.scrollTop = 0;
      tree.cancelScrollAnimation();
      const initialRows = [...tree.element.querySelectorAll(".navigation-block")];
      const animate = mock.method(tree, "animateScrollTo");
      const update = mock.method(tree, "update");
      const build = mock.method(navigation.adapterManager, "buildHeaders");
      const media = window.matchMedia.bind(window);
      mock.method(window, "matchMedia", (query) =>
        query === "(prefers-reduced-motion: reduce)" ? { matches: false } : media(query),
      );
      const samples = [];
      let frame;
      let collecting = true;
      const sample = () => {
        samples.push(scroller.scrollTop);
        if (collecting) frame = requestAnimationFrame(sample);
      };
      frame = requestAnimationFrame(sample);
      try {
        viewer.goToPage(50);
        await conditionPromise(
          () =>
            animate.mock.callCount() > 0 &&
            !tree.scrollFrame.pending &&
            tree.scrollTargetTop === null,
          "smooth outline tracking",
          5000,
        );
        const finalPosition = scroller.scrollTop;
        assert.ok(finalPosition > 0);
        assert.equal(
          samples.some((value) => value > 0 && value < finalPosition - 1),
          true,
        );
        assert.equal(update.mock.callCount(), 0);
        assert.equal(build.mock.callCount(), 0);
        assert.deepEqual([...tree.element.querySelectorAll(".navigation-block")], initialRows);
      } finally {
        collecting = false;
        cancelAnimationFrame(frame);
      }
    },
  );

  it(
    "reveals a distant PDF outline immediately on focus changes and smoothly follows later scrolling",
    { timeout: 45000 },
    async ({ mock }) => {
      const file = path.join(directory, "focus-outline.pdf");
      fs.writeFileSync(
        file,
        createPdf({
          pages: 96,
          outline: Array.from({ length: 96 }, (_, index) => ({
            title: `Section ${index + 1}`,
            page: index,
          })),
        }),
      );
      const main = lumine.packages.getActivePackage("pdf-view").mainModule;
      viewer = main.createViewer(file);
      viewer.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
      await lumine.workspace.open(viewer);
      await viewer.whenReady();
      lumine.commands.dispatch(viewer.viewport, "navigation-panel:open");
      const service = navigation.provideNavigationHeaders();
      await conditionPromise(
        () =>
          service.getFlattenHeaders().length === 96 &&
          service.getFlattenHeaders().every((header) => header.badge !== null),
        "initial PDF outline metadata",
        15000,
      );
      const tree = navigation.navigationTree;
      tree.element.style.height = "240px";
      const grammar = await lumine.packages.activatePackage("language-javascript");
      await grammar.resourceLoadPromise;
      const source = await lumine.workspace.open(undefined, { split: "left" });
      source.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      source.setText("//$// Source section\n");
      const sourcePane = lumine.workspace.paneForItem(source);
      const sourceView = lumine.views.getView(source);
      const animate = mock.method(tree, "animateScrollTo");
      const update = mock.method(navigation, "updateAdapterHeaders");
      const media = window.matchMedia.bind(window);
      mock.method(window, "matchMedia", (query) =>
        query === "(prefers-reduced-motion: reduce)" ? { matches: false } : media(query),
      );

      // Repeat actual pointer activation. A resolved document must swap outlines
      // before the pointer handler returns, without replaying loading snapshots.
      for (let repeat = 0; repeat < 2; repeat++) {
        sourcePane.activate();
        sourceView.focus();
        await conditionPromise(
          () =>
            service.getEditor() === source &&
            service.getFlattenHeaders().length === 1 &&
            tree.element.querySelector(".navigation-text")?.textContent.trim() === "Source section",
          "source editor outline before PDF activation",
          10000,
        );
        assert.equal(sourceView.contains(document.activeElement), true);
        viewer.goToPage(85);
        await conditionPromise(
          () => viewer.location?.pageNumber === 85,
          "distant inactive PDF page",
          10000,
        );
        tree.cancelScrollAnimation();
        tree.refs.navigationScroller.scrollTop = 0;
        animate.mock.resetCalls();
        update.mock.resetCalls();
        viewer.viewport.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
        );
        assert.equal(service.getEditor(), viewer);
        assert.equal(service.getFlattenHeaders().length, 96);
        assert.equal(
          service.getFlattenHeaders().every((header) => header.badge !== null),
          true,
        );
        assert.equal(update.mock.callCount(), 1);
        assert.equal(update.mock.calls.at(-1).arguments[1].loading, false);
        await conditionPromise(
          () =>
            service.getEditor() === viewer &&
            service.getFlattenHeaders().length === 96 &&
            service.getFlattenHeaders().every((header) => header.badge !== null) &&
            update.mock.calls
              .map((call) => call.arguments)
              .some(([, options]) => options?.loading === false),
          "fully restored PDF outline",
          15000,
        );
        for (let frame = 0; frame < 2; frame++)
          await new Promise((resolve) => requestAnimationFrame(resolve));
        const snapshots = update.mock.calls
          .map((call) => call.arguments)
          .map(([, options]) => options);
        assert.equal(
          snapshots.some((options) => options.loading === true),
          false,
        );
        assert.equal(snapshots.at(-1).loading, false);
        assert.equal(animate.mock.callCount(), 0);
        assert.equal(tree.scrollFrame.pending, false);
        assert.equal(tree.scrollTargetTop, null);
        assert.ok(tree.refs.navigationScroller.scrollTop > 0);
        assert.equal(document.activeElement, viewer.viewport);

        viewer.goToPage(10);
        await conditionPromise(
          () =>
            animate.mock.callCount() > 0 &&
            !tree.scrollFrame.pending &&
            tree.scrollTargetTop === null,
          "smooth tracking after the initial PDF reveal",
          10000,
        );
      }
    },
  );
});
