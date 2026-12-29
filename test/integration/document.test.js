const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPdf } = require("../helpers/pdf-fixture");

describe("PDF disk range cancellation", () => {
  let directory, document, releaseRange;

  beforeEach(async () => {
    await lumine.packages.activatePackage("pdf-view");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-worker-range-"));
  });

  afterEach(async () => {
    releaseRange?.();
    await document?.destroy();
    await lumine.packages.deactivatePackage("pdf-view");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("loads fonts and annotation images from the active PDF package", async () => {
    const { assetURL } = require("../../lib/pdfjs");
    const font = await fetch(assetURL("standard_fonts/FoxitSerif.pfb"));
    assert.equal(font.status, 200);
    assert.ok((await font.arrayBuffer()).byteLength > 0);
    const icon = new Image();
    icon.src = assetURL("web/images/annotation-check.svg");
    await icon.decode();
    assert.ok(icon.naturalWidth > 0);
  });

  it("releases the worker bootstrap on deactivation and recreates it on demand", async (t) => {
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const { GlobalWorkerOptions } = require("../../lib/pdfjs").getLibrary();
    const first = GlobalWorkerOptions.workerSrc;
    assert.ok(first.startsWith("blob:"));
    await lumine.packages.deactivatePackage("pdf-view");
    assert.equal(revoke.mock.calls.filter(({ arguments: [url] }) => url === first).length, 1);
    await lumine.packages.activatePackage("pdf-view");
    const next = require("../../lib/pdfjs").getLibrary().GlobalWorkerOptions.workerSrc;
    assert.ok(next.startsWith("blob:"));
    assert.notEqual(next, first);
  });

  it("terminates the worker while a page is waiting for an unfinished disk range", async () => {
    const file = path.join(directory, "document.pdf");
    fs.writeFileSync(file, createPdf({ pages: 4, pagePadding: 1024 * 1024, pageTreeGroupSize: 1 }));
    const PdfDocument = require("../../lib/document");
    document = new PdfDocument(file);
    const pdf = await document.open();
    assert.equal(Object.prototype.toString.call(document.task._worker.port), "[object Worker]");
    const read = document.read.bind(document);
    let rangeStarted = false;
    const blocked = new Promise((resolve) => (releaseRange = resolve));
    document.read = async (...args) => {
      rangeStarted = true;
      await blocked;
      return read(...args);
    };
    const pageResult = pdf.getPage(2).then(
      () => ({ resolved: true }),
      (error) => ({ error }),
    );
    await conditionPromise(() => rangeStarted, "middle page disk range", 2000);
    assert.equal(document.pageRequests.size, 1);

    let destroyed = false;
    document.destroy().then(() => (destroyed = true));
    await conditionPromise(
      () => destroyed,
      "document cancellation with an outstanding range",
      2000,
    );
    const result = await pageResult;
    assert.equal(result.resolved, undefined);
    assert.match(result.error?.message || "", /terminated|destroyed|cancelled|aborted/i);
    assert.equal(document.pageRequests.size, 0);
    assert.equal(document.handle, null);
  });
});
