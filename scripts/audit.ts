import {readdir, readFile} from 'node:fs/promises';
import {join, relative, resolve, sep} from 'node:path';

/**
 * Non-mutating repository audit.
 *
 * `bun run audit` runs formatting, lint, type checking, tests, and a set of
 * hygiene checks. Nothing here writes to the working tree: mutating commands
 * stay behind explicit `format` and `lint:fix` scripts. `bun run audit:full`
 * adds the native build and the packaging smoke test for PR-grade runs.
 */

export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface Finding {
  path: string;
  line: number | undefined;
  rule: string;
  message: string;
}

export interface CheckOutcome {
  name: string;
  status: CheckStatus;
  summary: string;
  findings: Finding[];
  durationMs: number;
}

const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.agents',
  '.claude',
  '.git',
  'dist',
  'node_modules',
]);

const LARGE_FILE_LIMIT_BYTES = 512 * 1024;
const MAX_REPORTED_FINDINGS = 20;
const SECRET_ALLOW_MARKER = 'audit:allow-secret';

/**
 * Inline escape hatch for the secret scan. Any line containing this marker is
 * skipped, so synthetic fixtures and pattern definitions can opt out without
 * weakening the scan for real code.
 */
export const SECRET_ALLOW_MARKER_TEXT = SECRET_ALLOW_MARKER;

