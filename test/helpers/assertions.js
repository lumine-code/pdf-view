"use strict";

const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");

function assertClose(actual, expected, precision = 2, close = true) {
  const scale = 10 ** (precision + 1);
  const delta = Math.round(Math.abs(actual - expected) * scale);
  assert.equal(
    delta <= 5,
    close,
    `Expected ${actual} ${close ? "" : "not "}to match ${expected} at precision ${precision}`,
  );
}

function assertCalledWith(fn, ...args) {
  assert.ok(
    fn.mock.calls.some((call) => isDeepStrictEqual(call.arguments, args)),
    "No call matched the expected arguments",
  );
}

module.exports = { assertClose, assertCalledWith };
