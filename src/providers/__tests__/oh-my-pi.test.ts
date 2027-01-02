import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import {afterEach, describe, expect, it} from 'bun:test';

import {clearPricingCache, hydratePricingCache} from '../../core/pricing';
import {OhMyPiAdapter} from '../oh-my-pi';

const fixturePath = join(import.meta.dir, 'fixtures', 'oh-my-pi-session.jsonl');

const createOhMyPiSession = (root: string): void => {
  const sessionDirectory = join(root, '-fixture');
  const sessionFile = '2023-11-14_omp-session-1.jsonl';

  mkdirSync(join(sessionDirectory, 'artifact'), {recursive: true});
  copyFileSync(fixturePath, join(sessionDirectory, sessionFile));
  copyFileSync(fixturePath, join(sessionDirectory, 'artifact', sessionFile));
};

const createZeroCostCatalogSession = (root: string): void => {
  const sessionDirectory = join(root, '-catalog');
  mkdirSync(sessionDirectory, {recursive: true});
  writeFileSync(
    join(sessionDirectory, '2023-11-14_omp-catalog-1.jsonl'),
    [
      '{"type":"session","id":"omp-catalog-1"}',
      '{"type":"message","id":"omp-catalog-message-1","timestamp":"2023-11-14T22:13:20.000Z","message":{"role":"assistant","provider":"google-antigravity","model":"gemini-3.6-flash","timestamp":1700000000000,"usage":{"input":1000000,"output":1000000,"cacheWrite":0,"cacheRead":1000000,"totalTokens":3000000,"cost":{"total":0}}}}',
    ].join('\n'),
  );
};

const createSessionWithCwd = (
  root: string,
  sessionDirectory: string,
  sessionId: string,
  messageId: string,
  cwd: unknown,
): void => {
  const directory = join(root, sessionDirectory);
  mkdirSync(directory, {recursive: true});
  writeFileSync(
    join(directory, '2026-12-03_omp-project.jsonl'),
    [
      JSON.stringify({type: 'session', id: sessionId, cwd}),
      JSON.stringify({
        type: 'message',
        id: messageId,
        timestamp: '2026-12-03T10:00:00.000Z',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          timestamp: 1_796_292_000_000,
          usage: {
            input: 10,
            output: 20,
            cacheWrite: 0,
            cacheRead: 0,
            totalTokens: 30,
            cost: {total: 1.5},
          },
        },
      }),
    ].join('\n'),
    'utf8',
  );
};

const createProjectSession = (
  root: string,
  sessionDirectory: string,
  cwd: string,
): void => {
  createSessionWithCwd(
    root,
    sessionDirectory,
    'omp-project-session-1',
    'omp-project-message-1',
    cwd,
  );
};

