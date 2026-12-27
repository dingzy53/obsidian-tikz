/**
 * Content-addressed disk cache for rendered diagrams.
 *
 * Plain Node module: no `import "obsidian"` (AGENTS.md); Node itself comes
 * from `nodeApi()`, provided once on desktop (AGENTS.md rule 1). Callers pass in the
 * cache directory (which lives under the plugin's own hidden folder, so
 * nothing ever appears in the vault's file explorer).
 *
 * Why flat files instead of the upstream plugin's IndexedDB/localForage
 * (plan §6.5): that choice existed to fit the browser sandbox. On a
 * desktop-only, Node-capable plugin a flat file cache is simpler,
 * human-inspectable and trivially clearable.
 */

import { nodeApi } from "./nodeApi";


/**
 * Bumped whenever the *rendering pipeline* changes in a way that invalidates
 * previously cached SVGs (dvisvgm flags, pgf driver injection, post-processing
 * conventions). Without this, users would keep stale output forever, since the
 * cache key is otherwise purely content-addressed.
 *
 * 2 (1.3): heavy packages load on demand, and multi-page output fails
 *   instead of showing page 1 only.
 */
export const CACHE_VERSION = 2;

/** A hit refreshes an entry's mtime at most this often. */
const TOUCH_INTERVAL_MS = 60_000;

export interface CacheKeyInput {
	/** Tidied block source. */
	source: string;
	/** Resolved preamble. */
	preamble: string;
	/** Engine id (implies the pgf driver / dvisvgm flags in use). */
	engine: string;
	/** How the heavy packages are loaded (`"on-demand"` / `"all"`). */
	packages: string;
}

/**
 * SHA-256 over the content that determines the rendered output.
 *
 * Dark-mode toggling is deliberately *not* part of the key: the cached value
 * is the pre-dark-mode SVG and the colour remap is a render-time
 * post-process, so flipping that setting never forces a recompile.
 */
export function computeCacheKey(input: CacheKeyInput): string {
	const { crypto } = nodeApi();
	const hash = crypto.createHash("sha256");
	hash.update(`v${CACHE_VERSION}\u0000`);
	hash.update(`${input.engine}\u0000`);
	hash.update(`${input.packages}\u0000`);
	hash.update(`${input.source}\u0000`);
	hash.update(input.preamble);
	return hash.digest("hex");
}

export interface CacheStats {
	entries: number;
	bytes: number;
}

export class DiagramCache {
	constructor(
		private readonly dir: string,
		/** 0 = unlimited. Mutable so the settings tab can change it live. */
		public maxEntries: number = 0,
	) {}

	get directory(): string {
		return this.dir;
	}

	async ensureDir(): Promise<void> {
		const { fsp } = nodeApi();
		await fsp.mkdir(this.dir, { recursive: true });
	}

	private svgPath(key: string): string {
		const { path } = nodeApi();
		return path.join(this.dir, `${key}.svg`);
	}

	/** Returns the cached SVG, or null on a miss. A hit counts as a use. */
	async get(key: string): Promise<string | null> {
		const { fsp } = nodeApi();
		const file = this.svgPath(key);
		try {
			const svg = await fsp.readFile(file, "utf8");
			if (svg.trim().length === 0) return null;
			await this.touch(file);
			return svg;
		} catch {
			return null;
		}
	}

	/**
	 * Eviction orders by mtime, so a hit refreshes it: otherwise the diagrams
	 * you look at most would be the first to go once the cache is full. Skipped
	 * when the entry is already fresh, to avoid a write on every render.
	 */
	private async touch(file: string): Promise<void> {
		const { fsp } = nodeApi();
		try {
			const stat = await fsp.stat(file);
			if (Date.now() - stat.mtimeMs < TOUCH_INTERVAL_MS) return;
			const now = new Date();
			await fsp.utimes(file, now, now);
		} catch {
			// Best effort; a failed touch only affects eviction order.
		}
	}

	async set(key: string, svg: string): Promise<void> {
		const { crypto, fsp } = nodeApi();
		await this.ensureDir();
		const file = this.svgPath(key);
		const temp = `${file}.${crypto.randomUUID()}.tmp`;
		try {
			await fsp.writeFile(temp, svg, { encoding: "utf8", flag: "wx" });
			await fsp.rename(temp, file);
		} catch (error) {
			await fsp.rm(temp, { force: true }).catch(() => undefined);
			throw error;
		}
		await this.sweep();
	}

	/**
	 * Removes `<key>.log` files. Earlier versions wrote one per failed
	 * compile, nothing ever read them, and nothing swept them, so they only
	 * accumulated.
	 */
	async purgeLegacyLogs(): Promise<number> {
		const { fsp, path } = nodeApi();
		let names: string[];
		try {
			names = await fsp.readdir(this.dir);
		} catch {
			return 0;
		}
		let removed = 0;
		for (const name of names) {
			if (!name.endsWith(".log")) continue;
			try {
				await fsp.rm(path.join(this.dir, name), { force: true });
				removed++;
			} catch {
				// Raced with another process.
			}
		}
		return removed;
	}

	/** Deletes every cached SVG (and any legacy log). Returns the number of files removed. */
	async clear(): Promise<number> {
		const { fsp, path } = nodeApi();
		let names: string[];
		try {
			names = await fsp.readdir(this.dir);
		} catch {
			return 0;
		}

		let removed = 0;
		for (const name of names) {
			if (!name.endsWith(".svg") && !name.endsWith(".log")) continue;
			try {
				await fsp.rm(path.join(this.dir, name), { force: true });
				removed++;
			} catch {
				// Ignore: another process may have removed it already.
			}
		}
		return removed;
	}

	async stats(): Promise<CacheStats> {
		const { fsp, path } = nodeApi();
		let names: string[];
		try {
			names = await fsp.readdir(this.dir);
		} catch {
			return { entries: 0, bytes: 0 };
		}

		let entries = 0;
		let bytes = 0;
		for (const name of names) {
			if (!name.endsWith(".svg") && !name.endsWith(".log")) continue;
			try {
				const stat = await fsp.stat(path.join(this.dir, name));
				bytes += stat.size;
				if (name.endsWith(".svg")) entries++;
			} catch {
				// Raced with a sweep.
			}
		}
		return { entries, bytes };
	}

	/**
	 * Enforces the max-entries setting (plan §6.5) by dropping the least
	 * recently used SVGs (hits refresh the modification time).
	 */
	async sweep(): Promise<void> {
		const { fsp, path } = nodeApi();
		if (this.maxEntries <= 0) return;

		let names: string[];
		try {
			names = await fsp.readdir(this.dir);
		} catch {
			return;
		}

		// Most writes are below the limit. Avoid a stat for every drawing on
		// every cache fill, especially during a whole-vault render.
		const candidates = names.filter((name) => name.endsWith(".svg"));
		if (candidates.length <= this.maxEntries) return;
		const svgs: { name: string; mtimeMs: number }[] = [];
		for (const name of candidates) {
			try {
				const stat = await fsp.stat(path.join(this.dir, name));
				svgs.push({ name, mtimeMs: stat.mtimeMs });
			} catch {
				// Raced with a sweep.
			}
		}

		if (svgs.length <= this.maxEntries) return;
		svgs.sort((a, b) => b.mtimeMs - a.mtimeMs);

		for (const stale of svgs.slice(this.maxEntries)) {
			const key = stale.name.replace(/\.svg$/, "");
			await fsp.rm(this.svgPath(key), { force: true }).catch(() => undefined);
		}
	}
}
