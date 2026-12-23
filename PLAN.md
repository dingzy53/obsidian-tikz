# PLAN: shared-diagram pruning and test assumptions (tikz)

> Branch: `fix/shared-prune-and-test-assumptions` (from `main`) · Date: 2026-12-23 · Status: Implemented. All local checks and the full `test:e2e` pass (Linux).
>
> `npm run m1` passes too (33 of 33). Not run on macOS or Windows.
>
> Earlier plans were removed when finished and are preserved in git history.

## Summary

| # | Problem | Severity | Evidence |
|---|---|---|---|
| 1 | Shared diagrams are removed when their note cannot be read during a sync | Low: recoverable | Code reading |
| 2 | Two real-TeX tests depend on what is installed | Low: tests only | Both failed here; causes confirmed |
| 3 | `npm audit` reports 4 problems through SVGO | Low: no fix available | Audit output and code reading |
| 4 | A failed E2E run is not retried | Low: CI only | Run history |

No problem was found in compiling, rendering or sanitizing. In the real-TeX suite, 31 of 33 tests passed (TeX Live 2026, dvisvgm 3.6).

## Findings

### 1. An unread note counts as a note without diagrams (`src/sharedSync.ts`, `scanVault` and `doSync`)

**Exists:** yes, from reading. Only with **Share diagrams with mobile** on, which is off by default.

**Cause:** `scanVault` wraps `cachedRead` in `try { … } catch { continue; }`. The note's diagrams are then missing from `blocks`. `planSync` lists their files as stale, and `doSync` moves them to the trash. An unread note and a deleted diagram look the same.

**When:** a note is locked, has just been moved, or is still being written by a sync service. The first sync of a session runs shortly after startup, when this is most likely.

**Effect:** the deletion syncs to other devices, and phones show "not rendered yet". `pruneSharedErrors` also drops the saved errors for those diagrams. A later desktop sync copies the files back if they are still in the local cache; otherwise they must be compiled again. Files go to the trash, so nothing is lost for good.

### 2. Tests that depend on the machine (`test/engine.integration.test.ts:164`, `:420`)

These run only with `npm run m1`; `npm test` and CI skip them.

**"negative control: the dvips driver silently drops shapes"** expects no paths and got some. Cause: this machine's dvisvgm is linked to Ghostscript (`libgs`, 10.06.0), which converts the PostScript that the dvips driver writes. The test assumes a dvisvgm without Ghostscript support. Confirmed by running the same DVI file with a stub `libgs` that reports itself as unusable: exit code 0 and no paths.

`--no-specials=ps` cannot be used to check this: in dvisvgm 3.6 a list of names has no effect, even when it names every handler. Plain `--no-specials` works, but also drops the `dvisvgm:` specials of the right driver.

**"LuaLaTeX supports system fonts via fontspec"** uses `\fontspec{Helvetica}`. No font with that name is installed here (fontconfig substitutes Nimbus Sans). A minimal fontspec document without that font compiled. Helvetica ships with macOS, so the test passes there.

Neither points to a plugin bug.

### 3. SVGO's selector dependencies

**Exists:** yes. `npm audit --omit=dev` lists `svgo` 3.3.5, `css-select`, `css-what` and `domutils` (2 moderate, 2 high). Most are slow or crash on deeply nested input.

**Exposure, from reading:** low. The input is the user's own diagram output. `optimizeSVG` runs `tikzFlattenDeepGroups` and `tikzSanitize` before SVGO's preset. The allowlist drops `<style>`, so a note cannot supply CSS selectors. Anything that throws is rejected by `SvgRejectedError`. The remaining worst case is a slow render of the user's own note.

**Why there is no simple fix:**

- `npm audit fix --force` installs svgo 3.0.3, an old version.
- svgo 4.1.0, the latest, depends on `css-select ^6.0.0` and `css-what ^7.0.0`. The advisories cover css-select up to 6.0.0 and css-what up to 8.0.0.
- Forcing css-select 7 through `overrides` is untested with either svgo version and could break the mobile bundle.

### 4. A failed E2E run is not retried (`.github/workflows/check-new-obsidian.yml:23-39`)

**Exists:** yes, seen in run history. QMD's dispatched E2E run failed on 2026-12-03 and the next dispatch was on 2026-12-10, for a later version update. The workflow file is byte-identical in all seven plugin repos.

