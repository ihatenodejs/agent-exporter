import {Readable, Writable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';

import {describe, expect, it} from 'bun:test';
import {render, Text} from 'ink';

import {Dashboard} from '../Dashboard';
import {useTerminalSize} from '../use-terminal-size';

import type {
  AggregatedUsageRow,
  HarnessUsageRow,
  UsageSummary,
} from '../../core/statistics';
import type {ReactElement} from 'react';

class CaptureStream extends Writable {
  isTTY = true;
  output = '';

  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    super();
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.output += chunk.toString();
    callback();
  }
}

class InputStream extends Readable {
  isRaw = false;
  isTTY = true;

  override _read(): void {
    // Ink pushes input into this stream.
  }

  setRawMode(isRaw: boolean): this {
    this.isRaw = isRaw;
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

const createUsageRow = (
  name: string,
  totalCost: number,
  totalTokens: number,
  messageCount = 1,
): AggregatedUsageRow => ({
  name,
  messageCount,
  inputTokens: totalTokens,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  totalTokens,
  totalCost,
  activeDays: 1,
});

const createUsageSummary = ({
  harnessRows = [],
  projectRows = [],
  providerRows = [],
  modelRows = [],
}: {
  readonly harnessRows?: HarnessUsageRow[];
  readonly projectRows?: AggregatedUsageRow[];
  readonly providerRows?: AggregatedUsageRow[];
  readonly modelRows?: AggregatedUsageRow[];
} = {}): UsageSummary => {
  const allRows =
    modelRows.length > 0
      ? modelRows
      : providerRows.length > 0
        ? providerRows
        : projectRows;
  const totalCost = allRows.reduce((sum, row) => sum + row.totalCost, 0);
  const totalTokens = allRows.reduce((sum, row) => sum + row.totalTokens, 0);
  const messageCount = allRows.reduce((sum, row) => sum + row.messageCount, 0);

  return {
    totals: {
      inputTokens: totalTokens,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalCost,
      totalTokens,
    },
    harnessRows,
    projectRows,
    providerRows,
    modelRows,
    messageCount,
    activeDays: allRows.length > 0 ? 1 : 0,
    totalDays: 1,
    averageDailyCost: totalCost,
    averageDailyTokens: totalTokens,
  };
};

const dashboard = (
  summary: UsageSummary,
  useRawLabels = false,
  canNavigatePrevious = false,
  canNavigateNext = false,
  pricingWarning: string | null = null,
  projectFilter?: string,
): ReactElement => (
  <Dashboard
    summary={summary}
    rangeDescription="Today"
    useRawLabels={useRawLabels}
    projectFilter={projectFilter}
    onRefresh={() => undefined}
    onPeriodChange={() => undefined}
    onPeriodNavigate={() => undefined}
    canNavigatePrevious={canNavigatePrevious}
    canNavigateNext={canNavigateNext}
    currentPeriod="daily"
    onExit={() => undefined}
    lastUpdated={new Date('2026-08-25T12:00:00Z')}
    pricingWarning={pricingWarning}
  />
);

const renderDashboard = async (
  summary: UsageSummary,
  columns: number,
  rows: number,
  useRawLabels = false,
  pricingWarning: string | null = null,
  projectFilter?: string,
): Promise<string> => {
  const stdout = new CaptureStream(columns, rows);
  const instance = render(
    dashboard(
      summary,
      useRawLabels,
      false,
      false,
      pricingWarning,
      projectFilter,
    ),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new InputStream() as unknown as NodeJS.ReadStream,
      interactive: false,
      patchConsole: false,
    },
  );

  await instance.waitUntilRenderFlush();
  instance.unmount();
  await instance.waitUntilExit();
  instance.cleanup();
  return Bun.stripANSI(stdout.output);
};

const renderDashboardWithInput = async (
  summary: UsageSummary,
  columns: number,
  rows: number,
  inputs: readonly string[],
  projectFilter?: string,
  pricingWarning: string | null = null,
): Promise<string[]> => {
  const stdout = new CaptureStream(columns, rows);
  const stdin = new InputStream();
  const instance = render(
    dashboard(summary, true, false, false, pricingWarning, projectFilter),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      interactive: true,
      patchConsole: false,
      debug: true,
    },
  );

  await instance.waitUntilRenderFlush();
  const frames: string[] = [Bun.stripANSI(stdout.output)];

