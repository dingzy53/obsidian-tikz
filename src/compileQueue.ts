import type { CompileResult } from "./compiler/engineSpecs";
import { normalizePreamble } from "./compiler/wrapSource";
import type { DesktopServices } from "./desktop";
import { Limiter, resolveConcurrency } from "./limiter";
import type { TikzSettings } from "./settingsModel";

/** One queue per plugin, shared by all mounted blocks and the mobile sync. */
export class CompileQueue {
	private readonly inFlight = new Map<string, Promise<CompileResult>>();
	private readonly limiter = new Limiter(1);
	private readonly controller = new AbortController();

	stop(): void {
		this.controller.abort();
		this.limiter.clearQueued();
		this.inFlight.clear();
	}

	run(
		key: string,
		source: string,
		settings: TikzSettings,
		desktop: DesktopServices,
	): Promise<CompileResult> {
		if (this.controller.signal.aborted) return Promise.reject(new Error("Compiler stopped."));
		const existing = this.inFlight.get(key);
		if (existing) return existing;

		this.limiter.setMax(resolveConcurrency(settings.maxConcurrentCompiles, desktop.cpuCount()));

		const promise = (async (): Promise<CompileResult> => {
			const result = await this.limiter.run(() =>
				desktop.compile({
					signal: this.controller.signal,
					source,
					preamble: normalizePreamble(settings.defaultPreamble),
					engine: settings.engine,
					enginePath: settings.enginePath,
					dvisvgmPath: settings.dvisvgmPath,
					extraPathDirs: settings.extraPathDirs,
					packages: settings.heavyPackages,
					allowShellEscape: settings.allowShellEscape,
					timeoutMs: settings.compileTimeoutSeconds * 1000,
				}),
			);
			// Persisted here rather than in the component: a block that scrolls
			// away or is re-rendered mid-compile must not throw away a finished
			// (and expensive) compile.
			if (result.ok && !this.controller.signal.aborted) {
				await desktop.cache.set(key, result.svg).catch((error: unknown) => {
					console.warn("[tikz] Could not write the diagram cache.", error);
				});
			}
			return result;
		})().finally(() => {
			this.inFlight.delete(key);
		});

		this.inFlight.set(key, promise);
		return promise;
	}
}
