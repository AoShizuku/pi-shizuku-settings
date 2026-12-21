// Drawing helpers, copied from pi-provider/src/ui/common.ts as design_style.md §4.1 / §5 asks (one copy per
// plugin, comments included, no shared package).

import type { Theme } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Left gutter shared with the other pi plugins (pi-shizuku README.md). */
export const GUTTER = 2;

/**
 * Put a row on the selection surface. Truncation leaves a full reset inside the row, and that reset would drop
 * the background for everything after it, so the background is re-applied after each one.
 */
export function onSurface(theme: Theme, content: string, width: number, armed = false): string {
	const surface = armed ? "toolErrorBg" : "selectedBg";
	const band = theme.getBgAnsi(surface);
	return theme.bg(surface, fit(content, width).replace(/\x1b\[0m/g, `\x1b[0m${band}`));
}

/** Cut to the width and pad, so a row's surface reaches the right edge. */
export function fit(content: string, width: number): string {
	const cut = truncateToWidth(content, Math.max(0, width), "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/**
 * A titled rule, `─ left ───── right ─`, the full width (design_style.md §4.1): a bottom panel's top edge, and
 * the same shape for a divider inside a panel. Labels come in already colored; only the rule is painted here.
 * When the row is narrow the fill shrinks to one `─` first, then each right label is tried in turn (full form,
 * then shorter ones) and finally dropped, and last the left label is cut with `…`. The leading `─ ` and the
 * closing `─` always stay.
 */
export function titledRule(
	width: number,
	paint: (rule: string) => string,
	left: string,
	right: string | readonly string[] = [],
): string {
	const rule = (count: number) => paint("─".repeat(count));
	if (width < 4) return rule(Math.max(0, width));
	const leftWidth = visibleWidth(left);
	for (const label of typeof right === "string" ? [right] : right) {
		// `─ ` left ` ` fill ` ` right ` ─`
		const fill = width - leftWidth - visibleWidth(label) - 6;
		if (label && fill >= 1) return `${rule(1)} ${left} ${rule(fill)} ${label} ${rule(1)}`;
	}
	const shown = leftWidth <= width - 4 ? left : truncateToWidth(left, width - 4, "…");
	return `${rule(1)} ${shown} ${rule(width - 3 - visibleWidth(shown))}`;
}

/** Pad or cut text to a column. */
export function col(text: string, width: number, align: "left" | "right" = "left"): string {
	const cut = truncateToWidth(text, Math.max(0, width), "…");
	const pad = " ".repeat(Math.max(0, width - visibleWidth(cut)));
	return align === "left" ? cut + pad : pad + cut;
}

export function cursorBar(theme: Theme, selected: boolean, armed = false): string {
	return selected ? theme.fg(armed ? "error" : "accent", "▎ ") : "  ";
}

/** Keep `selected` inside a window of `viewport` rows starting at `top`. */
export function follow(top: number, selected: number, viewport: number, total: number): number {
	let next = Math.min(top, Math.max(0, total - viewport));
	if (selected < next) next = selected;
	if (selected >= next + viewport) next = selected - viewport + 1;
	return Math.max(0, next);
}

/** A single printable character typed (plain, Kitty CSI-u or xterm modifyOtherKeys), or undefined for control keys. */
export function printable(data: string): string | undefined {
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) return decoded;
	if (data.length === 0 || data.startsWith("\x1b")) return undefined;
	// A plain character, possibly one multi-unit grapheme.
	return [...data].every((char) => char >= " " && char !== "\x7f") ? data : undefined;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** The text of a bracketed paste, or undefined when `data` is not one. */
export function pasted(data: string): string | undefined {
	const start = data.indexOf(PASTE_START);
	if (start < 0) return undefined;
	const end = data.indexOf(PASTE_END, start);
	return data.slice(start + PASTE_START.length, end < 0 ? undefined : end);
}