  for (const input of inputs) {
    const start = stdout.output.length;
    stdin.push(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await instance.waitUntilRenderFlush();
    frames.push(Bun.stripANSI(stdout.output.slice(start)));
  }

  instance.unmount();
  await instance.waitUntilExit();
  instance.cleanup();
  return frames;
};

const findChartTitleLine = (
  output: string,
  title: string,
): string | undefined =>
  output.split('\n').find((line) => {
    if (
      !line.includes(title) ||
      line.includes('Cost') ||
      line.includes('Total') ||
      line.includes('Tab cycles') ||
      (line.includes('[2]') && line.includes('My Projects'))
    ) {
      return false;
    }
    if (title !== 'Projects') {
      return !line.includes('▸');
    }
    if (!line.includes('▸')) {
      return true;
    }
    const firstIndex = line.indexOf('Projects');
    return line.includes('Projects', firstIndex + 'Projects'.length);
  });

const getHeadingLineIndex = (output: string, title: string): number =>
  output.split('\n').findIndex((line) => line.includes(title));

const getRankedProjectRanks = (output: string): string[] =>
  output.split('\n').flatMap((line) => {
    const match = /project-(\d{2})\s+\$/u.exec(line);
    return match ? [match[1]] : [];
  });

const createRankedProjectSummary = (): UsageSummary =>
  createUsageSummary({
    projectRows: Array.from({length: 24}, (_, index) => {
      const rank = 24 - index;
      return {
        ...createUsageRow(
          `/work/project-${String(rank).padStart(2, '0')}`,
          1001 - rank,
          21_502_290_956,
          98_925,
        ),
        activeDays: 133,
      };
    }),
  });

const createOverviewBoundarySummary = (): UsageSummary =>
  createUsageSummary({
    harnessRows: [
      {...createUsageRow('h1', 1000, 21_502_290_956, 98_925), providers: []},
      {...createUsageRow('h2', 1000, 21_502_290_956, 98_925), providers: []},
    ],
    providerRows: [
      createUsageRow('p1', 1000, 21_502_290_956, 98_925),
      createUsageRow('p2', 1000, 21_502_290_956, 98_925),
    ],
    modelRows: [
      createUsageRow('m1', 1000, 21_502_290_956, 98_925),
      createUsageRow('m2', 1000, 21_502_290_956, 98_925),
    ],
  });

const createModelLegendSummary = (): UsageSummary =>
  createUsageSummary({
    harnessRows: [],
    providerRows: [
      createUsageRow('p1', 100, 21_502_290_956, 98_925),
      createUsageRow('p2', 100, 21_502_290_956, 98_925),
    ],
    modelRows: Array.from({length: 12}, (_, index) =>
      createUsageRow(
        `m${String(index + 1).padStart(2, '0')}`,
        12 - index,
        21_502_290_956,
        98_925,
      ),
    ),
  });

describe('Dashboard period controls', () => {
  it('shows only the available adjacent period direction', async () => {
    const stdout = new CaptureStream(119, 42);
    const instance = render(dashboard(createUsageSummary(), false, true), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new InputStream() as unknown as NodeJS.ReadStream,
      interactive: false,
      patchConsole: false,
    });

    await instance.waitUntilRenderFlush();
    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    expect(Bun.stripANSI(stdout.output)).toContain('<- Prev period');
  });

  it('labels combined navigation in keyboard order', async () => {
    const stdout = new CaptureStream(119, 42);
    const instance = render(
      dashboard(createUsageSummary(), false, true, true),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: new InputStream() as unknown as NodeJS.ReadStream,
        interactive: false,
        patchConsole: false,
      },
    );

    await instance.waitUntilRenderFlush();
    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    expect(Bun.stripANSI(stdout.output)).toContain('<-/-> Prev/Next period');
  });
});

