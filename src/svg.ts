/**
 * Pure SVG post-processing. No `import "obsidian"`, so every transform here is
 * unit-testable.
 *
 * Lives apart from `render.ts` (which is the Obsidian wiring) so the string
 * transforms can be tested without the `Plugin` lifecycle — a small, deliberate
 * deviation from the file layout in plan §11, recorded there.
 */

// The platform-agnostic build: the package default (`lib/svgo-node.js`)
// requires `fs`, `os`, `path` and `url` for config-file loading, which this
// plugin never uses and which do not exist on mobile.
import { optimize } from "svgo/lib/svgo";
import type { CustomPlugin } from "svgo";
import type { XastChild, XastParent } from "svgo/lib/types";

/** How diagram colours are made to work on both a light and a dark theme. */
export type ColorAdaptation =
	/** Mirror the lightness of every colour when the theme is dark. */
	| "adaptive"
	/** Leave colours alone; dark mode puts the diagram on a light panel. */
	| "light-canvas"
	/** Never touch colours. */
	| "off";

// ---------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------

interface Rgb {
	r: number;
	g: number;
	b: number;
}

/** Parses `#rgb` / `#rrggbb` (with or without the hash). Returns null otherwise. */
export function parseHexColor(value: string): Rgb | null {
	const hex = value.startsWith("#") ? value.slice(1) : value;
	if (hex.length === 3) {
		const parts = [...hex].map((char) => Number.parseInt(char + char, 16));
		if (parts.some((part) => Number.isNaN(part))) return null;
		return { r: parts[0], g: parts[1], b: parts[2] };
	}
	if (hex.length === 6) {
		const r = Number.parseInt(hex.slice(0, 2), 16);
		const g = Number.parseInt(hex.slice(2, 4), 16);
		const b = Number.parseInt(hex.slice(4, 6), 16);
		if ([r, g, b].some((part) => Number.isNaN(part))) return null;
		return { r, g, b };
	}
	return null;
}

interface Hsl {
	/** 0..1 */
	h: number;
	/** 0..1 */
	s: number;
	/** 0..1 */
	l: number;
}

export function rgbToHsl({ r, g, b }: Rgb): Hsl {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) / 2;
	const delta = max - min;

	if (delta === 0) return { h: 0, s: 0, l };

	const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	let h: number;
	if (max === rn) h = ((gn - bn) / delta + (gn < bn ? 6 : 0)) / 6;
	else if (max === gn) h = ((bn - rn) / delta + 2) / 6;
	else h = ((rn - gn) / delta + 4) / 6;
	return { h, s, l };
}

export function hslToRgb({ h, s, l }: Hsl): Rgb {
	if (s === 0) {
		const value = Math.round(l * 255);
		return { r: value, g: value, b: value };
	}
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const channel = (offset: number): number => {
		let t = offset;
		if (t < 0) t += 1;
		if (t > 1) t -= 1;
		if (t < 1 / 6) return p + (q - p) * 6 * t;
		if (t < 1 / 2) return q;
		if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
		return p;
	};
	return {
		r: Math.round(channel(h + 1 / 3) * 255),
		g: Math.round(channel(h) * 255),
		b: Math.round(channel(h - 1 / 3) * 255),
	};
}

/** `#rrggbb`, lowercase, clamped. */
export function toHex({ r, g, b }: Rgb): string {
	const part = (value: number): string =>
		Math.max(0, Math.min(255, Math.round(value)))
			.toString(16)
			.padStart(2, "0");
	return `#${part(r)}${part(g)}${part(b)}`;
}

