// Leaves store paper width and the distance to the next page. Each parent
// holds the widest sheet and total distance in its half-open page range.
// The unused leaves of the complete tree contribute neither paper nor gaps.
class PageGeometry {
  constructor(count, gap = 10) {
    this.count = count;
    this.gap = gap;
    this.base = 1;
    while (this.base < count) this.base *= 2;
    this.widths = new Float64Array(2 * this.base);
    this.heights = new Float64Array(2 * this.base);
    this.reset(0, 0);
  }

  get width() {
    return this.widths[1];
  }

  get height() {
    return this.heights[1];
  }

  reset(width, height) {
    const { base, count } = this;
    this.widths.fill(width, base, base + count);
    this.heights.fill(height + this.gap, base, base + count);
    for (let node = base - 1; node > 0; node--) this.#combine(node);
  }

  #combine(node) {
    const left = node * 2;
    this.widths[node] = Math.max(this.widths[left], this.widths[left + 1]);
    this.heights[node] = this.heights[left] + this.heights[left + 1];
  }

  set(index, width, height) {
    const leaf = this.base + index;
    const pitch = height + this.gap;
    if (this.widths[leaf] === width && this.heights[leaf] === pitch) return false;
    this.widths[leaf] = width;
    this.heights[leaf] = pitch;
    for (let node = leaf >>> 1; node > 0; node >>>= 1) this.#combine(node);
    return true;
  }

  size(index) {
    const leaf = this.base + index;
    return { width: this.widths[leaf], height: this.heights[leaf] - this.gap };
  }

  top(index) {
    if (index === this.count) return this.height;
    let top = 0;
    // At each right child, all sheets in its left sibling precede us.
    for (let node = this.base + index; node > 1; node >>>= 1) {
      if (node & 1) top += this.heights[node - 1];
    }
    return top;
  }

  first(top) {
    // Find the first bottom strictly beyond top. Subtract the final gap
    // from each candidate subtree so a point in a gap selects the next row.
    if (this.height - this.gap <= top) return this.count;
    let node = 1;
    while (node < this.base) {
      node *= 2;
      if (this.heights[node] - this.gap <= top) {
        top -= this.heights[node];
        node++;
      }
    }
    return node - this.base;
  }
}

module.exports = PageGeometry;
