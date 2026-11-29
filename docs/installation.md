# Installation

## 1. Prerequisites (Install Bun)

The npm package requires the [Bun](https://bun.sh) runtime (>=1.3.14) on every supported operating system (macOS, Linux, and Windows), and `bun` must be on your `PATH`. **Node.js alone is insufficient**, as the CLI utilizes Bun runtime APIs and Bun's built-in SQLite engine. This also applies when you install through npm.

The standalone release binaries are the exception: they bundle the runtime, so they need no Bun installation.

### macOS/Linux

```bash
curl -fsSL https://bun.sh/install | bash
```

### Windows

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
```

## 2. Install Package

You can install `agent-exporter` from npm, from source, or via standalone release binaries on supported platforms.

### Option 1: Install from npm (Bun Runtime Source Execution)

The npm package distributes portable TypeScript sources executed directly under Bun via the `#!/usr/bin/env bun` entrypoint across macOS, Linux, and Windows:

```bash
bun install -g agent-exporter
```

> **Note:** If installed through `npm install -g agent-exporter`, Bun must still be installed and present on your `PATH`. Node.js alone cannot execute the package. The npm tarball ships TypeScript sources and a `#!/usr/bin/env bun` entrypoint, so `bun --version` must report `>=1.3.14` before the command works.

### Option 2: Install from Source (Host-Targeted Build)

Source builds compile a native standalone binary targeting your current host operating system and architecture:

```bash
git clone https://github.com/ihatenodejs/agent-exporter.git
cd agent-exporter
bun install --frozen-lockfile
bun run build
```

This creates two ways to run `agent-exporter` from a source checkout:

- **Compiled standalone binary (`dist/agent-exporter`)**: Run `./dist/agent-exporter` (or `bun run start`), or place the binary on your `PATH` (for example, `cp dist/agent-exporter ~/.local/bin/agent-exporter` or `sudo install -m 755 dist/agent-exporter /usr/local/bin/agent-exporter`).
- **Linked Bun entrypoint (`bun link`)**: Running `bun link` registers the package's `src/cli.ts` entrypoint (configured in `package.json` `bin`) on your `PATH` and executes it via Bun rather than using `dist/agent-exporter`.

### Option 3: Standalone Release Binaries

Release archives attach a self-contained executable for each supported target, built from the same commit and version as the npm package. These archives need no Bun installation.

| Target      | Archive                              | Executable           |
| ----------- | ------------------------------------ | -------------------- |
| macOS arm64 | `agent-exporter-darwin-arm64.tar.gz` | `agent-exporter`     |
| macOS x64   | `agent-exporter-darwin-x64.tar.gz`   | `agent-exporter`     |
| Linux x64   | `agent-exporter-linux-x64.tar.gz`    | `agent-exporter`     |
| Linux arm64 | `agent-exporter-linux-arm64.tar.gz`  | `agent-exporter`     |
| Windows x64 | `agent-exporter-windows-x64.zip`     | `agent-exporter.exe` |

Each Unix archive contains the executable at its top level. The Windows archive contains `agent-exporter.exe`.

Linux x64 also publishes `agent-exporter`, the historical asset name, whose bytes are identical to the executable inside `agent-exporter-linux-x64.tar.gz`. Download URLs documented for older releases keep working, and each release manifest records the alias explicitly.

Install on macOS or Linux:

```bash
VERSION=1.0.4
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
curl -fsSLO "https://github.com/ihatenodejs/agent-exporter/releases/download/v$VERSION/agent-exporter-$OS-$ARCH.tar.gz"
tar -xzf "agent-exporter-$OS-$ARCH.tar.gz"
mkdir -p ~/.local/bin
mv agent-exporter ~/.local/bin/agent-exporter
```

Ensure `~/.local/bin` is included in your `PATH` (or move the executable to `/usr/local/bin/agent-exporter` instead). On Windows, download `agent-exporter-windows-x64.zip`, extract `agent-exporter.exe`, and place it on your `PATH`.

### Verifying a Download

Every release publishes `SHA256SUMS.txt` next to the archives. Verify the file before running it:

```bash
sha256sum -c SHA256SUMS.txt # Linux
shasum -a 256 -c SHA256SUMS.txt # macOS
```

```powershell
Get-FileHash .\agent-exporter-windows-x64.zip -Algorithm SHA256
```

Compare the printed digest with the matching line in `SHA256SUMS.txt`. The checksum file covers the npm tarball, every native archive, the Linux x64 alias, and the release notes; `release-manifest.json` in the same release records each file with its byte length, SHA-256, and the source commit it was built from.

## 3. Run

You should now have the `agent-exporter` command available:

```bash
agent-exporter --version
```

## Platform and Verification Status

Both distribution paths are exercised by the repository's packaging checks. `bun run package:smoke` packs the checkout and installs the result into a throwaway consumer on the current host. `bun run scripts/package-smoke.ts --tarball <path> --expected-version <version>` installs exactly the supplied tarball, never repacks it, and checks the installed `package.json` version, `--version`, `--help`, and an empty `json --db :memory:` export with an isolated `HOME` and temporary state.

The advertised native matrix is `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, and `windows-x64`. For each target the release tooling compiles with the pinned Bun, archives the executable, extracts it into a clean directory, and runs the same three checks on the extracted binary. A row is only advertised once its archive executes on the matching runner, so a platform that is not in the table above has no native download and must use npm (with Bun) or a source build.

Archive build, extraction, and execution checks have been exercised on macOS arm64 while developing this tooling. Live evidence for every row of the matrix is not yet recorded in this repository, so treat a row as verified only once the release workflow reports its smoke checks for that runner.
