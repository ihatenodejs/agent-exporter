import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {join, resolve} from 'path';

import {afterEach, describe, expect, it} from 'bun:test';

import {
  createProjectResolver,
  formatProjectLabels,
  matchesProjectFilter,
  resolveProjectFilterInput,
} from '../project-utils';

const temporaryDirectories: string[] = [];

const createTemporaryRoot = (): string => {
  const directory = mkdtempSync(
    join(tmpdir(), 'agent-exporter-project-utils-'),
  );
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('createProjectResolver', () => {
  it('returns undefined for empty, null, and undefined input', () => {
    const resolver = createProjectResolver();

    expect(resolver.resolve('')).toBeUndefined();
    expect(resolver.resolve('   ')).toBeUndefined();
    expect(resolver.resolve(null)).toBeUndefined();
    expect(resolver.resolve(undefined)).toBeUndefined();
  });

  it('resolves the repository root from nested subdirectories', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const repo = join(root, 'repo');
    const nested = join(repo, 'src', 'deep', 'nested');
    mkdirSync(join(repo, '.git'), {recursive: true});
    mkdirSync(nested, {recursive: true});

    const resolver = createProjectResolver({homeDir: join(root, 'home')});

    expect(resolver.resolve(nested)).toBe(join(realRoot, 'repo'));
    expect(resolver.resolve(`  ${nested}  `)).toBe(join(realRoot, 'repo'));
  });

  it('resolves linked git worktrees to the main repository root', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const mainRepo = join(root, 'main');
    const worktreeGitDir = join(mainRepo, '.git', 'worktrees', 'feature');
    mkdirSync(worktreeGitDir, {recursive: true});
    writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');

    const worktree = join(root, 'worktree');
    const nested = join(worktree, 'src', 'nested');
    mkdirSync(nested, {recursive: true});
    writeFileSync(
      join(worktree, '.git'),
      `gitdir: ${worktreeGitDir}\n`,
      'utf8',
    );

    const resolver = createProjectResolver({homeDir: join(root, 'home')});

    expect(resolver.resolve(nested)).toBe(join(realRoot, 'main'));
  });

  it('shares one project identity across a bare repository and its linked worktree', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const bareRepo = join(root, 'project.git');
    const worktreeGitDir = join(bareRepo, 'worktrees', 'feature');
    const worktree = join(root, 'checkout');
    const nested = join(worktree, 'src', 'nested');
    mkdirSync(worktreeGitDir, {recursive: true});
    mkdirSync(join(bareRepo, 'objects'), {recursive: true});
    mkdirSync(nested, {recursive: true});
    writeFileSync(join(bareRepo, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');
    writeFileSync(
      join(worktree, '.git'),
      `gitdir: ${worktreeGitDir}\n`,
      'utf8',
    );

    const resolver = createProjectResolver({homeDir: join(root, 'home')});
    const expected = join(realRoot, 'project.git');

    expect(resolver.resolve(nested)).toBe(expected);
    expect(resolver.resolve(worktree)).toBe(expected);
    expect(resolver.resolve(bareRepo)).toBe(expected);
  });

  it('returns the directory when a .git file has no commondir', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const checkout = join(root, 'checkout');
    const gitDir = join(root, 'elsewhere', 'gitdir');
    mkdirSync(checkout, {recursive: true});
    mkdirSync(gitDir, {recursive: true});
    writeFileSync(join(checkout, '.git'), `gitdir: ${gitDir}\n`, 'utf8');

    const resolver = createProjectResolver({homeDir: join(root, 'home')});

    expect(resolver.resolve(checkout)).toBe(join(realRoot, 'checkout'));
  });

  it('stops walking before homeDir so a home-level .git does not swallow sibling directories', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const home = join(root, 'home');
    const child = join(home, 'unrelated', 'nested');
    mkdirSync(join(home, '.git'), {recursive: true});
    mkdirSync(child, {recursive: true});

    const resolver = createProjectResolver({homeDir: home});

    expect(resolver.resolve(child)).toBe(
      join(realRoot, 'home', 'unrelated', 'nested'),
    );
  });

  it('falls back to the normalized path when the target does not exist', () => {
    const root = createTemporaryRoot();
    const missing = join(root, 'missing', 'deep');

    const resolver = createProjectResolver();

    expect(resolver.resolve(`${missing}/`)).toBe(missing);
  });

  it('resolves a deleted session subdirectory to its surviving repository root', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const repo = join(root, 'repo');
    const deletedNested = join(repo, 'subdir', 'gone');
    mkdirSync(join(repo, '.git'), {recursive: true});

    const resolver = createProjectResolver({homeDir: join(root, 'home')});

    expect(resolver.resolve(deletedNested)).toBe(join(realRoot, 'repo'));
  });

  it('caches resolved values for repeated inputs', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const repo = join(root, 'cached-repo');
    const nested = join(repo, 'src');
    mkdirSync(join(repo, '.git'), {recursive: true});
    mkdirSync(nested, {recursive: true});

    const resolver = createProjectResolver({homeDir: join(root, 'home')});
    expect(resolver.resolve(nested)).toBe(join(realRoot, 'cached-repo'));

    rmSync(join(repo, '.git'), {force: true, recursive: true});
    expect(resolver.resolve(nested)).toBe(join(realRoot, 'cached-repo'));

    const freshResolver = createProjectResolver({
      homeDir: join(root, 'home'),
    });
    expect(freshResolver.resolve(nested)).toBe(
      join(realRoot, 'cached-repo', 'src'),
    );
  });

  it('resolves symlinks by default and preserves them when disabled', () => {
    const root = createTemporaryRoot();
    const realRoot = realpathSync(root);
    const realRepo = join(root, 'real-repo');
    mkdirSync(join(realRepo, '.git'), {recursive: true});
    const link = join(root, 'link-repo');
    symlinkSync(realRepo, link, 'dir');

    const defaultResolver = createProjectResolver({
      homeDir: join(root, 'home'),
    });
    expect(defaultResolver.resolve(link)).toBe(join(realRoot, 'real-repo'));

    const noSymlinkResolver = createProjectResolver({
      homeDir: join(root, 'home'),
      resolveSymlinks: false,
    });
    expect(noSymlinkResolver.resolve(link)).toBe(link);
  });
});

