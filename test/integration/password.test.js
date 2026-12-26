const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("PDF password input ownership", () => {
  let viewer;

  beforeEach(() => {
    const PdfView = require("../../lib/viewer");
    viewer = Object.create(PdfView.prototype);
    viewer.element = document.createElement("div");
    window.attachToDOM(viewer.element);
  });

  afterEach(() => viewer.closePassword());

  it("submits a masked mini editor once and releases its registration", ({ mock }) => {
    const baseline = lumine.textEditors.getEditors().length;
    const reply = mock.fn();
    const form = viewer.showPassword(reply);
    const editor = viewer.passwordEditor;
    assert.equal(editor.getElement().style.webkitTextSecurity, "none");
    editor.setText("document secret");
    assert.equal(editor.getElement().style.webkitTextSecurity, "disc");
    editor.setText("");
    assert.equal(editor.getElement().style.webkitTextSecurity, "none");
    editor.setText("document secret");
    assert.equal(editor.getElement().style.webkitTextSecurity, "disc");
    assert.equal(lumine.textEditors.getEditors().length, baseline + 1);
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    assert.deepEqual(
      reply.mock.calls.map((call) => call.arguments),
      [["document secret"]],
    );
    assert.equal(viewer.passwordElement, null);
    assert.equal(editor.isDestroyed(), true);
    assert.equal(lumine.textEditors.getEditors().length, baseline);
  });

  it("cancels with Escape and retires an older password request", ({ mock }) => {
    const first = mock.fn();
    const stale = viewer.showPassword(first);
    const editor = viewer.passwordEditor;
    const cancel = mock.fn();
    viewer.showPassword(mock.fn(), 2, cancel);
    assert.equal(editor.isDestroyed(), true);
    assert.ok(
      viewer.passwordElement
        .querySelector('[role="alert"]')
        .textContent.includes("Incorrect password"),
    );
    stale.dispatchEvent(new Event("submit", { cancelable: true }));
    assert.equal(first.mock.callCount(), 0);
    lumine.commands.dispatch(viewer.passwordEditor.getElement(), "core:cancel");
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(viewer.passwordElement, null);
  });
});
