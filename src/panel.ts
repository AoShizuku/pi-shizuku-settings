// The /shizuku panel: a bottom panel in the editor slot (design_style.md §4). The first level lists the plugins
// that answered the collect request; / searches every setting (or the current plugin's settings on the second level);
// enter on a plugin lists its settings. Values change in place with ←→, or through an edit line for numbers and text.

import type { KeybindingsManager, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { col, cursorBar, fit, follow, GUTTER, onSurface, pasted, printable, titledRule } from "./draw.js";
import {
	appliesText,
	applyValue,
	changedCount,
	formatDefault,
	formatValue,
	isChanged,
	isEditable,
	isSteppable,
	isValueItem,
	itemsOf,
	matchesQuery,
	parseValue,
	shortPath,
	stepValue,
} from "./model.js";
import type { SettingItem, SettingsProvider, SettingValue } from "./protocol.js";

export type PanelResult = { kind: "close" } | { kind: "command"; command: string } | { kind: "reload" };

export interface PanelHost {
	requestRender(): void;
	readonly terminal: { readonly rows: number };
}

type Row =
	| { kind: "plugin"; key: string; provider: SettingsProvider }
	| { kind: "item"; key: string; provider: SettingsProvider; item: SettingItem; showPlugin: boolean };

/** How long a notice replaces the right label of the top edge (design_style.md §4.1). */
export const NOTICE_MS = 5000;
/** Rows under the list kept for the selected row's description, so the panel does not jump while moving. */
const DETAIL_ROWS = 3;

/** List rows shown at once: at most 10 or 40% of the terminal, never fewer than 3 (design_style.md §4.3). */
export function listRowLimit(terminalRows: number): number {
	return Math.max(3, Math.min(10, Math.floor(terminalRows * 0.4)));
}

function itemKey(provider: SettingsProvider, item: SettingItem): string {
	return `${provider.id}\u0000${item.id}`;
}

export class SettingsPanel {
	private level: "plugins" | "items" = "plugins";
	private providerId: string | undefined;
	private query = "";
	private searching = false;
	private selectedKey: string | undefined;
	/** The plugin row to come back to from its settings. */
	private pluginKey: string | undefined;
	private top = 0;
	private editing: { key: string; input: Input } | undefined;
	private notice: { text: string; color: ThemeColor; at: number } | undefined;
	private noticeTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingReload = false;
	private closed = false;
	private inflight: Promise<void> = Promise.resolve();

	constructor(
		private readonly host: PanelHost,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly providers: readonly SettingsProvider[],
		private readonly done: (result: PanelResult) => void,
		private readonly now: () => number = Date.now,
	) {}

	/** Resolves when the last value change has been answered; tests use it. */
	whenIdle(): Promise<void> {
		return this.inflight;
	}

	// ---------------------------------------------------------------- rows

	private rows(): Row[] {
		if (this.level === "items") {
			const provider = this.providers.find((entry) => entry.id === this.providerId);
			if (!provider) return [];
			const items = itemsOf(provider);
			const shown = this.query.trim() !== "" ? items.filter((item) => matchesQuery(this.query, provider, item)) : items;
			return shown.map((item) => ({ kind: "item", key: itemKey(provider, item), provider, item, showPlugin: false }));
		}
		if (this.query.trim() !== "") {
			const rows: Row[] = [];
			for (const provider of this.providers) {
				for (const item of itemsOf(provider)) {
					if (matchesQuery(this.query, provider, item)) rows.push({ kind: "item", key: itemKey(provider, item), provider, item, showPlugin: true });
				}
			}
			return rows;
		}
		return this.providers.map((provider) => ({ kind: "plugin", key: provider.id, provider }));
	}

	private selectedIndex(rows: readonly Row[]): number {
		const index = rows.findIndex((row) => row.key === this.selectedKey);
		return index >= 0 ? index : 0;
	}

	private select(rows: readonly Row[], index: number): void {
		const row = rows[Math.max(0, Math.min(rows.length - 1, index))];
		this.selectedKey = row?.key;
	}

	// ---------------------------------------------------------------- input

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.editing) return this.handleEditInput(data);
		if (this.searching) return this.handleSearchInput(data);

		const kb = this.keybindings;
		const char = printable(data);
		const rows = this.rows();
		const index = this.selectedIndex(rows);
		const row = rows[index];
		const item = row?.kind === "item" ? row.item : undefined;
		const page = Math.max(1, listRowLimit(this.host.terminal.rows) - 1);

		if (kb.matches(data, "tui.select.cancel")) {
			if (this.query) this.setQuery("");
			else if (this.level === "items") this.leavePlugin();
			else return this.close({ kind: "close" });
		} else if (char === "q") {
			return this.close({ kind: "close" });
		} else if (char === "/" || char === "、") {
			this.searching = true;
		} else if (kb.matches(data, "tui.select.up")) this.select(rows, index - 1);
		else if (kb.matches(data, "tui.select.down")) this.select(rows, index + 1);
		else if (kb.matches(data, "tui.select.pageUp")) this.select(rows, index - page);
		else if (kb.matches(data, "tui.select.pageDown")) this.select(rows, index + page);
		else if (matchesKey(data, "left") || matchesKey(data, "right")) {
			if (row?.kind === "item") {
				const value = stepValue(row.item, matchesKey(data, "left") ? -1 : 1);
				if (value !== undefined) this.apply(row.provider, row.item, value);
			} else if (row?.kind === "plugin" && matchesKey(data, "right")) this.enterPlugin(row.provider);
		} else if (kb.matches(data, "tui.select.confirm")) {
			if (row?.kind === "plugin") this.enterPlugin(row.provider);
			else if (row?.kind === "item") return this.activate(row);
		} else if (char === "r") {
			if (this.pendingReload) return this.close({ kind: "reload" });
			return;
		} else if (char === "d" || matchesKey(data, "delete")) {
			if (row?.kind === "item" && item && isValueItem(item) && isEditable(item) && isChanged(item)) this.apply(row.provider, item, item.default);
			else return;
		} else {
			return;
		}
		this.host.requestRender();
	}

	private handleSearchInput(data: string): void {
		const kb = this.keybindings;
		const rows = this.rows();
		const index = this.selectedIndex(rows);
		const page = Math.max(1, listRowLimit(this.host.terminal.rows) - 1);
		if (kb.matches(data, "tui.select.cancel")) {
			this.searching = false;
			if (this.query) this.setQuery("");
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.searching = false;
		} else if (matchesKey(data, "backspace")) {
			if (this.query) this.setQuery([...this.query].slice(0, -1).join(""));
			else this.searching = false;
		} else if (kb.matches(data, "tui.select.up")) this.select(rows, index - 1);
		else if (kb.matches(data, "tui.select.down")) this.select(rows, index + 1);
		else if (kb.matches(data, "tui.select.pageUp")) this.select(rows, index - page);
		else if (kb.matches(data, "tui.select.pageDown")) this.select(rows, index + page);
		else {
			const paste = pasted(data);
			const text = paste !== undefined ? paste.replace(/\s+/g, " ") : printable(data);
			if (text) this.setQuery(this.query + text);
			else return;
		}
		this.host.requestRender();
	}

	private handleEditInput(data: string): void {
		const editing = this.editing;
		if (!editing) return;
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.editing = undefined;
		} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const row = this.rows().find((entry) => entry.key === editing.key);
			if (row?.kind !== "item") {
				this.editing = undefined;
			} else {
				const parsed = parseValue(row.item, editing.input.getValue());
				if (!parsed.ok) {
					this.setNotice(parsed.error, "error");
				} else {
					this.editing = undefined;
					this.apply(row.provider, row.item, parsed.value);
				}
			}
		} else {
			editing.input.handleInput(data);
		}
		this.host.requestRender();
	}

	/** enter on a setting: flip or cycle a choice, open the edit line for a number or text, follow a command. */
	private activate(row: Extract<Row, { kind: "item" }>): void {
		const { item, provider } = row;
		if (item.kind === "command") return this.close({ kind: "command", command: item.command });
		if (!isEditable(item)) {
			if (item.locked) this.setNotice(`set by ${item.locked}`, "warning");
			return this.host.requestRender();
		}
		if (item.kind === "bool" || item.kind === "enum") {
			const value = stepValue(item, 1);
			if (value !== undefined) this.apply(provider, item, value);
		} else if (item.kind === "int" || item.kind === "text") {
			const value = formatValue(item);
			const input = new Input();
			input.setValue(value);
			// Put the cursor after the current value, ready to edit it (same as pi-provider's inputWith).
			(input as unknown as { cursor: number }).cursor = value.length;
			this.editing = { key: row.key, input };
		}
		this.host.requestRender();
	}

	private enterPlugin(provider: SettingsProvider): void {
		this.pluginKey = provider.id;
		this.level = "items";
		this.providerId = provider.id;
		this.query = "";
		this.searching = false;
		this.selectedKey = undefined;
		this.top = 0;
	}

	private leavePlugin(): void {
		this.level = "plugins";
		this.providerId = undefined;
		this.query = "";
		this.searching = false;
		this.selectedKey = this.pluginKey;
		this.top = 0;
	}

	private setQuery(query: string): void {
		this.query = query;
		this.selectedKey = undefined;
		this.top = 0;
	}

	private apply(provider: SettingsProvider, item: SettingItem, value: SettingValue): void {
		const run = async () => {
			const result = await applyValue(provider, item, value);
			if (this.closed) return;
			if (!result.ok) {
				this.setNotice(result.error, "error");
			} else {
				if (item.applies === "reload") this.pendingReload = true;
				const applies = appliesText(item);
				if (result.message) this.setNotice(result.message, "success");
				else if (applies) this.setNotice(`saved · ${applies}`, "success");
			}
			this.host.requestRender();
		};
		this.inflight = this.inflight.then(run, run);
	}

	private setNotice(text: string, color: ThemeColor): void {
		this.notice = { text, color, at: this.now() };
		if (this.noticeTimer) clearTimeout(this.noticeTimer);
		// Repaint once the notice has expired, so the top edge goes back to its label.
		this.noticeTimer = setTimeout(() => this.host.requestRender(), NOTICE_MS + 50);
		this.noticeTimer.unref?.();
	}

	private close(result: PanelResult): void {
		if (this.closed) return;
		this.dispose();
		this.done(result);
	}

	invalidate(): void {
		// Rendered from the providers' live items every time.
	}

	dispose(): void {
		this.closed = true;
		if (this.noticeTimer) clearTimeout(this.noticeTimer);
	}

	// ---------------------------------------------------------------- render

	render(width: number): string[] {
		const rows = this.rows();
		const index = this.selectedIndex(rows);
		this.selectedKey = rows[index]?.key;
		const selected = rows[index];

		const viewport = listRowLimit(this.host.terminal.rows);
		this.top = follow(this.top, index, viewport, rows.length);

		const lines: string[] = [this.topEdge(width, rows), ""];
		lines.push(...this.list(rows, index, width, viewport));
		lines.push("");
		const detail = this.editing ? this.editLines(width, selected) : this.detail(width, selected);
		lines.push(...detail, ...Array<string>(Math.max(0, DETAIL_ROWS - detail.length)).fill(""));
		lines.push("");
		lines.push(this.hint(selected, width));
		// No line may be wider than the terminal (design_style.md §10).
		return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
	}

	private topEdge(width: number, rows: readonly Row[]): string {
		const { theme } = this;
		const title = (text: string) => theme.bold(theme.fg("accent", text));
		const provider = this.providers.find((entry) => entry.id === this.providerId);
		const left = this.level === "items" && provider ? `${theme.fg("dim", "Settings ›")} ${title(provider.title)}` : title("Settings");

		let right: string[];
		if (this.notice && this.now() - this.notice.at < NOTICE_MS) {
			right = [theme.fg(this.notice.color, this.notice.text)];
		} else if (this.pendingReload) {
			right = [theme.fg("warning", "/reload to apply"), theme.fg("warning", "reload")];
		} else if (this.level === "items") {
			if (this.query.trim() !== "") {
				const total = provider ? itemsOf(provider).length : 0;
				right = [theme.fg("dim", `${rows.length}/${total} settings`)];
			} else {
				right = provider?.file ? [theme.fg("dim", shortPath(provider.file)), theme.fg("dim", provider.file.split(/[\\/]/).pop() ?? "")] : [];
			}
		} else if (this.query.trim() !== "") {
			const total = this.providers.reduce((sum, entry) => sum + itemsOf(entry).length, 0);
			right = [theme.fg("dim", `${rows.length}/${total} settings`)];
		} else {
			const changed = this.providers.reduce((sum, entry) => sum + changedCount(entry), 0);
			const plugins = `${this.providers.length} plugin${this.providers.length === 1 ? "" : "s"}`;
			right = [theme.fg("dim", `${plugins} · ${changed} changed`), theme.fg("dim", plugins)];
		}
		return titledRule(width, (rule) => theme.fg("borderMuted", rule), left, right);
	}

	private list(rows: readonly Row[], index: number, width: number, viewport: number): string[] {
		const { theme } = this;
		if (rows.length === 0) {
			const text =
				this.query.trim() !== ""
					? "Nothing matches."
					: this.level === "items"
						? "This plugin has no settings."
						: "No plugin exposes settings. Install Shizuku pi plugins such as pi-bettertui or pi-hud.";
			return [theme.fg("dim", `${" ".repeat(GUTTER)}${text}`)];
		}
		const shown = rows.slice(this.top, this.top + viewport);
		const columns = this.columns(rows);
		const lines = shown.map((row, offset) => {
			const isSelected = this.top + offset === index;
			const content = row.kind === "plugin" ? this.pluginRow(row.provider, isSelected, width, columns) : this.itemRow(row, isSelected, columns);
			return isSelected ? onSurface(theme, content, width) : fit(content, width);
		});
		const above = this.top;
		const below = rows.length - this.top - shown.length;
		if (above > 0 || below > 0) {
			const parts = [above > 0 ? `↑ ${above} more` : "", below > 0 ? `↓ ${below} more` : ""].filter(Boolean);
			lines.push(theme.fg("dim", `${" ".repeat(GUTTER)}${parts.join(" · ")}`));
		}
		return lines;
	}

	private columns(rows: readonly Row[]): { title: number; label: number; value: number } {
		const titles = rows.map((row) => visibleWidth(row.provider.title));
		const items = rows.flatMap((row) => (row.kind === "item" ? [row.item] : []));
		const labels = items.map((item) => visibleWidth(item.label));
		const values = items.map((item) => visibleWidth(this.valueText(item)) + 4);
		const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
		return {
			title: clamp(Math.max(0, ...titles), 6, 24),
			label: clamp(Math.max(0, ...labels), 8, 32),
			value: clamp(Math.max(0, ...values), 7, 34),
		};
	}

	private pluginRow(provider: SettingsProvider, selected: boolean, width: number, columns: { title: number }): string {
		const { theme } = this;
		const weak: ThemeColor = selected ? "muted" : "dim";
		const changed = changedCount(provider);
		const count = itemsOf(provider).length;
		const right = changed > 0 ? theme.fg("accent", `${changed} changed`) : theme.fg(weak, `${count} setting${count === 1 ? "" : "s"}`);
		const rightWidth = visibleWidth(right);
		const left = `${cursorBar(theme, selected)}${col(provider.title, columns.title)}  ${theme.fg("muted", provider.description ?? "")}`;
		return `${fit(left, Math.max(0, width - rightWidth - 2))}  ${right}`;
	}

	private itemRow(row: Extract<Row, { kind: "item" }>, selected: boolean, columns: { title: number; label: number; value: number }): string {
		const { theme } = this;
		const { item } = row;
		const weak: ThemeColor = selected ? "muted" : "dim";
		const plugin = row.showPlugin ? `${theme.fg(weak, col(row.provider.title, columns.title))}  ` : "";
		const label = col(item.label, columns.label);

		const text = this.valueText(item);
		let shownValue: string;
		if (item.locked !== undefined || item.kind === "info") shownValue = theme.fg(item.kind === "info" ? "muted" : weak, text);
		else if (item.kind === "command") shownValue = theme.fg("accent", text);
		else if (item.kind === "text" && item.value === "") shownValue = theme.fg(weak, text);
		else shownValue = text;
		const arrows = selected && isSteppable(item);
		const value = arrows ? `${theme.fg("accent", "‹")} ${shownValue} ${theme.fg("accent", "›")}` : `  ${shownValue}  `;

		const tags: string[] = [];
		if (item.locked !== undefined) tags.push(theme.fg("warning", "locked"));
		else if (isChanged(item)) tags.push(theme.fg("accent", "• changed"));
		return `${cursorBar(theme, selected)}${plugin}${label}${col(value, columns.value)}  ${tags.join(" ")}`;
	}

	private valueText(item: SettingItem): string {
		if (item.kind === "text" && item.value === "") return `(${item.placeholder ?? "empty"})`;
		if (item.kind === "command") return `open ${item.command}`;
		return formatValue(item);
	}

	private detail(width: number, row: Row | undefined): string[] {
		const { theme } = this;
		if (!row) return [];
		const content = Math.max(1, width - GUTTER);
		const pad = " ".repeat(GUTTER);
		const wrap = (text: string, max: number) => (text ? wrapTextWithAnsi(text, content).slice(0, max) : []);

		if (row.kind === "plugin") {
			const count = itemsOf(row.provider).length;
			const meta = [`${count} setting${count === 1 ? "" : "s"}`, row.provider.file ? shortPath(row.provider.file) : ""].filter(Boolean).join(" · ");
			return [...wrap(theme.fg("muted", row.provider.description ?? ""), 2).map((line) => pad + line), pad + theme.fg("dim", meta)];
		}

		const { item } = row;
		const meta: string[] = [];
		if (item.locked !== undefined) meta.push(theme.fg("warning", `set by ${item.locked}`));
		const defaultText = formatDefault(item);
		if (isChanged(item) && defaultText !== undefined) meta.push(theme.fg("dim", `default ${defaultText}`));
		if (item.kind === "int") meta.push(theme.fg("dim", `${item.min}–${item.max}`));
		const applies = appliesText(item);
		if (applies) meta.push(theme.fg("dim", applies));
		const description = wrap(theme.fg("muted", item.description ?? ""), meta.length > 0 ? 2 : 3);
		const lines = description.map((line) => pad + line);
		if (meta.length > 0) lines.push(pad + meta.join(theme.fg("dim", " · ")));
		return lines;
	}

	private editLines(width: number, row: Row | undefined): string[] {
		const { theme } = this;
		const editing = this.editing;
		if (!editing || row?.kind !== "item") return [];
		const prefix = `${" ".repeat(GUTTER)}${row.item.label}: `;
		editing.input.focused = true;
		const room = Math.max(1, width - visibleWidth(prefix));
		const field = editing.input.render(room)[0] ?? "";
		const { item } = row;
		const note =
			item.kind === "int"
				? `${item.min}–${item.max}`
				: item.kind === "text" && item.default === ""
					? `empty for ${item.placeholder ?? "the default"}`
					: "";
		return [`${prefix}${field}`, note ? `${" ".repeat(GUTTER)}${theme.fg("dim", note)}` : ""];
	}

	private hint(row: Row | undefined, width: number): string {
		const { theme } = this;
		if (this.editing) return theme.fg("dim", "enter save · esc cancel");
		if (this.searching) return `${theme.fg("dim", "search")} ${this.query}${theme.inverse(" ")}${theme.fg("dim", "  enter keep · esc clear")}`;
		const keys: string[] = ["↑↓ select"];
		if (row?.kind === "plugin") keys.push("enter open");
		if (row?.kind === "item") {
			const { item } = row;
			if (isSteppable(item)) keys.push("←→ change");
			if (isEditable(item) && (item.kind === "int" || item.kind === "text")) keys.push("enter edit");
			if (item.kind === "command") keys.push("enter open");
			if (isEditable(item) && isChanged(item)) keys.push("d default");
		}
		keys.push(this.query ? `/ search "${truncateToWidth(this.query, 24, "…")}"` : "/ search");
		if (this.pendingReload) keys.push("r reload");
		keys.push(this.query ? "esc clear" : this.level === "items" ? "esc back" : "esc close");
		// Narrow: drop keys from the front, so the way out (esc) stays readable.
		while (keys.length > 1 && visibleWidth(keys.join(" · ")) > width) keys.shift();
		return theme.fg("dim", keys.join(" · "));
	}
}
