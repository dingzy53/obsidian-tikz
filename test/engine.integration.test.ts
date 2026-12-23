/**
 * M1 acceptance matrix (plan §12/§13), run against a real TeX installation.
 *
 * These are the tests that actually prove the rewrite works: each one targets
 * a documented failure of the upstream WASM engine, plus the silent
 * shape-dropping bug this project was created to fix.
 *
 * Opt in with `npm run m1` (or TIKZ_NATIVE_INTEGRATION=1 vitest run). Skipped
 * by default so `npm test` stays green on machines without TeX installed.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileTikz, type CompileOptions, type CompileResult } from "../src/compiler/engine";
import { DEFAULT_PREAMBLE } from "../src/compiler/wrapSource";
import { prepareSvgForDisplay } from "../src/svg";

const RUN = process.env.TIKZ_NATIVE_INTEGRATION === "1";
const TEST_TIMEOUT = 90_000;

/** Wraps a bare TikZ body the way a note would contain it (tier 3). */
function block(body: string): string {
	return body;
}

async function compile(
	source: string,
	overrides: Partial<CompileOptions> = {},
): Promise<CompileResult> {
	return compileTikz({
		source,
		preamble: DEFAULT_PREAMBLE,
		engine: "dvilualatex",
		timeoutMs: 30_000,
		...overrides,
	});
}

/** Number of drawn shapes. Glyph outlines live in `<defs>` and are referenced
 * by `<use>`, so a text-free snippet with zero paths means the drawing was
 * dropped. */
function pathCount(svg: string): number {
	return (svg.match(/<path\b/g) ?? []).length;
}

function expectRendered(result: CompileResult): string {
	if (!result.ok) {
		throw new Error(`expected a successful compile, got ${result.kind}: ${result.summary}`);
	}
	expect(result.svg).toContain("<svg");
	return result.svg;
}

