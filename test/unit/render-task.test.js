const { it } = require("node:test");
const assert = require("node:assert/strict");
const { getLibrary, guardCanvasTask, resumeCanvasTask } = require("../../lib/pdfjs");

function textTask(length = 40) {
  const { OPS } = getLibrary();
  return {
    _internalRenderTask: {
      _nextBound() {},
      _scheduleNextBound() {},
      _useRequestAnimationFrame: true,
      operatorList: {
        lastChunk: true,
        fnArray: [OPS.beginText, OPS.showText, OPS.endText],
        argsArray: [null, [Array(length)], null],
      },
    },
  };
}

it("resumes a small text page immediately for just one continuation", () => {
  const task = textTask();
  const internal = task._internalRenderTask;
  const error = new Error("cancelled");
  assert.throws(
    () =>
      resumeCanvasTask(task, () => {
        assert.equal(internal._useRequestAnimationFrame, false);
        throw error;
      }),
    error,
  );
  assert.equal(internal._useRequestAnimationFrame, true);
});

it("keeps expensive or incomplete draws on the normal frame schedule", () => {
  const { OPS } = getLibrary();
  for (const change of [
    (list) => {
      list.lastChunk = false;
    },
    (list) => {
      list.fnArray = Array(500).fill(OPS.save);
    },
    (list) => {
      list.argsArray[1][0] = Array(5000);
    },
    (list) => {
      list.fnArray.push(OPS.constructPath);
    },
    (list) => {
      list.fnArray.push(OPS.paintImageXObject);
    },
    (list, task) => {
      task.isWorkerRendering = true;
    },
  ]) {
    const task = textTask();
    const internal = task._internalRenderTask;
    change(internal.operatorList, task);
    let scheduled;
    resumeCanvasTask(task, () => {
      scheduled = internal._useRequestAnimationFrame;
    });
    assert.equal(scheduled, true);
  }
});

it("keeps the public pause and resume callbacks when PDF.js internals are unavailable", () => {
  let parked,
    calls = 0;
  const task = { onContinue: (next) => next() };
  guardCanvasTask(task, (next) => {
    parked = next;
    return true;
  });
  task.onContinue(() => calls++);
  assert.equal(calls, 0);
  resumeCanvasTask(task, parked);
  assert.equal(calls, 1);
});
