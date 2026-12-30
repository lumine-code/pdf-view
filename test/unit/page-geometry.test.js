const test = require("node:test");
const assert = require("node:assert/strict");
const PageGeometry = require("../../lib/page-geometry");

test("the column starts at zero and reserves one gap after the last sheet", () => {
  const column = new PageGeometry(1);
  column.reset(612, 792);
  assert.equal(column.top(0), 0);
  assert.equal(column.width, 612);
  assert.equal(column.height, 802);
  assert.equal(column.top(1), 802);
  assert.equal(column.first(-1), 0);
  assert.equal(column.first(791.5), 0);
  assert.equal(column.first(792), 1);
  assert.equal(column.first(802), 1);
  assert.equal(column.set(0, 612, 792), false);
  assert.equal(column.set(0, 800, 0), true);
  assert.deepEqual(column.size(0), { width: 800, height: 0 });
  assert.equal(column.height, 10);
  assert.equal(column.first(0), 1);
});

test("a gap selects the next sheet, including a zero-height sheet above its own gap", () => {
  const column = new PageGeometry(3, 5);
  column.reset(80, 100);
  column.set(1, 50, 0);
  assert.equal(column.first(99.5), 0);
  assert.equal(column.first(100), 1);
  assert.equal(column.first(104.5), 1);
  assert.equal(column.first(105), 2);
  assert.equal(column.top(2), 110);
  assert.equal(column.first(110), 2);
  assert.equal(column.first(210), 3);
  assert.equal(column.height, 215);
});

test("shrinking tied widest sheets and resetting 5000 pages restores the full extent", () => {
  const column = new PageGeometry(5000);
  column.reset(500, 1000000);
  column.set(4999, 800, 800);
  column.set(9, 800, 100);
  assert.equal(column.width, 800);
  assert.equal(column.set(9, 400, 100), true);
  assert.equal(column.width, 800);
  const end = 4998 * 1000010 + 110;
  assert.equal(column.top(4999), end);
  assert.equal(column.first(end - 11), 4998);
  assert.equal(column.first(end - 10), 4999);
  assert.equal(column.first(end + 800), 5000);
  assert.equal(column.height, end + 810);
  column.set(4999, 400, 800);
  assert.equal(column.width, 500);
  column.reset(700, 500);
  assert.equal(column.height, 5000 * 510);
  assert.equal(column.width, 700);
  assert.deepEqual(column.size(9), { width: 700, height: 500 });
  assert.equal(column.top(4999), 4999 * 510);
});

test("mixed paper sizes agree with a linear scan through changes and reversals", () => {
  let seed = 0x4ab572;
  const random = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  for (const [count, gap] of [
    [0, 10],
    [64, 0],
    [387, 10],
    [5000, 7],
  ]) {
    const column = new PageGeometry(count, gap);
    column.reset(460, 690);
    const pages = Array.from({ length: count }, () => ({ width: 460, height: 690 }));
    for (let step = 0; step < 100; step++) {
      if (count) {
        const index = random(count);
        const width = random(1600);
        const height = step % 5 === 0 ? 0 : random(1600);
        column.set(index, width, height);
        pages[index] = { width, height };
        assert.deepEqual(column.size(index), pages[index]);
      }
      let total = 0;
      let widest = 0;
      const bottoms = pages.map(({ width, height }) => {
        total += height + gap;
        widest = Math.max(widest, width);
        return total - gap;
      });
      assert.equal(column.height, total);
      assert.equal(column.width, widest);
      const index = random(count + 1);
      assert.equal(column.top(index), index ? bottoms[index - 1] + gap : 0);
      const bottom = bottoms[index] ?? total;
      for (const top of [random(total + 2), bottom - 0.5, bottom, bottom + gap]) {
        const first = bottoms.findIndex((value) => value > top);
        assert.equal(column.first(top), first < 0 ? count : first);
      }
    }
  }
});