/** sRGB channel (0..255) to linear light (0..1). */
function toLinear(channel: number): number {
	const c = channel / 255;
	return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function fromLinear(value: number): number {
	const c = Math.max(0, Math.min(1, value));
	return (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255;
}

/** WCAG relative luminance (0 = black, 1 = white). */
export function relativeLuminance({ r, g, b }: Rgb): number {
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG contrast ratio between two relative luminances. */
function contrastRatio(a: number, b: number): number {
	const hi = Math.max(a, b);
	const lo = Math.min(a, b);
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * Mirror lightness (`l -> 1 - l`) while keeping hue and saturation.
 *
 * This is the base dark-mode transform, and the reason it is a mirror rather
 * than a "brighten dark colours" rule: a diagram is authored against a light
 * page, so every colour's lightness encodes its intended contrast with that
 * page. Mirroring preserves those relationships *between* colours, which
 * matters because the same colour can be ink or a background:
 *
 *   - a near-white box and the black text inside it mirror to a near-black box
 *     and light text — still readable, whereas brightening only the text would
 *     have produced light-on-light (the bug this replaced);
 *   - `red!70!black` ink, invisible on a dark page, mirrors to a light red;
 *   - mid-tones such as pure `red`/`green`/`blue` (l = 0.5) are unchanged.
 */
export function mirrorLightness(colour: Rgb): Rgb {
	const { h, s, l } = rgbToHsl(colour);
	return hslToRgb({ h, s, l: 1 - l });
}

/** Contrast every diagram element is entitled to on a dark page (WCAG AA for graphics). */
const MIN_CONTRAST = 3;

/** Relative luminance of a typical dark theme background (`#1e1e1e`). */
const DARK_PAGE_LUMINANCE = 0.013;

/** Relative luminance of a typical light theme background (white). */
const LIGHT_PAGE_LUMINANCE = 1;

/**
 * Mixes a colour toward white in linear light until it reaches `targetLuminance`.
 *
 * Linear-light luminance is a linear function of the mix factor, so this is a
 * closed form rather than a search. Hue is preserved exactly; only saturation
 * falls, which is the price of making a saturated colour bright.
 */
function liftToLuminance(colour: Rgb, targetLuminance: number): Rgb {
	const current = relativeLuminance(colour);
	if (current >= targetLuminance) return colour;
	const t = (targetLuminance - current) / (1 - current);
	return {
		r: fromLinear(toLinear(colour.r) + (1 - toLinear(colour.r)) * t),
		g: fromLinear(toLinear(colour.g) + (1 - toLinear(colour.g)) * t),
		b: fromLinear(toLinear(colour.b) + (1 - toLinear(colour.b)) * t),
	};
}

/** The typical dark theme background (`#1e1e1e`), where white ends up. */
const DARK_PAGE: Rgb = { r: 30, g: 30, b: 30 };

/**
 * Ink on a dark page: mirror the lightness, then make sure the result is
 * actually visible.
 *
 * Mirroring alone is not enough, and this is measured rather than theoretical.
 * HSL lightness is not perceived brightness, so a saturated colour can mirror
 * to something far darker than its counterpart. `blue!70` (`#4c4cff`) sits at
 * 5.55:1 against a white page, but its mirror `#0000b3` is only 1.31:1 against
 * `#1e1e1e` — mirroring would have made a perfectly legible curve nearly
 * invisible. So anything that was legible on the light page is lifted until it
 * clears {@link MIN_CONTRAST} on the dark one. Colours below that on white
 * (pure green and yellow, say) keep the mirror, which for them is bright.
 */
function adaptInk(colour: Rgb): Rgb {
	const original = relativeLuminance(colour);
	const mirrored = mirrorLightness(colour);

	if (contrastRatio(original, LIGHT_PAGE_LUMINANCE) < MIN_CONTRAST) return mirrored;

	if (contrastRatio(relativeLuminance(mirrored), DARK_PAGE_LUMINANCE) >= MIN_CONTRAST) {
		return mirrored;
	}

	const target = MIN_CONTRAST * (DARK_PAGE_LUMINANCE + 0.05) - 0.05;
	return liftToLuminance(mirrored, target);
}

/**
 * The dark-page colour for one source colour.
 *
 * Colours that were legible on the light page are ink: {@link adaptInk}.
 *
 * The rest (below {@link MIN_CONTRAST} on white) are backgrounds, masks,
 * highlights and deliberately subtle strokes, and nearly all of them are tints
 * of white: xcolor's `blue!12` is literally 12% blue mixed into white. So each
 * is split into the ink it carries and the white it is diluted with —
 * `colour = α·ink + (1 − α)·white`, taking as much white as the colour holds —
 * and rebuilt over the dark page instead: `α·adaptInk(ink) + (1 − α)·page`.
 * This is how a translucent fill behaves, and it is what a tint means:
 *
 *   - white (α = 0) lands exactly on the page, so a `fill=white` label mask or
 *     Venn cutout disappears into it instead of showing as a black sticker;
 *   - `blue!12` becomes a faint blue card just *above* the page, and
 *     `#f0f0f0` a barely lighter panel — a 1.14:1 panel on white must not turn
 *     into a grey slab, and must not read as a hole either;
 *   - colours with no white in them (pure green, yellow, cyan: α = 1) are
 *     plain ink and come out exactly as before.
 *
 * The plain mirror this replaces for tints sent white to black and every
 * pastel below the page colour (38 of the dark-mode defects in a 593-diagram
 * vault audit). Two simpler fixes were tried and rejected: mirroring onto
 * `[page, 1]` in HSL kept full saturation and made pale yellow `#ffffc0` a
 * 3.4:1 olive slab, and lifting the mirror to its original contrast turned
 * ghost-white `#f8f8ff` into navy `#000084`.
 */
export function adaptForDarkPage(colour: Rgb): Rgb {
	if (contrastRatio(relativeLuminance(colour), LIGHT_PAGE_LUMINANCE) >= MIN_CONTRAST) {
		return adaptInk(colour);
	}

	const white = Math.min(colour.r, colour.g, colour.b) / 255;
	const alpha = 1 - white;
	if (alpha < 1e-6) return { ...DARK_PAGE };
	const ink = adaptInk({
		r: ((colour.r / 255 - white) / alpha) * 255,
		g: ((colour.g / 255 - white) / alpha) * 255,
		b: ((colour.b / 255 - white) / alpha) * 255,
	});
	return {
		r: alpha * ink.r + (1 - alpha) * DARK_PAGE.r,
		g: alpha * ink.g + (1 - alpha) * DARK_PAGE.g,
		b: alpha * ink.b + (1 - alpha) * DARK_PAGE.b,
	};
}

/**
 * Matches a colour literal in a colour-bearing position only — after
 * `fill`/`stroke`/`stop-color`/`flood-color`/`color` and either `=` (attribute)
 * or `:` (style declaration).
 *
 * Scoping it this way is what keeps the transform safe: `url(#g0-54)` inside a
 * `fill`, `fill-rule`, and `stroke-width` are all untouched, so a font id that
 * happens to look like a hex colour can never be rewritten.
 *
 * The `(\s*)` group after the optional quote is not cosmetic: dvisvgm writes
 * gradient stops as `stop-color=' #000 '`, with the whitespace *inside* the
 * quotes. Without allowing for it every `<stop>` is skipped, which silently
 * leaves gradients (ball shadings, colormaps, fadings) untranslated — caught by
 * comparing the rendered showcase against the compiled SVG.
 */
const COLOR_LITERAL =
	/((?:fill|stroke|stop-color|flood-color|color)\s*[:=]\s*)(['"]?)(\s*)(#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3}))(?![0-9a-fA-F])/g;

/**
 * Adapts diagram colours for a dark page.
 *
 * Pure black becomes `currentColor` so axes, arrows and glyphs take the theme's
 * own text colour (which a theme tunes for contrast) instead of a hard white.
 * Everything else goes through {@link adaptForDarkPage}.
 *
 * **Not** a verbatim port of upstream's `colorSVGinDarkMode`, and it cannot be.
 * Upstream matched `("#000"|"black")` — *double*-quoted values, because TikZJax
 * emitted `fill="black"`. dvisvgm emits single-quoted short forms (`fill='#000'`)
 * which that pattern never matches, so a straight port would leave every
 * diagram black-on-black. Worse, matching only exact black and white — whatever
 * the quoting — is structurally unable to handle tints and greys: `red!70!black`
 * ink, `gray` axes and `fill=gray!12` boxes all fall through, and a near-white
 * box keeps its light fill while its black text is remapped to the light text
 * colour, i.e. light-on-light. See plan §16.13.
 */
export function adaptColorsForDarkMode(svg: string): string {
	return svg.replace(
		COLOR_LITERAL,
		(match, prefix: string, quote: string, space: string, hex: string) => {
			const rgb = parseHexColor(hex);
			if (!rgb) return match;
			if (rgb.r === 0 && rgb.g === 0 && rgb.b === 0) {
				return `${prefix}${quote}${space}currentColor`;
			}
			return `${prefix}${quote}${space}${toHex(adaptForDarkPage(rgb))}`;
		},
	);
}

// ---------------------------------------------------------------------------
// Sanitising and namespacing
// ---------------------------------------------------------------------------

/**
 * Removes anything in the SVG that could execute or load code.
 *
 * The diagram text is untrusted vault content, and dvisvgm will pass through
 * `\special{dvisvgm:raw ...}` output, so a shared or synced vault could
 * otherwise smuggle markup into the note. Injected via `innerHTML`, a
 * `<script>` would not run, but event handlers and `<foreignObject>` would.
 * dvisvgm never emits any of the removed constructs, so this cannot affect
 * legitimate output.
 */
export function sanitizeSvg(svg: string): string {
	return svg
		// Processing instructions can pull in external stylesheets, and a
		// DOCTYPE can carry entity definitions; neither is ever emitted by
		// dvisvgm, and both are pointless once the SVG is inlined in HTML.
		.replace(/<\?[\s\S]*?\?>/g, "")
		.replace(/<!DOCTYPE[\s\S]*?>/gi, "")
		.replace(
			/<\s*(script|foreignObject|iframe|object|embed|handler)\b[\s\S]*?<\s*\/\s*\1\s*>/gi,
			"",
		)
		.replace(/<\s*(script|foreignObject|iframe|object|embed|handler)\b[^>]*\/?>/gi, "")
		.replace(/\s(on[a-z]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
		.replace(/javascript\s*:/gi, "");
}

/**
 * Namespaces every id (and every reference to it) with a per-diagram prefix.
 *
 * dvisvgm derives ids deterministically from font and character indices
 * (`g0-54`, `g0-72`, ...), so two diagrams rendered in the same document
 * reliably define the same ids. Since `<use xlink:href="#g0-54">` resolves
 * document-wide, the second diagram would draw the *first* diagram's glyph —
 * wrong glyphs, silently. Prefixing makes each diagram's ids unique.
 *
 * Every pattern below is quote/paren-delimited, so an id that is a prefix of
 * another id cannot be matched partially.
 */
export function prefixSvgIds(svg: string, prefix: string): string {
	const ids = new Set<string>();
	const idPattern = /\bid\s*=\s*(['"])([^'"]+)\1/g;
	let match: RegExpExecArray | null;
	while ((match = idPattern.exec(svg)) !== null) {
		ids.add(match[2]);
	}
	if (ids.size === 0) return svg;

	// One pass over the document instead of one per id: pgfplots output can
	// define thousands of glyph ids, and a replace-per-id is quadratic.
	const reference =
		/(\bid\s*=\s*)(['"])([^'"]+)\2|(\bhref\s*=\s*)(['"])#([^'"]+)\5|url\(\s*(['"]?)#([^'")\s]+)\7\s*\)/gi;
	return svg.replace(
		reference,
		(
			whole: string,
			idAttr: string | undefined,
			idQuote: string | undefined,
			idValue: string | undefined,
			hrefAttr: string | undefined,
			hrefQuote: string | undefined,
			hrefValue: string | undefined,
			urlQuote: string | undefined,
			urlValue: string | undefined,
		) => {
			if (idAttr !== undefined && idValue !== undefined && ids.has(idValue)) {
				return `${idAttr}${idQuote}${prefix}${idValue}${idQuote}`;
			}
			if (hrefAttr !== undefined && hrefValue !== undefined && ids.has(hrefValue)) {
				return `${hrefAttr}${hrefQuote}#${prefix}${hrefValue}${hrefQuote}`;
			}
			if (urlValue !== undefined && ids.has(urlValue)) {
				return `url(${urlQuote}#${prefix}${urlValue}${urlQuote})`;
			}
			return whole;
		},
	);
}

/** Elements dvisvgm / PGF can legitimately produce. Everything else is dropped. */
const ALLOWED_ELEMENTS = new Set([
	"svg", "g", "defs", "use", "symbol", "title", "desc",
	"path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
	"text", "tspan",
	"clipPath", "mask", "pattern", "marker",
	"linearGradient", "radialGradient", "stop",
	"image",
	"filter", "feBlend", "feColorMatrix", "feComposite", "feFlood",
	"feGaussianBlur", "feMerge", "feMergeNode", "feOffset",
]);

/** Elements whose text content is rendered or harmless; text elsewhere is dropped. */
const TEXT_PARENTS = new Set(["text", "tspan", "title", "desc"]);

const DATA_IMAGE_HREF = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

// Keep the paint and geometry that dvisvgm emits. Reject escapes, comments,
// indirect values and unknown functions rather than interpreting arbitrary CSS.
const LOCAL_PAINT = /url\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi;
const DRAWING_FUNCTION = /\b(?:rgba?|hsla?|translate|rotate|scale|matrix|skewX|skewY)\(\s*[-+.\dEe,%\s/]+\)/gi;
const STYLE_PROPERTIES = new Set([
	"color", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-dasharray",
	"stroke-dashoffset", "stroke-linejoin", "stroke-linecap", "stroke-miterlimit", "stroke-opacity",
	"stop-color", "stop-opacity", "flood-color", "flood-opacity", "opacity", "clip-path", "clip-rule",
	"font-family", "font-size", "font-style", "font-weight", "text-anchor", "visibility",
]);

function safeDrawingValue(value: string): boolean {
	if (/\\|\/\*|@|(?:java|vb)script\s*:|-moz-binding|behavior\s*:/i.test(value)) return false;
	if (!value.includes("(")) return true;
	return !value.replace(LOCAL_PAINT, "").replace(DRAWING_FUNCTION, "").includes("(");
}

function safeAttribute(element: string, name: string, value: string): boolean {
	if (/^on/i.test(name)) return false;
	if (name === "xmlns") return value === "http://www.w3.org/2000/svg";
	if (name === "xmlns:xlink") return value === "http://www.w3.org/1999/xlink";
	if (name === "href" || name === "xlink:href") {
		return /^#[\w.:-]+$/.test(value) || (element === "image" && DATA_IMAGE_HREF.test(value));
	}
	// Drop other namespace bindings and their attributes together, including
	// alternate names for XLink. Never honour a base URL from the diagram.
	if (name.includes(":") && name !== "xml:space" && name !== "xml:lang") return false;
	if (name.toLowerCase() === "style") {
		if (!value.split(";").every((declaration) => {
			const key = declaration.split(":", 1)[0].trim().toLowerCase();
			return !declaration.trim() || STYLE_PROPERTIES.has(key);
		})) return false;
	}
	return safeDrawingValue(value);
}

/**
 * Allowlist sanitiser, run on the parsed SVGO AST rather than on the raw
 * string. A string blocklist can always be sidestepped by markup the regexes do
 * not anticipate (`<image href="x"/onerror="…"/>` is one such case); a parsed
 * tree can only contain what the parser understood, and this keeps only the
 * element set dvisvgm produces plus attributes that cannot execute or fetch.
 */
const sanitizeTreePlugin: CustomPlugin = {
	name: "tikzSanitize",
	fn: () => ({
		doctype: { enter: (node, parent) => dropChild(node, parent) },
		instruction: { enter: (node, parent) => dropChild(node, parent) },
		cdata: { enter: (node, parent) => dropChild(node, parent) },
		text: {
			enter: (node, parent) => {
				if (parent.type !== "element" || !TEXT_PARENTS.has(parent.name)) dropChild(node, parent);
			},
		},
		element: {
			enter: (node, parent) => {
				if (!ALLOWED_ELEMENTS.has(node.name)) {
					dropChild(node, parent);
					return;
				}
				for (const [name, value] of Object.entries(node.attributes)) {
					if (!safeAttribute(node.name, name, value)) delete node.attributes[name];
				}
			},
		},
	}),
};

function dropChild(node: XastChild, parent: XastParent): void {
	parent.children = parent.children.filter((child) => child !== node);
}

// ---------------------------------------------------------------------------
// Flattening runaway group nesting
// ---------------------------------------------------------------------------

/**
 * Presentation attributes of *inherited* properties. A `<g>` carrying only
 * these means exactly the same as handing each of them to its children that
 * do not set their own, so such a group can be dissolved without changing a
 * pixel.
 *
 * Deliberately absent: `opacity`, `clip-path`, `mask` and `filter` apply to
 * the group composited as a whole (two overlapping children under
 * `opacity=0.5` do not show through each other), and `transform`, `id`,
 * `class` and `style` change geometry, references or the cascade.
 */
const INHERITED_PRESENTATION = new Set([
	"fill", "fill-opacity", "fill-rule",
	"stroke", "stroke-opacity", "stroke-width", "stroke-linecap", "stroke-linejoin",
	"stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset",
]);

/**
 * Nesting at or below which an SVG is left exactly as dvisvgm wrote it.
 * Ordinary diagrams stay well under it (the deepest of 593 diagrams in a real
 * vault that did not use `surf` was 18), so only runaway output is ever
 * restructured.
 */
export const FLATTEN_DEPTH_THRESHOLD = 32;

function isFlattenableGroup(node: XastChild): boolean {
	return (
		node.type === "element" &&
		node.name === "g" &&
		Object.keys(node.attributes).every((name) => INHERITED_PRESENTATION.has(name))
	);
}

/** Deepest `<g>`-in-`<g>` nesting, measured without recursion. */
export function maxGroupDepth(root: XastParent): number {
	let max = 0;
	const stack: [XastParent, number][] = [[root, 0]];
	while (stack.length > 0) {
		const [node, depth] = stack.pop() as [XastParent, number];
		for (const child of node.children) {
			if (child.type !== "element") continue;
			const childDepth = child.name === "g" ? depth + 1 : depth;
			if (childDepth > max) max = childDepth;
			stack.push([child, childDepth]);
		}
	}
	return max;
}

/**
 * Dissolves every pure-presentation `<g>` (see {@link INHERITED_PRESENTATION})
 * below the document or a rendered container, handing its attributes to its
 * children unless they set their own. Iterative, so a nesting depth in the
 * thousands is no problem.
 *
 * Why this exists: pgfplots `surf` through `pgfsys-dvisvgm.def` opens three or
 * four colour/opacity groups per facet and closes none of them until the plot
 * ends, so a 30-sample surface nests 3,377 groups deep. SVGO's
 * `collapseGroups` cannot help (each group holds a facet *and* the next
 * group), and its recursive passes took 5.8 s of main-thread time on that
 * file, on every render and theme switch, still leaving it 837 deep in the
 * DOM. Flattened, the same file takes about 1 s and is 3 levels deep.
 *
 * Paint order is preserved: children are spliced in place of their group.
 * Contents of `<defs>`, `<clipPath>`, `<mask>`, `<pattern>`, `<marker>` and
 * `<symbol>` are not touched.
 */
export function flattenPresentationGroups(root: XastParent): void {
	const containers: XastParent[] = [root];
	while (containers.length > 0) {
		const parent = containers.pop() as XastParent;
		const flat: XastChild[] = [];
		// Reversed, so `pop()` yields children in document order.
		const pending = [...parent.children].reverse();
		while (pending.length > 0) {
			const node = pending.pop() as XastChild;
			if (node.type === "element" && isFlattenableGroup(node)) {
				const inherited = Object.entries(node.attributes);
				for (let i = node.children.length - 1; i >= 0; i--) {
					const child = node.children[i];
					if (child.type === "element") {
						for (const [name, value] of inherited) {
							if (!(name in child.attributes)) child.attributes[name] = value;
						}
					}
					pending.push(child);
				}
				continue;
			}
			flat.push(node);
			if (node.type === "element" && (node.name === "g" || node.name === "svg")) {
				containers.push(node);
			}
		}
		parent.children = flat;
	}
}

/**
 * Runs first, on the tree SVGO's (non-recursive) parser built, so none of the
 * recursive passes after it ever see the runaway depth. A no-op below
 * {@link FLATTEN_DEPTH_THRESHOLD}. Returns no visitor: the work is done here.
 */
const flattenDeepGroupsPlugin: CustomPlugin = {
	name: "tikzFlattenDeepGroups",
	fn: (root) => {
		if (maxGroupDepth(root) > FLATTEN_DEPTH_THRESHOLD) flattenPresentationGroups(root);
		return null;
	},
};

/** Thrown when the generated SVG cannot be parsed and so cannot be vetted. */
export class SvgRejectedError extends Error {
	constructor(cause: unknown) {
		super(
			`The generated SVG could not be validated: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		this.name = "SvgRejectedError";
	}
}

/**
 * Sanitise + namespace + SVGO pass, as a normal Node dependency instead of the
 * upstream plugin's browser-shimmed build (plan §9).
 *
 * `cleanupIds` stays disabled (upstream's reason: inline diagrams in one
 * document must not collide — now additionally guaranteed by
 * {@link prefixSvgIds}) and `removeViewBox` is disabled explicitly: stripping
 * the viewBox would break scaling in the reading pane. Note the SVGO v3
 * spelling `cleanupIds` — upstream's `cleanupIDs` no longer matches.
 *
 * Fails closed: the SVG is untrusted, so one SVGO cannot parse is rejected
 * with {@link SvgRejectedError} rather than being displayed unsanitised. The
 * output is re-serialised by SVGO, so it is well-formed and escaped.
 */
export function optimizeSVG(svg: string, prefix: string): string {
	try {
		const result = optimize(sanitizeSvg(svg), {
			plugins: [
				flattenDeepGroupsPlugin,
				sanitizeTreePlugin,
				{
					name: "preset-default",
					params: {
						overrides: {
							cleanupIds: false,
							removeViewBox: false,
						},
					},
				},
			],
		});
		if (typeof result.data === "string" && result.data.trim().length > 0) {
			// Prefix after XML decoding so ids and references have the same spelling.
			return prefixSvgIds(result.data, prefix);
		}
		throw new Error("the sanitiser produced no output");
	} catch (error) {
		throw new SvgRejectedError(error);
	}
}

/**
 * Full render-time pipeline: optional dark-mode colour adaptation, then
 * sanitise + namespace + optimise. Runs on the cached pre-adaptation SVG, so
 * switching themes never triggers a recompile.
 *
 * `isDark` has to be resolved by the caller (Obsidian tags `<body>` with
 * `theme-dark`); the previous design tried to stay theme-agnostic by emitting
 * only `currentColor`/`var(--background-primary)`, which is exactly what made
 * tints and greys fall through.
 */
export function prepareSvgForDisplay(
	svg: string,
	prefix: string,
	adaptation: ColorAdaptation = "off",
	isDark = false,
): string {
	const adapted = adaptation === "adaptive" && isDark ? adaptColorsForDarkMode(svg) : svg;
	return optimizeSVG(adapted, prefix);
}