**Cause:** the daily job asks for the last successful run of `GITHUB_WORKFLOW_REF`, which is the check workflow itself. That run succeeds as soon as it dispatches E2E, whatever E2E then does. The next day it looks as if the new Obsidian version was already tested.

**Current state:** in the 2026-12-22 run only the macOS desktop job did not pass. GitHub cancelled it because no hosted macOS runner was available. That is not evidence of a macOS bug, but macOS is untested for that Obsidian update.

**Fix:** compare against E2E itself.

1. Fetch recent `e2e.yml` runs with `branch: 'main'`, and keep those created after `lastObsidianUpdateTime` (with the existing 15-minute margin).
2. Any run succeeded: log and stop.
3. Any run is queued or in progress: log and stop.
4. Three or more runs failed: log and stop, so a real incompatibility does not send a failure email every day forever.
5. Otherwise dispatch `e2e.yml` on `main`.

Keep `permissions: actions: write`; it already covers reading runs. Keep the timestamp validation.

**Not changed:** the `check` job in `e2e.yml` crashes with `KeyError: 'abandoned'` on such a run, inside the third-party `alls-green` action. The run is red either way, which is correct.

**Verify:** after merging, start the check by hand (it now has a `workflow_dispatch` trigger) and read its log. The workflow only runs from `main`, so it cannot be fully checked on this branch. Apply the same file to all seven repos so they stay identical.

## Fix design

### A. Never prune after an incomplete scan

- `scanVault` returns `{ blocks, unread }`, where `unread` counts notes that could not be read.
- In `doSync`, when `unread > 0`, still copy missing diagrams, but skip `deleteNames` and the error pruning.
- Add `unread` to `SyncReport`, and let `describeSyncReport` add "N note(s) could not be read, nothing removed". The next complete sync prunes as usual.
- `renderAllMissing` uses only `blocks`. It never deletes, so it needs no other change.

Keep the rule in the pure module, so it can be tested without Obsidian: `planSync(wanted, present, { complete })` returns an empty `stale` list when `complete` is false. The option is required, so a caller cannot forget it.

### B. Make the two tests independent of the machine

- **Negative control:** no skip is needed. Set `GS_OPTIONS` to an option that Ghostscript rejects, for this test only. Ghostscript then does not start, and dvisvgm drops the shapes without an error, as a build without Ghostscript does. The test first checks that the plugin's own driver line still draws the circle under the same setting, so it cannot pass because everything is broken.
- **System font:** load a font that comes with TeX Live by file name, for example `\fontspec{lmsans10-regular.otf}`, and rename the test to "LuaLaTeX loads OpenType fonts via fontspec, which plain LaTeX cannot". The second half, where plain LaTeX must fail with the LuaLaTeX hint, does not depend on the font.
- The unit tests already assert that the driver line comes before `\usepackage{tikz}` for all three block shapes (`test/wrapSource.test.ts`), so nothing is added there.

### C. SVGO

Change nothing now. Do not run `npm audit fix --force`. Check again when svgo releases a version that uses css-select above 6.0.0. Moving to svgo 4 is a separate task: its default preset differs (check `removeViewBox` first), and the display output must be compared on real diagrams.

## Order of work

1. `[x]` A, with tests.
2. `[x]` Confirm the Ghostscript cause, then B.
3. `[x]` CI workflow. Its decisions were tested against simulated runs; check its log after merging.

## Tests to add

- `test/sharedPlan.test.ts`: an incomplete scan gives no stale files but still lists missing ones; a complete scan behaves as now.
- `test/sharedSync.test.ts`, with a stub vault in which one note's `cachedRead` rejects: its shared file stays, a file no note uses also stays, and the next complete sync removes only the latter. The `obsidian` package has no runtime code, so `vitest.config.ts` aliases it to `test/setup/obsidian.ts`.

## Verification

- `npm run build`, `npm run check:mobile`, `npm run lint`, `npm run lint:review` (no findings), `npm test`
- `npm run m1` on this machine and, if possible, on a Mac
- `npm run test:e2e:fast` and `npm run test:e2e:mobile`
- With sharing off, no new file appears in the vault.

## Risks

- A note that can never be read would stop pruning for good. The sync report names the count, so the cause is visible.
