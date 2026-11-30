import { readFileSync } from 'node:fs';
import { browser, expect } from '@wdio/globals';
import { describe, it } from 'mocha';
import type { ExecuteObsidianArg } from 'wdio-obsidian-service';
import { extractTikzSources } from '../../src/shared/scan';
import { computeSharedKey } from '../../src/shared/sharedKey';

interface DiagramCounts {
	containers: number;
	svgs: number;
	pending: number;
	errors: string[];
}

/**
 * Opens Quoted.md in Reading view, then in Live Preview, and counts what its
 * three diagrams show once they settle. Runs inside Obsidian, so it may only
 * use its own arguments.
 */
async function openQuotedInBothModes({ app, obsidian }: ExecuteObsidianArg): Promise<Record<'preview' | 'source', DiagramCounts>> {
	const file = app.vault.getFileByPath('Quoted.md');
	if (!file) throw new Error('Missing Quoted.md');
	const plugin = (app as unknown as { plugins: { plugins: Record<string, { api: { whenSettled(el: HTMLElement): Promise<unknown> } }> } }).plugins.plugins['tikz'];
	const counts = {} as Record<'preview' | 'source', DiagramCounts>;
	for (const mode of ['preview', 'source'] as const) {
		const leaf = app.workspace.getLeaf(false);
		await leaf.openFile(file, { state: { mode, source: false } });
		app.workspace.setActiveLeaf(leaf, { focus: true });
		const view = leaf.view as InstanceType<typeof obsidian.MarkdownView>;
		// Keep the cursor off the code blocks, so Live Preview renders them.
		if (mode === 'source') view.editor.setCursor(0, 0);
		const root =
			mode === 'preview'
				? view.previewMode.containerEl
				: view.contentEl.querySelector<HTMLElement>('.markdown-source-view');
		if (!root) throw new Error(`No ${mode} view`);
		const deadline = Date.now() + 60000;
		while (root.querySelectorAll('.tikz-container').length < 3 && Date.now() < deadline) {
			await new Promise((resolve) => window.setTimeout(resolve, 200));
		}
		await plugin.api.whenSettled(root);
		counts[mode] = {
			containers: root.querySelectorAll('.tikz-container').length,
			svgs: root.querySelectorAll('.tikz-container svg').length,
			pending: root.querySelectorAll('.tikz-pending').length,
			errors: Array.from(root.querySelectorAll('.tikz-error-summary'), (el) => el.textContent ?? ''),
		};
	}
	return counts;
}

