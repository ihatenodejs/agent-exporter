import {Readable, Writable} from 'node:stream';

import {describe, expect, it} from 'bun:test';
import {render} from 'ink';

import {Dashboard} from '../Dashboard';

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
  providerRows = [],
  modelRows = [],
}: {
  readonly harnessRows?: HarnessUsageRow[];
  readonly providerRows?: AggregatedUsageRow[];
  readonly modelRows?: AggregatedUsageRow[];
} = {}): UsageSummary => {
  const allRows = modelRows.length > 0 ? modelRows : providerRows;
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
): ReactElement => (
  <Dashboard
    summary={summary}
    rangeDescription="Today"
    useRawLabels={useRawLabels}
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
): Promise<string> => {
  const stdout = new CaptureStream(columns, rows);
  const instance = render(
    dashboard(summary, useRawLabels, false, false, pricingWarning),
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

const findChartTitleLine = (
  output: string,
  title: string,
): string | undefined =>
  output
    .split('\n')
    .find(
      (line) =>
        line.includes(title) &&
        !line.includes('▸') &&
        !line.includes('Cost') &&
        !line.includes('Total'),
    );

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
    expect(chartTitleLine?.indexOf('Tokens')).toBe(
      (tableHeadingLine?.indexOf('▸ Quick Stats') ?? 0) + 18,
    );
    expect(chartTitleLine?.indexOf('Providers')).toBe(
      (tableHeadingLine?.indexOf('▸ Top Providers') ?? 0) + 18,
    );
    expect(chartTitleLine?.indexOf('Models')).toBe(
      (tableHeadingLine?.indexOf('▸ Top Models') ?? 0) + 18,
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
