/**
 * Desktop side of "Share diagrams with mobile": keeps the shared folder equal
 * to the set of `tikz` blocks in the vault's notes.
 *
 * - {@link SharedSync.syncNow}: scan notes, copy renders that are already in
 *   the local cache, and prune files no block uses any more (only if every
 *   note could be read).
 * - {@link SharedSync.renderAllMissing}: compile the blocks that have never
 *   been rendered on this machine, so a phone can show them too.
 *
 * New renders are mirrored as they happen by `render.ts`. No Node imports:
 * the compiler and local cache arrive as {@link DesktopServices}.
 */

import { App, Modal, Notice, Setting } from "obsidian";
import { normalizePreamble } from "./compiler/wrapSource";
import type { DesktopServices } from "./desktop";
import { resolveConcurrency } from "./limiter";
import type { SharedCompileError, TikzSettings } from "./settingsModel";
import { extractTikzSources, mayContainTikz } from "./shared/scan";
import { planSync } from "./shared/plan";
import { computeSharedKey } from "./shared/sharedKey";
import type { SharedDiagramStore } from "./sharedStore";

export interface SyncReport {
	/** Distinct diagrams found in notes. */
	wanted: number;
	/** Copied from the local cache into the shared folder. */
	copied: number;
	/** Stale shared files removed. */
	removed: number;
	/** Diagrams with no render anywhere yet. */
	unrendered: number;
	/** Notes that could not be read. Nothing is removed unless this is 0. */
	unread: number;
}

export interface VaultScan {
	/** Tidied source by shared key. */
	blocks: Map<string, string>;
	/** Notes that could not be read, so their blocks are not in `blocks`. */
	unread: number;
}

export interface RenderAllReport {
	rendered: number;
	failed: number;
	cancelled: boolean;
	unread: number;
}

export function describeSyncReport(report: SyncReport): string {
	const parts = [`${report.wanted} diagram(s) in notes`];
	if (report.copied) parts.push(`${report.copied} added`);
	if (report.removed) parts.push(`${report.removed} removed`);
	if (report.unrendered) parts.push(`${report.unrendered} not rendered yet`);
	if (report.unread) parts.push(`${report.unread} note(s) could not be read, nothing removed`);
	return parts.join(", ");
}

export class SharedSync {
	private running: Promise<SyncReport> | null = null;
	private renderAllRun: Promise<RenderAllReport> | null = null;
	/** Set by {@link stop} (sharing turned off, plugin unloading). */
	private generation = 0;
	lastReport: SyncReport | null = null;

	constructor(
		private readonly app: App,
		private readonly desktop: DesktopServices,
		private readonly store: SharedDiagramStore,
		private readonly getSettings: () => TikzSettings,
		private readonly onErrorsChanged?: {
			record(key: string, error: SharedCompileError): void;
			clear(key: string): void;
			prune(keepKeys: ReadonlySet<string>): void;
		},
	) {}

	/** Cancels a running "render all" between compiles. */
	stop(): void {
		this.generation++;
		this.running = null;
		this.renderAllRun = null;
	}

	/** Starting another operation cannot revive a stopped one. */
	private activityCheck(): () => boolean {
		const generation = this.generation;
		const folder = this.store.folderPath;
		return () => generation === this.generation && this.getSettings().shareWithMobile &&
			this.store.folderPath === folder;
	}