describe('Native TikZ E2E', function () {
	it('loads the tikz plugin on desktop and mobile emulation without Node crashes', async function () {
		const info = await browser.executeObsidian(({ app, obsidian }) => {
			const plugins = (app as unknown as { plugins: { enabledPlugins: Set<string>; plugins: Record<string, unknown> } }).plugins;
			const plugin = plugins.plugins['tikz'] as { desktop?: unknown; api?: { whenSettled?: unknown } } | undefined;
			return {
				enabled: plugins.enabledPlugins.has('tikz'),
				isDesktop: obsidian.Platform.isDesktop,
				hasDesktopServices: Boolean(plugin?.desktop),
				hasApi: typeof plugin?.api?.whenSettled === 'function',
			};
		});
		expect(info.enabled).toBe(true);
		expect(info.hasApi).toBe(true);
		expect(info.hasDesktopServices).toBe(info.isDesktop);
	});

	it('renders a tikz code block container gracefully in Reading view', async function () {
		await browser.executeObsidian(async ({ app }) => {
			const file = app.vault.getFileByPath('Diagram.md');
			if (!file) throw new Error('Missing Diagram.md');
			const leaf = app.workspace.getLeaf(false);
			await leaf.openFile(file, { state: { mode: 'preview' } });
			app.workspace.setActiveLeaf(leaf, { focus: true });
		});

		await browser.waitUntil(
			async () =>
				browser.executeObsidian(({ app, obsidian }) => {
					const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
					return Boolean(view?.previewMode?.containerEl?.querySelector('.tikz-container'));
				}),
			{ timeout: 10000, timeoutMsg: 'Expected .tikz-container to render in Reading view' },
		);

		const boxState = await browser.executeObsidian(({ app, obsidian }) => {
			const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
			const container = view?.previewMode?.containerEl?.querySelector('.tikz-container');
			return {
				hasContainer: Boolean(container),
				hasStatusOrSvg: Boolean(
					container?.querySelector('svg, .tikz-pending, .tikz-error, .tikz-loading'),
				),
			};
		});
		expect(boxState.hasContainer).toBe(true);
		expect(boxState.hasStatusOrSvg).toBe(true);
	});

	it('shows a 3,000-deep pgfplots surf and reports a two-page block (desktop with TeX)', async function () {
		this.timeout(120000);
		const isDesktop = await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isDesktop);
		if (!isDesktop) this.skip(); // mobile never compiles

		const result = await browser.executeObsidian(async ({ app, obsidian }) => {
			const file = app.vault.getFileByPath('Surface.md');
			if (!file) throw new Error('Missing Surface.md');
			const leaf = app.workspace.getLeaf(false);
			await leaf.openFile(file, { state: { mode: 'preview' } });
			app.workspace.setActiveLeaf(leaf, { focus: true });
			const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
			const root = view?.previewMode?.containerEl;
			if (!root) throw new Error('No reading view');
			const plugin = (app as unknown as { plugins: { plugins: Record<string, { api: { whenSettled(el: HTMLElement): Promise<unknown> } }> } }).plugins.plugins['tikz'];
			const deadline = Date.now() + 100000;
			while (root.querySelectorAll('.tikz-container').length < 2 && Date.now() < deadline) {
				await new Promise((resolve) => window.setTimeout(resolve, 200));
			}
			await plugin.api.whenSettled(root);
			const [surface, pages] = Array.from(root.querySelectorAll('.tikz-container'));
			const depth = (node: Element): number => {
				let max = 0;
				const stack: [Element, number][] = [[node, 0]];
				while (stack.length) {
					const [el, d] = stack.pop() as [Element, number];
					for (const child of Array.from(el.children)) {
						const cd = child.tagName.toLowerCase() === 'g' ? d + 1 : d;
						max = Math.max(max, cd);
						stack.push([child, cd]);
					}
				}
				return max;
			};
			const svg = surface?.querySelector('svg');
			return {
				surfaceError: surface?.querySelector('.tikz-error-summary')?.textContent ?? '',
				paths: svg ? svg.querySelectorAll('path').length : 0,
				depth: svg ? depth(svg) : -1,
				pagesError: pages?.querySelector('.tikz-error-summary')?.textContent ?? '',
			};
		});

		if (/not found|Could not start/.test(result.surfaceError)) this.skip(); // no TeX here (CI)
		expect(result.surfaceError).toBe('');
		expect(result.paths).toBeGreaterThan(29 * 29);
		expect(result.depth).toBeLessThan(16);
		expect(result.pagesError).toContain('2 pages');
	});

	it('renders all diagrams for mobile in parallel, and keeps settings across a plugin reload (desktop with TeX)', async function () {
		this.timeout(180000);
		const isDesktop = await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isDesktop);
		if (!isDesktop) this.skip();

		const result = await browser.executeObsidian(async ({ app }) => {
			interface TikzPlugin {
				settings: Record<string, unknown>;
				saveSettings(): Promise<void>;
				sharedSync?: { renderAllMissing(): Promise<{ rendered: number; failed: number; cancelled: boolean }> };
				shared: { list(): { name: string }[] };
			}
			const plugins = (app as unknown as {
				plugins: { plugins: Record<string, TikzPlugin>; disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<boolean> };
			}).plugins;
			const plugin = plugins.plugins['tikz'];
			// This runs on a throwaway copy of test-vault.
			plugin.settings = {
				...plugin.settings,
				shareWithMobile: true,
				heavyPackages: 'all',
				maxConcurrentCompiles: 3,
				maxCacheEntries: 500,
			};
			await plugin.saveSettings();
			const report = await plugin.sharedSync?.renderAllMissing();
			const shared = plugin.shared.list().map((file) => file.name);

			// A disable/enable cycle reads data.json back from disk, as a restart does.
			await plugins.disablePlugin('tikz');
			await plugins.enablePlugin('tikz');
			const reloaded = plugins.plugins['tikz'];
			const after = { ...reloaded.settings };
			reloaded.settings = { ...reloaded.settings, shareWithMobile: false };
			await reloaded.saveSettings();
			return { report, shared, after };
		});

		// Diagram.md, the surface and Quoted.md's three render; the two-page block fails.
		if (result.report && result.report.rendered === 0) this.skip(); // no TeX here (CI)
		expect(result.report).toEqual({ rendered: 5, failed: 1, cancelled: false });
		expect(result.shared).toHaveLength(5);
		for (const name of result.shared) expect(name).toMatch(/^[0-9a-f]{64}\.svg$/);
		expect(result.after.shareWithMobile).toBe(true);
		expect(result.after.heavyPackages).toBe('all');
		expect(result.after.maxConcurrentCompiles).toBe(3);
		// Saved at the current settings version: 500 is a choice now, not the old default.
		expect(result.after.maxCacheEntries).toBe(500);
	});

	it('keeps the shared files the renderer wrote when the notes are scanned (desktop with TeX)', async function () {
		this.timeout(180000);
		const isDesktop = await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isDesktop);
		if (!isDesktop) this.skip();

		interface SharingPlugin {
			settings: Record<string, unknown>;
			saveSettings(): Promise<void>;
			shared: { list(): { name: string }[] };
			sharedSync?: { syncNow(): Promise<{ wanted: number; copied: number; removed: number; unrendered: number }> };
		}
		// Files from the "render all" test above, named by the note scan.
		const before = await browser.executeObsidian(async ({ app }) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, SharingPlugin> } }).plugins.plugins['tikz'];
			plugin.settings = { ...plugin.settings, shareWithMobile: true };
			await plugin.saveSettings();
			return plugin.shared.list().map((file) => file.name).sort();
		});
		if (before.length === 0) this.skip(); // no TeX here (CI): nothing was rendered

		// The renderer names each file after the source Obsidian hands it.
		const counts = await browser.executeObsidian(openQuotedInBothModes);
		const after = await browser.executeObsidian(async ({ app }) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, SharingPlugin> } }).plugins.plugins['tikz'];
			const names = (): string[] => plugin.shared.list().map((file) => file.name).sort();
			// A diagram's shared file is written just after it is shown.
			await new Promise((resolve) => window.setTimeout(resolve, 1500));
			const opened = names();
			const report = await plugin.sharedSync?.syncNow();
			const synced = names();
			plugin.settings = { ...plugin.settings, shareWithMobile: false };
			await plugin.saveSettings();
			return { opened, report, synced };
		});

		for (const mode of ['preview', 'source'] as const) {
			expect(counts[mode]).toEqual({ containers: 3, svgs: 3, pending: 0, errors: [] });
		}
		// A scan that disagrees with Obsidian adds a second name on opening,
		// and the sync then deletes the renderer's file.
		expect(after.opened).toEqual(before);
		expect(after.report?.removed).toBe(0);
		expect(after.synced).toEqual(before);
	});

	it('finds shared diagrams under the names the note scan gives them (mobile)', async function () {
		const isDesktop = await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isDesktop);
		if (isDesktop) this.skip();

		// What a desktop's "render all" would name these diagrams.
		const sources = extractTikzSources(readFileSync('test-vault/Quoted.md', 'utf8'));
		const keys = await Promise.all(sources.map((source) => computeSharedKey(source)));
		expect(keys).toHaveLength(3);

		await browser.executeObsidian(async ({ app }, names: string[]) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { sharedFolder: string } }> } }).plugins.plugins['tikz'];
			const folder = plugin.settings.sharedFolder;
			if (!app.vault.getFolderByPath(folder)) await app.vault.createFolder(folder);
			const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='10pt' height='10pt' viewBox='0 0 10 10'><path d='M0 0L10 10' stroke='black'/></svg>";
			for (const name of names) {
				if (!app.vault.getFileByPath(`${folder}/${name}.svg`)) await app.vault.create(`${folder}/${name}.svg`, svg);
			}
		}, keys);

		// A phone looks each diagram up by the source Obsidian hands it.
		const counts = await browser.executeObsidian(openQuotedInBothModes);
		for (const mode of ['preview', 'source'] as const) {
			expect(counts[mode]).toEqual({ containers: 3, svgs: 3, pending: 0, errors: [] });
		}
	});

	it('registers its settings tab', async function () {
		const hasTab = await browser.executeObsidian(({ app }) => {
			const setting = (app as unknown as { setting?: { pluginTabs?: { id: string }[] } }).setting;
			return Boolean(setting?.pluginTabs?.some((tab) => tab.id === 'tikz'));
		});
		expect(hasTab).toBe(true);
	});
});