describe('Dashboard charts', () => {
  it('places Tokens and Models side by side when Providers is hidden', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [
        createUsageRow('model-a', 0.75, 10),
        createUsageRow('model-b', 0.25, 90),
      ],
    });
    const output = await renderDashboard(summary, 119, 42, true);
    const tokensLine = findChartTitleLine(output, 'Tokens');
    const modelsLine = findChartTitleLine(output, 'Models');

    expect(tokensLine).toBeDefined();
    expect(modelsLine).toBe(tokensLine);
    expect(findChartTitleLine(output, 'Providers')).toBeUndefined();
  });

  it('places Tokens, Providers, and Models on one row below the statistics', async () => {
    const summary = createUsageSummary({
      providerRows: [
        createUsageRow('anthropic', 0.5, 100),
        createUsageRow('codex', 0.5, 100),
      ],
      modelRows: [
        createUsageRow('model-a', 0.5, 100),
        createUsageRow('model-b', 0.5, 100),
      ],
    });
    const output = await renderDashboard(summary, 119, 42, true);
    const lines = output.split('\n');
    const chartLineIndex = lines.findIndex(
      (line) =>
        line.includes('Tokens') &&
        line.includes('Providers') &&
        line.includes('Models') &&
        !line.includes('▸'),
    );
    const lastStatisticsHeading = lines.reduce(
      (lastIndex, line, index) =>
        line.includes('▸ Top Models') ? index : lastIndex,
      -1,
    );

    expect(chartLineIndex).toBeGreaterThan(lastStatisticsHeading);
  });

  it('renders a Tokens pie chart breakdown by token type', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 2_800_000)],
      modelRows: [createUsageRow('model-a', 1, 2_800_000)],
    });
    summary.totals = {
      inputTokens: 1_400_000,
      outputTokens: 700_000,
      cacheCreationTokens: 420_000,
      cacheReadTokens: 280_000,
      totalCost: 1,
      totalTokens: 2_800_000,
    };

    const output = await renderDashboard(summary, 171, 50, true);

    expect(findChartTitleLine(output, 'Tokens')).toBeDefined();
    expect(output).toContain('Input 50% 1.4M');
    expect(output).toContain('Output 25% 700K');
    expect(output).toContain('Cache Write 15% 420K');
    expect(output).toContain('Cache Read 10% 280K');
  });

  it('uses cost percentages instead of token or message ratios', async () => {
    const summary = createUsageSummary({
      providerRows: [
        createUsageRow('anthropic', 75, 1, 99),
        createUsageRow('codex', 25, 999, 1),
      ],
      modelRows: [
        createUsageRow('model-a', 75, 1, 99),
        createUsageRow('model-b', 25, 999, 1),
      ],
    });
    const output = await renderDashboard(summary, 119, 42, true);

    expect(output).toContain('anthropic 75%');
    expect(output).toContain('codex 25%');
    expect(output).toContain('model-a 75%');
    expect(output).toContain('model-b 25%');
  });

  it('switches model chart labels between friendly and raw names', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('codex', 1, 100)],
      modelRows: [createUsageRow('gpt-5', 1, 100)],
    });
    const friendlyOutput = await renderDashboard(summary, 119, 42);
    const rawOutput = await renderDashboard(summary, 119, 42, true);

    expect(friendlyOutput).toContain('GPT-5 100%');
    expect(rawOutput).toContain('gpt-5 100%');
    expect(rawOutput).not.toContain('GPT-5 100%');
  });

  it('hides Providers after rerendering to one provider without hiding Models', async () => {
    const twoProviders = createUsageSummary({
      providerRows: [
        createUsageRow('anthropic', 0.5, 100),
        createUsageRow('codex', 0.5, 100),
      ],
      modelRows: [createUsageRow('model-a', 1, 200)],
    });
    const oneProvider = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 200)],
      modelRows: [createUsageRow('model-a', 1, 200)],
    });
    const stdout = new CaptureStream(119, 42);
    const instance = render(dashboard(twoProviders, true), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new InputStream() as unknown as NodeJS.ReadStream,
      interactive: false,
      patchConsole: false,
      debug: true,
    });
    await instance.waitUntilRenderFlush();
    const firstOutput = stdout.output;

    instance.rerender(dashboard(oneProvider, true));
    await instance.waitUntilRenderFlush();
    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    const output = Bun.stripANSI(stdout.output.slice(firstOutput.length));
    expect(findChartTitleLine(output, 'Providers')).toBeUndefined();
    expect(findChartTitleLine(output, 'Models')).toBeDefined();
  });

  it('uses the active dashboard at the 72x62 baseline without overflowing', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [
        createUsageRow('model-a', 0.75, 75),
        createUsageRow('model-b', 0.25, 25),
      ],
    });
    const output = await renderDashboard(summary, 72, 62, true);
    const lines = output.split('\n');

    expect(output).toContain('Agent Exporter');
    expect(output).not.toContain('Terminal too small');
    expect(lines.every((line) => Bun.stringWidth(line) <= 72)).toBe(true);
  });

  it('aligns Tokens, Providers, and Models pie charts under their wide-layout columns', async () => {
    const summary = createUsageSummary({
      providerRows: [
        createUsageRow('anthropic', 0.7, 100),
        createUsageRow('codex', 0.3, 100),
      ],
      modelRows: [
        createUsageRow('model-a', 0.6, 100),
        createUsageRow('model-b', 0.4, 100),
      ],
    });
    const output = await renderDashboard(summary, 180, 50, true);
    const lines = output.split('\n');
    const tableHeadingLine = lines.find(
      (line) =>
        line.includes('▸ Quick Stats') &&
        line.includes('▸ Top Providers') &&
        line.includes('▸ Top Models'),
    );
    const chartTitleLine = lines.find(
      (line) =>
        line.includes('Tokens') &&
        line.includes('Providers') &&
        line.includes('Models') &&
        !line.includes('▸'),
    );

    expect(tableHeadingLine).toBeDefined();
    expect(chartTitleLine).toBeDefined();
    if (!tableHeadingLine || !chartTitleLine) {
      throw new Error('Expected wide-layout heading lines');
    }
    const headingDisplayColumn = (line: string, heading: string): number => {
      const headingIndex = line.indexOf(heading);
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      return Bun.stringWidth(line.slice(0, headingIndex));
    };

    expect(headingDisplayColumn(chartTitleLine, 'Tokens')).toBe(
      headingDisplayColumn(tableHeadingLine, '▸ Quick Stats') + 18,
    );
    expect(headingDisplayColumn(chartTitleLine, 'Providers')).toBe(
      headingDisplayColumn(tableHeadingLine, '▸ Top Providers') + 18,
    );
    expect(headingDisplayColumn(chartTitleLine, 'Models')).toBe(
      headingDisplayColumn(tableHeadingLine, '▸ Top Models') + 18,
    );
  });

  it('displays a compact pricing warning banner when pricingWarning is set', async () => {
    const summary = createUsageSummary({
      modelRows: [createUsageRow('model-a', 1, 100)],
    });
    const output = await renderDashboard(
      summary,
      120,
      45,
      false,
      'Pricing sync failed (HTTP 503); using cached prices',
    );
    expect(output).toContain(
      '⚠ Pricing sync failed (HTTP 503); using cached prices',
    );
  });

  it('renders Top Harnesses alongside Top Providers', async () => {
    const summary = createUsageSummary({
      harnessRows: [
        {...createUsageRow('oh-my-pi', 4.57, 90_533_599, 398), providers: []},
      ],
      providerRows: [createUsageRow('opencode-go', 0.33, 24_976_113, 131)],
      modelRows: [createUsageRow('deepseek-v4.1-flash', 0.33, 24_976_113, 131)],
    });
    const output = await renderDashboard(summary, 119, 42, true);

    expect(output).toContain('▸ Top Harnesses');
    expect(output).toContain('oh-my-pi');
    expect(output).toContain('▸ Top Providers');
    expect(output).toContain('opencode-go');
  });

  it('degrades gracefully on zoomed/compact viewports without exceeding bounds', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [createUsageRow('model-a', 1, 100)],
    });

    const output = await renderDashboard(summary, 55, 20, true);
    const lines = output.trimEnd().split('\n');

    expect(output).toContain('Agent Exporter');
    expect(output).not.toContain('Terminal too small');
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines.every((line) => Bun.stringWidth(line) <= 55)).toBe(true);
  });

  it('caps long model legends into an Other bucket to stay within viewport height', async () => {
    const modelRows = Array.from({length: 25}, (_, index) =>
      createUsageRow(`model-${index + 1}`, 25 - index, 100),
    );
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 100, 2500)],
      modelRows,
    });

    const output = await renderDashboard(summary, 171, 50, true);
    const lines = output.trimEnd().split('\n');

    expect(output).toContain('Other (');
    expect(lines.length).toBeLessThanOrEqual(50);
  });

  it('debounces rapid resize events and triggers onClearScreen once settled', async () => {
    class ResizableStream extends CaptureStream {
      override columns: number;
      override rows: number;

      constructor(columns: number, rows: number) {
        super(columns, rows);
        this.columns = columns;
        this.rows = rows;
      }
    }

    const stdout = new ResizableStream(120, 42);
    let clearCount = 0;

    const instance = render(
      <Dashboard
        summary={createUsageSummary({
          modelRows: [createUsageRow('model-a', 1, 100)],
        })}
        rangeDescription="Today"
        onRefresh={() => undefined}
        onClearScreen={() => {
          clearCount += 1;
        }}
        onExit={() => undefined}
        lastUpdated={new Date('2026-08-25T12:00:00Z')}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: new InputStream() as unknown as NodeJS.ReadStream,
        interactive: false,
        patchConsole: false,
      },
    );

    await instance.waitUntilRenderFlush();

    // Simulate rapid Ghostty Cmd+/- resize burst
    stdout.columns = 90;
    stdout.rows = 30;
    stdout.emit('resize');
    stdout.columns = 60;
    stdout.rows = 22;
    stdout.emit('resize');

    await new Promise((resolve) => setTimeout(resolve, 100));
    await instance.waitUntilRenderFlush();

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    expect(clearCount).toBe(1);
    expect(stdout.output).not.toContain('Terminal too small');
  });

  it('ignores resize bursts that return to the current size and redraws on change', async () => {
    class ResizableStream extends CaptureStream {
      override columns: number;
      override rows: number;

      constructor(columns: number, rows: number) {
        super(columns, rows);
        this.columns = columns;
        this.rows = rows;
      }
    }

    const stdout = new ResizableStream(120, 42);
    let settledCount = 0;
    let renderCount = 0;
    const Probe = (): ReactElement => {
      renderCount += 1;
      const size = useTerminalSize(20, () => {
        settledCount += 1;
      });
      return <Text>{`${size.columns}x${size.rows}`}</Text>;
    };

    const instance = render(<Probe />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new InputStream() as unknown as NodeJS.ReadStream,
      interactive: false,
      patchConsole: false,
      debug: true,
    });

    await instance.waitUntilRenderFlush();
    const initialRenderCount = renderCount;

    stdout.columns = 90;
    stdout.rows = 30;
    stdout.emit('resize');
    stdout.columns = 120;
    stdout.rows = 42;
    stdout.emit('resize');

    await delay(80);
    await instance.waitUntilRenderFlush();

    expect(settledCount).toBe(0);
    expect(renderCount).toBe(initialRenderCount);
    expect(Bun.stripANSI(stdout.output)).toContain('120x42');

    stdout.columns = 90;
    stdout.rows = 30;
    stdout.emit('resize');

    await delay(80);
    await instance.waitUntilRenderFlush();

    expect(settledCount).toBe(1);
    expect(renderCount).toBeGreaterThan(initialRenderCount);
    expect(Bun.stripANSI(stdout.output)).toContain('90x30');

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it('switches tabs with Tab and picks them with number keys', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 200, 2_000, 4)],
      modelRows: [createUsageRow('model-a', 200, 2_000, 4)],
      projectRows: [
        {...createUsageRow('/work/alpha/app', 75, 750, 3), activeDays: 2},
        {...createUsageRow('/work/beta/app', 25, 250, 1), activeDays: 1},
      ],
    });

    const [
      initialFrame,
      tabProjectsFrame,
      numberOverviewFrame,
      numberProjectsFrame,
      tabOverviewFrame,
    ] = await renderDashboardWithInput(summary, 119, 42, [
      '\t',
      '1',
      '2',
      '\t',
    ]);

    expect(initialFrame).toContain('[1] Overview');
    expect(initialFrame).toContain('[2] My Projects');
    expect(initialFrame).toContain('▸ Quick Stats');
    expect(initialFrame).not.toContain('Attributed:');

    expect(tabProjectsFrame).toContain('[1] Overview');
    expect(tabProjectsFrame).toContain('[2] My Projects');
    expect(tabProjectsFrame).toContain('▸ Projects');
    expect(tabProjectsFrame).toContain(
      'Attributed: $100.00 / $200.00 (50%) • 2 projects',
    );
    expect(tabProjectsFrame).toContain('alpha/app');
    expect(tabProjectsFrame).toContain('beta/app');
    expect(tabProjectsFrame).toContain('37.5%');
    expect(tabProjectsFrame).toContain('12.5%');
    expect(tabProjectsFrame).toContain('alpha/app 75%');
    expect(tabProjectsFrame).toContain('beta/app 25%');
    expect(findChartTitleLine(tabProjectsFrame, 'Projects')).toBeDefined();

    expect(numberOverviewFrame).toContain('▸ Quick Stats');
    expect(numberOverviewFrame).not.toContain('Attributed:');
    expect(numberProjectsFrame).toContain('▸ Projects');
    expect(numberProjectsFrame).toContain('[2] My Projects');
    expect(tabOverviewFrame).toContain('▸ Quick Stats');
    expect(tabOverviewFrame).not.toContain('Attributed:');
  });

  it('explains the Projects empty state and next action', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [createUsageRow('model-a', 1, 100)],
    });

    const [, projectsFrame] = await renderDashboardWithInput(summary, 119, 42, [
      '2',
    ]);

    expect(projectsFrame).toContain(
      'No project-attributed usage for this range. Sync oh-my-pi or opencode to track projects.',
    );
  });

  it('keeps tabs visible and within bounds at every supported layout size', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [createUsageRow('model-a', 1, 100)],
    });
    const sizes = [
      [180, 50],
      [148, 28],
      [119, 42],
      [100, 26],
      [72, 22],
      [55, 20],
      [50, 16],
    ] as const;

    for (const [columns, rows] of sizes) {
      const output = await renderDashboard(summary, columns, rows, true);
      const lines = output.trimEnd().split('\n');

      expect(output).toContain('[1] Overview');
      expect(output).toContain('[2] My Projects');
      expect(output).not.toContain('Terminal too small');
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.every((line) => Bun.stringWidth(line) <= columns)).toBe(
        true,
      );
    }
  });

  it('shows the project filter in the dashboard header', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [createUsageRow('model-a', 1, 100)],
    });

    const output = await renderDashboard(
      summary,
      119,
      42,
      false,
      null,
      'alpha/app',
    );

    expect(output).toContain('Project: alpha/app');
  });

  it('keeps the project filter visible in the compact header at 50 columns', async () => {
    const summary = createUsageSummary({
      providerRows: [createUsageRow('anthropic', 1, 100)],
      modelRows: [createUsageRow('model-a', 1, 100)],
    });

    const output = await renderDashboard(
      summary,
      50,
      20,
      false,
      null,
      'alpha/app',
    );
    const lines = output.trimEnd().split('\n');

    expect(output).toContain('Agent Exporter');
    expect(output).toContain('Project: alpha/app');
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines.every((line) => Bun.stringWidth(line) <= 50)).toBe(true);
  });

  it('places all 4 stat tables in a single row on wide terminals', async () => {
    const summary = createUsageSummary({
      harnessRows: [
        {...createUsageRow('oh-my-pi', 4.57, 90_533_599, 398), providers: []},
      ],
      providerRows: [createUsageRow('opencode-go', 0.33, 24_976_113, 131)],
      modelRows: [createUsageRow('deepseek-v4.1-flash', 0.33, 24_976_113, 131)],
    });

    const output = await renderDashboard(summary, 180, 40, true);
    const headingLine = output
      .split('\n')
      .find((line) => line.includes('▸ Quick Stats'));

    expect(headingLine).toBeDefined();
    expect(headingLine).toContain('▸ Top Providers');
    expect(headingLine).toContain('▸ Top Models');
    expect(headingLine).toContain('▸ Top Harnesses');
  });
});