	/**
	 * Every distinct `tikz` block in the vault, by shared key. Only notes that
	 * can contain a block are read, and through the vault's read cache.
	 */
	async scanVault(active: () => boolean = () => true): Promise<VaultScan> {
		const blocks = new Map<string, string>();
		const seen = new Set<string>();
		let unread = 0;
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (!active()) break;
			let text: string;
			try {
				text = await this.app.vault.cachedRead(file);
			} catch {
				unread++;
				continue;
			}
			if (!mayContainTikz(text)) continue;
			for (const tidied of extractTikzSources(text)) {
				if (!active()) break;
				if (tidied.length === 0 || seen.has(tidied)) continue;
				seen.add(tidied);
				blocks.set(await computeSharedKey(tidied), tidied);
			}
		}
		return { blocks, unread };
	}

	/** One sync at a time: a second request while one runs gets its result. */
	syncNow(): Promise<SyncReport> {
		if (this.running) return this.running;
		const run = this.doSync(this.activityCheck()).finally(() => {
			if (this.running === run) this.running = null;
		});
		return this.running = run;
	}

	private async doSync(active: () => boolean): Promise<SyncReport> {
		const { blocks, unread } = await this.scanVault(active);
		const complete = unread === 0;
		const plan = planSync(
			blocks.keys(),
			this.store.list().map((file) => file.name),
			{ complete },
		);

		let copied = 0;
		let unrendered = 0;
		for (const key of plan.missing) {
			if (!active()) break;
			const tidied = blocks.get(key);
			if (tidied === undefined) continue;
			const svg = await this.desktop.cache.get(this.localKey(tidied));
			if (!svg) {
				unrendered++;
				continue;
			}
			if (active() && await this.store.write(key, svg, active)) copied++;
		}

		if (active()) {
			for (const file of this.store.list()) this.onErrorsChanged?.clear(file.basename);
			if (complete) this.onErrorsChanged?.prune(new Set(blocks.keys()));
		}

		// Pruning only runs while sharing is still on: turning it off mid-sync
		// hands cleanup to the user's explicit choice in the dialog.
		const removed = active() ? await this.store.deleteNames(plan.stale, active) : 0;

		const report = { wanted: blocks.size, copied, removed, unrendered, unread };
		if (active()) this.lastReport = report;
		return report;
	}

	private localKey(tidied: string): string {
		const settings = this.getSettings();
		return this.desktop.localKey({
			source: tidied,
			preamble: normalizePreamble(settings.defaultPreamble),
			engine: settings.engine,
			packages: settings.heavyPackages,
		});
	}

	/** Compiles every block that has no shared file yet, with a progress notice. */
	renderAllMissing(): Promise<RenderAllReport> {
		if (this.renderAllRun) return this.renderAllRun;
		const run = this.doRenderAll(this.activityCheck()).finally(() => {
			if (this.renderAllRun === run) this.renderAllRun = null;
		});
		return this.renderAllRun = run;
	}

	private async doRenderAll(active: () => boolean): Promise<RenderAllReport> {
		const notice = new Notice("Looking for diagrams to render…", 0);
		try {
			const { blocks, unread } = await this.scanVault(active);
			const presentKeys = new Set(
				this.store.list().map((file) => file.basename),
			);
			const todo = [...blocks].filter(([key]) => !presentKeys.has(key));

			let rendered = 0;
			let failed = 0;
			let finished = 0;
			let next = 0;
			let cancelled = false;
			let crashed = false;
			const showProgress = (): void => {
				notice.setMessage(`Rendering diagrams for mobile… ${finished}/${todo.length}`);
			};

			const renderOne = async (key: string, tidied: string): Promise<void> => {
				const settings = this.getSettings();
				const localKey = this.localKey(tidied);
				const cachedSvg = await this.desktop.cache.get(localKey);
				if (!active()) return;
				let svg = cachedSvg;
				if (!svg) {
					const compiled = await this.desktop.compiles.run(localKey, tidied, settings, this.desktop);
					if (!active()) return;
					if (compiled.ok) {
						svg = compiled.svg;
					} else {
						this.onErrorsChanged?.record(key, {
							summary: compiled.summary,
							...(compiled.hint ? { hint: compiled.hint } : {}),
						});
					}
				}
				if (svg && active()) {
					this.onErrorsChanged?.clear(key);
					await this.store.write(key, svg, active);
					if (active()) rendered++;
				} else if (!svg) {
					failed++;
				}
			};

			// As many workers as compiles may run at once (the compiler's
			// limiter would queue any more anyway). Each takes the next diagram
			// only after checking for a cancel, so stopping takes effect within
			// one compile per worker rather than after the whole queue.
			const worker = async (): Promise<void> => {
				while (next < todo.length && !crashed) {
					if (!active()) {
						cancelled = true;
						return;
					}
					const [key, tidied] = todo[next++];
					try {
						await renderOne(key, tidied);
					} catch (error) {
						crashed = true;
						throw error;
					}
					finished++;
					showProgress();
				}
			};

			showProgress();
			const workers = resolveConcurrency(this.getSettings().maxConcurrentCompiles, this.desktop.cpuCount());
			const outcomes = await Promise.allSettled(
				Array.from({ length: Math.min(workers, Math.max(1, todo.length)) }, worker),
			);
			const crash = outcomes.find((outcome) => outcome.status === "rejected");
			if (crash && active()) throw crash.reason;
			return { rendered, failed, cancelled: cancelled || !active(), unread };
		} finally {
			notice.hide();
		}
	}
}

/**
 * Shown when sharing is turned off: the files stay in the vault (and on every
 * synced device) until the user decides. `onDecide(true)` deletes them.
 */
export class SharedCleanupModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private readonly count: number,
		private readonly folder: string,
		private readonly onDecide: (deleteFiles: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Delete shared diagrams?");
		this.contentEl.createEl("p", {
			text:
				`The folder “${this.folder}” holds ${this.count} shared diagram(s). Deleting them also ` +
				"removes them from your other devices once they sync; phones will then show " +
				"“not rendered yet”. Other files in the folder are never touched.",
		});
		new Setting(this.contentEl)
			.addButton((button) =>
				button.setButtonText("Keep files").onClick(() => this.decide(false)),
			)
			.addButton((button) =>
				button
					.setButtonText(`Delete ${this.count} shared diagram(s)`)
					.setDestructive()
					.onClick(() => this.decide(true)),
			);
	}

	private decide(deleteFiles: boolean): void {
		this.decided = true;
		this.close();
		this.onDecide(deleteFiles);
	}

	onClose(): void {
		this.contentEl.empty();
		// Dismissing the dialog (Escape, click outside) keeps the files: the
		// non-destructive choice.
		if (!this.decided) this.onDecide(false);
	}
}
