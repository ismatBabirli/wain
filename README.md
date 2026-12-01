# Wain

A desktop home for your coding agents. Wain wraps coding-agent CLIs (Claude
Code, Codex, pi, fx, Grok) in a native chat UI. Run many sessions at once. Each gets
its own worktree, diff view, PR panel, issue panel and embedded browser.

## Download

- **Mac, Windows and Linux:** [wainhq.com/download](https://www.wainhq.com/download). Windows and Linux are in beta.
- **iPhone and iPad:** [Wain on the App Store](https://apps.apple.com/us/app/wain-ai-bots-coding-agents/id6839484995).

Wain is open source under the Apache License 2.0; see [LICENSE](LICENSE) and
[NOTICE](NOTICE).

## Layout

| Path                | What                                                   |
| ------------------- | ------------------------------------------------------ |
| `apps/desktop`      | The Tauri app. React 19 + Vite frontend, Rust backend. |
| `apps/web`          | Marketing site. Next.js, deployed to Vercel.           |
| `apps/docs`         | Docs at wainhq.com/docs. Blume, deployed to Vercel.    |
| `apps/ios`          | iPhone and iPad client of a Wain server. SwiftUI.      |
| `apps/island`       | Wain Island, the Mac companion panel. SwiftUI.         |
| `apps/cli`          | The `wain` CLI agents use to fan work out.             |
| `crates/wain-proto` | Wire types shared by the CLI and the app.              |

## Getting started

You need Node with pnpm, a Rust toolchain, and cmake. The desktop app ships for
macOS 11 or later (Apple silicon and Intel), Linux on x64 and arm64, and
Windows 11 on x64; the Linux and Windows builds are beta.

```bash
pnpm install
pnpm app    # desktop app
pnpm web    # marketing site on :3000
pnpm test   # frontend tests
```

Everything else runs from the package's own directory:

```bash
cd apps/desktop && pnpm tauri build
cd apps/desktop/src-tauri && cargo test
```

`cargo test` regenerates `apps/desktop/src/types/events.ts`. Always follow a
filtered run with a bare `cargo test`.

## The `wain` CLI

A standalone binary. It talks to the running app over `~/.wain/wain.sock`, so
an agent in one session can create, list and message others.

```bash
curl -fsSL https://www.wainhq.com/install.sh | sh
```

On Linux the same line makes the machine a Wain server: [wainhq.com/docs/server](https://www.wainhq.com/docs/server).

## Releasing

**App:** tag `vX.Y.Z` (stable) or `vX.Y.Z-beta.N` (beta). The tag must match
`apps/desktop/src-tauri/tauri.conf.json`, and a stable release needs a
matching section in `apps/desktop/CHANGELOG.md`.

**CLI:** tag `cli-vX.Y.Z` (stable) or `cli-vX.Y.Z-beta.N` (beta), matching the
version in `apps/cli/Cargo.toml` exactly. Cut one beside every app release, beta
included, so a server can run the core that release expects.

App releases ship the Windows NSIS installer when the repo variable
`RELEASE_WINDOWS` is `true`, plus an MSI on stable; Mac and Linux are released
independently of it.

## Credits

Full licence texts are in [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

**Themes.** Four palettes are MIT ports, colours theirs and token names ours:
[Catppuccin](https://github.com/catppuccin/catppuccin),
[Cobalt2](https://github.com/wesbos/cobalt2-vscode) (Wes Bos, Roberto Achar),
[One Dark Pro](https://github.com/Binaryify/OneDark-Pro) (Binaryify) and
[gruvbox](https://github.com/morhetz/gruvbox) (Pavel Pertsev).

**Marks.** The [pi](https://pi.dev) mark is MIT, © Earendil Inc. &
Contributors. Claude's and OpenAI's are their owners' trademarks and only name
the agent a session runs on.

**Transcription.** Dictation runs locally on
[transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (MIT).
Models are `handy-computer`'s GGUF conversions from Hugging Face, CC-BY-4.0
with their base models' terms. The dictation sounds are
[Handy](https://github.com/cjpais/Handy)'s marimba pair, by CJ Pais, MIT.
Handy's name and brand assets are not used here.
