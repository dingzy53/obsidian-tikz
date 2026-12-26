import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CACHE_VERSION, DiagramCache, computeCacheKey } from "../src/cache";

describe("computeCacheKey", () => {
	const base = {
		source: "\\draw (0,0);",
		preamble: "\\usepackage{tikz}",
		engine: "dvilualatex",
		packages: "on-demand",
	};

	it("is stable for identical input", () => {
		expect(computeCacheKey(base)).toBe(computeCacheKey({ ...base }));
	});

	it("changes when the source changes", () => {
		expect(computeCacheKey(base)).not.toBe(computeCacheKey({ ...base, source: "\\draw (0,1);" }));
	});

	it("changes when the preamble changes", () => {
		expect(computeCacheKey(base)).not.toBe(computeCacheKey({ ...base, preamble: "\\usepackage{array}" }));
	});

	it("changes when the engine changes", () => {
		expect(computeCacheKey(base)).not.toBe(computeCacheKey({ ...base, engine: "pdflatex" }));
	});

	it("changes when the heavy packages are loaded differently", () => {
		expect(computeCacheKey(base)).not.toBe(computeCacheKey({ ...base, packages: "all" }));
	});

	it("is a hex sha-256 digest", () => {
		expect(computeCacheKey(base)).toMatch(/^[0-9a-f]{64}$/);
	});

	it("carries a cache version so pipeline changes invalidate old entries", () => {
		expect(CACHE_VERSION).toBeGreaterThan(0);
	});
});

describe("DiagramCache", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tikz-cache-test-"));
	});

	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it("round-trips an SVG", async () => {
		const cache = new DiagramCache(dir);
		await cache.set("abc", "<svg/>");
		expect(await cache.get("abc")).toBe("<svg/>");
	});

	it("publishes complete concurrent writes and removes temporary files on failure", async () => {
		const cache = new DiagramCache(dir);
		const drawings = ["a".repeat(100000), "b".repeat(500000)];
		await Promise.all(drawings.map((svg) => cache.set("same", svg)));
		expect(drawings).toContain(await cache.get("same"));
		await fsp.mkdir(path.join(dir, "blocked.svg"));
		await expect(cache.set("blocked", "<svg/>")).rejects.toThrow();
		expect((await fsp.readdir(dir)).sort()).toEqual(["blocked.svg", "same.svg"]);
	});

	it("misses on an unknown key", async () => {
		const cache = new DiagramCache(dir);
		expect(await cache.get("nope")).toBeNull();
	});

	it("purges legacy failure logs but leaves cached SVGs alone", async () => {
		const cache = new DiagramCache(dir);
		await cache.set("keep", "<svg/>");
		await fsp.writeFile(path.join(dir, "old.log"), "stale failure");
		expect(await cache.purgeLegacyLogs()).toBe(1);
		expect(await cache.get("keep")).toBe("<svg/>");
		expect((await fsp.readdir(dir)).filter((name) => name.endsWith(".log"))).toEqual([]);
	});

	it("reports stats", async () => {
		const cache = new DiagramCache(dir);
		await cache.set("a", "<svg/>");
		await cache.set("b", "<svg/>");
		await fsp.writeFile(path.join(dir, "c.log"), "log");
		const stats = await cache.stats();
		expect(stats.entries).toBe(2);
		expect(stats.bytes).toBeGreaterThan(0);
	});

	it("clears everything and reports how much was removed", async () => {
		const cache = new DiagramCache(dir);
		await cache.set("a", "<svg/>");
		await cache.set("b", "<svg/>");
		expect(await cache.clear()).toBe(2);
		expect(await cache.stats()).toEqual({ entries: 0, bytes: 0 });
	});

	it("clear is safe when the directory does not exist", async () => {
		const cache = new DiagramCache(path.join(dir, "missing"));
		expect(await cache.clear()).toBe(0);
	});

	it("sweeps the oldest entries beyond maxEntries", async () => {
		const cache = new DiagramCache(dir, 2);
		await cache.set("oldest", "<svg/>");
		await new Promise((resolve) => setTimeout(resolve, 10));
		await cache.set("middle", "<svg/>");
		await new Promise((resolve) => setTimeout(resolve, 10));
		await cache.set("newest", "<svg/>");

		expect(await cache.get("oldest")).toBeNull();
		expect(await cache.get("middle")).toBe("<svg/>");
		expect(await cache.get("newest")).toBe("<svg/>");
	});

	it("evicts the least recently *used* entry, not the least recently written", async () => {
		const cache = new DiagramCache(dir, 2);
		const hourAgo = new Date(Date.now() - 3_600_000);
		const twoHoursAgo = new Date(Date.now() - 7_200_000);
		await cache.set("popular", "<svg/>");
		await cache.set("neglected", "<svg/>");
		await fsp.utimes(path.join(dir, "popular.svg"), twoHoursAgo, twoHoursAgo);
		await fsp.utimes(path.join(dir, "neglected.svg"), hourAgo, hourAgo);

		// "popular" is the oldest write, but it is used just now.
		expect(await cache.get("popular")).toBe("<svg/>");
		await cache.set("fresh", "<svg/>");

		expect(await cache.get("neglected")).toBeNull();
		expect(await cache.get("popular")).toBe("<svg/>");
		expect(await cache.get("fresh")).toBe("<svg/>");
	});

	it("does not sweep when the limit is zero (unlimited)", async () => {
		const cache = new DiagramCache(dir, 0);
		await cache.set("a", "<svg/>");
		await cache.set("b", "<svg/>");
		await cache.set("c", "<svg/>");
		expect((await cache.stats()).entries).toBe(3);
	});
});
