# AGENTS.md

Instructions for any coding agent (or human) working in this repository.
This file is the operational reference and architectural constraint guide.

## What this repo is

An Obsidian plugin that renders ` ```tikz ` code blocks by shelling out to a
**locally installed TeX distribution** (TeX Live / MacTeX / MiKTeX) instead of
a browser WASM engine. Compiling happens on desktop only; on mobile the plugin
is a read-only viewer of diagrams a desktop shared through the vault (opt-in). It is a heavy rewrite forked from
[`artisticat1/obsidian-tikzjax`](https://github.com/artisticat1/obsidian-tikzjax):
the settings-tab scaffolding, dark-mode SVG remap, and the `tikz` fence tag
are reused; the entire rendering backend is new.

## Commands

- `npm install`
- `npm run dev` — esbuild watch build, outputs `main.js` (point a symlink or
  `.obsidian/plugins/<id>/` at the repo for live testing in a real vault)
- `npm run build` — typecheck + production bundle
- `npm run lint` — keep the existing eslint config passing
- `npm run lint:review` — what Obsidian's community plugin scanner checks
  (`eslint.review.config.mjs`); must report nothing before a release
- `npm test` — run vitest unit tests
- `npm run clean` — remove generated bundle files
- `npm run version` — synchronize version across package.json, manifest.json, and versions.json

## Hard constraints — do not violate these

1. **Compiling is desktop only; mobile only displays.** Node and Electron do
   not exist on mobile, and loading either makes the plugin fail there.
   - Node is loaded in exactly one place: `loadNodeApi()` in `src/desktop.ts`,
     with `require()` guarded by `Platform.isDesktop` as its first statement.
     `isDesktop` is false on phones, tablets and under mobile emulation, which
     keeps `isDesktopApp` true but blocks Node (checked in Obsidian 1.15).
   - Every other module reaches Node through `nodeApi()` (`src/nodeApi.ts`)
     and imports `node:*` only as types. Never use `import()` for a Node
     module: esbuild keeps it native and it fails in Obsidian's renderer.
   - `main.ts` loads `desktop.ts` lazily (`await import`) behind
     `Platform.isDesktop`, so `cache.ts` and `compiler/*` are never evaluated
     on mobile; only `desktop.ts` may import them. Electron is `require`d
     lazily in `desktop.ts` only.
   - Enforced by `obsidianmd/no-nodejs-modules` (set as for
     `isDesktopOnly: false`) and `no-restricted-imports` in `eslint.config.mjs`,
     and by `test/mobileLoad.test.ts`, which runs the bundle with Node blocked
     and checks where Node is loaded. Mobile never compiles: it shows shared
     diagrams or "not rendered yet".
2. **Zero vault pollution by default.** Never write `.svg`/`.pdf`/`.png`/log
   files into any folder visible in the Obsidian file explorer. Compile
   scratch files go in the OS temp dir (`os.tmpdir()`, or
   `~/.cache/obsidian-tikz` when running inside Linux Flatpak); cache files go
   under the plugin's own hidden folder, `<vault>/.obsidian/plugins/<id>/cache/`.
   The single exception is the **opt-in** "Share diagrams with mobile"
   setting (off by default, clearly labelled): it writes only `<sha256>.svg`
   files, through the Vault API, into the user's chosen shared folder, and
   prunes or deletes only files matching that name pattern. It has to be a
   visible folder: Obsidian Sync never copies dot-folders, nor anything in a
   plugin folder except `manifest.json`/`main.js`/`styles.css`/`data.json`
   (checked in Obsidian 1.15's `allowSyncFile`).
3. **`-shell-escape` is off by default, always.** Vault content is untrusted
   input. Enabling shell-escape (or any `\write18`) lets a note execute
   arbitrary shell commands on open. It may exist as an explicit, clearly
   labelled opt-in setting — never a default, never implicit.
4. **Never build shell command strings.** Use `child_process.execFile`/
   `spawn` with an argv array. No `exec()` with interpolated/concatenated
   strings, ever — the tex source is arbitrary vault content.
5. **Never hang.** Every spawned process has a configurable timeout; on
   timeout, kill the process (tree) and show the user a timeout error. No
   silent infinite spinners — that's the exact upstream bug this rewrite
   exists to fix.
6. **Always show the real compiler log on failure**, not a generic message.
7. **SVG output is untrusted.** `optimizeSVG` must keep failing closed
   (`SvgRejectedError`) and `render.ts` must insert via `DOMParser`/`importNode`,
   never `innerHTML`. Widen the element allowlist rather than relaxing it.
8. **Don't claim a TeX read sandbox.** TeX can read any file the user can.
   `openin_any` is a no-op since TeX Live 2026 and broke luaotfload before
   that (#4), so don't reintroduce it or advertise read restriction.
9. Plugin `id` in `manifest.json`: lowercase + hyphens only, must not contain
   `"obsidian"`, must not end in `"plugin"` (Obsidian manifest validation
   will reject it otherwise).

## Layout

```
src/main.ts              Plugin entry: onload/onunload, wires everything up
src/settings.ts          PluginSettingTab on the declarative settings API (1.13+)
src/settingsModel.ts     Settings schema, defaults, mergeSettings/validation
                         (pure, no obsidian import)
src/limiter.ts           Bounded-concurrency queue for compiles (pure)
src/render.ts            registerMarkdownCodeBlockProcessor handler,
                         loading state, error block, dark-mode + SVGO
src/settle.ts            `plugin.api` type and the pure wait behind
                         `api.whenSettled` (used by Folder to PDF)
src/theme.ts             Pure theme lookup per diagram (`data-tikz-theme`,
                         nearest theme class, then `body`)
src/zoom.ts              Pure zoom/pan maths for the diagram viewer
src/zoomModal.ts         Diagram viewer modal (zoom, pan, keyboard); adopts the
                         sanitised SVG via DOMParser/importNode
src/desktop.ts           The only door to Node/Electron: loads Node
                         (`loadNodeApi`), local cache, compiler, binary
                         discovery, reveal-in-folder. Loaded lazily on desktop
                         only (rule 1)
src/nodeApi.ts           The Node modules, provided once by desktop.ts; how
                         cache.ts and compiler/* reach Node (pure, types only)
src/shared/              Pure helpers for the mobile shared folder: shared key
                         (WebCrypto), note scanner, sync plan, folder validation
src/sharedStore.ts       Shared folder through the Vault API (read on mobile,
                         write/prune on desktop), change events
src/sharedSync.ts        Desktop: scan notes, copy/prune, "render all", cleanup
                         dialog
src/svg.ts               Pure SVG post-processing: dark-mode remap, allowlist
                         sanitising (SVGO tree plugin, fail-closed), id
                         namespacing, SVGO
src/cache.ts             content-hash disk cache (read/write/clear)
src/compiler/
  index.ts               compiler barrel re-exports
  engineSpecs.ts         engine ids/specs and compile result types (pure)
  engine.ts              spawn tex engine + dvisvgm, timeout/kill handling
  pathResolve.ts         binary discovery incl. macOS PATH fallback & Flatpak host spawn
  wrapSource.ts          \documentclass/\begin{document} auto-wrapping
test/                    unit and integration tests (vitest); test/setup/
                         provides the real Node modules to the desktop code
                         and a stub of the types-only `obsidian` package
eslint.review.config.mjs what the community scanner checks (`npm run lint:review`)
esbuild.shared.mjs       bundle options shared by esbuild.config.mjs and
                         test/mobileLoad.test.ts (+ .d.mts types)
manifest.json / esbuild.config.mjs / package.json / version-bump.mjs
.github/workflows/release.yml / .github/workflows/ci.yml
LICENSE
```

## Style

- Strict TypeScript; justify any new `any` with a comment.
- Keep `src/compiler/*`, `src/shared/*` and `src/cache.ts` free of any `import "obsidian"` —
  they should be unit-testable as plain Node modules, independent of the
  Plugin lifecycle. `cache.ts` and `compiler/*` get Node from `nodeApi()`
  (rule 1); tests provide it in `test/setup/nodeApi.ts`.
- Prefer async/await; avoid unhandled promise rejections around
  `child_process` calls (they will crash the render, not just the compile).

## Definition of done for any change

- `npm run build` passes with no type errors.
- `npm run lint`, `npm run lint:review` (no findings) and `npm test` pass.
- Verified in a real vault or integration test suite: at minimum
  a working diagram, a deliberately broken one (real error shown, no hang),
  and a dark-mode toggle check.
- With "Share diagrams with mobile" off (the default), no new files appear
  anywhere under the vault root except inside `.obsidian/plugins/<id>/`.
- Changes on the mobile path: `test/mobileLoad.test.ts` passes, and the
  plugin was checked under Obsidian's mobile emulation (`obsidian dev:mobile on`).
- Settings changes persist across an Obsidian restart.

## When in doubt

Consult `README.md` and this file first. If an architectural decision or constraint
needs to change based on real data, update `README.md` and `AGENTS.md` in the same PR.

## Cross-Platform E2E Testing

### Installation

No global `wdio` installation is required; WebdriverIO and `wdio-obsidian-service` live in `devDependencies`.

```bash
npm ci
```

- The first E2E run automatically downloads and caches Obsidian binaries into `.obsidian-cache/`.
- Optional: set `OBSIDIAN_CACHE_DIR=/path/to/shared-cache` to reuse a single Obsidian binary cache across repositories.
- On headless Linux, run E2E commands under `xvfb-run` (macOS and Windows run directly).
- Mobile layout emulation runs via `npm run test:e2e:mobile` (no Android SDK needed).
- Real Android E2E (`npm run test:e2e:android`) requires Android Studio with an AVD named `obsidian_test`.

### Testing SOP

1. **On every change** (in `test/e2e/` and `src/`):
```bash
npm run build
npm run check:mobile
npm run lint
npm run lint:review
npm test
npm run test:e2e:fast    # Desktop latest Obsidian against test-vault/
npm run test:e2e:mobile  # Emulated mobile UI (390x844, latest Obsidian)
```
2. **Before PR or release**:
   - Run `npm run test:e2e` (tests `earliest/earliest` + `latest/latest` Obsidian versions) or push to run `.github/workflows/e2e.yml` (Linux/Windows/macOS desktop, mobile emulation, and Android API 36).
- Before tagging a release, smoke-test iOS manually via BRAT (CI does not emulate iOS).
