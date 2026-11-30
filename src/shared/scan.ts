/**
 * Finds the `tikz` code blocks in a note's markdown, so the desktop can work
 * out which diagrams the shared folder should hold. Pure, so it is testable
 * and runs without Obsidian.
 *
 * It must hand back the same text Obsidian passes to the code block
 * processor, because both are hashed (after `tidyTikzSource`) into the shared
 * key. For a fence inside blockquotes or callouts, Obsidian removes only the
 * `>` markers of those quotes from each line; anything after them is code,
 * even when it starts with `>` (as the option `>=Stealth` does). So each line
 * of a fence loses at most as many markers as the opening fence line had.
 * `tidyTikzSource` trims every line, so the indentation left over does not
 * matter.
 */

import { tidyTikzSource } from "../compiler/wrapSource";

const LANGUAGE = "tikz";

/** One blockquote / callout marker at the start of a line, with any indentation. */
const QUOTE_MARKER = /^[ \t]*>[ \t]?/;

const OPENING_FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

interface OpenFence {
	char: "`" | "~";
	length: number;
	/** Quote markers in front of the opening fence: 0 outside any quote. */
	depth: number;
	isTikz: boolean;
	lines: string[];
}

/** `line` without up to `max` leading quote markers, and how many it had. */
function stripQuoteMarkers(line: string, max: number): { rest: string; depth: number } {
	let rest = line;
	let depth = 0;
	while (depth < max) {
		const marker = QUOTE_MARKER.exec(rest);
		if (!marker) break;
		rest = rest.slice(marker[0].length);
		depth++;
	}
	return { rest, depth };
}

/**
 * The info string's first word, compared case-insensitively. Matching more
 * blocks than Obsidian renders only costs an unused shared file; matching
 * fewer would let a prune delete a diagram a phone needs.
 */
function isTikzInfo(info: string): boolean {
	const word = info.trim().split(/\s+/, 1)[0] ?? "";
	return word.toLowerCase() === LANGUAGE;
}

/** Tidied sources of every `tikz` block in `markdown`, in document order. */
export function extractTikzSources(markdown: string): string[] {
	const sources: string[] = [];
	let open: OpenFence | null = null;

	for (const rawLine of markdown.split(/\r?\n/)) {
		if (open) {
			// A line with fewer markers than the fence (a lazy line) is kept
			// as it was in 1.3.0; see PLAN.md.
			const line = stripQuoteMarkers(rawLine, open.depth).rest;
			const trimmed = line.trim();
			const closing =
				trimmed.length >= open.length &&
				[...trimmed].every((char) => char === open?.char);
			if (closing) {
				if (open.isTikz) sources.push(tidyTikzSource(open.lines.join("\n")));
				open = null;
			} else {
				open.lines.push(line);
			}
			continue;
		}

		const { rest: line, depth } = stripQuoteMarkers(rawLine, Infinity);
		const match = OPENING_FENCE.exec(line);
		if (!match) continue;
		const fence = match[1] ?? "";
		const info = match[2] ?? "";
		const char = fence[0] as "`" | "~";
		// CommonMark: a backtick fence's info string cannot contain backticks.
		if (char === "`" && info.includes("`")) continue;
		open = { char, length: fence.length, depth, isTikz: isTikzInfo(info), lines: [] };
	}

	// An unclosed fence runs to the end of the document, as in CommonMark.
	if (open?.isTikz) sources.push(tidyTikzSource(open.lines.join("\n")));
	return sources;
}

/** Cheap pre-filter so the scan only reads notes that can contain a block. */
export function mayContainTikz(markdown: string): boolean {
	return /(`{3,}|~{3,})[ \t]*tikz/i.test(markdown);
}