describe('Dashboard projects layout', () => {
  it('fits Projects beside the chart at 112x40 and stacks it at 111x40 through resize', async () => {
    class ResizableStream extends CaptureStream {
      override columns: number;
      override rows: number;

      constructor(columns: number, rows: number) {
        super(columns, rows);
        this.columns = columns;
        this.rows = rows;
      }
    }

    const stdout = new ResizableStream(112, 40);
    const stdin = new InputStream();
    const instance = render(dashboard(createRankedProjectSummary(), true), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      interactive: true,
      patchConsole: false,
      debug: true,
    });
    await instance.waitUntilRenderFlush();

    let start = stdout.output.length;
    stdin.push('2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await instance.waitUntilRenderFlush();
    const wideFrame = Bun.stripANSI(stdout.output.slice(start));
    const wideLines = wideFrame.split('\n');
    const wideTitleLine = wideLines.find((line) => line.includes('▸ Projects'));
    const wideFirstProjects = wideTitleLine?.indexOf('Projects') ?? -1;

    expect(wideTitleLine).toBeDefined();
    expect(
      wideTitleLine?.indexOf('Projects', wideFirstProjects + 'Projects'.length),
    ).toBeGreaterThan(wideFirstProjects);
    expect(
      wideLines.some(
        (line) =>
          line.includes('Project') &&
          line.includes('Cost') &&
          line.includes('Tokens') &&
          line.includes('Share') &&
          line.includes('Messages') &&
          line.includes('Days'),
      ),
    ).toBe(true);
    const expectedWideRanks = Array.from({length: 22}, (_, index) =>
      String(index + 1).padStart(2, '0'),
    );
    expect(getRankedProjectRanks(wideFrame)).toEqual(expectedWideRanks);
    expect(wideFrame).toContain('+2 more projects');
    expect(wideFrame).toContain('Other (15)');

    stdout.columns = 111;
    stdout.rows = 40;
    stdout.emit('resize');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await instance.waitUntilRenderFlush();
    start = stdout.output.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await instance.waitUntilRenderFlush();
    const stackedFrame = Bun.stripANSI(stdout.output.slice(start));
    const stackedLines = stackedFrame.split('\n');
    const stackedTitleLine = findChartTitleLine(stackedFrame, 'Projects');
    const tableHeadingIndex = stackedLines.findIndex((line) =>
      line.includes('▸ Projects'),
    );
    const hiddenIndex = stackedLines.findIndex((line) =>
      line.includes('+11 more projects'),
    );
    const chartTitleIndex = stackedLines.findIndex(
      (line) => line === stackedTitleLine,
    );

    expect(stackedTitleLine).toBeDefined();
    expect(tableHeadingIndex).toBeGreaterThanOrEqual(0);
    expect(hiddenIndex).toBeGreaterThanOrEqual(0);
    expect(chartTitleIndex).toBeGreaterThan(tableHeadingIndex);
    expect(chartTitleIndex).toBeGreaterThan(hiddenIndex);
    expect(getRankedProjectRanks(stackedFrame)).toEqual(
      Array.from({length: 13}, (_, index) =>
        String(index + 1).padStart(2, '0'),
      ),
    );
    expect(stackedFrame).toContain('+11 more projects');
    expect(stackedFrame).not.toContain('▸ Quick Stats');

    stdout.columns = 112;
    stdout.rows = 40;
    stdout.emit('resize');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await instance.waitUntilRenderFlush();
    start = stdout.output.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await instance.waitUntilRenderFlush();
    const restoredFrame = Bun.stripANSI(stdout.output.slice(start));
    const restoredTitleLine = restoredFrame
      .split('\n')
      .find((line) => line.includes('▸ Projects'));
    const restoredFirstProjects = restoredTitleLine?.indexOf('Projects') ?? -1;

    expect(getRankedProjectRanks(restoredFrame)).toEqual(expectedWideRanks);
    expect(restoredFrame).toContain('+2 more projects');
    expect(restoredFrame).toContain('Other (15)');
    expect(
      restoredTitleLine?.indexOf(
        'Projects',
        restoredFirstProjects + 'Projects'.length,
      ),
    ).toBeGreaterThan(restoredFirstProjects);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it('keeps the pie beside Projects at 112x22 and drops it at 111x22', async () => {
    const [, wideFrame] = await renderDashboardWithInput(
      createRankedProjectSummary(),
      112,
      22,
      ['2'],
    );
    const wideTitleLine = wideFrame
      .split('\n')
      .find((line) => line.includes('▸ Projects'));
    const wideFirstProjects = wideTitleLine?.indexOf('Projects') ?? -1;

    expect(wideTitleLine).toBeDefined();
    expect(
      wideTitleLine?.indexOf('Projects', wideFirstProjects + 'Projects'.length),
    ).toBeGreaterThan(wideFirstProjects);
    expect(wideFrame).toContain('Other (15)');
    expect(getRankedProjectRanks(wideFrame)).toEqual(
      Array.from({length: 8}, (_, index) => String(index + 1).padStart(2, '0')),
    );

    const [, narrowFrame] = await renderDashboardWithInput(
      createRankedProjectSummary(),
      111,
      22,
      ['2'],
    );
    expect(findChartTitleLine(narrowFrame, 'Projects')).toBeUndefined();
    expect(narrowFrame).not.toContain('Other (');
    expect(getRankedProjectRanks(narrowFrame)).toEqual(
      Array.from({length: 8}, (_, index) => String(index + 1).padStart(2, '0')),
    );
    expect(narrowFrame).toContain('+16 more projects');
  });

  it('uses full-row project labels for hidden chart slices with colliding basenames', async () => {
    const projectRows = Array.from({length: 12}, (_, index) => {
      const rank = index + 1;
      const projectPath =
        rank === 1
          ? '/work/alpha/app'
          : rank === 9
            ? '/work/beta/app'
            : `/work/project-${String(rank).padStart(2, '0')}`;
      return createUsageRow(projectPath, 13 - rank, 100 - rank, 1);
    });
    const [, frame] = await renderDashboardWithInput(
      createUsageSummary({projectRows}),
      112,
      22,
      ['2'],
    );

    expect(frame).toContain('alpha/app');
    expect(frame).toContain('beta/app');
    expect(frame).not.toContain('/work/');
    expect(frame).toContain('Other (3)');
    expect(frame).toContain('+4 more projects');
  });

  it('ellipsizes a wide project label at 50x20 and keeps metrics intact', async () => {
    const longName = `界${'e\u0301'.repeat(2)}界-${'界'.repeat(12)}-project-long-name`;
    const summary = createUsageSummary({
      projectRows: [
        {
          ...createUsageRow(longName, 1000, 21_502_290_956, 98_925),
          activeDays: 133,
        },
      ],
    });
    const [, frame] = await renderDashboardWithInput(summary, 50, 20, ['2']);
    const lines = frame.split('\n');
    const metricLine = lines.find(
      (line) =>
        line.includes('…') &&
        line.includes('$1,000.00') &&
        line.includes('21,502,290,956'),
    );
    const headerLine = lines.find(
      (line) =>
        line.includes('Project') &&
        line.includes('Cost') &&
        line.includes('Tokens') &&
        line.includes('Share'),
    );

    expect(metricLine).toBeDefined();
    expect(metricLine).toContain('界');
    expect(headerLine).toBeDefined();
    expect(headerLine).not.toContain('Days');
    expect(headerLine).not.toContain('Messages');
    expect(lines.every((line) => Bun.stringWidth(line) <= 50)).toBe(true);
  });

  it('places the Projects chart below the table at 72x62', async () => {
    const [, frame] = await renderDashboardWithInput(
      createRankedProjectSummary(),
      72,
      62,
      ['2'],
    );
    const lines = frame.split('\n');
    const chartTitleLine = findChartTitleLine(frame, 'Projects');
    const chartIndex = lines.findIndex((line) => line === chartTitleLine);
    const lastTableRowLine = lines.reduce(
      (last, line, index) => (/project-\d{2}\s+\$/u.test(line) ? index : last),
      -1,
    );

    expect(chartTitleLine).toBeDefined();
    expect(lastTableRowLine).toBeGreaterThanOrEqual(0);
    expect(chartIndex).toBeGreaterThan(lastTableRowLine);
    expect(getRankedProjectRanks(frame)).toEqual(
      Array.from({length: 24}, (_, index) =>
        String(index + 1).padStart(2, '0'),
      ),
    );
    expect(frame).toContain('Other (15)');
    expect(lines.every((line) => Bun.stringWidth(line) <= 72)).toBe(true);
  });

  it('shows token coverage and no pie for a zero-cost project', async () => {
    const summary = createUsageSummary({
      projectRows: [
        createUsageRow('/work/free-tier', 0, 21_502_290_956, 98_925),
      ],
    });
    const [, frame] = await renderDashboardWithInput(summary, 119, 42, ['2']);
    const rowLine = frame
      .split('\n')
      .find(
        (line) => line.includes('$0.00') && line.includes('21,502,290,956'),
      );

    expect(frame).toContain(
      'Attributed: 21,502,290,956 / 21,502,290,956 tokens (100%) • 1 project',
    );
    expect(rowLine).toBeDefined();
    expect(rowLine).toContain('100%');
    expect(findChartTitleLine(frame, 'Projects')).toBeUndefined();
    expect(frame).not.toContain('Other (');
  });

  it('normalizes tabs and line breaks in width-planned table cells', async () => {
    const summary = createUsageSummary({
      providerRows: [
        createUsageRow('provider-one\ttwo\nthree', 1, 100),
        createUsageRow('other', 1, 100),
      ],
      modelRows: [createUsageRow('model-a', 1, 100)],
      projectRows: [
        {...createUsageRow('/work/tab\tname\nnext', 1, 100), activeDays: 1},
      ],
    });
    const overview = await renderDashboard(summary, 119, 42, true);
    const [, projects] = await renderDashboardWithInput(summary, 119, 42, [
      '2',
    ]);

    expect(overview).toContain('provider-one two three');
    expect(projects).toContain('tab name next');
  });

  it('breaks equal project costs by descending tokens', async () => {
    const summary = createUsageSummary({
      projectRows: [
        createUsageRow('/work/small', 100, 100, 1),
        createUsageRow('/work/large', 100, 900, 1),
      ],
    });
    const [, frame] = await renderDashboardWithInput(summary, 119, 42, ['2']);
    const lines = frame.split('\n');
    const largeLine = lines.findIndex((line) => /large\s+\$/u.test(line));
    const smallLine = lines.findIndex((line) => /small\s+\$/u.test(line));

    expect(largeLine).toBeGreaterThanOrEqual(0);
    expect(smallLine).toBeGreaterThanOrEqual(0);
    expect(largeLine).toBeLessThan(smallLine);
    expect(lines[largeLine]).toContain('900');
    expect(lines[smallLine]).toContain('100');
  });

  it('keeps warning, filter, and 19 rows plus overflow visible at 112x40', async () => {
    const [, frame] = await renderDashboardWithInput(
      createRankedProjectSummary(),
      112,
      40,
      ['2'],
      'alpha/app',
      'Pricing sync failed (HTTP 503); using cached prices',
    );

    expect(frame).toContain(
      '⚠ Pricing sync failed (HTTP 503); using cached prices',
    );
    expect(frame).toContain('Project: alpha/app');
    expect(getRankedProjectRanks(frame)).toEqual(
      Array.from({length: 19}, (_, index) =>
        String(index + 1).padStart(2, '0'),
      ),
    );
    expect(frame).toContain('+5 more projects');
  });
});

describe('Dashboard overview breakpoints', () => {
  it('uses four-up tables at 148 columns in both chrome presets and pairs at 147', async () => {
    const summary = createUsageSummary({
      harnessRows: [{...createUsageRow('h1', 1, 1000, 1), providers: []}],
      providerRows: [
        createUsageRow('p1', 1, 1000, 1),
        createUsageRow('p2', 1, 1000, 1),
      ],
      modelRows: [
        createUsageRow('m1', 1, 1000, 1),
        createUsageRow('m2', 1, 1000, 1),
      ],
    });

    const paired = await renderDashboard(summary, 147, 50, true);
    const pairedLines = paired.split('\n');
    const quickPairedIndex = getHeadingLineIndex(paired, '▸ Quick Stats');
    const modelsPairedIndex = getHeadingLineIndex(paired, '▸ Top Models');
    const quickPairedLine = pairedLines[quickPairedIndex] ?? '';
    const modelsPairedLine = pairedLines[modelsPairedIndex] ?? '';

    expect(quickPairedIndex).toBeGreaterThanOrEqual(0);
    expect(modelsPairedIndex).toBeGreaterThanOrEqual(0);
    expect(quickPairedIndex).not.toBe(modelsPairedIndex);
    expect(quickPairedLine).toContain('▸ Top Providers');
    expect(quickPairedLine).not.toContain('▸ Top Models');
    expect(modelsPairedLine).toContain('▸ Top Harnesses');
    expect(modelsPairedLine).not.toContain('▸ Quick Stats');

    for (const [columns, rows] of [
      [148, 50],
      [148, 25],
    ] as const) {
      const wide = await renderDashboard(summary, columns, rows, true);
      const wideLines = wide.split('\n');
      const headingIndex = getHeadingLineIndex(wide, '▸ Quick Stats');
      const headingLine = wideLines[headingIndex] ?? '';

      expect(headingIndex).toBeGreaterThanOrEqual(0);
      expect(headingLine).toContain('▸ Top Providers');
      expect(headingLine).toContain('▸ Top Models');
      expect(headingLine).toContain('▸ Top Harnesses');
    }
  });

  it('pairs tables at 72 columns and stacks them at 71 with large values', async () => {
    const summary = createOverviewBoundarySummary();
    const at71 = await renderDashboard(summary, 71, 62, true);
    const indices71 = [
      getHeadingLineIndex(at71, '▸ Quick Stats'),
      getHeadingLineIndex(at71, '▸ Top Providers'),
      getHeadingLineIndex(at71, '▸ Top Models'),
      getHeadingLineIndex(at71, '▸ Top Harnesses'),
    ];

    expect(indices71.every((index) => index >= 0)).toBe(true);
    expect(new Set(indices71).size).toBe(4);

    const at72 = await renderDashboard(summary, 72, 62, true);
    const lines72 = at72.trimEnd().split('\n');
    const quick72Index = getHeadingLineIndex(at72, '▸ Quick Stats');
    const providers72Index = getHeadingLineIndex(at72, '▸ Top Providers');
    const models72Index = getHeadingLineIndex(at72, '▸ Top Models');
    const harnesses72Index = getHeadingLineIndex(at72, '▸ Top Harnesses');

    expect(quick72Index).toBeGreaterThanOrEqual(0);
    expect(quick72Index).toBe(providers72Index);
    expect(models72Index).toBeGreaterThanOrEqual(0);
    expect(models72Index).toBe(harnesses72Index);
    expect(quick72Index).not.toBe(models72Index);
    expect(lines72[quick72Index]).toContain('▸ Top Providers');
    expect(lines72[models72Index]).toContain('▸ Top Harnesses');
  });

  it('pairs wide tables at 156 columns without splitting headers or values', async () => {
    const longProvider = `provider-${'a'.repeat(40)}`;
    const longModel = `model-${'b'.repeat(40)}`;
    const summary = createUsageSummary({
      harnessRows: [
        {...createUsageRow('h1', 1000, 21_502_290_956, 1), providers: []},
      ],
      providerRows: [
        createUsageRow(longProvider, 1000, 21_502_290_956, 1),
        createUsageRow('p2', 1, 100, 1),
      ],
      modelRows: [
        createUsageRow(longModel, 1000, 90_533_599, 1),
        createUsageRow('m2', 1, 100, 1),
      ],
    });
    const output = await renderDashboard(summary, 156, 50, true);
    const lines = output.split('\n');
    const quickIndex = getHeadingLineIndex(output, '▸ Quick Stats');
    const providersIndex = getHeadingLineIndex(output, '▸ Top Providers');
    const modelsIndex = getHeadingLineIndex(output, '▸ Top Models');
    const harnessesIndex = getHeadingLineIndex(output, '▸ Top Harnesses');
    const providerLine = lines.find((line) => line.includes(longProvider));
    const modelLine = lines.find((line) => line.includes(longModel));

    expect(quickIndex).toBeGreaterThanOrEqual(0);
    expect(quickIndex).toBe(providersIndex);
    expect(modelsIndex).toBeGreaterThanOrEqual(0);
    expect(modelsIndex).toBe(harnessesIndex);
    expect(quickIndex).not.toBe(modelsIndex);
    expect(
      lines.some(
        (line) =>
          line.includes('Metric') &&
          line.includes('Name') &&
          line.includes('Cost') &&
          line.includes('Tokens'),
      ),
    ).toBe(true);
    expect(providerLine).toBeDefined();
    expect(providerLine).toContain('21,502,290,956');
    expect(modelLine).toBeDefined();
    expect(modelLine).toContain('90,533,599');
    expect(lines.every((line) => Bun.stringWidth(line) <= 156)).toBe(true);
  });

  it('packs Overview chart rows at 99 and 100 columns and keeps the 72x62 model legend', async () => {
    const summary = createModelLegendSummary();
    const at72 = await renderDashboard(summary, 72, 62, true);
    const lines72 = at72.trimEnd().split('\n');

    expect(findChartTitleLine(at72, 'Models')).toBeDefined();
    expect(at72).toContain('m09');
    expect(at72).toContain('Other (3)');
    expect(lines72.length).toBeLessThanOrEqual(62);

    const at99 = await renderDashboard(summary, 99, 62, true);
    const lines99 = at99.trimEnd().split('\n');
    const tokens99 = findChartTitleLine(at99, 'Tokens');
    const providers99 = findChartTitleLine(at99, 'Providers');
    const models99 = findChartTitleLine(at99, 'Models');

    expect(tokens99).toBeDefined();
    expect(tokens99).toBe(providers99);
    expect(models99).toBeDefined();
    expect(models99).not.toBe(tokens99);
    expect(lines99.indexOf(models99 ?? '')).toBeGreaterThan(
      lines99.indexOf(tokens99 ?? ''),
    );
    expect(at99).toContain('m09');
    expect(at99).toContain('Other (3)');
    expect(lines99.length).toBeLessThanOrEqual(62);

    const at100 = await renderDashboard(summary, 100, 62, true);
    const lines100 = at100.trimEnd().split('\n');
    const tokens100 = findChartTitleLine(at100, 'Tokens');
    const providers100 = findChartTitleLine(at100, 'Providers');
    const models100 = findChartTitleLine(at100, 'Models');

    expect(tokens100).toBeDefined();
    expect(tokens100).toBe(providers100);
    expect(tokens100).toBe(models100);
    expect(at100).toContain('m09');
    expect(at100).toContain('Other');
    expect(lines100.length).toBeLessThanOrEqual(62);
  });
});
