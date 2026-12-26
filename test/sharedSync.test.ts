/** A sync of the shared folder against a stub vault. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { type App, TFile, TFolder } from "obsidian";
import type { DesktopServices } from "../src/desktop";
import { DEFAULT_SETTINGS } from "../src/settingsModel";
import { sharedFileName } from "../src/shared/plan";
import { computeSharedKey } from "../src/shared/sharedKey";
import { SharedDiagramStore } from "../src/sharedStore";
import { describeSyncReport, SharedSync } from "../src/sharedSync";

const FOLDER = DEFAULT_SETTINGS.sharedFolder;
const FIRST = "\\draw (0,0) -- (1,1);";
const SECOND = "\\draw (0,0) circle (1);";
/** A diagram no note uses any more. */
const UNUSED = "c".repeat(64);

const file = (path: string): TFile => {
	const name = path.slice(path.lastIndexOf("/") + 1);
	return Object.assign(new TFile(), { path, name, basename: name.replace(/\.[^.]*$/, "") });
};

describe("SharedSync.syncNow", () => {
	let firstKey: string;
	let secondKey: string;
	/** Paths whose `cachedRead` rejects. */
	let unreadable: Set<string>;
	let cached: string | null;
	let errors: { record: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn>; prune: ReturnType<typeof vi.fn> };
	let store: SharedDiagramStore;
	let sync: SharedSync;

	const sharedNames = (): string[] => store.list().map((shared) => shared.name).sort();
	const names = (...keys: string[]): string[] => keys.map(sharedFileName).sort();

	beforeEach(async () => {
		firstKey = await computeSharedKey(FIRST);
		secondKey = await computeSharedKey(SECOND);
		unreadable = new Set();
		cached = null;
		errors = { record: vi.fn(), clear: vi.fn(), prune: vi.fn() };

		const notes = new Map([[file("first.md"), FIRST], [file("second.md"), SECOND]]);
		const folder = new TFolder();
		folder.children = [secondKey, UNUSED].map((key) => file(`${FOLDER}/${sharedFileName(key)}`));
		const app = {
			vault: {
				getMarkdownFiles: () => [...notes.keys()],
				cachedRead: async (note: TFile) => {
					if (unreadable.has(note.path)) throw new Error("EBUSY");
					return `\`\`\`tikz\n${notes.get(note)}\n\`\`\`\n`;
				},
				getFolderByPath: () => folder,
				getFileByPath: () => null,
				create: async (path: string) => folder.children.push(file(path)),
			},
			fileManager: {
				trashFile: async (trashed: TFile) => {
					folder.children = folder.children.filter((child) => child !== trashed);
				},
			},
		} as unknown as App;
		const desktop = {
			cache: { get: async () => cached },
			cpuCount: () => 2,
			localKey: () => "local",
		} as unknown as DesktopServices;

		store = new SharedDiagramStore(app, () => FOLDER);
		const settings = { ...DEFAULT_SETTINGS, shareWithMobile: true };
		sync = new SharedSync(app, desktop, store, () => settings, errors);
	});

	it("removes nothing while a note cannot be read, and prunes on the next complete sync", async () => {
		unreadable.add("second.md");
		const incomplete = await sync.syncNow();
		expect(sharedNames()).toEqual(names(secondKey, UNUSED));
		expect(errors.prune).not.toHaveBeenCalled();
		expect(incomplete).toMatchObject({ removed: 0, unread: 1 });
		expect(describeSyncReport(incomplete)).toContain("1 note(s) could not be read, nothing removed");

		unreadable.clear();
		const complete = await sync.syncNow();
		expect(sharedNames()).toEqual(names(secondKey));
		expect(errors.prune).toHaveBeenCalledWith(new Set([firstKey, secondKey]));
		expect(complete).toMatchObject({ removed: 1, unread: 0 });
		expect(describeSyncReport(complete)).not.toContain("could not be read");
	});

	it("does not prune or update errors when stopped during a scan", async () => {
		const pending = sync.syncNow();
		sync.stop();
		await pending;
		expect(sharedNames()).toEqual(names(secondKey, UNUSED));
		expect(errors.clear).not.toHaveBeenCalled();
		expect(errors.prune).not.toHaveBeenCalled();
		expect(sync.lastReport).toBeNull();
	});

	it("does not revive a cancelled render when the next sync starts", async () => {
		cached = "<svg/>";
		const render = sync.renderAllMissing();
		sync.stop();
		const next = sync.syncNow();
		expect(await render).toMatchObject({ cancelled: true, rendered: 0 });
		expect(await next).toMatchObject({ copied: 1, removed: 1 });
	});

	it("reports unread notes while rendering", async () => {
		unreadable.add("first.md");
		expect(await sync.renderAllMissing()).toMatchObject({ unread: 1, cancelled: false });
	});

	it("still copies cached diagrams of the notes it could read", async () => {
		cached = "<svg/>";
		unreadable.add("second.md");
		expect(await sync.syncNow()).toMatchObject({ copied: 1, removed: 0 });
		expect(sharedNames()).toEqual(names(firstKey, secondKey, UNUSED));
	});
});
