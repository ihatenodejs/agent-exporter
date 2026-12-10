# Agent Exporter

Export usage statistics from various harnesses.

## Install

### Option 1: Run the package

These commands run `agent-exporter` without installing.

```bash
bunx agent-exporter@latest # bun

npx agent-exporter@latest # npm
```

### Option 2: Install

```bash
bun install -g agent-exporter # bun

npm install -g agent-exporter # npm
```

The package ships TypeScript sources that the `#!/usr/bin/env bun` entrypoint
runs directly, so Bun `>=1.3.14` must be on your `PATH` even when you install
with `npm install -g`.

### Option 3: Standalone binary

Release archives bundle a self-contained executable, so this path needs no Bun
runtime:

| Target      | Archive                              |
| ----------- | ------------------------------------ |
| macOS arm64 | `agent-exporter-darwin-arm64.tar.gz` |
| macOS x64   | `agent-exporter-darwin-x64.tar.gz`   |
| Linux x64   | `agent-exporter-linux-x64.tar.gz`    |
| Linux arm64 | `agent-exporter-linux-arm64.tar.gz`  |
| Windows x64 | `agent-exporter-windows-x64.zip`     |

Every Unix archive contains a single executable named `agent-exporter`; the
Windows archive contains `agent-exporter.exe`. Linux x64 also publishes the
historical asset name `agent-exporter` with byte-identical contents. Each
release ships `SHA256SUMS.txt` covering the download; see the
[installation guide](./docs/installation.md) for extraction and verification
steps.

## Documentation

For detailed information on installation, usage, and development, please see the [full documentation](./docs/index.md).

If you are an AI agent, please see the [agent documentation](./AGENTS.md).

## Supported Harnesses

As I do not use all of these harnesses, I cannot maintain all of them at once. Priority Support harnesses are tools I use and actively maintain. Legacy Support may still work, though may go unmaintained at times.

### Priority Support

- Oh My Pi

### Supported

- OpenCode
- Codex (via `ccusage codex`)
- Claude Code (via `ccusage`)
- Mistral Vibe (`vibe` CLI and T3 Code ACP)

### Discontinued

- Antigravity CLI (view only; removed for ban risk)
- Qwen CLI (view only)

## License

```plaintext
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>
```
