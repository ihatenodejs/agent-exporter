import {Writable} from 'node:stream';

import {describe, expect, it} from 'bun:test';
import chalk from 'chalk';
import {
  render,
  renderToString,
  type Instance,
  type RenderToStringOptions,
} from 'ink';

import {resolvePieRasterMode} from '../pie-raster-mode';
import {getPieSextantGlyph} from '../pie-sextants';
import {PieChart} from '../PieChart';

import type {PieRasterMode} from '../pie-raster-mode';
import type {PieChartSlice} from '../PieChart';
import type {ReactElement} from 'react';

const renderWithTrueColor = (
  element: ReactElement,
  options?: RenderToStringOptions,
): string => {
  const originalLevel = chalk.level;
  chalk.level = 3;
  try {
    return renderToString(element, options);
  } finally {
    chalk.level = originalLevel;
  }
};

class CaptureStream extends Writable {
  columns = 120;
  rows = 80;
  isTTY = true;
  output = '';

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.output += chunk.toString();
    callback();
  }
}

const ANSI_ESCAPE = String.fromCharCode(0x1b);

const getChipColors = (output: string): string[] =>
  [
    ...output.matchAll(
      new RegExp(`${ANSI_ESCAPE}\\[38;2;(\\d+;\\d+;\\d+)m■`, 'g'),
    ),
  ].map((match) => match[1]);

const getColorByLabel = (output: string, label: string): string | undefined => {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `\\u001B\\[38;2;(\\d+;\\d+;\\d+)m■[^\\n]*${escapedLabel}`,
  ).exec(output);
  return match?.[1];
};

const visibleLines = (output: string): string[] =>
  Bun.stripANSI(output).split('\n');

const detailedPieSlices: readonly PieChartSlice[] = [
  {label: 'Input', value: 28, color: '#ff3399'},
  {label: 'Output', value: 7, color: '#99ee33'},
  {label: 'Cache Read', value: 965, color: '#4433dd'},
];