describe.skipIf(!RUN)("M1 acceptance matrix (real TeX)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("renders `opacity` — an upstream infinite-hang case", async () => {
		const svg = expectRendered(
			await compile(block(`\\begin{tikzpicture}
\\fill[red,opacity=0.3] (0,0) rectangle (2,1);
\\draw[blue,opacity=0.5,ultra thick] (0,1) -- (2,0);
\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
		// Transparency must survive as real SVG opacity, not be flattened.
		expect(svg).toMatch(/opacity='0?\.3'/);
	}, TEST_TIMEOUT);

	it("renders `decorations.pathreplacing` — an upstream infinite-hang case", async () => {
		const svg = expectRendered(
			await compile(block(`\\usetikzlibrary{decorations.pathreplacing}
\\begin{tikzpicture}
\\draw (0,0) -- (3,0);
\\draw[decorate,decoration={brace,amplitude=6pt}] (0,0) -- (3,0) node[midway,above=6pt]{label};
\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("renders `arrows.meta` — an upstream infinite-hang case", async () => {
		const svg = expectRendered(
			await compile(block(`\\usetikzlibrary{arrows.meta}
\\begin{tikzpicture}
\\draw[-{Stealth[length=4mm]},thick] (0,0) -- (2,0);
\\draw[-{Latex[width=3mm]}] (0,1) -- (2,1);
\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("renders circuitikz, the documented worst case for the PDF route", async () => {
		const svg = expectRendered(
			await compile(block(`\\begin{circuitikz}
\\draw (0,0) to[R=$R_1$] (2,0) to[C=$C$] (4,0);
\\end{circuitikz}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("loads a package absent from the upstream hardcoded bundle (forest)", async () => {
		const svg = expectRendered(
			await compile(block(`\\usepackage{forest}
\\begin{forest}
[VP [NP [Det][N]] [V][NP]]
\\end{forest}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("loads a second external package (tkz-euclide)", async () => {
		const svg = expectRendered(
			await compile(block(`\\usepackage{tkz-euclide}
\\begin{tikzpicture}
\\tkzDefPoint(0,0){A}\\tkzDefPoint(3,0){B}\\tkzDefPoint(1,2){C}
\\tkzDrawPolygon(A,B,C)
\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("renders a pgfplots 3D surface within the default timeout", async () => {
		const started = Date.now();
		const svg = expectRendered(
			await compile(block(`\\begin{tikzpicture}
\\begin{axis}[view={60}{30},colormap/viridis]
\\addplot3[surf,shader=flat,samples=25,domain=-2:2]{exp(-x^2-y^2)};
\\end{axis}
\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(50);
		const seconds = (Date.now() - started) / 1000;
		console.log(`[M1] pgfplots 3D surface: ${seconds.toFixed(2)}s, ${svg.length} bytes`);
		// Evidence for plan §14 open question #4: is a 20s default generous?
		expect(seconds).toBeLessThan(20);
	}, TEST_TIMEOUT);

	it("keeps the drawing when the block brings its own documentclass (tier 1)", async () => {
		const svg = expectRendered(
			await compile(`\\documentclass{standalone}
\\usepackage{tikz}
\\begin{document}
\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}
\\end{document}`),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("keeps the drawing for an upstream-style block (tier 2)", async () => {
		const svg = expectRendered(
			await compile(block(`\\begin{document}
\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}
\\end{document}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	/**
	 * The bug this whole project exists to fix: without the pgf driver line,
	 * pgf emits dvips PostScript specials, dvisvgm silently drops every drawn
	 * shape, and the compile still reports success. This is the negative
	 * control that proves the assertion above is meaningful.
	 *
	 * A dvisvgm with Ghostscript support converts the PostScript and hides the
	 * problem. An option Ghostscript rejects keeps it from starting, so dvisvgm
	 * behaves as if built without it. (`--no-specials=ps` has no effect in
	 * dvisvgm 3.6, and plain `--no-specials` drops the right driver's too.)
	 */
	it("negative control: the dvips driver silently drops shapes, so the driver line matters", async () => {
		vi.stubEnv("GS_OPTIONS", "-dINVALID=(");
		const withPreamble = (line: string): Promise<CompileResult> =>
			compile(`\\documentclass{standalone}
${line}
\\usepackage{tikz}
\\begin{document}
\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}
\\end{document}`);

		// The driver line the plugin adds draws the circle...
		expect(pathCount(expectRendered(await withPreamble("")))).toBeGreaterThan(0);
		// ...and overriding it with the dvips driver loses it.
		const result = await withPreamble("\\def\\pgfsysdriver{pgfsys-dvips.def}");
		const rendered = result.ok && pathCount(result.svg) > 0;
		expect(rendered).toBe(false);
	}, TEST_TIMEOUT);

	it("shows the real LaTeX error for a broken block, instead of hanging", async () => {
		const result = await compile(block(`\\begin{tikzpicture}
\\draw (0,0) -- (1,1);
\\thiscommanddoesnotexist
\\end{tikzpicture}`));
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.kind).toBe("compile-error");
		expect(result.summary).toContain("Undefined control sequence");
		expect(result.log).toContain("!");
	}, TEST_TIMEOUT);

	it("reports a missing package with an actionable hint", async () => {
		const result = await compile(block(`\\usepackage{thispackagedoesnotexist}
\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}`));
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.hint).toContain("thispackagedoesnotexist");
	}, TEST_TIMEOUT);

	it("fails loudly when a block produces more than one page, instead of dropping page 2", async () => {
		// dvisvgm converts page 1 only and exits 0 ("1 of 2 pages converted").
		const result = await compile(`\\documentclass[tikz]{standalone}
\\begin{document}
\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}
\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}
\\end{document}`);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.kind).toBe("multi-page");
		expect(result.summary).toContain("2 pages");
		expect(result.hint).toContain("```tikz block");
	}, TEST_TIMEOUT);

	it("displays a 30-sample pgfplots surf, whose raw SVG nests thousands of groups", async () => {
		const svg = expectRendered(await compile(block(`\\begin{tikzpicture}
\\begin{axis}
\\addplot3[surf, samples=30, opacity=0.9, domain=-2:2] {exp(-x^2-y^2)};
\\end{axis}
\\end{tikzpicture}`)));
		const depth = (text: string): number => {
			let current = 0;
			let max = 0;
			for (const match of text.matchAll(/<(\/?)g\b[^>]*?(\/?)>/g)) {
				if (match[1]) current--;
				else if (!match[2]) max = Math.max(max, ++current);
			}
			return max;
		};
		expect(depth(svg)).toBeGreaterThan(1000);
		for (const isDark of [false, true]) {
			const started = Date.now();
			const shown = prepareSvgForDisplay(svg, "p-", "adaptive", isDark);
			// Unflattened, SVGO took 5.8 s here and left it 837 deep.
			expect(depth(shown)).toBeLessThan(16);
			expect(Date.now() - started).toBeLessThan(3000);
			// Every facet survives (one path each, plus axes and ticks).
			expect(pathCount(shown)).toBeGreaterThan(29 * 29);
		}
	}, TEST_TIMEOUT);

	it("compiles a \\usetikzlibrary written over two lines", async () => {
		expectRendered(await compile(block(`\\usetikzlibrary{arrows.meta,
positioning}
\\begin{tikzpicture}\\node (a) {A}; \\node[right=of a] {B};\\end{tikzpicture}`)));
	}, TEST_TIMEOUT);

	it("compiles \\DeclareMathOperator in a bare snippet", async () => {
		expectRendered(await compile(block(`\\DeclareMathOperator{\\tr}{tr}
\\begin{tikzpicture}\\node {$\\tr A$};\\end{tikzpicture}`)));
	}, TEST_TIMEOUT);

	it("turns dvisvgm's exit code into its own error line and a hint", async () => {
		const result = await compile(block(`\\begin{tikzpicture}\\node[font=\\scriptsize\\color{red}] {A}; \\draw (0,0)--(1,0);\\end{tikzpicture}`));
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.kind).toBe("dvisvgm-error");
		expect(result.summary).toContain("missing closing tag");
		expect(result.hint).toContain("text=<colour>");
	}, TEST_TIMEOUT);

	it("gives actionable hints for the most common missing-library and MathJax mistakes", async () => {
		const cases: [string, string][] = [
			["\\begin{tikzpicture}\\node at (0,0) {$x \\lt 1$};\\end{tikzpicture}", "`<` and `>`"],
			["\\begin{tikzpicture}\\node (a) {A}; \\node[right=of a] {B};\\end{tikzpicture}", "positioning"],
			["\\begin{tikzpicture}\\node[diamond, draw] {A};\\end{tikzpicture}", "shapes.geometric"],
			["\\begin{tikzpicture}\\draw[-{Stealth}] (0,0)--(1,0);\\end{tikzpicture}", "arrows.meta"],
		];
		for (const [source, expected] of cases) {
			const result = await compileTikz({
				source,
				preamble: "\\usepackage{tikz}\n\\usepackage{amsmath}",
				// Just this preamble: a retry with the heavy packages would load
				// arrows.meta (through tikz-cd) and hide the case under test.
				packages: "none",
				engine: "dvilualatex",
				timeoutMs: 30_000,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.hint).toContain(expected);
		}
	}, TEST_TIMEOUT * 2);

	it("loads a heavy package only for blocks that use it", async () => {
		const plain = expectRendered(await compile(block("\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}")));
		expect(plain).toContain("<svg");
		const result = await compile(block("\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}"));
		expect(result.tex).not.toContain("{pgfplots}");
		expect(result.tex).not.toContain("{circuitikz}");
	}, TEST_TIMEOUT);

	it("retries with every heavy package when a block fails without one it was not seen to use", async () => {
		// `to[twoport]` is circuitikz, but not one of the components detection
		// looks for: the first compile fails, the retry with all packages works.
		const result = await compile(block(`\\begin{tikzpicture}
\\draw (0,0) to[twoport] (2,0);
\\end{tikzpicture}`));
		expectRendered(result);
		expect(result.tex).toContain("\\usepackage{circuitikz}");
		expect(result.tex).toContain("\\usepackage{pgfplots}");
	}, TEST_TIMEOUT);

	it("reports the error of the full-package compile when the retry fails too", async () => {
		const result = await compile(block("\\begin{tikzpicture}\\thiscommanddoesnotexist\\end{tikzpicture}"));
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.summary).toContain("Undefined control sequence");
		expect(result.tex).toContain("\\usepackage{pgfplots}");
	}, TEST_TIMEOUT);

	it("times out and kills the process instead of hanging", async () => {
		const started = Date.now();
		const result = await compile(block(`\\begin{tikzpicture}
\\foreach \\i in {1,...,10000}{\\draw (0,0) circle (1);}
\\end{tikzpicture}`), { timeoutMs: 250 });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.kind).toBe("timeout");
		expect(result.hint).toContain("timeout");
		// The whole point: it must come back promptly, not hang.
		expect(Date.now() - started).toBeLessThan(15_000);
	}, TEST_TIMEOUT);

	it("reports a missing binary with an actionable hint", async () => {
		const result = await compile(block(`\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}`), {
			enginePath: "/nonexistent/dvilualatex",
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.kind).toBe("binary-not-found");
		expect(result.hint).toContain("settings");
	}, TEST_TIMEOUT);

	it("blocks \\write18 while shell escape is off (the default)", async () => {
		const canary = path.join(os.tmpdir(), `tikz-canary-${randomUUID()}`);
		const result = await compile(block(`\\begin{tikzpicture}
\\draw (0,0) -- (1,1);
\\immediate\\write18{touch ${canary}}
\\end{tikzpicture}`), { allowShellEscape: false });
		expect(fs.existsSync(canary)).toBe(false);
		expect(result.ok).toBe(true);
	}, TEST_TIMEOUT);

	/**
	 * Positive control for the test above: it proves the canary would have been
	 * created had the opt-in been on, so "file absent" really does mean
	 * "blocked" rather than "test written wrong".
	 */
	it("positive control: shell escape runs the command once opted in", async () => {
		const canary = path.join(os.tmpdir(), `tikz-canary-${randomUUID()}`);
		await compile(block(`\\begin{tikzpicture}
\\draw (0,0) -- (1,1);
\\immediate\\write18{touch ${canary}}
\\end{tikzpicture}`), { allowShellEscape: true });
		const created = fs.existsSync(canary);
		if (created) fs.rmSync(canary, { force: true });
		expect(created).toBe(true);
	}, TEST_TIMEOUT);
});

describe.skipIf(!RUN)("engine matrix", () => {
	it("LuaLaTeX (the default) renders shapes", async () => {
		const svg = expectRendered(
			await compile(block(`\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}`), {
				engine: "dvilualatex",
			}),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("LaTeX renders the same shapes", async () => {
		const svg = expectRendered(
			await compile(block(`\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}`), {
				engine: "latex",
			}),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("accepts package options for a package the default preamble also loads", async () => {
		// The default preamble loads circuitikz without options. Loading it
		// again *with* options afterwards is an "Option clash"; the block's own
		// packages therefore have to come first.
		const svg = expectRendered(
			await compile(
				block(`\\usepackage[american]{circuitikz}
\\begin{circuitikz}
\\draw (0,0) to[R] (2,0);
\\end{circuitikz}`),
			),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("reads absolute paths, since no openin_any restriction is applied (issue #4)", async () => {
		// openin_any=p broke luaotfload on TeX Live <= 2025 and is a no-op from
		// 2026, so the plugin no longer sets it (AGENTS.md rule 8). An absolute
		// \input therefore works, like in any ordinary TeX run.
		const input = path.join(os.tmpdir(), `tikz-input-${randomUUID()}.tex`);
		fs.writeFileSync(input, "INPUT-MARKER");
		try {
			const result = await compile(`\\begin{tikzpicture}\\node{\\input{${input}}};\\end{tikzpicture}`);
			expect(result.ok).toBe(true);
		} finally {
			fs.rmSync(input, { force: true });
		}
	}, TEST_TIMEOUT);

	it("renders a diagram that loads a TikZ library", async () => {
		const svg = expectRendered(
			await compile(block(`\\usetikzlibrary{calc}\n\\begin{tikzpicture}\\draw (0,0)--($(1,1)+(1,0)$);\\end{tikzpicture}`)),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("treats a commented-out \\documentclass as a comment", async () => {
		const svg = expectRendered(
			await compile(
				block(`% \\documentclass{article}
\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}`),
			),
		);
		expect(pathCount(svg)).toBeGreaterThan(0);
	}, TEST_TIMEOUT);

	it("LuaLaTeX loads OpenType fonts via fontspec, which plain LaTeX cannot", async () => {
		// `\usepackage` in a bare block is hoisted into the preamble, so this
		// also exercises that path end to end. The font is loaded by file name
		// and is part of TeX Live, MacTeX and MiKTeX, so no system font is needed.
		const body = `\\usepackage{fontspec}
\\begin{tikzpicture}\\node[font=\\fontspec{lmsans10-regular.otf}]{OpenType font};\\end{tikzpicture}`;

		const lua = await compile(body, { engine: "dvilualatex" });
		expectRendered(lua);

		const latex = await compile(body, { engine: "latex" });
		expect(latex.ok).toBe(false);
		if (!latex.ok) expect(latex.hint).toContain("LuaLaTeX");
	}, TEST_TIMEOUT);

	/**
	 * The PDF route is documented as an opt-in fallback (plan §6.2): on
	 * Ghostscript >= 9.52 `dvisvgm --pdf` can drop vector objects, and some
	 * dvisvgm builds have no working PDF backend at all. Either outcome is
	 * acceptable; a hang or a bare crash is not.
	 */
	it("pdfLaTeX either renders or fails with an actionable message", async () => {
		const result = await compile(block(`\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}`), {
			engine: "pdflatex",
		});
		if (result.ok) {
			expect(result.svg).toContain("<svg");
			return;
		}
		expect(result.summary.length).toBeGreaterThan(0);
		expect(result.log.length).toBeGreaterThan(0);
		console.log(`[M1] pdflatex route: ${result.kind} — ${result.summary}`);
	}, TEST_TIMEOUT);
});
