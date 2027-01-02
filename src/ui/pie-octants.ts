const OCTANT_EXCEPTION_CODEPOINTS: ReadonlyMap<number, number> = new Map([
  [0, 0x0020],
  [1, 0x1cea8],
  [2, 0x1ceab],
  [3, 0x1fb82],
  [5, 0x2598],
  [10, 0x259d],
  [15, 0x2580],
  [20, 0x1fbe6],
  [40, 0x1fbe7],
  [63, 0x1fb85],
  [64, 0x1cea3],
  [80, 0x2596],
  [85, 0x258c],
  [90, 0x259e],
  [95, 0x259b],
  [128, 0x1cea0],
  [160, 0x2597],
  [165, 0x259a],
  [170, 0x2590],
  [175, 0x259c],
  [192, 0x2582],
  [240, 0x2584],
  [245, 0x2599],
  [250, 0x259f],
  [252, 0x2586],
  [255, 0x2588],
]);

const OCTANT_GLYPH_START = 0x1cd00;

const PIE_OCTANT_GLYPHS: readonly string[] = (() => {
  const glyphs: string[] = Array.from({length: 256}, () => ' ');
  let codepoint = OCTANT_GLYPH_START;

  for (let mask = 0; mask < glyphs.length; mask += 1) {
    const exception = OCTANT_EXCEPTION_CODEPOINTS.get(mask);
    glyphs[mask] = String.fromCodePoint(exception ?? codepoint++);
  }

  return glyphs;
})();

export const getPieOctantGlyph = (mask: number): string =>
  PIE_OCTANT_GLYPHS[mask];
