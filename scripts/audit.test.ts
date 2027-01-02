import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {
  collectScannableFiles,
  compareVersions,
  evaluateBunVersionParity,
  findConflictMarkers,
  findLargeFile,
  findMarkdownIssues,
  findSecretFindings,
  isMarkdownTarget,
  parseAuditArguments,
  parseJsonText,
  parseYamlText,
  runAudit,
  validateCheckNames,
  validateWorkflowDocument,
} from './audit';

function describeFailures(
  outcomes: readonly {
    name: string;
    status: string;
    findings: {message: string}[];
  }[],
): string[] {
  return outcomes
    .filter((outcome) => outcome.status !== 'pass')
    .map(
      (outcome) =>
        `${outcome.name}: ${outcome.findings
          .map((finding) => finding.message)
          .join('; ')}`,
    );
}
const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

// Marker strings are assembled so this file does not contain a literal start
// marker of its own.
const leftMarker = '<'.repeat(7);
const rightMarker = '>'.repeat(7);
const baseMarker = '|'.repeat(7);
const privateKeyHeader = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
const fakeAwsKeyId = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const fakeGithubToken = ['ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join(
  '',
);
const fakePassword = ['correct-horse-battery', 'staple'].join('-');

describe('conflict markers', () => {
  test('detects start, separator-base, and end markers', () => {
    const contents = [
      'const a = 1;',
      `${leftMarker} HEAD`,
      'const b = 2;',
      `${baseMarker} main`,
      `${rightMarker} feature`,
      '',
    ].join('\n');
    const findings = findConflictMarkers('src/example.ts', contents);
    expect(findings.map((finding) => finding.line)).toEqual([2, 4, 5]);
    expect(findings[0].rule).toBe('hygiene/conflict-marker');
    expect(findings[0].path).toBe('src/example.ts');
  });

  test('ignores trailing markers that are not at the start of a line', () => {
    const contents = `const marker = "${leftMarker}";\n`;
    expect(findConflictMarkers('src/example.ts', contents)).toEqual([]);
  });
});

describe('secret patterns', () => {
  test('flags credentials without leaking the matched value', () => {
    const contents = [
      `aws = "${fakeAwsKeyId}"`,
      `token = "${fakeGithubToken}"`,
      `password = "${fakePassword}"`,
      '',
    ].join('\n');
    const findings = findSecretFindings('src/config.ts', contents);
    expect(findings.length).toBeGreaterThanOrEqual(3);
    for (const finding of findings) {
      expect(finding.message).not.toContain(fakeAwsKeyId);
      expect(finding.message).not.toContain(fakeGithubToken);
      expect(finding.message).not.toContain(fakePassword);
      expect(finding.message).toContain('withheld');
    }
  });

  test('detects quoted credential property names without leaking values', () => {
    const quotedDouble = '{"client_secret": "abcdefghijklmnop"}'; // audit:allow-secret
    const quotedSingle = "{'api_key': 'abcdefghijklmnop'}"; // audit:allow-secret
    const cases = [
      {path: 'config.json', contents: quotedDouble},
      {path: 'config.js', contents: quotedSingle},
    ];
    for (const fixture of cases) {
      const findings = findSecretFindings(fixture.path, fixture.contents);
      expect(findings).toHaveLength(1);
      expect(findings[0].rule).toBe('secret/credential-assignment');
      expect(findings[0].path).toBe(fixture.path);
      expect(findings[0].line).toBe(1);
    }
  });

  test('detects private key headers', () => {
    const contents = `${privateKeyHeader}\nbody\n`;
    const findings = findSecretFindings('keys/id_rsa', contents);
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe('secret/private-key');
  });

  test('honors the inline allow marker', () => {
    const contents = `aws = "${fakeAwsKeyId}" // audit:allow-secret\n`;
    expect(findSecretFindings('src/config.ts', contents)).toEqual([]);
  });

  test('ignores ordinary prose', () => {
    const contents = 'Set the API key in the environment before syncing.\n';
    expect(findSecretFindings('docs/usage.md', contents)).toEqual([]);
  });
});

describe('oversized files', () => {
  test('flags files above the limit', () => {
    const finding = findLargeFile('assets/blob.bin', 600_000);
    expect(finding?.rule).toBe('hygiene/large-file');
    expect(finding?.message).toContain('600000');
  });

  test('accepts files at or below the limit', () => {
    expect(findLargeFile('src/cli.ts', 4096)).toBeUndefined();
    expect(findLargeFile('assets/blob.bin', 512 * 1024)).toBeUndefined();
  });
});

