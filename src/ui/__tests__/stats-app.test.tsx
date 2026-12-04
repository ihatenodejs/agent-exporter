import {Writable} from 'node:stream';

import {describe, expect, it} from 'bun:test';
import {render} from 'ink';

import {computeUsageSummary} from '../../core/statistics';
import {StatsApp} from '../stats-app';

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
  });
});