interface SecretPattern {
  rule: string;
  pattern: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    rule: 'secret/private-key',
    pattern: /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/,
  },
  {rule: 'secret/aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/},
  {
    rule: 'secret/github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/,
  },
  {rule: 'secret/slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{12,}/},
  {
    rule: 'secret/jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    rule: 'secret/credential-assignment',
    pattern:
      /\b(?:api[_-]?key|apikey|access[_-]?token|secret|token|password|passwd|client[_-]?secret)\b['"]?\s*[:=]\s*['"][A-Za-z0-9_\-./+=]{16,}['"]/i,
  },
];

const FENCE_OPENING_PATTERN = /^\s*(`{3,}|~{3,})/;
const HEADING_PATTERN = /^(#{1,6})(?: (.*))?$/;
const HEADING_SPACE_PATTERN = /^#{1,6}[^#\s]/;

function toPosixPath(value: string): string {
  return value.split(sep).join('/');
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

async function listFilesOnDisk(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, {withFileTypes: true});
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          await walk(absolute);
        }
        continue;
      }
      if (entry.isFile()) {
        files.push(toPosixPath(relative(rootDir, absolute)));
      }
    }
  };
  await walk(rootDir);
  return files.sort();
}

function listTrackedFiles(rootDir: string): string[] | undefined {
  const result = Bun.spawnSync(['git', '-C', rootDir, 'ls-files', '-z'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    return undefined;
  }
  const output = result.stdout.toString();
  const files = output
    .split('\0')
    .filter((entry) => entry.length > 0)
    .sort();
  if (files.length === 0) {
    return undefined;
  }
  return files;
}

/**
 * Files the hygiene checks inspect: tracked files in a git checkout (so
 * unsaved scratch directories are ignored), otherwise everything on disk
 * except generated and vendored directories.
 */
export async function collectScannableFiles(
  rootDir: string,
): Promise<string[]> {
  const tracked = listTrackedFiles(rootDir);
  if (tracked !== undefined) {
    return tracked;
  }
  return listFilesOnDisk(rootDir);
}

type TextFileRead =
  {kind: 'missing'} | {kind: 'binary'} | {kind: 'text'; contents: string};

async function readFileContents(
  rootDir: string,
  relativePath: string,
): Promise<TextFileRead> {
  let contents: Buffer;
  try {
    contents = await readFile(join(rootDir, relativePath));
  } catch {
    return {kind: 'missing'};
  }
  if (contents.includes(0)) {
    return {kind: 'binary'};
  }
  return {kind: 'text', contents: contents.toString('utf8')};
}

async function readTextFile(
  rootDir: string,
  relativePath: string,
): Promise<string | undefined> {
  const result = await readFileContents(rootDir, relativePath);
  return result.kind === 'text' ? result.contents : undefined;
}

export function findConflictMarkers(
  relativePath: string,
  contents: string,
): Finding[] {
  const findings: Finding[] = [];
  const lines = contents.split('\n');
  for (const [index, line] of lines.entries()) {
    const match = /^(<{7}|>{7}|\|{7})(?: |$)/.exec(line);
    if (match === null) {
      continue;
    }
    findings.push({
      path: relativePath,
      line: index + 1,
      rule: 'hygiene/conflict-marker',
      message: `unresolved merge conflict marker "${match[1]}"`,
    });
  }
  return findings;
}

export function findSecretFindings(
  relativePath: string,
  contents: string,
): Finding[] {
  const findings: Finding[] = [];
  const lines = contents.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.includes(SECRET_ALLOW_MARKER)) {
      continue;
    }
    for (const candidate of SECRET_PATTERNS) {
      if (!candidate.pattern.test(line)) {
        continue;
      }
      findings.push({
        path: relativePath,
        line: index + 1,
        rule: candidate.rule,
        message: `${candidate.rule} pattern matched; value withheld from output`,
      });
    }
  }
  return findings;
}

export function isMarkdownTarget(relativePath: string): boolean {
  if (!relativePath.endsWith('.md')) {
    return false;
  }
  if (!relativePath.includes('/')) {
    return true;
  }
  return (
    relativePath.startsWith('docs/') || relativePath.startsWith('.github/')
  );
}

interface FenceOpening {
  char: string;
  length: number;
}

function readFenceOpening(line: string): FenceOpening | undefined {
  const match = FENCE_OPENING_PATTERN.exec(line);
  if (match === null) {
    return undefined;
  }
  const marker = match[1];
  return {char: marker[0], length: marker.length};
}

function isFenceClosing(line: string, opening: FenceOpening): boolean {
  const trimmedStart = line.replace(/^[ \t]*/, '');
  let runLength = 0;
  while (
    runLength < trimmedStart.length &&
    trimmedStart[runLength] === opening.char
  ) {
    runLength += 1;
  }
  if (runLength < opening.length) {
    return false;
  }
  return /^[ \t]*$/.test(trimmedStart.slice(runLength));
}

export function findMarkdownIssues(
  relativePath: string,
  contents: string,
): Finding[] {
  const findings: Finding[] = [];
  const lines = contents.split('\n');
  let openFence: FenceOpening | undefined;
  let previousHeadingLevel = 0;
  let blankRun = 0;

  for (const [index, line] of lines.entries()) {
    if (openFence !== undefined) {
      if (isFenceClosing(line, openFence)) {
        openFence = undefined;
        blankRun = 0;
      }
      continue;
    }
    const opening = readFenceOpening(line);
    if (opening !== undefined) {
      openFence = opening;
      blankRun = 0;
      continue;
    }
    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun > 1) {
        findings.push({
          path: relativePath,
          line: index + 1,
          rule: 'markdown/multiple-blank-lines',
          message: 'consecutive blank lines are not allowed',
        });
      }
      continue;
    }
    blankRun = 0;

    if (/[ \t]+$/.test(line)) {
      findings.push({
        path: relativePath,
        line: index + 1,
        rule: 'markdown/trailing-whitespace',
        message: 'trailing whitespace',
      });
    }
    if (line.startsWith('\t')) {
      findings.push({
        path: relativePath,
        line: index + 1,
        rule: 'markdown/hard-tab',
        message: 'hard tab used for indentation',
      });
    }
    if (HEADING_SPACE_PATTERN.test(line)) {
      findings.push({
        path: relativePath,
        line: index + 1,
        rule: 'markdown/heading-space',
        message: 'heading must be followed by a space',
      });
    }

    const heading = HEADING_PATTERN.exec(line);
    if (heading === null) {
      continue;
    }
    const level = heading[1].length;
    if (previousHeadingLevel > 0 && level > previousHeadingLevel + 1) {
      findings.push({
        path: relativePath,
        line: index + 1,
        rule: 'markdown/heading-increment',
        message: `heading level jumps from ${previousHeadingLevel} to ${level}`,
      });
    }
    previousHeadingLevel = level;
  }

  if (!contents.endsWith('\n')) {
    findings.push({
      path: relativePath,
      line: lines.length,
      rule: 'markdown/final-newline',
      message: 'file must end with a single newline',
    });
  }

  return findings;
}

export type ParseOutcome =
  {ok: true; value: unknown} | {ok: false; error: string};

export function parseJsonText(contents: string): ParseOutcome {
  try {
    const value: unknown = JSON.parse(contents);
    return {ok: true, value};
  } catch (error: unknown) {
    return {ok: false, error: describeError(error)};
  }
}

export function parseYamlText(contents: string): ParseOutcome {
  try {
    return {ok: true, value: Bun.YAML.parse(contents)};
  } catch (error: unknown) {
    return {ok: false, error: describeError(error)};
  }
}

export function validateWorkflowDocument(
  relativePath: string,
  document: unknown,
): string[] {
  const errors: string[] = [];
  const workflow = asRecord(document);
  if (workflow === undefined) {
    errors.push(`${relativePath}: document root must be a mapping`);
    return errors;
  }
  if (!Object.hasOwn(workflow, 'on') && !Object.hasOwn(workflow, 'true')) {
    errors.push(`${relativePath}: missing workflow trigger ("on")`);
  }

  const jobs = asRecord(workflow.jobs);
  if (jobs === undefined || Object.keys(jobs).length === 0) {
    errors.push(
      `${relativePath}: missing "jobs" mapping with at least one job`,
    );
    return errors;
  }

  for (const [jobId, jobValue] of Object.entries(jobs)) {
    const job = asRecord(jobValue);
    if (job === undefined) {
      errors.push(`${relativePath}: job "${jobId}" must be a mapping`);
      continue;
    }
    if (typeof job.uses === 'string') {
      continue;
    }
    const runsOn = job['runs-on'];
    if (
      typeof runsOn !== 'string' &&
      !Array.isArray(runsOn) &&
      asRecord(runsOn) === undefined
    ) {
      errors.push(`${relativePath}: job "${jobId}" is missing "runs-on"`);
    }

    const steps = job.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      errors.push(
        `${relativePath}: job "${jobId}" is missing a non-empty "steps" list`,
      );
      continue;
    }
    for (const [index, stepValue] of steps.entries()) {
      const step = asRecord(stepValue);
      if (step === undefined) {
        errors.push(
          `${relativePath}: job "${jobId}" step ${index + 1} must be a mapping`,
        );
        continue;
      }
      const runStep = typeof step.run === 'string';
      const usesStep = typeof step.uses === 'string';
      if (runStep === usesStep) {
        errors.push(
          `${relativePath}: job "${jobId}" step ${index + 1} must set exactly one of "run" or "uses"`,
        );
        continue;
      }
      if (typeof step.uses === 'string') {
        const reference = step.uses;
        const external =
          !reference.startsWith('./') && !reference.startsWith('docker://');
        if (external) {
          const atIndex = reference.lastIndexOf('@');
          const ref = atIndex === -1 ? '' : reference.slice(atIndex + 1).trim();
          if (atIndex <= 0 || ref.length === 0) {
            errors.push(
              `${relativePath}: job "${jobId}" step ${index + 1} action reference is missing a version tag`,
            );
          }
        }
      }
    }
  }

  return errors;
}

export function findLargeFile(
  relativePath: string,
  bytes: number,
  limit: number = LARGE_FILE_LIMIT_BYTES,
): Finding | undefined {
  if (bytes <= limit) {
    return undefined;
  }
  return {
    path: relativePath,
    line: undefined,
    rule: 'hygiene/large-file',
    message: `${bytes} bytes exceeds the ${limit} byte limit`,
  };
}

export function parseVersionTriplet(
  value: string,
): [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersionTriplet(left);
  const b = parseVersionTriplet(right);
  if (a === undefined || b === undefined) {
    throw new Error(`Cannot compare versions "${left}" and "${right}"`);
  }
  const [aMajor, aMinor, aPatch] = a;
  const [bMajor, bMinor, bPatch] = b;
  if (aMajor !== bMajor) {
    return aMajor < bMajor ? -1 : 1;
  }
  if (aMinor !== bMinor) {
    return aMinor < bMinor ? -1 : 1;
  }
  if (aPatch !== bPatch) {
    return aPatch < bPatch ? -1 : 1;
  }
  return 0;
}

export interface BunVersionInput {
  pinnedVersion: string | undefined;
  enginesBun: string | undefined;
  typesBunVersion: string | undefined;
  runtimeVersion: string;
}

export interface BunVersionEvaluation {
  errors: string[];
  notes: string[];
}

export function evaluateBunVersionParity(
  input: BunVersionInput,
): BunVersionEvaluation {
  const errors: string[] = [];
  const notes: string[] = [];

  if (input.pinnedVersion === undefined) {
    errors.push('.bun-version is missing');
    return {errors, notes};
  }
  const pinned = input.pinnedVersion.trim();
  if (!/^\d+\.\d+\.\d+$/.test(pinned)) {
    errors.push(
      `.bun-version must contain a single exact version, found "${pinned}"`,
    );
    return {errors, notes};
  }

  if (input.enginesBun === undefined) {
    errors.push('package.json engines.bun is missing');
  } else {
    const lowerBound = /^>=\s*(\d+\.\d+\.\d+)$/.exec(input.enginesBun.trim());
    if (lowerBound === null) {
      errors.push(
        `package.json engines.bun must declare a lower bound (>=x.y.z), found "${input.enginesBun}"`,
      );
    } else {
      const floorVersion = lowerBound[1];
      if (compareVersions(pinned, floorVersion) < 0) {
        errors.push(
          `.bun-version "${pinned}" is below the engines.bun minimum "${floorVersion}"`,
        );
      }
    }
  }

  if (input.typesBunVersion !== undefined) {
    const typesFloor = /(\d+\.\d+\.\d+)/.exec(input.typesBunVersion);
    if (typesFloor !== null) {
      const pinnedTriplet = parseVersionTriplet(pinned);
      const typesTriplet = parseVersionTriplet(typesFloor[1]);
      if (pinnedTriplet !== undefined && typesTriplet !== undefined) {
        if (
          pinnedTriplet[0] !== typesTriplet[0] ||
          pinnedTriplet[1] !== typesTriplet[1]
        ) {
          errors.push(
            `@types/bun "${input.typesBunVersion}" does not track pinned Bun "${pinned}"`,
          );
        }
      }
    }
  }

  if (input.runtimeVersion.trim() !== pinned) {
    notes.push(
      `running Bun ${input.runtimeVersion} while the repository pins ${pinned}`,
    );
  }

  return {errors, notes};
}

function formatDuration(durationMs: number): string {
  return `${(durationMs / 1000).toFixed(1)}s`;
}

async function runCommand(
  command: readonly string[],
  cwd: string,
): Promise<number> {
  const process = Bun.spawn([...command], {
    cwd,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return await process.exited;
}

interface ToolCheck {
  name: string;
  description: string;
  command: readonly string[];
}

interface HygieneCheck {
  name: string;
  description: string;
  run: (rootDir: string, files: readonly string[]) => Promise<Finding[]>;
}

const FAST_TOOL_CHECKS: readonly ToolCheck[] = [
  {
    name: 'format',
    description: 'prettier --check .',
    command: ['bun', 'x', 'prettier', '--check', '.'],
  },
  {
    name: 'lint',
    description: 'eslint . --max-warnings=0',
    command: ['bun', 'x', 'eslint', '.', '--max-warnings=0'],
  },
  {
    name: 'typecheck',
    description: 'tsc --noEmit',
    command: ['bun', 'x', 'tsc', '--noEmit'],
  },
  {name: 'test', description: 'bun test', command: ['bun', 'test']},
];

const FULL_TOOL_CHECKS: readonly ToolCheck[] = [
  {
    name: 'build',
    description: 'bun run build (native binary)',
    command: ['bun', 'run', 'build'],
  },
  {
    name: 'package-smoke',
    description: 'bun run package:smoke',
    command: ['bun', 'run', 'package:smoke'],
  },
];

async function scanTextFiles(
  rootDir: string,
  files: readonly string[],
  scan: (relativePath: string, contents: string) => Finding[],
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of files) {
    const contents = await readTextFile(rootDir, file);
    if (contents === undefined) {
      continue;
    }
    findings.push(...scan(file, contents));
  }
  return findings;
}

async function scanStructuredTextFiles(
  rootDir: string,
  files: readonly string[],
  rule: string,
  label: string,
  scan: (relativePath: string, contents: string) => Finding[],
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of files) {
    const raw = await readFileContents(rootDir, file);
    if (raw.kind === 'missing') {
      continue;
    }
    if (raw.kind === 'binary') {
      findings.push({
        path: file,
        line: undefined,
        rule,
        message: `invalid ${label}: file contains NUL bytes`,
      });
      continue;
    }
    findings.push(...scan(file, raw.contents));
  }
  return findings;
}

const HYGIENE_CHECKS: readonly HygieneCheck[] = [
  {
    name: 'workflows',
    description: 'GitHub Actions workflow schema validation',
    run: async (rootDir, files) => {
      const targets = files.filter(
        (file) =>
          file.startsWith('.github/workflows/') &&
          (file.endsWith('.yml') || file.endsWith('.yaml')),
      );
      return await scanStructuredTextFiles(
        rootDir,
        targets,
        'workflow/yaml',
        'YAML',
        (file, contents) => {
          const parsed = parseYamlText(contents);
          if (!parsed.ok) {
            return [
              {
                path: file,
                line: undefined,
                rule: 'workflow/yaml',
                message: `invalid YAML: ${parsed.error}`,
              },
            ];
          }
          return validateWorkflowDocument(file, parsed.value).map(
            (message) => ({
              path: file,
              line: undefined,
              rule: 'workflow/schema',
              message,
            }),
          );
        },
      );
    },
  },
  {
    name: 'markdown',
    description: 'Markdown lint for docs/README/AGENTS',
    run: async (rootDir, files) => {
      const targets = files.filter((file) => isMarkdownTarget(file));
      return await scanTextFiles(rootDir, targets, findMarkdownIssues);
    },
  },
  {
    name: 'json',
    description: 'JSON parsing check',
    run: async (rootDir, files) => {
      const targets = files.filter((file) => file.endsWith('.json'));
      return await scanStructuredTextFiles(
        rootDir,
        targets,
        'syntax/json',
        'JSON',
        (file, contents) => {
          const parsed = parseJsonText(contents);
          if (parsed.ok) {
            return [];
          }
          return [
            {
              path: file,
              line: undefined,
              rule: 'syntax/json',
              message: `invalid JSON: ${parsed.error}`,
            },
          ];
        },
      );
    },
  },
  {
    name: 'yaml',
    description: 'YAML parsing check',
    run: async (rootDir, files) => {
      const targets = files.filter(
        (file) => file.endsWith('.yml') || file.endsWith('.yaml'),
      );
      return await scanStructuredTextFiles(
        rootDir,
        targets,
        'syntax/yaml',
        'YAML',
        (file, contents) => {
          const parsed = parseYamlText(contents);
          if (parsed.ok) {
            return [];
          }
          return [
            {
              path: file,
              line: undefined,
              rule: 'syntax/yaml',
              message: `invalid YAML: ${parsed.error}`,
            },
          ];
        },
      );
    },
  },
  {
    name: 'conflict-markers',
    description: 'merge conflict marker scan',
    run: async (rootDir, files) =>
      await scanTextFiles(rootDir, files, findConflictMarkers),
  },
  {
    name: 'large-files',
    description: 'oversized file scan',
    run: async (rootDir, files) => {
      const findings: Finding[] = [];
      for (const file of files) {
        let bytes: Buffer;
        try {
          bytes = await readFile(join(rootDir, file));
        } catch {
          continue;
        }
        const finding = findLargeFile(file, bytes.byteLength);
        if (finding !== undefined) {
          findings.push(finding);
        }
      }
      return findings;
    },
  },
  {
    name: 'secrets',
    description: 'private key and credential pattern scan',
    run: async (rootDir, files) =>
      await scanTextFiles(rootDir, files, findSecretFindings),
  },
  {
    name: 'bun-version',
    description: '.bun-version parity check',
    run: async (rootDir) => {
      const pinnedRaw = await readTextFile(rootDir, '.bun-version');
      const manifestRaw = await readTextFile(rootDir, 'package.json');
      let enginesBun: string | undefined;
      let typesBunVersion: string | undefined;
      if (manifestRaw !== undefined) {
        const parsed = parseJsonText(manifestRaw);
        if (parsed.ok) {
          const manifest = asRecord(parsed.value);
          const engines = asRecord(manifest?.engines);
          const devDependencies = asRecord(manifest?.devDependencies);
          const enginesValue = engines?.bun;
          const typesValue = devDependencies?.['@types/bun'];
          enginesBun =
            typeof enginesValue === 'string' ? enginesValue : undefined;
          typesBunVersion =
            typeof typesValue === 'string' ? typesValue : undefined;
        }
      }
      const evaluation = evaluateBunVersionParity({
        pinnedVersion: pinnedRaw ?? undefined,
        enginesBun,
        typesBunVersion,
        runtimeVersion: process.env.AUDIT_RUNTIME_VERSION ?? Bun.version,
      });
      const findings: Finding[] = evaluation.errors.map((message) => ({
        path: '.bun-version',
        line: 1,
        rule: 'parity/bun-version',
        message,
      }));
      for (const note of evaluation.notes) {
        console.log(`[audit] note: ${note}`);
      }
      return findings;
    },
  },
];

export const FAST_CHECK_NAMES: readonly string[] = [
  ...FAST_TOOL_CHECKS.map((check) => check.name),
  ...HYGIENE_CHECKS.map((check) => check.name),
];

export const FULL_CHECK_NAMES: readonly string[] = [
  ...FAST_CHECK_NAMES,
  ...FULL_TOOL_CHECKS.map((check) => check.name),
];

export interface AuditOptions {
  rootDir: string;
  full?: boolean;
  only?: readonly string[];
  skip?: readonly string[];
  log?: (line: string) => void;
}

function selectCheckNames(options: AuditOptions): Set<string> {
  const pool = options.full === true ? FULL_CHECK_NAMES : FAST_CHECK_NAMES;
  const selected = new Set(
    options.only !== undefined && options.only.length > 0 ? options.only : pool,
  );
  for (const name of options.skip ?? []) {
    selected.delete(name);
  }
  return selected;
}

function describeFindings(findings: readonly Finding[]): Finding[] {
  return findings.slice(0, MAX_REPORTED_FINDINGS);
}

export async function runAudit(options: AuditOptions): Promise<CheckOutcome[]> {
  const log = options.log ?? ((line: string) => console.log(line));
  const selected = selectCheckNames(options);
  const outcomes: CheckOutcome[] = [];

  const toolChecks = [
    ...FAST_TOOL_CHECKS,
    ...(selected.has('build') || selected.has('package-smoke')
      ? FULL_TOOL_CHECKS
      : []),
  ];
  for (const check of toolChecks) {
    if (!selected.has(check.name)) {
      continue;
    }
    log(`[audit] running ${check.name}: ${check.description}`);
    const startedAt = performance.now();
    const exitCode = await runCommand(check.command, options.rootDir);
    const durationMs = performance.now() - startedAt;
    outcomes.push({
      name: check.name,
      status: exitCode === 0 ? 'pass' : 'fail',
      summary: check.description,
      findings:
        exitCode === 0
          ? []
          : [
              {
                path: '',
                line: undefined,
                rule: 'command/failed',
                message: `command exited with code ${exitCode}`,
              },
            ],
      durationMs,
    });
  }

  const hygieneChecks = HYGIENE_CHECKS.filter((check) =>
    selected.has(check.name),
  );
  if (hygieneChecks.length > 0) {
    const files = await collectScannableFiles(options.rootDir);
    for (const check of hygieneChecks) {
      log(`[audit] running ${check.name}: ${check.description}`);
      const startedAt = performance.now();
      let findings: Finding[];
      try {
        findings = await check.run(options.rootDir, files);
      } catch (error: unknown) {
        findings = [
          {
            path: '',
            line: undefined,
            rule: 'check/error',
            message: describeError(error),
          },
        ];
      }
      outcomes.push({
        name: check.name,
        status: findings.length === 0 ? 'pass' : 'fail',
        summary: check.description,
        findings,
        durationMs: performance.now() - startedAt,
      });
    }
  }

  return outcomes;
}

export function formatOutcome(outcome: CheckOutcome): string[] {
  const lines: string[] = [];
  const status = outcome.status.toUpperCase();
  lines.push(
    `${status.padEnd(4)} ${outcome.name} (${formatDuration(outcome.durationMs)}) - ${outcome.summary}`,
  );
  if (outcome.status === 'fail') {
    for (const finding of describeFindings(outcome.findings)) {
      const location =
        finding.path === ''
          ? ''
          : finding.line === undefined
            ? `${finding.path}: `
            : `${finding.path}:${finding.line}: `;
      lines.push(`     ${location}${finding.message}`);
    }
    if (outcome.findings.length > MAX_REPORTED_FINDINGS) {
      lines.push(
        `     ... ${outcome.findings.length - MAX_REPORTED_FINDINGS} more finding(s)`,
      );
    }
  }
  return lines;
}

export function reportOutcomes(outcomes: readonly CheckOutcome[]): boolean {
  console.log('');
  console.log('audit summary');
  for (const outcome of outcomes) {
    for (const line of formatOutcome(outcome)) {
      console.log(line);
    }
  }
  const failed = outcomes.filter((outcome) => outcome.status === 'fail');
  console.log('');
  if (failed.length === 0) {
    console.log(`audit passed (${outcomes.length} checks)`);
    return true;
  }
  console.log(
    `audit failed (${failed.length} of ${outcomes.length} checks): ${failed
      .map((outcome) => outcome.name)
      .join(', ')}`,
  );
  return false;
}

export interface AuditCliOptions {
  full: boolean;
  only: string[];
  skip: string[];
  help: boolean;
  list: boolean;
}

function requireValue(argv: readonly string[], index: number): string {
  const value = argv.at(index);
  if (value === undefined) {
    throw new Error('expected a value after option');
  }
  return value;
}

export function parseAuditArguments(argv: readonly string[]): AuditCliOptions {
  const options: AuditCliOptions = {
    full: false,
    only: [],
    skip: [],
    help: false,
    list: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--full') {
      options.full = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--list') {
      options.list = true;
    } else if (arg.startsWith('--only=')) {
      options.only.push(...arg.slice('--only='.length).split(','));
    } else if (arg === '--only') {
      index += 1;
      options.only.push(...requireValue(argv, index).split(','));
    } else if (arg.startsWith('--skip=')) {
      options.skip.push(...arg.slice('--skip='.length).split(','));
    } else if (arg === '--skip') {
      index += 1;
      options.skip.push(...requireValue(argv, index).split(','));
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  options.only = options.only
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  options.skip = options.skip
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return options;
}

export function validateCheckNames(names: readonly string[]): string[] {
  const known = new Set(FULL_CHECK_NAMES);
  return names.filter((name) => !known.has(name));
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/audit.ts [options]

Runs the non-mutating repository audit: format check, lint, type check, tests,
and hygiene checks (workflows, Markdown, YAML/JSON parsing, conflict markers,
oversized files, credential patterns, .bun-version parity).

Options:
  --full         Also run the native build and the packaging smoke test
  --only <list>  Comma separated check names to run
  --skip <list>  Comma separated check names to skip
  --list         Print available check names
  --help, -h     Print this help

Exit codes:
  0  all selected checks passed
  1  at least one check failed
`);
}

async function main(): Promise<number> {
  let options: AuditCliOptions;
  try {
    options = parseAuditArguments(Bun.argv.slice(2));
  } catch (error: unknown) {
    console.error(`audit: ${describeError(error)}`);
    return 1;
  }

  if (options.help) {
    printUsage();
    return 0;
  }
  if (options.list) {
    for (const name of FULL_CHECK_NAMES) {
      console.log(name);
    }
    return 0;
  }

  const unknown = validateCheckNames([...options.only, ...options.skip]);
  if (unknown.length > 0) {
    console.error(`audit: unknown check name(s): ${unknown.join(', ')}`);
    console.error(`audit: known checks: ${FULL_CHECK_NAMES.join(', ')}`);
    return 1;
  }

  const outcomes = await runAudit({
    rootDir: resolve(import.meta.dir, '..'),
    full: options.full,
    only: options.only,
    skip: options.skip,
  });
  return reportOutcomes(outcomes) ? 0 : 1;
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