describe('markdown lint', () => {
  test('accepts a well formed document', () => {
    const contents = [
      '# Title',
      '',
      'Intro paragraph.',
      '',
      '## Section',
      '',
      '```sh',
      'bun run audit   ',
      '```',
      '',
      '- item',
      '',
    ].join('\n');
    expect(findMarkdownIssues('docs/example.md', contents)).toEqual([]);
  });

  test('reports heading jumps, trailing whitespace, tabs, and missing newline', () => {
    const contents = ['# Title', '', '#### Deep', 'text ', '\ttabbed'].join(
      '\n',
    );
    const rules = findMarkdownIssues('docs/example.md', contents).map(
      (finding) => finding.rule,
    );
    expect(rules).toContain('markdown/heading-increment');
    expect(rules).toContain('markdown/trailing-whitespace');
    expect(rules).toContain('markdown/hard-tab');
    expect(rules).toContain('markdown/final-newline');
  });

  test('reports headings without a space and blank line runs', () => {
    const contents = ['# Title', '', '##Bad', '', '', 'text', ''].join('\n');
    const rules = findMarkdownIssues('docs/example.md', contents).map(
      (finding) => finding.rule,
    );
    expect(rules).toContain('markdown/heading-space');
    expect(rules).toContain('markdown/multiple-blank-lines');
  });

  test('ignores nested shorter fences and their contents', () => {
    const contents = [
      '# Title',
      '',
      '````markdown',
      '```',
      '# Example heading',
      '',
      '',
      'prose   ',
      '```',
      '````',
      '',
    ].join('\n');
    expect(findMarkdownIssues('docs/example.md', contents)).toEqual([]);
  });

  test('requires a matching fence character and trailing whitespace to close', () => {
    const contents = [
      '# Title',
      '',
      '````',
      '~~~',
      '# Inside',
      '```` not a close',
      '````',
      '',
    ].join('\n');
    expect(findMarkdownIssues('docs/example.md', contents)).toEqual([]);
  });

  test('scopes markdown lint to docs, the repository root, and .github', () => {
    expect(isMarkdownTarget('README.md')).toBe(true);
    expect(isMarkdownTarget('AGENTS.md')).toBe(true);
    expect(isMarkdownTarget('docs/development.md')).toBe(true);
    expect(isMarkdownTarget('.github/AGENTS.md')).toBe(true);
    expect(isMarkdownTarget('src/README.md')).toBe(false);
    expect(isMarkdownTarget('skills/example/SKILL.md')).toBe(false);
    expect(isMarkdownTarget('scripts/audit.ts')).toBe(false);
  });
});

describe('syntax parsing', () => {
  test('parses valid JSON and rejects invalid JSON', () => {
    expect(parseJsonText('{"a": 1}').ok).toBe(true);
    const invalid = parseJsonText('{"a": 1,}');
    expect(invalid.ok).toBe(false);
  });

  test('parses valid YAML and rejects invalid YAML', () => {
    const valid = parseYamlText(
      'name: quality\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
    );
    expect(valid.ok).toBe(true);
    const invalid = parseYamlText('name: quality\n jobs: [\n');
    expect(invalid.ok).toBe(false);
  });
});

describe('workflow validation', () => {
  const validWorkflow = {
    name: 'Quality Checks',
    on: {push: {branches: ['main']}},
    jobs: {
      checks: {
        'runs-on': 'ubuntu-latest',
        steps: [
          {uses: 'actions/checkout@v5'},
          {name: 'Run', run: 'bun run audit'},
        ],
      },
    },
  };

  test('accepts a valid workflow', () => {
    expect(
      validateWorkflowDocument('.github/workflows/x.yml', validWorkflow),
    ).toEqual([]);
  });

  test('requires a trigger and jobs', () => {
    const errors = validateWorkflowDocument('.github/workflows/x.yml', {
      name: 'No trigger',
    });
    expect(errors.some((error) => error.includes('trigger'))).toBe(true);
    expect(errors.some((error) => error.includes('jobs'))).toBe(true);
  });

  test('requires runs-on and one of run or uses per step', () => {
    const errors = validateWorkflowDocument('.github/workflows/x.yml', {
      on: 'push',
      jobs: {
        checks: {
          steps: [
            {name: 'noop'},
            {run: 'echo hi', uses: 'actions/checkout@v5'},
          ],
        },
      },
    });
    expect(errors.some((error) => error.includes('runs-on'))).toBe(true);
    expect(
      errors.some((error) => error.includes('exactly one of "run" or "uses"')),
    ).toBe(true);
  });

  test('requires a version tag on external actions', () => {
    const errors = validateWorkflowDocument('.github/workflows/x.yml', {
      on: 'push',
      jobs: {
        checks: {
          'runs-on': 'ubuntu-latest',
          steps: [{uses: 'actions/checkout'}],
        },
      },
    });
    expect(errors.some((error) => error.includes('version tag'))).toBe(true);
  });

  test('requires a non-empty version after @ in workflow fixtures', () => {
    const invalid = parseYamlText(
      [
        'name: Checks',
        'on: push',
        'jobs:',
        '  checks:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@',
        '',
      ].join('\n'),
    );
    if (!invalid.ok) {
      throw new Error('invalid fixture should parse as YAML');
    }
    const invalidErrors = validateWorkflowDocument(
      '.github/workflows/empty-ref.yml',
      invalid.value,
    );
    expect(invalidErrors.some((error) => error.includes('version tag'))).toBe(
      true,
    );

    const valid = parseYamlText(
      [
        'name: Checks',
        'on: push',
        'jobs:',
        '  checks:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@abcdef0123456789abcdef0123456789abcdef012',
        '',
      ].join('\n'),
    );
    if (!valid.ok) {
      throw new Error('valid fixture should parse as YAML');
    }
    expect(
      validateWorkflowDocument('.github/workflows/sha-ref.yml', valid.value),
    ).toEqual([]);
  });

  test('accepts YAML 1.1 style true trigger keys', () => {
    const errors = validateWorkflowDocument('.github/workflows/x.yml', {
      true: 'push',
      jobs: {
        checks: {'runs-on': 'ubuntu-latest', steps: [{run: 'echo hi'}]},
      },
    });
    expect(errors).toEqual([]);
  });
});

