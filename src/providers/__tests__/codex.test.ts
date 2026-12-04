import {afterEach, describe, expect, it, vi} from 'bun:test';

import * as pricing from '../../core/pricing';
import {CodexAdapter} from '../codex';

const encoder = new TextEncoder();

const createStream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });

const mockWhich = (...available: string[]): void => {
  vi.spyOn(Bun, 'which').mockImplementation((cmd) =>
    available.includes(cmd) ? `/usr/local/bin/${cmd}` : null,
  );
};

describe('CodexAdapter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transforms ccusage codex daily JSON output into usage entries', async () => {
    mockWhich('ccusage', 'bunx');

    const payload = {
      daily: [
        {
          date: '2026-08-13',
          inputTokens: 1200,
          cacheCreationTokens: 50,
          cacheReadTokens: 200,
          outputTokens: 800,
          reasoningOutputTokens: 100,
          totalTokens: 2250,
          costUSD: 4.5,
          models: {
            'gpt-5.6-sol': {
              inputTokens: 600,
              cacheCreationTokens: 25,
              cacheReadTokens: 100,
              outputTokens: 400,
              reasoningOutputTokens: 50,
              totalTokens: 1125,
              isFallback: false,
            },
            'gpt-4o': {
              inputTokens: 600,
              cacheCreationTokens: 25,
              cacheReadTokens: 100,
              outputTokens: 400,
              reasoningOutputTokens: 50,
              totalTokens: 1125,
              isFallback: false,
            },
          },
        },
      ],
      totals: {
        inputTokens: 1200,
        cacheCreationTokens: 50,
        cacheReadTokens: 200,
        outputTokens: 800,
        reasoningOutputTokens: 100,
        totalTokens: 2250,
        costUSD: 4.5,
      },
    };

    const spawnSpy = vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      return {
        stdout: createStream(JSON.stringify(payload)),
        stderr: createStream(''),
        exited: Promise.resolve(0),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    const adapter = new CodexAdapter();
    const usageEntries = await adapter.fetchUsageEntries();

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [calledCommand, calledOptions] = spawnSpy.mock
      .calls[0] as unknown as [
      string[],
      {
        stdout: string;
        stderr: string;
        env?: Record<string, string | undefined>;
      },
    ];
    expect(calledCommand).toEqual(['ccusage', 'codex', 'daily', '--json']);
    expect(calledOptions.stdout).toBe('pipe');
    expect(calledOptions.stderr).toBe('pipe');
    expect(calledOptions.env).toMatchObject({
      LOG_LEVEL: '0',
      NO_COLOR: '1',
    });

    expect(usageEntries).toHaveLength(2);
    expect(usageEntries[0]).toEqual({
      date: '2026-08-13',
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      inputTokens: 600,
      outputTokens: 400,
      reasoningTokens: 50,
      cacheCreationTokens: 25,
      cacheReadTokens: 100,
      totalCost: 2.25,
      entryCount: 1,
    });
    expect(usageEntries[1]).toEqual({
      date: '2026-08-13',
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-4o',
      inputTokens: 600,
      outputTokens: 400,
      reasoningTokens: 50,
      cacheCreationTokens: 25,
      cacheReadTokens: 100,
      totalCost: 2.25,
      entryCount: 1,
    });
  });

  it('falls back to bunx when ccusage is not installed globally', async () => {
    mockWhich('bunx');
    const calculateCostSpy = vi
      .spyOn(pricing, 'calculateCost')
      .mockReturnValue(0.42);

    const payload = {
      daily: [
        {
          date: '2026-10-29',
          inputTokens: 1000,
          cacheCreationTokens: 0,
          cacheReadTokens: 500,
          outputTokens: 200,
          reasoningOutputTokens: 10,
          totalTokens: 1700,
          costUSD: 0,
          models: {
            'gpt-4o': {
              inputTokens: 1000,
              cacheCreationTokens: 0,
              cacheReadTokens: 500,
              outputTokens: 200,
              reasoningOutputTokens: 10,
              totalTokens: 1700,
              isFallback: false,
            },
          },
        },
      ],
      totals: {
        inputTokens: 1000,
        cacheCreationTokens: 0,
        cacheReadTokens: 500,
        outputTokens: 200,
        reasoningOutputTokens: 10,
        totalTokens: 1700,
        costUSD: 0,
      },
    };

    const spawnSpy = vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      return {
        stdout: createStream(JSON.stringify(payload)),
        stderr: createStream(''),
        exited: Promise.resolve(0),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    const adapter = new CodexAdapter();
    const usageEntries = await adapter.fetchUsageEntries();

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [calledCommand] = spawnSpy.mock.calls[0] as unknown as [string[]];
    expect(calledCommand).toEqual([
      'bunx',
      'ccusage',
      'codex',
      'daily',
      '--json',
    ]);
    expect(usageEntries).toHaveLength(1);
    expect(calculateCostSpy).toHaveBeenCalledWith(
      'gpt-4o',
      1000,
      200,
      0,
      500,
      'codex',
    );
    expect(usageEntries[0].totalCost).toBe(0.42);
  });

  it('throws when neither ccusage nor bunx is available', async () => {
    mockWhich();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      // Mock implementation intentionally empty
    });

    const adapter = new CodexAdapter();
    let errorThrown = false;
    try {
      await adapter.fetchUsageEntries();
    } catch (error) {
      errorThrown = true;
      expect((error as Error).message).toMatch(
        /ccusage or bunx must be available on PATH/,
      );
    }

    expect(errorThrown).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('throws when the codex command exits with an error', async () => {
    mockWhich('bunx');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      // Mock implementation intentionally empty
    });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      return {
        stdout: createStream(''),
        stderr: createStream('unexpected failure'),
        exited: Promise.resolve(1),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    const adapter = new CodexAdapter();

    let errorThrown = false;
    try {
      await adapter.fetchUsageEntries();
    } catch (error) {
      errorThrown = true;
      expect((error as Error).message).toMatch(
        /bunx command failed with exit code 1/,
      );
    }

    expect(errorThrown).toBe(true);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
  });
});
