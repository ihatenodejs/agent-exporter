import {describe, expect, test} from 'bun:test';

import {
  classifyChangedPaths,
  evaluateGate,
  parseBooleanish,
  parseGateArguments,
  parseJobResult,
  readGateInput,
  validatePullRequestTitle,
  type DetectorState,
  type GateJobState,
  type JobResult,
} from './ci-gate';

const allSuccess: readonly GateJobState[] = [
  {id: 'quality', result: 'success'},
  {id: 'tests', result: 'success'},
  {id: 'native_build', result: 'success'},
  {id: 'package_smoke', result: 'success'},
];

const readyDetector: DetectorState = {result: 'success', docsOnly: false};

function withResult(id: GateJobState['id'], result: JobResult): GateJobState[] {
  return allSuccess.map((job) => (job.id === id ? {id, result} : job));
}

describe('evaluateGate with a full verification', () => {
  test('passes when every required job succeeded', () => {
    const evaluation = evaluateGate(allSuccess, readyDetector);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.failures).toEqual([]);
    expect(evaluation.rows.map((row) => row.verdict)).toEqual([
      'pass',
      'pass',
      'pass',
      'pass',
    ]);
  });

  test('fails when a required job failed', () => {
    const evaluation = evaluateGate(
      withResult('tests', 'failure'),
      readyDetector,
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toEqual(['tests: failed']);
  });

  test('fails when a required job was cancelled', () => {
    const evaluation = evaluateGate(
      withResult('native_build', 'cancelled'),
      readyDetector,
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toEqual([
      'native_build: was cancelled before it finished',
    ]);
  });

  test('fails when a required job was skipped without a docs-only decision', () => {
    const evaluation = evaluateGate(
      withResult('package_smoke', 'skipped'),
      readyDetector,
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toEqual([
      'package_smoke: was skipped without an expected documentation-only skip',
    ]);
  });

  test('fails when a required job reported no usable result', () => {
    const evaluation = evaluateGate(
      withResult('quality', 'unknown'),
      readyDetector,
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toEqual(['quality: reported no usable result']);
  });

  test('fails when every job is skipped and no docs-only decision exists', () => {
    const allSkipped = allSuccess.map((job) => ({
      id: job.id,
      result: 'skipped' as const,
    }));
    const evaluation = evaluateGate(allSkipped, readyDetector);
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toContain(
      'gate: no substantive job executed; a full verification must run at least one required job',
    );
    expect(evaluation.failures).toHaveLength(5);
  });

  test('reports every failing job rather than stopping at the first', () => {
    const jobs: GateJobState[] = [
      {id: 'quality', result: 'success'},
      {id: 'tests', result: 'failure'},
      {id: 'native_build', result: 'cancelled'},
      {id: 'package_smoke', result: 'skipped'},
    ];
    const evaluation = evaluateGate(jobs, readyDetector);
    expect(evaluation.failures).toHaveLength(3);
  });
});

describe('evaluateGate with an expected docs-only skip', () => {
  const detected: DetectorState = {result: 'success', docsOnly: true};

  test('accepts skipped jobs as an expected skip', () => {
    const allSkipped = allSuccess.map((job) => ({
      id: job.id,
      result: 'skipped' as const,
    }));
    const evaluation = evaluateGate(allSkipped, detected);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.failures).toEqual([]);
    expect(
      evaluation.rows.every((row) => row.verdict === 'expected skip'),
    ).toBe(true);
  });

  test('accepts a mixed run where some jobs still executed', () => {
    const jobs: GateJobState[] = [
      {id: 'quality', result: 'success'},
      {id: 'tests', result: 'skipped'},
      {id: 'native_build', result: 'skipped'},
      {id: 'package_smoke', result: 'skipped'},
    ];
    const evaluation = evaluateGate(jobs, detected);
    expect(evaluation.passed).toBe(true);
  });

  test('still fails a job that ran and failed', () => {
    const jobs: GateJobState[] = [
      {id: 'quality', result: 'failure'},
      {id: 'tests', result: 'skipped'},
      {id: 'native_build', result: 'skipped'},
      {id: 'package_smoke', result: 'skipped'},
    ];
    const evaluation = evaluateGate(jobs, detected);
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures).toEqual(['quality: failed']);
  });

  test('cannot skip when the detector itself failed', () => {
    const allSkipped = allSuccess.map((job) => ({
      id: job.id,
      result: 'skipped' as const,
    }));
    const evaluation = evaluateGate(allSkipped, {
      result: 'failure',
      docsOnly: true,
    });
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures[0]).toContain(
      'changes: the changed-files detector did not succeed',
    );
    // The four skipped jobs each fail, and nothing substantive executed.
    expect(evaluation.failures).toHaveLength(6);
  });

  test('a docs-only claim is ignored when the detector result is unknown', () => {
    const evaluation = evaluateGate(allSuccess, {
      result: 'unknown',
      docsOnly: true,
    });
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failures[0]).toContain('the gate fails closed');
  });
});