describe('formatProjectLabels', () => {
  it('uses basenames when unique and ignores duplicate or empty paths', () => {
    const labels = formatProjectLabels([
      '/work/alpha/app',
      '/work/beta/other',
      '',
      '/work/alpha/app',
    ]);

    expect(labels).toEqual(
      new Map([
        ['/work/alpha/app', 'app'],
        ['/work/beta/other', 'other'],
      ]),
    );
  });

  it('disambiguates colliding basenames with parent directory segments', () => {
    const labels = formatProjectLabels(['/work/alpha/app', '/work/beta/app']);

    expect(labels.get('/work/alpha/app')).toBe('alpha/app');
    expect(labels.get('/work/beta/app')).toBe('beta/app');
  });

  it('keeps prepending parent segments until three-level collisions are unique', () => {
    const labels = formatProjectLabels([
      '/x/a/service',
      '/y/a/service',
      '/z/a/service',
    ]);

    expect(labels.get('/x/a/service')).toBe('x/a/service');
    expect(labels.get('/y/a/service')).toBe('y/a/service');
    expect(labels.get('/z/a/service')).toBe('z/a/service');
  });

  it('falls back to the full path when no parent segments remain', () => {
    const labels = formatProjectLabels(['/a/b', '/x/a/b']);

    expect(labels.get('/a/b')).toBe('/a/b');
    expect(labels.get('/x/a/b')).toBe('x/a/b');
  });
});