describe('OhMyPiAdapter', () => {
  afterEach(() => {
    clearPricingCache();
  });

  it('returns no messages when the sessions root is absent', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const adapter = new OhMyPiAdapter(join(tempRoot, 'missing'));

      expect(await adapter.fetchMessages()).toEqual([]);
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('reads top-level assistant messages from session JSONL files', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      createOhMyPiSession(tempRoot);

      const adapter = new OhMyPiAdapter(tempRoot);
      const messages = await adapter.fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({
        id: 'omp-message-1',
        sessionId: 'omp-session-1',
        harness: 'oh-my-pi',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: 120,
        outputTokens: 240,
        reasoningTokens: 0,
        cacheCreationTokens: 30,
        cacheReadTokens: 10,
        cost: 4.2,
        timestamp: 1_700_000_000_000,
        date: '2023-11-14',
      });
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('omits project when the session header has no cwd', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      createOhMyPiSession(tempRoot);

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]).not.toHaveProperty('project');
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('keeps messages without project when header cwd is null, empty, or numeric', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const variants = [
        {
          directory: '-cwd-null',
          sessionId: 'omp-cwd-null',
          messageId: 'omp-cwd-null-message',
          cwd: null,
        },
        {
          directory: '-cwd-empty',
          sessionId: 'omp-cwd-empty',
          messageId: 'omp-cwd-empty-message',
          cwd: '',
        },
        {
          directory: '-cwd-numeric',
          sessionId: 'omp-cwd-numeric',
          messageId: 'omp-cwd-numeric-message',
          cwd: 42,
        },
      ];
      for (const variant of variants) {
        createSessionWithCwd(
          tempRoot,
          variant.directory,
          variant.sessionId,
          variant.messageId,
          variant.cwd,
        );
      }

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();

      expect(messages).toHaveLength(3);
      expect(
        messages.map((message) => `${message.sessionId}:${message.id}`).sort(),
      ).toEqual([
        'omp-cwd-empty:omp-cwd-empty-message',
        'omp-cwd-null:omp-cwd-null-message',
        'omp-cwd-numeric:omp-cwd-numeric-message',
      ]);
      for (const message of messages) {
        expect(message).not.toHaveProperty('project');
        expect(message.harness).toBe('oh-my-pi');
      }
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('resolves header cwd to the git repository root from nested subdirectories', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const repo = join(tempRoot, 'repo');
      const nested = join(repo, 'src', 'nested');
      mkdirSync(join(repo, '.git'), {recursive: true});
      mkdirSync(nested, {recursive: true});
      createProjectSession(tempRoot, '-project-subdir', nested);

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(repo));
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('resolves header cwd inside a linked git worktree to the main repository root', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const mainRepo = join(tempRoot, 'main');
      const worktreeGitDir = join(mainRepo, '.git', 'worktrees', 'feature');
      mkdirSync(worktreeGitDir, {recursive: true});
      writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');
      const worktree = join(tempRoot, 'worktree');
      const nested = join(worktree, 'src', 'nested');
      mkdirSync(nested, {recursive: true});
      writeFileSync(
        join(worktree, '.git'),
        `gitdir: ${worktreeGitDir}\n`,
        'utf8',
      );
      createProjectSession(tempRoot, '-project-worktree', nested);

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(realpathSync(mainRepo));
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('falls back to the normalized cwd when it does not exist on disk', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const missing = join(tempRoot, 'missing', 'deep');
      createProjectSession(tempRoot, '-project-missing', `${missing}/`);

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.project).toBe(missing);
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('prices zero-cost assistant entries from cached LiteLLM pricing', async () => {
    hydratePricingCache([
      {
        model: 'gemini-3.6-flash',
        inputPer1M: 0.5,
        outputPer1M: 4,
        cacheWritePer1M: 0,
        cacheReadPer1M: 0.075,
        updatedAt: Date.now(),
      },
    ]);

    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      createZeroCostCatalogSession(tempRoot);

      const adapter = new OhMyPiAdapter(tempRoot);
      const messages = await adapter.fetchMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0]?.harness).toBe('oh-my-pi');
      expect(messages[0]?.provider).toBe('google-antigravity');
      expect(messages[0]?.cost).toBe(4.575);
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });

  it('preserves distinct underlying providers under the oh-my-pi harness', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oh-my-pi-sessions-'));
    try {
      const sessionDirectory = join(tempRoot, '-multi-provider');
      mkdirSync(sessionDirectory, {recursive: true});
      writeFileSync(
        join(sessionDirectory, '2026-12-03_omp-multi.jsonl'),
        [
          '{"type":"session","id":"omp-multi-1"}',
          '{"type":"message","id":"omp-m1","timestamp":"2026-12-03T10:00:00.000Z","message":{"role":"assistant","provider":"opencode-go","model":"deepseek-v4.1-flash","timestamp":1796292000000,"usage":{"input":1000,"output":200,"cacheWrite":0,"cacheRead":500,"totalTokens":1700,"cost":{"total":0.25}}}}',
          '{"type":"message","id":"omp-m2","timestamp":"2026-12-03T10:01:00.000Z","message":{"role":"assistant","provider":"openai-codex","model":"gpt-6.1-terra","timestamp":1796292060000,"usage":{"input":500,"output":100,"cacheWrite":0,"cacheRead":0,"totalTokens":600,"cost":{"total":0.75}}}}',
        ].join('\n'),
      );

      const messages = await new OhMyPiAdapter(tempRoot).fetchMessages();
      expect(
        messages.map((m) => ({
          harness: m.harness,
          provider: m.provider,
          model: m.model,
        })),
      ).toEqual([
        {
          harness: 'oh-my-pi',
          provider: 'opencode-go',
          model: 'deepseek-v4.1-flash',
        },
        {harness: 'oh-my-pi', provider: 'openai-codex', model: 'gpt-6.1-terra'},
      ]);
    } finally {
      rmSync(tempRoot, {recursive: true, force: true});
    }
  });
});