describe('PieChart', () => {
  it('preserves custom colors and generates distinct colors for other slices', () => {
    const output = renderWithTrueColor(
      <PieChart
        width={80}
        slices={[
          {id: 'custom', label: 'Custom', value: 1, color: '#112233'},
          {id: 'generated-a', label: 'Generated A', value: 1},
          {id: 'generated-b', label: 'Generated B', value: 1},
        ]}
        showLegend
      />,
      {columns: 80},
    );
    const colors = getChipColors(output);

    expect(output).toContain('\u001B[38;2;17;34;51m■');
    expect(colors).toHaveLength(3);
    expect(new Set(colors).size).toBe(3);
    expect(colors.filter((color) => color === '17;34;51')).toHaveLength(1);
  });

  it('keeps title and legend opt-in', () => {
    const withoutOptions = renderToString(
      <PieChart
        width={40}
        slices={[{label: 'Alpha', value: 1}]}
      />,
      {columns: 40},
    );
    const withTitle = renderToString(
      <PieChart
        width={40}
        title="Costs"
        slices={[{label: 'Alpha', value: 1}]}
      />,
      {columns: 40},
    );

    expect(Bun.stripANSI(withoutOptions)).not.toContain('Alpha');
    expect(Bun.stripANSI(withoutOptions)).not.toContain('Costs');
    expect(Bun.stripANSI(withTitle)).toContain('Costs');
    expect(Bun.stripANSI(withTitle)).not.toContain('Alpha');
  });

  it('renders bold labels followed by unbolded percentages', () => {
    const output = renderWithTrueColor(
      <PieChart
        width={60}
        slices={[
          {label: 'Alpha', value: 75},
          {label: 'Beta', value: 25},
        ]}
        showLegend
        showPercentages
      />,
      {columns: 60},
    );

    expect(output).toContain('\u001B[1mAlpha\u001B[22m 75%');
    expect(output).toContain('\u001B[1mBeta\u001B[22m 25%');
    expect(output).not.toContain('\u001B[1m75%');
    expect(output).not.toContain('\u001B[1m25%');
  });

  it('excludes non-positive and non-finite slices from totals and legends', () => {
    const output = renderToString(
      <PieChart
        width={60}
        slices={[
          {label: 'Alpha', value: 75},
          {label: 'Beta', value: 25},
          {label: 'Zero', value: 0},
          {label: 'Negative', value: -10},
          {label: 'Infinite', value: Number.POSITIVE_INFINITY},
          {label: 'NaN', value: Number.NaN},
        ]}
        showLegend
        showPercentages
      />,
      {columns: 60},
    );
    const visible = Bun.stripANSI(output);

    expect(visible).toContain('Alpha 75%');
    expect(visible).toContain('Beta 25%');
    expect(visible).not.toContain('Zero');
    expect(visible).not.toContain('Negative');
    expect(visible).not.toContain('Infinite');
    expect(visible).not.toContain('NaN');
  });

  it('renders No data when no slice contributes a positive value', () => {
    const output = renderToString(
      <PieChart
        width={30}
        title="Costs"
        slices={[
          {label: 'Zero', value: 0},
          {label: 'Negative', value: -1},
        ]}
        showLegend
        showPercentages
      />,
      {columns: 30},
    );

    expect(Bun.stripANSI(output)).toContain('Costs');
    expect(Bun.stripANSI(output)).toContain('No data');
  });

  it('retains generated colors by identity across value and order changes', async () => {
    const originalLevel = chalk.level;
    chalk.level = 3;
    const stdout = new CaptureStream();
    const firstSlices: PieChartSlice[] = [
      {id: 'alpha-id', label: 'Alpha', value: 75},
      {id: 'beta-id', label: 'Beta', value: 25},
    ];
    let instance: Instance | undefined;

    try {
      instance = render(
        <PieChart
          width={60}
          slices={firstSlices}
          showLegend
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          interactive: false,
          patchConsole: false,
          debug: true,
        },
      );
      await instance.waitUntilRenderFlush();
      const firstOutput = stdout.output;
      const firstAlpha = getColorByLabel(firstOutput, 'Alpha');
      const firstBeta = getColorByLabel(firstOutput, 'Beta');

      expect(Bun.stripANSI(firstOutput)).toContain('■ Alpha');
      expect(Bun.stripANSI(firstOutput)).toContain('■ Beta');
      expect(firstAlpha).toBeDefined();
      expect(firstBeta).toBeDefined();

      instance.rerender(
        <PieChart
          width={60}
          slices={[
            {id: 'beta-id', label: 'Beta', value: 80},
            {id: 'alpha-id', label: 'Alpha', value: 20},
          ]}
          showLegend
        />,
      );
      await instance.waitUntilRenderFlush();
      const secondOutput = stdout.output.slice(firstOutput.length);

      expect(Bun.stripANSI(secondOutput)).toContain('■ Alpha');
      expect(Bun.stripANSI(secondOutput)).toContain('■ Beta');
      expect(getColorByLabel(secondOutput, 'Alpha')).toBe(firstAlpha);
      expect(getColorByLabel(secondOutput, 'Beta')).toBe(firstBeta);
    } finally {
      if (instance) {
        instance.unmount();
        await instance.waitUntilExit();
        instance.cleanup();
      }
      chalk.level = originalLevel;
    }
  });

  it('contains long labels below and above the side-layout threshold', () => {
    const slices: PieChartSlice[] = [
      {label: 'Alpha-abcdefghij', value: 50},
      {label: 'Beta-abcdefghijk', value: 50},
    ];
    const longestEntryWidth = 2 + Bun.stringWidth(slices[1].label) + 4;
    const sideThreshold = 16 + 2 + longestEntryWidth;

    for (const width of [sideThreshold - 1, sideThreshold]) {
      const output = renderToString(
        <PieChart
          width={width}
          slices={slices}
          showLegend
          showPercentages
        />,
        {columns: width},
      );
      const lines = visibleLines(output);

      expect(lines.every((line) => Bun.stringWidth(line) <= width)).toBe(true);
      expect(lines.some((line) => line.includes('Alpha-'))).toBe(true);
      expect(lines.some((line) => line.includes('Beta-'))).toBe(true);
    }
  });

  it('renders optional formattedValue next to percentage in the legend', () => {
    const output = renderToString(
      <PieChart
        width={60}
        slices={[
          {label: 'Input', value: 1_400_000, formattedValue: '1.4M'},
          {label: 'Output', value: 600_000, formattedValue: '600K'},
        ]}
        showLegend
        showPercentages
      />,
      {columns: 60},
    );
    const visible = Bun.stripANSI(output);

    expect(visible).toContain('■ Input 70% 1.4M');
    expect(visible).toContain('■ Output 30% 600K');
  });

  it('bounds a fitted right legend and truncates only wide labels', () => {
    const output = renderToString(
      <PieChart
        width={32}
        title="Split"
        slices={[
          {
            label: 'Alpha\nvery-long\tproject-name',
            value: 1,
            formattedValue: '1.4M',
          },
          {
            label: 'Beta-very-long-project-name',
            value: 1,
          },
        ]}
        showLegend
        showPercentages
        fitLegend
      />,
      {columns: 32},
    );
    const lines = visibleLines(output);
    const legendLines = lines.filter((line) => line.includes('■'));

    expect(lines[0]).toContain('Split');
    expect(lines).toHaveLength(8);
    expect(lines.every((line) => Bun.stringWidth(line) <= 32)).toBe(true);
    expect(legendLines).toHaveLength(2);
    expect(legendLines.every((line) => line.includes('50%'))).toBe(true);
    expect(
      legendLines.some((line) => line.includes('1.4M') && line.includes('Al')),
    ).toBe(true);
    expect(lines.some((line) => line.includes('…'))).toBe(true);
  });

  it('keeps colliding fitted project labels distinct at 48 columns', () => {
    const output = renderToString(
      <PieChart
        width={48}
        title="Projects"
        slices={[
          {
            id: 'integration-eu',
            label: 'customer-platform-integration-eu',
            value: 60,
          },
          {
            id: 'integration-us',
            label: 'customer-platform-integration-us',
            value: 40,
          },
        ]}
        showLegend
        showPercentages
        fitLegend
      />,
      {columns: 48},
    );
    const visible = Bun.stripANSI(output);
    const lines = visible.split('\n');
    const legendLines = lines.filter((line) => line.includes('■'));
    const legendLabels = legendLines.map(
      (line) => /■ (.+?) (?:60|40)%/u.exec(line)?.[1] ?? '',
    );

    expect(lines.every((line) => Bun.stringWidth(line) <= 48)).toBe(true);
    expect(legendLines).toHaveLength(2);
    expect(legendLabels.every((label) => label.length > 0)).toBe(true);
    expect(new Set(legendLabels).size).toBe(2);
    expect(legendLabels.every((label) => label.includes('customer'))).toBe(
      true,
    );
  });

  it('includes the legend title width in the right-legend layout budget', () => {
    for (const fitLegend of [false, true] as const) {
      const output = renderToString(
        <PieChart
          width={25}
          title="Costs today"
          slices={[{label: 'A', value: 1}]}
          showLegend
          fitLegend={fitLegend}
        />,
        {columns: 25},
      );
      const visible = Bun.stripANSI(output);
      const lines = visible.split('\n');

      expect(visible).toContain('Costs today');
      expect(visible).toContain('■ A');
      expect(lines[0]?.trim()).toBe('Costs today');
      expect(lines.some((line) => line.trim() === '■ A')).toBe(true);
      expect(lines.every((line) => Bun.stringWidth(line) <= 25)).toBe(true);
    }
  });

  it('left-aligns title and chart content when align is left', () => {
    const output = renderToString(
      <PieChart
        width={60}
        title="Tokens"
        align="left"
        slices={[
          {label: 'Input', value: 75},
          {label: 'Output', value: 25},
        ]}
        showLegend
        showPercentages
      />,
      {columns: 60},
    );
    const lines = visibleLines(output);

    expect(lines[0]?.indexOf('Tokens')).toBe(lines[1]?.indexOf('■ Input'));
    // Row 4 is the equator of the 16-row (8-line) pie where the circle reaches x = 0.
    expect(lines[4]?.trimStart().length).toBe(lines[4]?.length);
  });

  it('preserves legend percentages and side-layout alignment in all raster modes', () => {
    const outputs = (['half-block', 'sextant', 'octant'] as const).map(
      (rasterMode) =>
        Bun.stripANSI(
          renderToString(
            <PieChart
              width={60}
              slices={detailedPieSlices}
              showLegend
              showPercentages
              fitLegend
              rasterMode={rasterMode}
            />,
            {columns: 60},
          ),
        ),
    );

    for (const visible of outputs) {
      const lines = visible.split('\n');
      expect(lines).toHaveLength(8);
      expect(visible).toContain('■ Input 2.8%');
      expect(visible).toContain('■ Output 0.7%');
      expect(visible).toContain('■ Cache Read 96.5%');
    }

    const legendColumns = outputs.map((visible) => {
      const legendLine = visible
        .split('\n')
        .find((line) => line.includes('■ Input'));
      expect(legendLine).toBeDefined();
      if (!legendLine) {
        throw new Error('Expected an Input legend line');
      }
      const legendIndex = legendLine.indexOf('■ Input');
      return Bun.stringWidth(legendLine.slice(0, legendIndex));
    });

    for (const legendColumn of legendColumns) {
      expect(legendColumn).toBe(legendColumns[0]);
    }
  });

  it('uses sextant and octant glyphs in detailed modes and keeps the half-block fallback', () => {
    const [fallbackChart, sextantChart, octantChart] = (
      ['half-block', 'sextant', 'octant'] as const
    ).map((rasterMode) =>
      Bun.stripANSI(
        renderToString(
          <PieChart
            width={16}
            slices={detailedPieSlices}
            rasterMode={rasterMode}
          />,
          {columns: 16},
        ),
      ),
    );
    const fallbackCharacters = fallbackChart.replace(/\n/g, '');
    const sextantCharacters = sextantChart.replace(/\n/g, '');

    expect(octantChart.split('\n')).toHaveLength(8);
    expect(sextantChart.split('\n')).toHaveLength(8);
    expect(fallbackChart.split('\n')).toHaveLength(8);
    expect(octantChart).toMatch(/[\u{1CD00}-\u{1CDE5}]/u);
    expect(sextantCharacters).toMatch(/[\u{1FB00}-\u{1FB3B}]/u);
    expect(sextantCharacters).toMatch(
      /^[ \u{1FB00}-\u{1FB3B}\u2588\u258C\u2590]+$/u,
    );
    expect(fallbackCharacters).toMatch(/^[ \u2580\u2584\u2588]+$/u);
    expect(fallbackCharacters).toMatch(/[\u2580\u2584]/u);
  });

  it('renders the Tern automatic sextant raster for the dashboard prop', () => {
    const output = Bun.stripANSI(
      renderToString(
        <PieChart
          width={16}
          slices={detailedPieSlices}
          rasterMode={resolvePieRasterMode(true, 3, {
            TERM: 'xterm-kitty',
            TERM_PROGRAM: 'tern',
            TERM_PROGRAM_VERSION: '1.0.8',
          })}
        />,
        {columns: 16},
      ),
    );
    const characters = output.replace(/\n/g, '');

    expect(output.split('\n')).toHaveLength(8);
    expect(characters).toMatch(/[\u{1FB00}-\u{1FB3B}]/u);
    expect(characters).toMatch(/^[ \u{1FB00}-\u{1FB3B}\u2588\u258C\u2590]+$/u);
    expect(characters).not.toMatch(/[\u{1CD00}-\u{1CDE5}]/u);
  });

  it('renders a single positive slice at width 1 in sextant mode', () => {
    const output = Bun.stripANSI(
      renderToString(
        <PieChart
          width={1}
          slices={[{label: 'Only', value: 1, color: '#ff3399'}]}
          rasterMode="sextant"
        />,
        {columns: 1},
      ),
    );

    expect(output).toBe('\u{1FB02}');
  });

  it('paints every slice color into the octant raster', () => {
    const output = renderWithTrueColor(
      <PieChart
        width={16}
        slices={detailedPieSlices}
        rasterMode="octant"
      />,
      {columns: 16},
    );
    const visible = Bun.stripANSI(output);

    expect(visible.split('\n')).toHaveLength(8);
    expect(visible).not.toContain('■');

    for (const rgb of ['255;51;153', '153;238;51', '68;51;221']) {
      expect(output).toMatch(new RegExp(`(?:38|48);2;${rgb}m`));
    }
  });

  it('paints every slice color into the sextant raster', () => {
    const output = renderWithTrueColor(
      <PieChart
        width={16}
        slices={[
          {label: 'Input', value: 50, color: '#ff3399'},
          {label: 'Output', value: 30, color: '#99ee33'},
          {label: 'Cache Read', value: 20, color: '#4433dd'},
        ]}
        rasterMode="sextant"
      />,
      {columns: 16},
    );
    const visible = Bun.stripANSI(output);

    expect(visible.split('\n')).toHaveLength(8);
    expect(visible).not.toContain('■');

    for (const rgb of ['255;51;153', '153;238;51', '68;51;221']) {
      expect(output).toMatch(new RegExp(`(?:38|48);2;${rgb}m`));
    }
  });

  it('renders width 15 and width 1 in all modes without wrapping', () => {
    for (const rasterMode of ['half-block', 'sextant', 'octant'] as const) {
      const width15Lines = visibleLines(
        renderToString(
          <PieChart
            width={15}
            slices={detailedPieSlices}
            rasterMode={rasterMode}
          />,
          {columns: 15},
        ),
      );
      expect(width15Lines).toHaveLength(8);
      expect(width15Lines.every((line) => Bun.stringWidth(line) <= 15)).toBe(
        true,
      );
      expect(width15Lines.some((line) => Bun.stringWidth(line) === 15)).toBe(
        true,
      );

      const width1Lines = visibleLines(
        renderToString(
          <PieChart
            width={1}
            slices={detailedPieSlices}
            rasterMode={rasterMode}
          />,
          {columns: 1},
        ),
      );
      expect(width1Lines).toHaveLength(1);
      expect(Bun.stringWidth(width1Lines[0] ?? '')).toBe(1);
    }
  });

  it('renders No data without raster for all-zero slices in all modes', () => {
    for (const rasterMode of ['half-block', 'sextant', 'octant'] as const) {
      const visible = Bun.stripANSI(
        renderToString(
          <PieChart
            width={30}
            slices={[
              {label: 'Input', value: 0, color: '#ff3399'},
              {label: 'Output', value: 0, color: '#99ee33'},
            ]}
            rasterMode={rasterMode}
          />,
          {columns: 30},
        ),
      );

      expect(visible).toContain('No data');
      expect(visible).not.toMatch(/[\u2580\u2584\u2588]/u);
      expect(visible).not.toMatch(/[\u{1FB00}-\u{1FB3B}]/u);
      expect(visible).not.toMatch(/[\u{1CD00}-\u{1CDE5}]/u);
    }
  });
});