describe('bun version parity', () => {
  const baseInput = {
    pinnedVersion: '1.4.5',
    enginesBun: '>=1.3.14',
    typesBunVersion: '^1.4.5',
    runtimeVersion: '1.4.5',
  };

  test('accepts a pinned version that satisfies the engines floor', () => {
    const evaluation = evaluateBunVersionParity(baseInput);
    expect(evaluation.errors).toEqual([]);
    expect(evaluation.notes).toEqual([]);
  });

  test('reports a missing pin and a malformed pin', () => {
    expect(
      evaluateBunVersionParity({...baseInput, pinnedVersion: undefined}).errors,
    ).toEqual(['.bun-version is missing']);
    const malformed = evaluateBunVersionParity({
      ...baseInput,
      pinnedVersion: 'latest',
    });
    expect(malformed.errors[0]).toContain('single exact version');
  });

  test('reports a pin below the engines floor', () => {
    const evaluation = evaluateBunVersionParity({
      ...baseInput,
      pinnedVersion: '1.2.0',
    });
    expect(evaluation.errors[0]).toContain('below the engines.bun minimum');
  });

  test('rejects engines.bun upper bounds and compound ranges', () => {
    for (const enginesBun of [
      '<=1.4.5',
      '1.3.14',
      '~1.4.5',
      '>=1.3.14 <2.0.0',
      '>=1.3.14 || >=1.4.0',
    ]) {
      const evaluation = evaluateBunVersionParity({
        ...baseInput,
        enginesBun,
      });
      expect(evaluation.errors.length).toBeGreaterThan(0);
      expect(evaluation.errors[0]).toContain('lower bound');
    }
  });

  test('reports types that drift from the pinned runtime', () => {
    const evaluation = evaluateBunVersionParity({
      ...baseInput,
      typesBunVersion: '^1.2.0',
    });
    expect(evaluation.errors[0]).toContain('does not track pinned Bun');
  });

  test('notices a runtime that differs from the pin without failing', () => {
    const evaluation = evaluateBunVersionParity({
      ...baseInput,
      runtimeVersion: '1.5.0',
    });
    expect(evaluation.errors).toEqual([]);
    expect(evaluation.notes[0]).toContain('1.5.0');
  });

  test('orders versions', () => {
    expect(compareVersions('1.4.5', '1.4.5')).toBe(0);
    expect(compareVersions('1.4.4', '1.4.5')).toBe(-1);
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1);
    expect(() => compareVersions('nope', '1.0.0')).toThrow();
  });
});

