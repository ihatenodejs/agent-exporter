import {describe, expect, it} from 'bun:test';

import {
  isHarnessInstalled,
  resolveCCUsageCommand,
  type ExecutableFinder,
} from '../harness-availability';

const executableFinder = (...executables: string[]): ExecutableFinder => {
  const available: Partial<Record<string, true>> = Object.fromEntries(
    executables.map((executable) => [executable, true] as const),
  );
  return (executable) => (available[executable] ? `/bin/${executable}` : null);
};

describe('harness availability', () => {
  it.each([
    ['opencode', 'opencode'],
    ['oh-my-pi', 'omp'],
  ])('requires %s to be present as %s', (harness, executable) => {
    expect(isHarnessInstalled(harness, executableFinder(executable))).toBe(
      true,
    );
    expect(isHarnessInstalled(harness, executableFinder())).toBe(false);
  });

  it('accepts agy executable or discovered Antigravity data for the Antigravity harness', () => {
    expect(
      isHarnessInstalled(
        'antigravity',
        executableFinder('agy'),
        () => false,
        () => false,
      ),
    ).toBe(true);
    expect(
      isHarnessInstalled(
        'antigravity',
        executableFinder(),
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(
      isHarnessInstalled(
        'antigravity',
        executableFinder(),
        () => false,
        () => false,
      ),
    ).toBe(false);
  });

  it('accepts vibe executable or discovered Mistral Vibe data for the mistral-vibe harness', () => {
    expect(
      isHarnessInstalled(
        'mistral-vibe',
        executableFinder('vibe'),
        () => false,
        () => false,
        () => false,
      ),
    ).toBe(true);
    expect(
      isHarnessInstalled(
        'mistral-vibe',
        executableFinder(),
        () => false,
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(
      isHarnessInstalled(
        'mistral-vibe',
        executableFinder(),
        () => false,
        () => false,
        () => false,
      ),
    ).toBe(false);
  });

  it('accepts ccusage or bunx for the CCUsage harness', () => {
    expect(isHarnessInstalled('ccusage', executableFinder('ccusage'))).toBe(
      true,
    );
    expect(isHarnessInstalled('ccusage', executableFinder('bunx'))).toBe(true);
    expect(isHarnessInstalled('ccusage', executableFinder())).toBe(false);
  });

  it('requires ccusage or bunx plus Codex presence for the Codex harness', () => {
    expect(
      isHarnessInstalled('codex', executableFinder('ccusage'), () => false),
    ).toBe(false);
    expect(
      isHarnessInstalled('codex', executableFinder('bunx'), () => false),
    ).toBe(false);
    expect(
      isHarnessInstalled('codex', executableFinder('codex'), () => true),
    ).toBe(false);
    expect(
      isHarnessInstalled(
        'codex',
        executableFinder('ccusage', 'codex'),
        () => false,
      ),
    ).toBe(true);
    expect(
      isHarnessInstalled('codex', executableFinder('bunx'), () => true),
    ).toBe(true);
    expect(isHarnessInstalled('codex', executableFinder(), () => false)).toBe(
      false,
    );
  });

  it('prefers the installed ccusage executable over bunx', () => {
    expect(resolveCCUsageCommand(executableFinder('ccusage', 'bunx'))).toBe(
      'ccusage',
    );
    expect(resolveCCUsageCommand(executableFinder('bunx'))).toBe('bunx');
    expect(resolveCCUsageCommand(executableFinder())).toBeUndefined();
  });
});