describe('getPieSextantGlyph', () => {
  it('maps masks to the sextant repertoire and classic aliases', () => {
    const expected: readonly (readonly [number, number])[] = [
      [0, 0x0020],
      [1, 0x1fb00],
      [3, 0x1fb02],
      [20, 0x1fb13],
      [21, 0x258c],
      [22, 0x1fb14],
      [41, 0x1fb27],
      [42, 0x2590],
      [43, 0x1fb28],
      [62, 0x1fb3b],
      [63, 0x2588],
    ];
    for (const [mask, codepoint] of expected) {
      expect(getPieSextantGlyph(mask)).toBe(String.fromCodePoint(codepoint));
    }
  });

  it('emits one terminal cell for every valid mask', () => {
    for (let mask = 0; mask < 64; mask += 1) {
      expect(Bun.stringWidth(getPieSextantGlyph(mask))).toBe(1);
    }
  });
});

describe('resolvePieRasterMode', () => {
  const cases: readonly {
    readonly label: string;
    readonly isTTY?: boolean;
    readonly colorLevel?: number;
    readonly env: NodeJS.ProcessEnv;
    readonly expected: PieRasterMode;
  }[] = [
    {
      label: 'enables octant mode for Ghostty 1.2.0',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'octant',
    },
    {
      label: 'compares Ghostty 1.10.0+build numerically',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.10.0+build',
      },
      expected: 'octant',
    },
    {
      label: 'keeps half-block mode for Ghostty 1.1.9',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.1.9',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when Ghostty omits its version',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a malformed Ghostty version',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a Ghostty prerelease version',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0-rc.1',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for an unknown terminal',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'iTerm.app',
        TERM_PROGRAM_VERSION: '3.5.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when only TERM=xterm-ghostty is set',
      env: {TERM: 'xterm-ghostty'},
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode inside tmux',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        TMUX: '/tmp/tmux-1000/default,1,0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode inside screen',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        STY: 'screen-123.pts-0.host',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for TERM=screen-256color',
      env: {
        TERM: 'screen-256color',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for TERM=tmux-256color',
      env: {
        TERM: 'tmux-256color',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for bare TERM=screen',
      env: {
        TERM: 'screen',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for bare TERM=tmux',
      env: {
        TERM: 'tmux',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for dotted TERM=screen.xterm-256color',
      env: {
        TERM: 'screen.xterm-256color',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for dotted TERM=tmux.xterm-256color',
      env: {
        TERM: 'tmux.xterm-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '0.9.61',
      },
      expected: 'half-block',
    },
    {
      label: 'ignores empty TMUX and STY values during auto detection',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        TMUX: '',
        STY: '',
      },
      expected: 'octant',
    },
    {
      label: 'keeps half-block mode for redirected output',
      isTTY: false,
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for TERM=dumb',
      env: {
        TERM: 'dumb',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when color is disabled',
      colorLevel: 0,
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
      },
      expected: 'half-block',
    },
    {
      label: 'honors AGENT_EXPORTER_PIE_DETAIL=half-block on Ghostty',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        AGENT_EXPORTER_PIE_DETAIL: 'half-block',
      },
      expected: 'half-block',
    },
    {
      label: 'honors AGENT_EXPORTER_PIE_DETAIL=octant on another terminal',
      env: {
        TERM: 'xterm-256color',
        AGENT_EXPORTER_PIE_DETAIL: 'octant',
      },
      expected: 'octant',
    },
    {
      label: 'forces half-block on redirected output despite octant override',
      isTTY: false,
      env: {
        TERM: 'xterm-256color',
        AGENT_EXPORTER_PIE_DETAIL: 'octant',
      },
      expected: 'half-block',
    },
    {
      label: 'forces half-block without color despite octant override',
      colorLevel: 0,
      env: {
        TERM: 'xterm-256color',
        AGENT_EXPORTER_PIE_DETAIL: 'octant',
      },
      expected: 'half-block',
    },
    {
      label: 'forces half-block for TERM=dumb despite octant override',
      env: {
        TERM: 'dumb',
        AGENT_EXPORTER_PIE_DETAIL: 'octant',
      },
      expected: 'half-block',
    },
    {
      label: 'falls through invalid overrides to auto detection',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        AGENT_EXPORTER_PIE_DETAIL: 'invalid',
      },
      expected: 'octant',
    },
    {
      label:
        'falls through invalid overrides to half-block for unknown terminals',
      env: {
        TERM: 'xterm-256color',
        AGENT_EXPORTER_PIE_DETAIL: 'invalid',
      },
      expected: 'half-block',
    },
    {
      label: 'falls through an empty override to auto detection',
      env: {
        TERM: 'xterm-ghostty',
        TERM_PROGRAM: 'ghostty',
        TERM_PROGRAM_VERSION: '1.2.0',
        AGENT_EXPORTER_PIE_DETAIL: '',
      },
      expected: 'octant',
    },
    {
      label: 'enables sextant mode for Tern 0.9.61 with TERM=xterm-kitty',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '0.9.61',
      },
      expected: 'sextant',
    },
    {
      label: 'enables sextant mode for Tern 0.9.61 with TERM=xterm-256color',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '0.9.61',
      },
      expected: 'sextant',
    },
    {
      label: 'enables sextant mode for a Tern build version',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8+build.1',
      },
      expected: 'sextant',
    },
    {
      label: 'enables sextant mode for Tern with 16-color output',
      colorLevel: 1,
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8+build.1',
      },
      expected: 'sextant',
    },
    {
      label: 'keeps half-block mode for Tern 0.9.60',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '0.9.60',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when Tern omits its version',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a short Tern version',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a prefixed Tern version',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: 'v1.0.8',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a Tern prerelease version',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8-rc.1',
      },
      expected: 'half-block',
    },
    {
      label: 'enables sextant mode for the first qualifying WezTerm build',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '20210814-124438-54e29167',
      },
      expected: 'sextant',
    },
    {
      label: 'enables sextant mode for a later WezTerm build',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '20240203-110809-5046fc22',
      },
      expected: 'sextant',
    },
    {
      label: 'keeps half-block mode just below the WezTerm build floor',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '20210814-124437-54e29167',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when WezTerm omits its version',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a malformed WezTerm build',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '20240203-110809-5046f',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for a SemVer WezTerm version',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '3.4.0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when only TERM=xterm-kitty is set',
      env: {TERM: 'xterm-kitty'},
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode when only KITTY_WINDOW_ID is set',
      env: {
        TERM: 'xterm-kitty',
        KITTY_WINDOW_ID: '1',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for VS Code with truecolor output',
      env: {
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'vscode',
        TERM_PROGRAM_VERSION: '1.96.0',
        COLORTERM: 'truecolor',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for Tern inside tmux',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        TMUX: '/tmp/tmux-1000/default,1,0',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for Tern inside screen',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        STY: 'screen-123.pts-0.host',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for Tern with TERM=tmux-256color',
      env: {
        TERM: 'tmux-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
      },
      expected: 'half-block',
    },
    {
      label: 'keeps half-block mode for Tern with TERM=screen-256color',
      env: {
        TERM: 'screen-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
      },
      expected: 'half-block',
    },
    {
      label: 'honors sextant override inside a multiplexer on a colored TTY',
      env: {
        TERM: 'tmux-256color',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        TMUX: '/tmp/tmux-1000/default,1,0',
        AGENT_EXPORTER_PIE_DETAIL: 'sextant',
      },
      expected: 'sextant',
    },
    {
      label: 'honors half-block override on Tern',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'half-block',
      },
      expected: 'half-block',
    },
    {
      label: 'honors octant override on Tern',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'octant',
      },
      expected: 'octant',
    },
    {
      label: 'forces half-block on redirected output despite sextant override',
      isTTY: false,
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'sextant',
      },
      expected: 'half-block',
    },
    {
      label: 'forces half-block without color despite sextant override',
      colorLevel: 0,
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'sextant',
      },
      expected: 'half-block',
    },
    {
      label: 'forces half-block for TERM=dumb despite sextant override',
      env: {
        TERM: 'dumb',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'sextant',
      },
      expected: 'half-block',
    },
    {
      label: 'falls through an unknown override to Tern auto detection',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: 'invalid',
      },
      expected: 'sextant',
    },
    {
      label: 'falls through an empty override to Tern auto detection',
      env: {
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'tern',
        TERM_PROGRAM_VERSION: '1.0.8',
        AGENT_EXPORTER_PIE_DETAIL: '',
      },
      expected: 'sextant',
    },
  ];

  for (const testCase of cases) {
    it(testCase.label, () => {
      expect(
        resolvePieRasterMode(
          testCase.isTTY ?? true,
          testCase.colorLevel ?? 3,
          testCase.env,
        ),
      ).toBe(testCase.expected);
    });
  }
});
