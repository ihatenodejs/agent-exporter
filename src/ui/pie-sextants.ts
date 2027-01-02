const SEXTANT_EXCEPTION_CODEPOINTS: ReadonlyMap<number, number> = new Map([
  [0, 0x0020],
  [21, 0x258c],
  [42, 0x2590],
  [63, 0x2588],
]);

const SEXTANT_GLYPH_START = 0x1fb00;

const PIE_SEXTANT_GLYPHS: readonly string[] = (() => {
  const glyphs: string[] = Array.from({length: 64}, () => ' ');
  let codepoint = SEXTANT_GLYPH_START;

  for (let mask = 0; mask < glyphs.length; mask += 1) {
    const exception = SEXTANT_EXCEPTION_CODEPOINTS.get(mask);
    glyphs[mask] = String.fromCodePoint(exception ?? codepoint++);
  }

  return glyphs;
})();

export const getPieSextantGlyph = (mask: number): string =>
  PIE_SEXTANT_GLYPHS[mask];