describe('evaluateGate Markdown summary', () => {
  test('renders the job table and the failing verdict', () => {
    const evaluation = evaluateGate(
      withResult('tests', 'failure'),
      readyDetector,
    );
    expect(evaluation.markdown).toContain('### Test & Build Gate');
    expect(evaluation.markdown).toContain('| Check | Result | Gate |');
    expect(evaluation.markdown).toContain('| quality | success | pass |');
    expect(evaluation.markdown).toContain('| tests | failure | fail |');
    expect(evaluation.markdown).toContain('**Result:** FAILED');
    expect(evaluation.markdown).toContain('- tests: failed');
  });

  test('renders the passing verdict without a findings list', () => {
    const evaluation = evaluateGate(allSuccess, readyDetector);
    expect(evaluation.markdown).toContain('**Result:** PASSED');
    expect(evaluation.markdown).not.toContain('Blocking findings');
  });
});

describe('parseJobResult', () => {
  test('accepts the documented results case-insensitively', () => {
    expect(parseJobResult('success')).toBe('success');
    expect(parseJobResult(' Skipped ')).toBe('skipped');
    expect(parseJobResult('FAILURE')).toBe('failure');
  });

  test('treats anything else as unknown', () => {
    expect(parseJobResult(undefined)).toBe('unknown');
    expect(parseJobResult('')).toBe('unknown');
    expect(parseJobResult('neutral')).toBe('unknown');
  });
});

describe('parseBooleanish', () => {
  test('accepts the truthy spellings GitHub produces', () => {
    expect(parseBooleanish('true')).toBe(true);
    expect(parseBooleanish('TRUE')).toBe(true);
    expect(parseBooleanish('1')).toBe(true);
  });

  test('treats everything else as false', () => {
    expect(parseBooleanish('false')).toBe(false);
    expect(parseBooleanish('')).toBe(false);
    expect(parseBooleanish(undefined)).toBe(false);
  });
});

describe('readGateInput', () => {
  test('maps the environment onto job and detector state', () => {
    const input = readGateInput({
      GATE_QUALITY_RESULT: 'success',
      GATE_TESTS_RESULT: 'failure',
      GATE_NATIVE_BUILD_RESULT: 'success',
      GATE_PACKAGE_SMOKE_RESULT: 'skipped',
      GATE_CHANGES_RESULT: 'success',
      GATE_CHANGES_DOCS_ONLY: 'true',
    });
    expect(input.jobs).toEqual([
      {id: 'quality', result: 'success'},
      {id: 'tests', result: 'failure'},
      {id: 'native_build', result: 'success'},
      {id: 'package_smoke', result: 'skipped'},
    ]);
    expect(input.detector).toEqual({result: 'success', docsOnly: true});
  });

  test('fails closed on an empty environment', () => {
    const input = readGateInput({});
    expect(input.jobs.every((job) => job.result === 'unknown')).toBe(true);
    expect(input.detector).toEqual({result: 'unknown', docsOnly: false});
    expect(evaluateGate(input.jobs, input.detector).passed).toBe(false);
  });
});

