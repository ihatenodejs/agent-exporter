import {readFileSync, realpathSync, statSync} from 'fs';
import {homedir} from 'os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path';

export interface ProjectResolverOptions {
  readonly homeDir?: string;
  readonly resolveSymlinks?: boolean;
}

export interface ProjectResolver {
  resolve(rawPath: string | undefined | null): string | undefined;
}

const stripTrailingSlashes = (value: string): string => {
  if (/^[A-Za-z]:[\\/]$/.test(value)) {
    return value;
  }
  let end = value.length;
  while (end > 1 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
};

const normalizeAbsolutePath = (value: string): string =>
  stripTrailingSlashes(resolve(value));

const tryRealpath = (targetPath: string): string | undefined => {
  try {
    return stripTrailingSlashes(realpathSync(targetPath));
  } catch {
    return undefined;
  }
};

const getStats = (
  targetPath: string,
): ReturnType<typeof statSync> | undefined => {
  try {
    return statSync(targetPath);
  } catch {
    return undefined;
  }
};

const isStrictAncestor = (ancestor: string, descendant: string): boolean => {
  if (ancestor === descendant) {
    return false;
  }
  const rel = relative(ancestor, descendant);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
};

const readGitDir = (gitFilePath: string): string | undefined => {
  let contents: string;
  try {
    contents = readFileSync(gitFilePath, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*gitdir:\s*(.+?)\s*$/.exec(line);
    if (match) {
      const rawGitDir = match[1].trim();
      if (rawGitDir) {
        return rawGitDir;
      }
    }
  }
  return undefined;
};

const resolveGitRepoRoot = (directory: string): string | undefined => {
  const gitEntryPath = join(directory, '.git');
  const stats = getStats(gitEntryPath);
  if (!stats) {
    return undefined;
  }
  if (stats.isDirectory()) {
    return directory;
  }
  if (!stats.isFile()) {
    return undefined;
  }

  const rawGitDir = readGitDir(gitEntryPath);
  if (!rawGitDir) {
    return directory;
  }
  const gitDir = normalizeAbsolutePath(resolve(directory, rawGitDir));

  let commonDirRaw: string;
  try {
    commonDirRaw = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
  } catch {
    return directory;
  }
  if (!commonDirRaw) {
    return directory;
  }

  const commonGitDir = normalizeAbsolutePath(resolve(gitDir, commonDirRaw));
  if (basename(commonGitDir) !== '.git') {
    return directory;
  }

  const mainRoot = normalizeAbsolutePath(dirname(commonGitDir));
  return tryRealpath(mainRoot) ?? mainRoot;
};

export const createProjectResolver = (
  options: ProjectResolverOptions = {},
): ProjectResolver => {
  const resolveSymlinks = options.resolveSymlinks ?? true;
  const normalizedHomeDir = normalizeAbsolutePath(options.homeDir ?? homedir());
  const homeDir = resolveSymlinks
    ? (tryRealpath(normalizedHomeDir) ?? normalizedHomeDir)
    : normalizedHomeDir;
  const cache = new Map<string, string>();

  const resolveProjectPath = (normalizedPath: string): string => {
    const stats = getStats(normalizedPath);
    if (!stats) {
      return normalizedPath;
    }

    const canonicalPath = resolveSymlinks
      ? (tryRealpath(normalizedPath) ?? normalizedPath)
      : normalizedPath;
    const startDir = stats.isFile() ? dirname(canonicalPath) : canonicalPath;
    const stopAtHome = isStrictAncestor(homeDir, startDir);

    let currentDir = startDir;
    while (!stopAtHome || currentDir !== homeDir) {
      const repoRoot = resolveGitRepoRoot(currentDir);
      if (repoRoot) {
        return repoRoot;
      }
      const parentDir = dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }

    return canonicalPath;
  };

  return {
    resolve(rawPath: string | undefined | null): string | undefined {
      if (rawPath === undefined || rawPath === null) {
        return undefined;
      }
      const trimmed = rawPath.trim();
      if (!trimmed) {
        return undefined;
      }
      const cached = cache.get(trimmed);
      if (cached !== undefined) {
        return cached;
      }
      const normalizedPath = normalizeAbsolutePath(trimmed);
      const result = resolveProjectPath(normalizedPath);
      cache.set(trimmed, result);
      return result;
    },
  };
};

const splitPathSegments = (value: string): string[] =>
  value.split(/[\\/]/).filter((segment) => segment.length > 0);

const buildProjectLabel = (
  projectPath: string,
  segments: readonly string[],
  depth: number,
): string => {
  if (segments.length === 0 || depth > segments.length) {
    return projectPath;
  }
  return segments.slice(segments.length - depth).join('/');
};

export const formatProjectLabels = (
  projectPaths: readonly string[],
): Map<string, string> => {
  const uniquePaths = [
    ...new Set(projectPaths.filter((projectPath) => projectPath.length > 0)),
  ];
  const segmentsByPath = new Map<string, string[]>();
  const depthByPath = new Map<string, number>();
  const labels = new Map<string, string>();

  for (const projectPath of uniquePaths) {
    const segments = splitPathSegments(projectPath);
    segmentsByPath.set(projectPath, segments);
    depthByPath.set(projectPath, 1);
    labels.set(projectPath, basename(projectPath) || projectPath);
  }

  let changed = true;
  while (changed) {
    changed = false;
    const pathsByLabel = new Map<string, string[]>();
    for (const projectPath of uniquePaths) {
      const label = labels.get(projectPath) ?? projectPath;
      const group = pathsByLabel.get(label);
      if (group) {
        group.push(projectPath);
      } else {
        pathsByLabel.set(label, [projectPath]);
      }
    }

    for (const group of pathsByLabel.values()) {
      if (group.length < 2) {
        continue;
      }
      for (const projectPath of group) {
        const segments = segmentsByPath.get(projectPath) ?? [];
        const currentDepth = depthByPath.get(projectPath) ?? 1;
        const nextDepth = currentDepth + 1;
        const currentLabel = labels.get(projectPath);
        const nextLabel = buildProjectLabel(projectPath, segments, nextDepth);
        if (nextLabel !== currentLabel) {
          depthByPath.set(projectPath, nextDepth);
          labels.set(projectPath, nextLabel);
          changed = true;
        }
      }
    }
  }

  return labels;
};

const normalizeComparablePath = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  const absolute = isAbsolute(trimmed) ? resolve(trimmed) : trimmed;
  const forwardSlashes = absolute.replaceAll('\\', '/');
  return stripTrailingSlashes(forwardSlashes);
};

export const matchesProjectFilter = (
  projectPath: string | undefined | null,
  filter: string,
): boolean => {
  const trimmedFilter = filter.trim();
  if (!trimmedFilter) {
    return true;
  }
  if (!projectPath) {
    return false;
  }
  if (trimmedFilter.includes('/') || trimmedFilter.includes('\\')) {
    const normalizedFilter = normalizeComparablePath(trimmedFilter);
    const normalizedProject = normalizeComparablePath(projectPath);
    return (
      normalizedProject === normalizedFilter ||
      normalizedProject.endsWith(`/${normalizedFilter}`)
    );
  }
  return (
    projectPath === trimmedFilter || basename(projectPath) === trimmedFilter
  );
};
