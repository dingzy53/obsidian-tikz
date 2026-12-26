/**
 * Stands in for the `obsidian` module, which ships only types (aliased in
 * `vitest.config.ts`). Just what `sharedStore.ts`, `sharedSync.ts` and the
 * modules they import need to load; tests stub the `App` they pass in.
 */

export class TFile {}
export class TFolder {}
export class MarkdownRenderChild {}
export class Modal {}
export class Notice {
	setMessage(): void {}
	hide(): void {}
}
export class Setting {}

export function normalizePath(path: string): string {
	return path;
}
