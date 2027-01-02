import {Writable} from 'node:stream';

import {describe, expect, it} from 'bun:test';
import {render} from 'ink';

import {computeUsageSummary} from '../../core/statistics';
import {StatsApp} from '../stats-app';

import type {AggregatedUsageRow, UsageSummary} from '../../core/statistics';
import type {UnifiedMessage} from '../../core/types';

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

const createUsageRow = (name: string): AggregatedUsageRow => ({
  name,
  messageCount: 1,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
  totalCost: 0,
  activeDays: 1,
});

const createSummary = (projectRows: AggregatedUsageRow[]): UsageSummary => ({
  totals: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalCost: 0,
    totalTokens: 0,
  },
  harnessRows: [],
  projectRows,
  providerRows: [],
  modelRows: [],
  messageCount: projectRows.reduce((sum, row) => sum + row.messageCount, 0),
  activeDays: projectRows.length > 0 ? 1 : 0,
  totalDays: 1,
  averageDailyCost: 0,
  averageDailyTokens: 0,
});

const renderStats = async (
  summary: UsageSummary,
  showHidden = false,
): Promise<string> => {
  const stdout = new CaptureStream(120, 40);
  const instance = render(
    <StatsApp
      summary={summary}
      periodLabel="Today"
      rangeDescription="December 3, 2026"
      useRawLabels
      showHidden={showHidden}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      interactive: false,
      patchConsole: false,
      debug: true,
    },
  );

  await instance.waitUntilRenderFlush();
  instance.unmount();
  await instance.waitUntilExit();
  instance.cleanup();

  return Bun.stripANSI(stdout.output);
};

describe('StatsApp', () => {
  it('renders Harnesses, Providers, and Models sections distinctly', async () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'm1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'openai-codex',
        model: 'gpt-6.1-terra',
        inputTokens: 712_121,
        outputTokens: 57_013,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 64_788_352,
        cost: 4.24,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'm2',
        sessionId: 's1',
        harness: 'oh-my-pi',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        inputTokens: 1_542_969,
        outputTokens: 55_608,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 23_377_536,
        cost: 0.33,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
    ];

    const summary = computeUsageSummary(messages, [
      {
        date: '2026-12-03',
        inputTokens: 2_255_090,
        outputTokens: 112_621,
        cacheCreationTokens: 0,
        cacheReadTokens: 88_165_888,
        totalTokens: 90_533_599,
        totalCost: 4.57,
        modelsUsed: ['gpt-6.1-terra', 'deepseek-v4.1-flash'],
        modelBreakdowns: [],
      },
    ]);

    const stdout = new CaptureStream(120, 40);
    const instance = render(
      <StatsApp
        summary={summary}
        periodLabel="Today"
        rangeDescription="December 3, 2026"
        useRawLabels
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        interactive: false,
        patchConsole: false,
        debug: true,
      },
    );

    await instance.waitUntilRenderFlush();
    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    const output = Bun.stripANSI(stdout.output);
    expect(output).toContain('▸ Harnesses');
    expect(output).toContain('oh-my-pi');
    expect(output).toContain('▸ Providers');
    expect(output).toContain('openai-codex');
    expect(output).toContain('opencode-go');
    expect(output).toContain('▸ Models');
    expect(output).toContain('gpt-6.1-terra');
    expect(output).toContain('deepseek-v4.1-flash');
    expect(output).toContain(
      'No project-attributed usage for this range. Sync oh-my-pi or opencode to track projects.',
    );
  });

  it('renders Projects with short labels, collision disambiguation, and the project filter', async () => {
    const messages: UnifiedMessage[] = [
      {
        id: 'p1',
        sessionId: 's1',
        harness: 'oh-my-pi',
        project: '/work/alpha/app',
        provider: 'openai-codex',
        model: 'gpt-6.1-terra',
        inputTokens: 1_000,
        outputTokens: 500,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 3,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'p2',
        sessionId: 's2',
        harness: 'oh-my-pi',
        project: '/work/beta/app',
        provider: 'openai-codex',
        model: 'gpt-6.1-terra',
        inputTokens: 500,
        outputTokens: 250,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 1,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
      {
        id: 'p3',
        sessionId: 's3',
        harness: 'oh-my-pi',
        project: '/work/solo',
        provider: 'openai-codex',
        model: 'gpt-6.1-terra',
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0.5,
        timestamp: Date.UTC(2026, 11, 3),
        date: '2026-12-03',
      },
    ];

    const summary = computeUsageSummary(messages, [
      {
        date: '2026-12-03',
        inputTokens: 1_600,
        outputTokens: 800,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 2_400,
        totalCost: 4.5,
        modelsUsed: ['gpt-6.1-terra'],
        modelBreakdowns: [],
      },
    ]);

    const stdout = new CaptureStream(120, 40);
    const instance = render(
      <StatsApp
        summary={summary}
        periodLabel="Today"
        rangeDescription="December 3, 2026"
        useRawLabels
        projectFilter="alpha/app"
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        interactive: false,
        patchConsole: false,
        debug: true,
      },
    );

    await instance.waitUntilRenderFlush();
    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();

    const output = Bun.stripANSI(stdout.output);
    expect(output).toContain('Project: alpha/app');
    expect(output).toContain('▸ Projects');
    expect(output).toContain('alpha/app');
    expect(output).toContain('beta/app');
    expect(output).toContain('solo');
    expect(output).not.toContain('/work/alpha/app');
    expect(output).not.toContain('/work/beta/app');
    expect(output).not.toContain('/work/solo');
  });

  it('shows a hidden-row hint when project rows are all zero-usage', async () => {
    const output = await renderStats(
      createSummary([
        createUsageRow('/work/zero-one'),
        createUsageRow('/work/zero-two'),
      ]),
    );

    expect(output).toContain('▸ Projects');
    expect(output).toContain('+2 more projects hidden (use --show-hidden)');
    expect(output).not.toContain('No project-attributed usage for this range.');
  });

  it('renders zero-usage project rows when showHidden is enabled', async () => {
    const output = await renderStats(
      createSummary([
        createUsageRow('/work/zero-one'),
        createUsageRow('/work/zero-two'),
      ]),
      true,
    );

    expect(output).toContain('zero-one');
    expect(output).toContain('zero-two');
    expect(output).not.toContain('No project-attributed usage for this range.');
    expect(output).not.toContain('more project');
  });
});