describe('matchesProjectFilter', () => {
  it('matches everything when the filter is blank', () => {
    expect(matchesProjectFilter('/work/alpha/app', '')).toBe(true);
    expect(matchesProjectFilter(undefined, '   ')).toBe(true);
  });

  it('rejects missing project paths for non-empty filters', () => {
    expect(matchesProjectFilter(undefined, 'app')).toBe(false);
    expect(matchesProjectFilter(null, '/work/alpha/app')).toBe(false);
    expect(matchesProjectFilter('', 'app')).toBe(false);
  });

  it('matches exact paths and strips trailing slashes', () => {
    expect(matchesProjectFilter('/work/alpha/app', '/work/alpha/app')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/alpha/app', '/work/alpha/app/')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/alpha/app/', '/work/alpha/app')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/alpha/app', '/work/beta/app')).toBe(
      false,
    );
  });

  it('matches path-segment suffixes and backslash separators', () => {
    expect(matchesProjectFilter('/work/alpha/app', 'alpha/app')).toBe(true);
    expect(matchesProjectFilter('/work/alpha/app', 'work/alpha/app')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/alpha/app', 'beta/app')).toBe(false);
    expect(matchesProjectFilter('/work/alpha/app', 'alpha\\app')).toBe(true);
  });

  it('matches plain basenames exactly without LIKE wildcard behavior', () => {
    expect(matchesProjectFilter('/work/my_project', 'my_project')).toBe(true);
    expect(matchesProjectFilter('/work/100%', '100%')).toBe(true);
    expect(matchesProjectFilter('/work/my_project', 'my_%')).toBe(false);
    expect(matchesProjectFilter('/work/my_project', 'myXproject')).toBe(false);
    expect(matchesProjectFilter('/work/repoXone', 'repo_one')).toBe(false);
  });

  it('applies platform-aware backslash semantics for path filters', () => {
    if (process.platform === 'win32') {
      expect(
        matchesProjectFilter('C:\\work\\team\\app', 'C:/work/team/app'),
      ).toBe(true);
      expect(matchesProjectFilter('C:\\work\\team\\app', 'team\\app')).toBe(
        true,
      );
      return;
    }

    expect(matchesProjectFilter('/work/team\\app', '/work/team/app')).toBe(
      false,
    );
    expect(matchesProjectFilter('/work/team/app', '/work/team/app')).toBe(true);
    expect(matchesProjectFilter('/work/team\\app', '/work/team\\app')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/team/app', '/work/team\\app')).toBe(
      true,
    );
    expect(matchesProjectFilter('/work/team\\app', 'app')).toBe(false);
    expect(matchesProjectFilter('/work/alpha/app', 'alpha\\app')).toBe(true);
    expect(matchesProjectFilter('/work/alpha\\app', 'alpha\\app')).toBe(true);
  });
});

describe('resolveProjectFilterInput', () => {
  it('resolves explicit relative filter syntax against cwd', () => {
    const root = process.platform === 'win32' ? 'C:\\' : '/';
    const cwd = resolve(root, 'work', 'app');
    const parent = resolve(cwd, '..');

    expect(resolveProjectFilterInput('.', cwd)).toBe(cwd);
    expect(resolveProjectFilterInput('..', cwd)).toBe(parent);
    expect(resolveProjectFilterInput('./packages/api', cwd)).toBe(
      join(cwd, 'packages', 'api'),
    );
    expect(resolveProjectFilterInput('../shared', cwd)).toBe(
      join(parent, 'shared'),
    );
  });

  it('keeps plain names and suffix filters unchanged and rejects blank input', () => {
    const root = process.platform === 'win32' ? 'C:\\' : '/';
    const cwd = resolve(root, 'work', 'app');
    const absoluteApp = join(resolve(cwd, '..'), 'alpha', 'app');

    expect(resolveProjectFilterInput('app', cwd)).toBe('app');
    expect(resolveProjectFilterInput('alpha/app', cwd)).toBe('alpha/app');
    expect(resolveProjectFilterInput(absoluteApp, cwd)).toBe(absoluteApp);
    expect(resolveProjectFilterInput('', cwd)).toBeUndefined();
    expect(resolveProjectFilterInput('   ', cwd)).toBeUndefined();
    expect(resolveProjectFilterInput(undefined, cwd)).toBeUndefined();
    expect(resolveProjectFilterInput(null, cwd)).toBeUndefined();
  });
});
