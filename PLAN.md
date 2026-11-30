# PLAN: keep `>` lines when scanning notes for mobile (tikz)

> Branch: `fix/bulk-render-quote-prefix` (from `main`, 1.3.0) · Date: 2026-11-30 · Status: Implemented and verified.

## Problem

"Render all for mobile" and the shared-folder sync lose every diagram that has a line starting with `>`, such as the option `>=stealth,`.

- `extractTikzSources` (`src/shared/scan.ts`) runs `QUOTE_PREFIX = /^[ \t]*(?:>[ \t]?)*/` on every line, even inside a fence that is not in a quote. So `  >=stealth, scale=1.3,` becomes `=stealth, scale=1.3,`.
- The scanner must return exactly the text Obsidian passes to the code block processor. Both are hashed into the shared key after `tidyTikzSource`. The renderer (`src/render.ts`) hashes Obsidian's real source; the scanner hashed the altered one.
- Effects:
  - `renderAllMissing` compiles the altered source and saves it under the wrong key.
  - `doSync` → `planSync` marks the renderer's correctly named file as stale, and `deleteNames` trashes it.
  - `onErrorsChanged.prune` drops mobile error cards for those keys.
  - Mobile looks up the correct key and shows "not rendered yet".
- Same cause: in a fence with no quote, a `> ```` line was taken as the closing fence.
- Desktop rendering is not affected.

## Evidence

Read-only check on a real vault with 604 shared files:

- 19 notes and 43 blocks are affected. Each has an indented `>=stealth…` line in a fence with no quote.
- The shared folder holds all 43 altered names and none of the 43 correct ones.
- The 13 fences inside callouts in that vault have no `>` content lines, so the callout case is covered by tests only.

## Fix

Strip only as many quote markers from a fence's lines as its opening fence line had:

- no quote around the fence: strip nothing;
- fence in a callout (`> `): strip one marker;
- nested callout (`> > `): strip two.

Unchanged:

- `SHARED_KEY_VERSION` and `CACHE_VERSION`. The key derivation is not the bug, and bumping either renames every shared file.
- `planSync`, `sharedSync.ts`, `render.ts`.

No migration code. After updating, **Update shared diagrams now** (also run at startup) trashes the altered files, and **Render all for mobile** compiles the correct ones.

## Known limitation

A line inside a quoted fence with fewer `>` markers than the fence (a lazy line) still continues the fence. CommonMark ends the quote, and so the fence, there. This is the 1.3.0 behaviour, and encoding it would be a guess about Obsidian's parser. Follow-up.

## Order of Work

1. `[x]` `src/shared/scan.ts`: count the opening fence's quote depth and strip at most that many markers inside the fence. Rewrite the header comment.
2. `[x]` `test/scan.test.ts`:
   - `>=stealth` lines in a fence with no quote, indented and at column 0;
   - a `> ```` line inside a fence with no quote;
   - `> >=stealth` and `>>=stealth` at depth 1, `> > >=stealth` at depth 2.
3. `[x]` e2e:
   - add `test-vault/Quoted.md` with three blocks: one with no quote, one in a callout, one in a nested callout;
   - update the "render all" counts;
   - add a test that opens the note in Reading view and Live Preview, runs `syncNow()`, and expects nothing removed.
   - add a mobile-emulation test that saves files under the scanner's names and expects all three diagrams to show; it needs no TeX, so it also runs in CI.
4. `[x]` Run `npm run build`, `lint`, `lint:review`, `test`, `check:mobile`, `test:e2e:fast`, `test:e2e:mobile`. Confirm the new tests fail on the old `scan.ts`. Rescan the real vault with the new scanner.

## Verification (2026-11-30)

- `npm run build`, `lint`, `lint:review` (no findings), `npm test` (253 passed), `check:mobile`: pass.
- `test:e2e:fast` (Obsidian 1.15.1, desktop, with TeX): 6 passing, 1 skipped (the mobile-only test).
- `test:e2e:mobile`: 4 passing, 3 skipped (the desktop-only tests).
- On the 1.3.0 scanner, all 3 new unit tests and both new e2e tests fail:
  - desktop: opening Quoted.md adds 3 shared files, one per block;
  - mobile: the 3 diagrams show "not rendered yet".
- So in Reading view and Live Preview, Obsidian keeps `>=stealth` in a plain fence and strips exactly the callout's own markers, as the fix assumes.
- Real vault rescan with the new scanner: 604 diagrams wanted, 43 missing from the shared folder (the correct names) and 43 stale (the altered names). The next sync trashes the 43; **Render all for mobile** compiles the correct ones.
