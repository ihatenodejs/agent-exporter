/**
 * Shared rules for paths that must never ship in a release package.
 *
 * Release staging, tarball validation, and the installed-package smoke check
 * all read these rules, so a new private artifact type is filtered and
 * rejected in the same place.
 */

/** Repository-only path segments that must never ship in the npm package. */
export const FORBIDDEN_PACKAGE_SEGMENTS: readonly string[] = [
  '__fixtures__',
  '__tests__',
  'dist',
  'plans',
  'release-tooling',
];

const TEST_FILE_PATTERN = /\.test\.[^/]+$/;
const LOCAL_DATABASE_PATTERN = /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm))?$/i;

export function normalizePackagePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** True when a package path is a test, fixture, repo-only path, or local DB. */
export function isForbiddenPackagePath(value: string): boolean {
  const normalized = normalizePackagePath(value);
  const segments = normalized.split('/');
  if (
    segments.some((segment) => FORBIDDEN_PACKAGE_SEGMENTS.includes(segment))
  ) {
    return true;
  }
  return (
    TEST_FILE_PATTERN.test(normalized) ||
    LOCAL_DATABASE_PATTERN.test(normalized)
  );
}

/** Forbidden paths normalized to posix form, reported instead of thrown. */
export function findForbiddenPackagePaths(
  paths: readonly string[],
): readonly string[] {
  const findings: string[] = [];
  for (const path of paths) {
    if (isForbiddenPackagePath(path)) {
      findings.push(normalizePackagePath(path));
    }
  }
  return findings;
}