describe('audit runner', () => {
  test('fails a hygiene check on a fixture that breaks the rule', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-audit-');
    await writeFile(
      join(directory, 'bad.md'),
      ['# Title', '', '#### Jump', ''].join('\n'),
      'utf8',
    );
    const outcomes = await runAudit({
      rootDir: directory,
      only: ['markdown'],
      log: () => undefined,
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('fail');
    expect(outcomes[0].findings.length).toBeGreaterThan(0);
  });

  test('passes hygiene checks on a clean fixture and never mutates it', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-audit-');
    await mkdir(join(directory, 'docs'), {recursive: true});
    await mkdir(join(directory, '.github', 'workflows'), {recursive: true});
    const markdownPath = join(directory, 'docs', 'guide.md');
    const markdown = ['# Guide', '', 'Text.', ''].join('\n');
    await writeFile(markdownPath, markdown, 'utf8');
    await writeFile(
      join(directory, 'package.json'),
      `${JSON.stringify({name: 'fixture', engines: {bun: '>=1.3.14'}}, null, 2)}\n`,
      'utf8',
    );
    await writeFile(join(directory, '.bun-version'), '1.4.5\n', 'utf8');
    await writeFile(
      join(directory, 'settings.json'),
      '{"enabled": true}\n',
      'utf8',
    );
    await writeFile(
      join(directory, '.github', 'workflows', 'checks.yml'),
      [
        'name: Checks',
        'on: push',
        'jobs:',
        '  checks:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo hi',
        '',
      ].join('\n'),
      'utf8',
    );

    const outcomes = await runAudit({
      rootDir: directory,
      only: [
        'markdown',
        'json',
        'yaml',
        'workflows',
        'conflict-markers',
        'secrets',
        'large-files',
        'bun-version',
      ],
      log: () => undefined,
    });
    expect(outcomes).toHaveLength(8);
    expect(describeFailures(outcomes)).toEqual([]);
    expect(await readFile(markdownPath, 'utf8')).toBe(markdown);
    expect(await readFile(join(directory, '.bun-version'), 'utf8')).toBe(
      '1.4.5\n',
    );
  });

  test('collects files from disk when the directory is not a git checkout', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-audit-');
    await writeFile(join(directory, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await mkdir(join(directory, 'node_modules', 'ignored'), {recursive: true});
    await writeFile(
      join(directory, 'node_modules', 'ignored', 'index.js'),
      'module.exports = 1;\n',
      'utf8',
    );
    const files = await collectScannableFiles(directory);
    expect(files).toEqual(['a.ts']);
  });

  test('fails structured checks on NUL bytes but keeps binary filters lenient', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-audit-');
    await mkdir(join(directory, '.github', 'workflows'), {recursive: true});
    await writeFile(
      join(directory, 'settings.json'),
      '{"enabled": true}\u0000',
      'utf8',
    );
    await writeFile(
      join(directory, 'config.yaml'),
      'name: fixture\u0000\n',
      'utf8',
    );
    await writeFile(
      join(directory, '.github', 'workflows', 'checks.yml'),
      'name: Checks\non: push\u0000\n',
      'utf8',
    );

    const structured = await runAudit({
      rootDir: directory,
      only: ['workflows', 'json', 'yaml'],
      log: () => undefined,
    });
    expect(structured).toHaveLength(3);
    expect(structured.map((outcome) => outcome.status)).toEqual([
      'fail',
      'fail',
      'fail',
    ]);
    for (const outcome of structured) {
      expect(outcome.findings[0].message).toContain('NUL');
    }

    const binarySafe = await runAudit({
      rootDir: directory,
      only: ['conflict-markers', 'secrets'],
      log: () => undefined,
    });
    expect(describeFailures(binarySafe)).toEqual([]);
  });

  test('honors skip selections and only runs requested checks', async () => {
    const directory = await createTemporaryDirectory('agent-exporter-audit-');
    await writeFile(
      join(directory, 'broken.md'),
      ['# Title', '', '#### Jump', ''].join('\n'),
      'utf8',
    );

    const skipped = await runAudit({
      rootDir: directory,
      only: ['markdown', 'json'],
      skip: ['markdown'],
      log: () => undefined,
    });
    expect(skipped).toHaveLength(1);
    expect(skipped[0].name).toBe('json');
    expect(skipped[0].status).toBe('pass');

    const allSkipped = await runAudit({
      rootDir: directory,
      only: ['markdown'],
      skip: ['markdown'],
      log: () => undefined,
    });
    expect(allSkipped).toEqual([]);
  });
});

describe('cli arguments', () => {
  test('parses flags and lists', () => {
    const options = parseAuditArguments([
      '--full',
      '--only=lint,typecheck',
      '--skip',
      'test',
    ]);
    expect(options.full).toBe(true);
    expect(options.only).toEqual(['lint', 'typecheck']);
    expect(options.skip).toEqual(['test']);
  });

  test('rejects unknown options', () => {
    expect(() => parseAuditArguments(['--nope'])).toThrow();
  });

  test('reports unknown check names', () => {
    expect(validateCheckNames(['lint', 'nope'])).toEqual(['nope']);
    expect(validateCheckNames(['lint', 'test'])).toEqual([]);
  });
});