describe('validatePullRequestTitle', () => {
  test('accepts conventional subjects', () => {
    for (const title of [
      'ci(verify): add the Test & Build Gate',
      'feat: add a provider',
      'fix(cli): handle an empty database',
      'refactor!: drop the legacy export path',
      'chore(deps): bump zod from 4.6.7 to 4.6.8',
    ]) {
      expect(validatePullRequestTitle(title).valid).toBe(true);
    }
  });

  test('accepts the documented exceptions', () => {
    for (const title of [
      'Merge pull request #18 from ihatenodejs/v1.0.4',
      'Merge branch `dev` to `main`',
      'Revert "feat: add a provider"',
      'fixup! feat: add a provider',
      'squash! feat: add a provider',
      'amend! feat: add a provider',
      'v1.0.5',
    ]) {
      expect(validatePullRequestTitle(title).valid).toBe(true);
    }
  });

  test('rejects subjects that are not conventional', () => {
    for (const title of [
      'add a provider',
      'feature: add a provider',
      'feat:',
      'feat:nospace',
      '',
      '   ',
    ]) {
      expect(validatePullRequestTitle(title).valid).toBe(false);
    }
  });

  test('explains the rejection', () => {
    const validation = validatePullRequestTitle('add a provider');
    expect(validation.reason).toContain('does not follow Conventional Commits');
    expect(validation.reason).toContain('Merge ...');
  });
});

describe('classifyChangedPaths', () => {
  test('treats a documentation-only change set as docs-only', () => {
    const classification = classifyChangedPaths([
      'docs/providers.md',
      'README.md',
      'AGENTS.md',
      './docs/nested/guide.md',
    ]);
    expect(classification.docsOnly).toBe(true);
    expect(classification.consideredPaths).toBe(4);
  });

  test('treats any source change as a full run', () => {
    const classification = classifyChangedPaths([
      'docs/providers.md',
      'src/cli.ts',
    ]);
    expect(classification.docsOnly).toBe(false);
    expect(classification.reason).toContain('src/cli.ts');
  });

  test('treats workflow, script, and dependency changes as a full run', () => {
    for (const path of [
      '.github/workflows/verify.yml',
      'scripts/ci-gate.ts',
      'package.json',
      'bun.lock',
      'tsconfig.json',
      '.bun-version',
    ]) {
      expect(classifyChangedPaths([path]).docsOnly).toBe(false);
    }
  });

  test('treats a rename into or out of docs as a full run', () => {
    expect(
      classifyChangedPaths(['src/notes.md', 'docs/notes.md']).docsOnly,
    ).toBe(false);
  });

  test('does not treat a non-Markdown file under docs as documentation', () => {
    expect(classifyChangedPaths(['docs/diagram.png']).docsOnly).toBe(false);
  });

  test('does not treat a look-alike root file as documentation', () => {
    expect(classifyChangedPaths(['docs.md']).docsOnly).toBe(false);
  });

  test('runs the full suite when no paths are reported', () => {
    const classification = classifyChangedPaths(['', '   ']);
    expect(classification.docsOnly).toBe(false);
    expect(classification.consideredPaths).toBe(0);
    expect(classification.reason).toContain('no changed paths');
  });
});

describe('parseGateArguments', () => {
  test('defaults to the gate command', () => {
    expect(parseGateArguments([])).toEqual({
      command: 'gate',
      title: undefined,
      help: false,
    });
  });

  test('parses the documented commands', () => {
    expect(parseGateArguments(['title', '--title', 'ci: gate']).title).toBe(
      'ci: gate',
    );
    expect(parseGateArguments(['changes']).command).toBe('changes');
  });

  test('parses help for every position', () => {
    expect(parseGateArguments(['--help']).help).toBe(true);
    expect(parseGateArguments(['gate', '-h']).help).toBe(true);
  });

  test('rejects unknown arguments instead of ignoring them', () => {
    expect(() => parseGateArguments(['gate', '--apply'])).toThrow(
      'unknown argument: --apply',
    );
    expect(() => parseGateArguments(['title', '--title'])).toThrow(
      '--title requires a value',
    );
  });
});
