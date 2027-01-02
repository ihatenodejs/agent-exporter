import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {afterEach, beforeEach, describe, expect, it} from 'bun:test';
import dayjs from 'dayjs';

import {clearPricingCache, hydratePricingCache} from '../../core/pricing';
import {
  discoverMistralVibeSources,
  MISTRAL_VIBE_PROVIDER,
  MistralVibeAdapter,
} from '../mistral-vibe';

describe('MistralVibeAdapter', () => {
  const tempDirs: string[] = [];

  const createTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    clearPricingCache();
    hydratePricingCache([
      {
        model: 'deepseek-v4-1-flash-1017',
        providerName: 'mistral',
        inputPer1M: 1.0,
        outputPer1M: 2.0,
        cacheWritePer1M: 0.5,
        cacheReadPer1M: 0.1,
        updatedAt: Date.now(),
      },
    ]);
  });

  afterEach(() => {
    clearPricingCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, {recursive: true, force: true});
    }
  });

  it('discovers VIBE_HOME and default ~/.vibe unified sessions without duplicates', () => {
    const home = createTempDir('vibe-home-');
    const customHome = createTempDir('vibe-custom-');

    const defaultSessions = join(home, '.vibe', 'logs', 'session', 'unified');
    const customSessions = join(customHome, 'logs', 'session', 'unified');
    mkdirSync(defaultSessions, {recursive: true});
    mkdirSync(customSessions, {recursive: true});

    expect(
      discoverMistralVibeSources({
        homeDir: home,
        env: {VIBE_HOME: customHome},
      }),
    ).toEqual([
      {provider: MISTRAL_VIBE_PROVIDER, sessionsPath: customSessions},
      {provider: MISTRAL_VIBE_PROVIDER, sessionsPath: defaultSessions},
    ]);

    expect(
      discoverMistralVibeSources({
        homeDir: home,
        env: {VIBE_HOME: join(home, '.vibe')},
      }),
    ).toEqual([
      {provider: MISTRAL_VIBE_PROVIDER, sessionsPath: defaultSessions},
    ]);
  });

  it('parses session metadata and journal action_result usage with cached token subtraction', async () => {
    const root = createTempDir('vibe-sessions-');
    const sessionDir = join(root, 'session-1');
    const journalDir = join(sessionDir, 'journal');
    mkdirSync(journalDir, {recursive: true});

    const createdAt = Date.UTC(2026, 11, 9, 18, 0, 0);
    writeFileSync(
      join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: 'session-1',
        start_time: '2026-12-09T17:59:00+00:00',
        config: {active_model: 'deepseek-v4-1-flash-1017'},
      }),
    );

    const actionId = 'action-abc-123';
    const lines = [
      'not valid json',
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: actionId,
          result: {
            result: {
              usage: {
                input_tokens: 17026,
                output_tokens: 219,
                cached_input_tokens: 3200,
                cache_write_tokens: 100,
                reasoning_tokens: 50,
                total_tokens: 17245,
              },
            },
          },
        },
      }),
      JSON.stringify({
        type: 'projection_delta',
        payload: {
          delta: [
            {
              op: 'append_entry',
              entry: {
                id: `assistant-${actionId}`,
                createdAt,
                type: 'message',
              },
            },
          ],
        },
      }),
      // Duplicate action_id should be ignored
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: actionId,
          result: {
            result: {
              usage: {
                input_tokens: 999,
                output_tokens: 999,
              },
            },
          },
        },
      }),
      // Zero-token action should be skipped
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: 'action-zero',
          result: {
            result: {
              usage: {
                input_tokens: 0,
                output_tokens: 0,
              },
            },
          },
        },
      }),
    ];
    writeFileSync(join(journalDir, '0000000000000001.jsonl'), lines.join('\n'));

    const adapter = new MistralVibeAdapter(root);
    const messages = await adapter.fetchMessages();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: actionId,
      sessionId: 'session-1',
      harness: 'mistral-vibe',
      provider: MISTRAL_VIBE_PROVIDER,
      model: 'deepseek-v4-1-flash-1017',
      inputTokens: 13726,
      outputTokens: 219,
      reasoningTokens: 50,
      cacheCreationTokens: 100,
      cacheReadTokens: 3200,
      timestamp: createdAt,
      date: dayjs(createdAt).format('YYYY-MM-DD'),
    });
    expect(messages[0]?.cost).toBeCloseTo(
      (13726 * 1.0 + 219 * 2.0 + 100 * 0.5 + 3200 * 0.1) / 1_000_000,
      10,
    );
  });

  it('reconciles rotated journal segments using projection-state cumulative token usage', async () => {
    const root = createTempDir('vibe-rotated-');
    const sessionDir = join(root, 'session-rotated');
    const journalDir = join(sessionDir, 'journal');
    mkdirSync(journalDir, {recursive: true});

    const metaTimestamp = Date.UTC(2026, 11, 9, 17, 0, 0);
    writeFileSync(
      join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: 'session-rotated',
        start_time: new Date(metaTimestamp).toISOString(),
        config: {active_model: 'deepseek-v4-1-flash-1017'},
      }),
    );
    const generationDir = join(sessionDir, 'current');
    mkdirSync(generationDir, {recursive: true});
    writeFileSync(
      join(generationDir, 'projection-state.json'),
      JSON.stringify({
        session: {
          tokenUsage: {
            input_tokens: 17100,
            output_tokens: 500,
            cached_input_tokens: 2000,
            cache_write_tokens: 100,
            reasoning_tokens: 50,
          },
        },
      }),
    );
    const retainedTimestamp = Date.UTC(2026, 11, 9, 18, 0, 0);
    writeFileSync(
      join(journalDir, '0000000000000002.jsonl'),
      [
        JSON.stringify({
          type: 'action_result',
          payload: {
            action_id: 'action-rotated-retained',
            result: {
              result: {
                usage: {
                  input_tokens: 500,
                  output_tokens: 100,
                },
              },
            },
          },
        }),
        JSON.stringify({
          type: 'projection_delta',
          payload: {
            delta: [
              {
                op: 'append_entry',
                entry: {
                  id: 'assistant-action-rotated-retained',
                  createdAt: retainedTimestamp,
                  type: 'message',
                },
              },
            ],
          },
        }),
      ].join('\n'),
    );

    const messages = await new MistralVibeAdapter(root).fetchMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: 'session:session-rotated:usage',
      sessionId: 'session-rotated',
      model: 'deepseek-v4-1-flash-1017',
      inputTokens: 15000,
      outputTokens: 500,
      reasoningTokens: 50,
      cacheCreationTokens: 100,
      cacheReadTokens: 2000,
      timestamp: metaTimestamp,
      date: dayjs(metaTimestamp).format('YYYY-MM-DD'),
    });
    expect(messages[0]?.cost).toBeCloseTo(
      (15000 * 1.0 + 500 * 2.0 + 100 * 0.5 + 2000 * 0.1) / 1_000_000,
      10,
    );
  });

  it('uses runtime-state active_model when meta.json config is null', async () => {
    const root = createTempDir('vibe-unpinned-');
    const sessionDir = join(root, 'session-unpinned');
    const journalDir = join(sessionDir, 'journal');
    mkdirSync(journalDir, {recursive: true});

    const startTime = Date.UTC(2026, 11, 9, 19, 0, 0);
    writeFileSync(
      join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: 'session-unpinned',
        start_time: new Date(startTime).toISOString(),
        config: null,
      }),
    );
    writeFileSync(
      join(sessionDir, 'runtime-state.json'),
      JSON.stringify({
        session_metadata: {active_model: 'deepseek-v4-1-flash-1017'},
      }),
    );
    writeFileSync(
      join(journalDir, '0000000000000001.jsonl'),
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: 'action-unpinned',
          result: {
            result: {
              usage: {
                input_tokens: 1000,
                output_tokens: 200,
                cached_input_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 20,
              },
            },
          },
        },
      }),
    );

    const messages = await new MistralVibeAdapter(root).fetchMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: 'action-unpinned',
      sessionId: 'session-unpinned',
      model: 'deepseek-v4-1-flash-1017',
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 20,
      timestamp: startTime,
    });
    expect(messages[0]?.cost).toBeCloseTo(
      (1000 * 1.0 + 200 * 2.0) / 1_000_000,
      10,
    );
  });

  it('falls back to VIBE_HOME config.toml default model and then mistral-vibe-unknown', async () => {
    const root = createTempDir('vibe-config-');
    const sessionDir = join(root, 'session-config');
    const journalDir = join(sessionDir, 'journal');
    mkdirSync(journalDir, {recursive: true});

    const startTime = Date.UTC(2026, 11, 9, 20, 0, 0);
    writeFileSync(
      join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: 'session-config',
        start_time: new Date(startTime).toISOString(),
        config: null,
      }),
    );
    writeFileSync(
      join(journalDir, '0000000000000001.jsonl'),
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: 'action-config',
          result: {
            result: {
              usage: {
                input_tokens: 500,
                output_tokens: 50,
              },
            },
          },
        },
      }),
    );

    const vibeHome = createTempDir('vibe-home-config-');
    writeFileSync(
      join(vibeHome, 'config.toml'),
      [
        '# synthetic config',
        '[models]',
        'default_model = "mistral-large-4-0"',
      ].join('\n'),
    );
    const configured = await new MistralVibeAdapter(root, {
      env: {VIBE_HOME: vibeHome},
    }).fetchMessages();
    expect(configured).toHaveLength(1);
    expect(configured[0]?.model).toBe('mistral-large-4-0');

    const emptyVibeHome = createTempDir('vibe-home-empty-');
    const unknown = await new MistralVibeAdapter(root, {
      env: {VIBE_HOME: emptyVibeHome},
    }).fetchMessages();
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.model).toBe('mistral-vibe-unknown');
  });

  it('ignores regular files at expected VIBE_HOME and default session paths', () => {
    const home = createTempDir('vibe-file-home-');
    const customHome = createTempDir('vibe-file-custom-');
    const defaultSessions = join(home, '.vibe', 'logs', 'session', 'unified');
    mkdirSync(join(home, '.vibe', 'logs', 'session'), {recursive: true});
    writeFileSync(defaultSessions, 'not a directory');
    const customSessions = join(customHome, 'logs', 'session', 'unified');
    mkdirSync(customSessions, {recursive: true});

    expect(
      discoverMistralVibeSources({
        homeDir: home,
        env: {VIBE_HOME: customHome},
      }),
    ).toEqual([
      {provider: MISTRAL_VIBE_PROVIDER, sessionsPath: customSessions},
    ]);

    const homeWithDir = createTempDir('vibe-file-home-2-');
    const customWithFile = createTempDir('vibe-file-custom-2-');
    const defaultDir = join(homeWithDir, '.vibe', 'logs', 'session', 'unified');
    mkdirSync(defaultDir, {recursive: true});
    mkdirSync(join(customWithFile, 'logs', 'session'), {recursive: true});
    writeFileSync(
      join(customWithFile, 'logs', 'session', 'unified'),
      'not a directory',
    );

    expect(
      discoverMistralVibeSources({
        homeDir: homeWithDir,
        env: {VIBE_HOME: customWithFile},
      }),
    ).toEqual([{provider: MISTRAL_VIBE_PROVIDER, sessionsPath: defaultDir}]);
  });

  it('falls back to meta.json timestamp when projection_delta is absent and returns empty when directory is missing', async () => {
    const missingAdapter = new MistralVibeAdapter(
      join(createTempDir('vibe-missing-'), 'does-not-exist'),
    );
    expect(await missingAdapter.fetchMessages()).toEqual([]);

    const root = createTempDir('vibe-fallback-ts-');
    const sessionDir = join(root, 'session-2');
    const journalDir = join(sessionDir, 'journal');
    mkdirSync(journalDir, {recursive: true});

    const endTime = '2026-12-09T20:00:00.000Z';
    writeFileSync(
      join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: 'session-2',
        end_time: endTime,
        config: {model_name: 'mistral-large-4-0'},
      }),
    );
    writeFileSync(
      join(journalDir, '0000000000000001.jsonl'),
      JSON.stringify({
        type: 'action_result',
        payload: {
          action_id: 'action-meta-ts',
          result: {
            result: {
              usage: {
                input_tokens: 100,
                output_tokens: 25,
                cached_input_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
              },
            },
          },
        },
      }),
    );

    const messages = await new MistralVibeAdapter(root).fetchMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.timestamp).toBe(Date.parse(endTime));
    expect(messages[0]?.model).toBe('mistral-large-4-0');
  });
});
