import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, test} from 'bun:test';

import {
  RELEASE_MANIFEST_SCHEMA_VERSION,
  RELEASE_MANIFEST_TARGETS,
  parseReleaseManifest,
  sha256Hex,
  sriSha512Hex,
  validateReleaseManifest,
} from './release-manifest';

const temporaryDirectories: string[] = [];

const SOURCE_SHA = '0123456789abcdef0123456789abcdef01234567';

function hexDigest(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

function baseManifest(): Record<string, unknown> {
  return {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    repository: 'ihatenodejs/agent-exporter',
    channel: 'stable',
    version: '1.1.0',
    tag: 'v1.1.0',
    sourceSha: SOURCE_SHA,
    preparedPackageVersion: '1.1.0',
    packageJsonHash: hexDigest('a'),
    releaseNotesHash: hexDigest('b'),
    changelogHash: hexDigest('c'),
    runId: '1234567890',
    runAttempt: '1',
    targets: [...RELEASE_MANIFEST_TARGETS],
    files: [
      {
        relativePath: 'agent-exporter-1.1.0.tgz',
        byteLength: 4096,
        sha256: hexDigest('d'),
        sriSha512: 'sha512-Zm9vYmFyYmF6cXV1eA==',
        kind: 'npm-tarball',
      },
      {
        relativePath: 'native/darwin-arm64.tar.gz',
        byteLength: 2048,
        sha256: hexDigest('e'),
        kind: 'native-archive',
      },
      {
        relativePath: 'SHA256SUMS',
        byteLength: 128,
        sha256: hexDigest('f'),
        kind: 'checksums',
      },
      {
        relativePath: 'RELEASE_NOTES.md',
        byteLength: 256,
        sha256: hexDigest('1'),
        kind: 'release-notes',
      },
    ],
    toolchain: {bun: '1.4.5', node: '24.18.1', npm: '11.20.0'},
  };
}

function mutated(
  mutate: (manifest: Record<string, unknown>) => void,
): Record<string, unknown> {
  const manifest = baseManifest();
  mutate(manifest);
  return manifest;
}

function filesOf(manifest: Record<string, unknown>): Record<string, unknown>[] {
  return manifest.files as Record<string, unknown>[];
}

function firstFile(manifest: Record<string, unknown>): Record<string, unknown> {
  const files = filesOf(manifest);
  expect(files.length).toBeGreaterThan(0);
  return files[0];
}

async function createArtifactDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-exporter-manifest-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(async () => {
  for (const directory of temporaryDirectories) {
    await rm(directory, {recursive: true, force: true});
  }
});

describe('validateReleaseManifest', () => {
  test('accepts a complete schema version 1 manifest', async () => {
    const result = await validateReleaseManifest(baseManifest());
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.manifest?.schemaVersion).toBe(1);
    expect(result.manifest?.channel).toBe('stable');
    expect(result.manifest?.files).toHaveLength(4);
    expect(result.manifest?.targets).toEqual([...RELEASE_MANIFEST_TARGETS]);
  });

  test('accepts a dev prerelease manifest', async () => {
    const result = await validateReleaseManifest(
      mutated((manifest) => {
        manifest.channel = 'dev';
        manifest.version = '1.1.0-dev.1';
        manifest.tag = 'v1.1.0-dev.1';
        manifest.preparedPackageVersion = '1.1.0-dev.1';
      }),
    );
    expect(result.ok).toBe(true);
  });

  test('accepts expectations that match', async () => {
    const result = await validateReleaseManifest(baseManifest(), {
      expectedChannel: 'stable',
      expectedRepository: 'ihatenodejs/agent-exporter',
      expectedSourceSha: SOURCE_SHA,
      expectedVersion: '1.1.0',
      expectedTargets: [...RELEASE_MANIFEST_TARGETS],
      expectedFiles: [
        'agent-exporter-1.1.0.tgz',
        'native/darwin-arm64.tar.gz',
        'SHA256SUMS',
        'RELEASE_NOTES.md',
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('rejects a version the caller did not expect', async () => {
    const result = await validateReleaseManifest(baseManifest(), {
      expectedVersion: '1.0.5',
      expectedChannel: 'dev',
      expectedRepository: 'someone/else',
      expectedSourceSha: 'f'.repeat(40),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('version is "1.1.0"');
    expect(result.errors.join('\n')).toContain('channel is "stable"');
    expect(result.errors.join('\n')).toContain('repository is');
    expect(result.errors.join('\n')).toContain('sourceSha is');
  });

  const cases: readonly [string, Record<string, unknown>, string][] = [
    [
      'an unknown schema version',
      mutated((manifest) => {
        manifest.schemaVersion = 2;
      }),
      'schemaVersion must be 1',
    ],
    [
      'an unknown channel',
      mutated((manifest) => {
        manifest.channel = 'beta';
      }),
      'channel must be "stable" or "dev"',
    ],
    [
      'a version and tag mismatch',
      mutated((manifest) => {
        manifest.tag = 'v1.1.1';
      }),
      'tag must be "v1.1.0"',
    ],
    [
      'a prepared package version mismatch',
      mutated((manifest) => {
        manifest.preparedPackageVersion = '1.0.5';
      }),
      'must match version',
    ],
    [
      'a short source SHA',
      mutated((manifest) => {
        manifest.sourceSha = 'abc123';
      }),
      'sourceSha must be a 40 character lowercase hex commit SHA',
    ],
    [
      'an uppercase source SHA',
      mutated((manifest) => {
        manifest.sourceSha = SOURCE_SHA.toUpperCase();
      }),
      'sourceSha must be',
    ],
    [
      'a truncated sha256 digest',
      mutated((manifest) => {
        manifest.packageJsonHash = 'a'.repeat(63);
      }),
      'packageJsonHash must be a lowercase sha256 hex digest',
    ],
    [
      'a malformed SRI digest',
      mutated((manifest) => {
        firstFile(manifest).sriSha512 = 'sha256-Zm9v';
      }),
      'sriSha512 must be',
    ],
    [
      'an absolute artifact path',
      mutated((manifest) => {
        firstFile(manifest).relativePath = '/Users/runner/out/agent.tgz';
      }),
      'must be relative',
    ],
    [
      'a traversal artifact path',
      mutated((manifest) => {
        firstFile(manifest).relativePath = '../outside/agent.tgz';
      }),
      'must not traverse outside the artifact directory',
    ],
    [
      'a Windows separator artifact path',
      mutated((manifest) => {
        firstFile(manifest).relativePath = 'native\\darwin-arm64.tar.gz';
      }),
      'must use posix separators',
    ],
    [
      'a duplicate artifact path',
      mutated((manifest) => {
        filesOf(manifest).push({
          relativePath: 'SHA256SUMS',
          byteLength: 1,
          sha256: hexDigest('2'),
          kind: 'checksums',
        });
      }),
      'files repeats relativePath "SHA256SUMS"',
    ],
    [
      'an unknown file kind',
      mutated((manifest) => {
        firstFile(manifest).kind = 'docker-image';
      }),
      'kind must be one of',
    ],
    [
      'a fractional byte length',
      mutated((manifest) => {
        firstFile(manifest).byteLength = 1.5;
      }),
      'byteLength must be an integer',
    ],
    [
      'a negative byte length',
      mutated((manifest) => {
        firstFile(manifest).byteLength = -1;
      }),
      'byteLength must not be negative',
    ],
    [
      'an empty artifact list',
      mutated((manifest) => {
        manifest.files = [];
      }),
      'files must list at least one artifact',
    ],
    [
      'an empty target list',
      mutated((manifest) => {
        manifest.targets = [];
      }),
      'targets must list at least one target',
    ],
    [
      'a duplicate target',
      mutated((manifest) => {
        manifest.targets = ['linux-x64', 'linux-x64'];
      }),
      'targets repeats "linux-x64"',
    ],
    [
      'an unknown top level field',
      mutated((manifest) => {
        manifest.signedBy = 'someone';
      }),
      'signedBy is not part of schema version 1',
    ],
    [
      'a missing required field',
      mutated((manifest) => {
        delete manifest.changelogHash;
      }),
      'changelogHash must be a string',
    ],
    [
      'an unknown toolchain field',
      mutated((manifest) => {
        manifest.toolchain = {
          bun: '1.4.5',
          node: '24.18.1',
          npm: '11.20.0',
          deno: '2',
        };
      }),
      'toolchain.deno is not part of schema version 1',
    ],
    [
      'a numeric run id expressed as a number',
      mutated((manifest) => {
        manifest.runId = 1234567890;
      }),
      'runId must be a string',
    ],
  ];

  for (const [label, manifest, expectedMessage] of cases) {
    test(`rejects ${label}`, async () => {
      const result = await validateReleaseManifest(manifest);
      expect(result.ok).toBe(false);
      expect(result.errors.join('\n')).toContain(expectedMessage);
    });
  }

  test('rejects an absolute machine path in any field', async () => {
    const result = await validateReleaseManifest(
      mutated((manifest) => {
        manifest.toolchain = {
          bun: '1.4.5',
          node: '/usr/local/bin/node',
          npm: '11.20.0',
        };
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain(
      'contains an absolute machine path',
    );
  });

  test('rejects a non object manifest', async () => {
    const array = await validateReleaseManifest([]);
    const text = await validateReleaseManifest('manifest');
    const nullish = await validateReleaseManifest(null);
    expect(array.ok).toBe(false);
    expect(text.ok).toBe(false);
    expect(nullish.errors).toEqual(['manifest must be an object, found null']);
  });

  test('reports missing and unexpected files against expectations', async () => {
    const result = await validateReleaseManifest(baseManifest(), {
      expectedFiles: ['agent-exporter-1.1.0.tgz', 'extra.txt'],
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain(
      'manifest is missing files: extra.txt',
    );
    expect(result.errors.join('\n')).toContain(
      'manifest lists unexpected files: RELEASE_NOTES.md',
    );
  });
});

describe('validateReleaseManifest file verification', () => {
  test('accepts a manifest that matches the artifact directory', async () => {
    const directory = await createArtifactDirectory();
    const payloads = new Map([
      ['agent-exporter-1.1.0.tgz', 'tarball-bytes'],
      ['SHA256SUMS', 'checksums'],
    ]);
    for (const [relativePath, contents] of payloads) {
      await writeFile(join(directory, relativePath), contents, 'utf8');
    }
    const manifest = baseManifest();
    manifest.files = [...payloads].map(([relativePath, contents]) => {
      const bytes = Buffer.from(contents, 'utf8');
      return {
        relativePath,
        byteLength: bytes.byteLength,
        sha256: sha256Hex(bytes),
        sriSha512: sriSha512Hex(bytes),
        kind: 'checksums',
      };
    });

    const result = await validateReleaseManifest(manifest, {directory});
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('rejects tampered file contents', async () => {
    const directory = await createArtifactDirectory();
    const original = Buffer.from('tarball-bytes', 'utf8');
    await writeFile(join(directory, 'agent.tgz'), 'tampered-bytes', 'utf8');
    const manifest = mutated((manifest) => {
      manifest.files = [
        {
          relativePath: 'agent.tgz',
          byteLength: original.byteLength,
          sha256: sha256Hex(original),
          kind: 'npm-tarball',
        },
      ];
    });

    const result = await validateReleaseManifest(manifest, {directory});
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('has sha256');
  });

  test('rejects a byte length that does not match the file', async () => {
    const directory = await createArtifactDirectory();
    const contents = Buffer.from('short', 'utf8');
    await writeFile(join(directory, 'notes.md'), contents, 'utf8');
    const manifest = mutated((manifest) => {
      manifest.files = [
        {
          relativePath: 'notes.md',
          byteLength: contents.byteLength + 10,
          sha256: sha256Hex(contents),
          kind: 'release-notes',
        },
      ];
    });

    const result = await validateReleaseManifest(manifest, {directory});
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('bytes, manifest says');
  });

  test('rejects a file that is missing from the directory', async () => {
    const directory = await createArtifactDirectory();
    const result = await validateReleaseManifest(baseManifest(), {directory});
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain(
      'agent-exporter-1.1.0.tgz is missing from artifact directory',
    );
  });
});

describe('parseReleaseManifest', () => {
  test('keeps byte lengths and optional SRI digests', () => {
    const parsed = parseReleaseManifest(baseManifest());
    expect(parsed.ok).toBe(true);
    const files = parsed.manifest?.files ?? [];
    expect(files.map((file) => file.relativePath)).toEqual([
      'agent-exporter-1.1.0.tgz',
      'native/darwin-arm64.tar.gz',
      'SHA256SUMS',
      'RELEASE_NOTES.md',
    ]);
    expect(files[0].sriSha512).toBe('sha512-Zm9vYmFyYmF6cXV1eA==');
    expect(files[1].sriSha512).toBeUndefined();
    expect(files[0].byteLength).toBe(4096);
  });

  test('does not return a manifest when the shape is invalid', () => {
    const parsed = parseReleaseManifest({schemaVersion: 1});
    expect(parsed.ok).toBe(false);
    expect(parsed.manifest).toBeUndefined();
    expect(parsed.errors.length).toBeGreaterThan(0);
  });
});
