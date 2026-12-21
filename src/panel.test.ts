import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";

import { printable } from "./draw.js";
import { NOTICE_MS, type PanelResult, SettingsPanel } from "./panel.js";
import type { SetResult, SettingItem, SettingsProvider, SettingValue } from "./protocol.js";

/** The mock marks the background with a zero-width escape, the way the real theme does. */
const SELECTED_BG = "\x1b[41m";
const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	inverse: (text: string) => text,
	bg: (_color: string, text: string) => `${SELECTED_BG}${text}\x1b[0m`,
	getBgAnsi: (_color: string) => SELECTED_BG,
} as unknown as Theme;
const KEYS: Record<string, string> = {
	"tui.select.cancel": "\x1b",
	"tui.select.up": "\x1b[A",
	"tui.select.down": "\x1b[B",
	"tui.select.confirm": "\r",
	"tui.select.pageUp": "\x1b[5~",
	"tui.select.pageDown": "\x1b[6~",
};
const keybindings = { matches: (data: string, id: string) => KEYS[id] === data } as unknown as KeybindingsManager;
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const BACKSPACE = "\x7f";

/** A provider backed by a plain object, the way a plugin would back it with its config. */
function fakeProvider(id: string, start: SettingItem[], options: { file?: string; reject?: string } = {}) {
	let items = start.map((item) => ({ ...item }));
	const calls: Array<[string, SettingValue]> = [];
	const provider: SettingsProvider = {
		id,
		title: id,
		description: `${id} things`,
		...(options.file ? { file: options.file } : {}),
		items: () => items,
		set: (itemId, value): SetResult => {
			calls.push([itemId, value]);
			if (options.reject) return { ok: false, error: options.reject };
			items = items.map((item) => (item.id === itemId ? ({ ...item, value } as SettingItem) : item));
			return { ok: true };
		},
	};
	return { provider, calls };
}

const open: SettingsPanel[] = [];
function panel(providers: SettingsProvider[], now = () => 0) {
	const results: PanelResult[] = [];
	const view = new SettingsPanel({ requestRender: () => {}, terminal: { rows: 40 } }, theme, keybindings, providers, (result) => results.push(result), now);
	open.push(view);
	return { view, results, text: (width = 100) => view.render(width).join("\n") };
}

afterEach(() => {
	for (const view of open.splice(0)) view.dispose();
});

const toggles: SettingItem[] = [
	{ kind: "bool", id: "enabled", label: "Enabled", value: true, default: true },
	{ kind: "int", id: "lines", label: "Thinking lines", value: 3, default: 3, min: 0, max: 5, applies: "reload", description: "Rows of the thinking window." },
	{ kind: "text", id: "model", label: "Title model", value: "", default: "", placeholder: "current model" },
	{ kind: "enum", id: "format", label: "Format", value: "tool", default: "tool", values: ["tool", "text"], locked: "PI_AUTOTITLE_FORMAT" },
	{ kind: "command", id: "open", label: "Providers", command: "/provider" },
];

describe("/shizuku panel", () => {
	it("lists the plugins with their change counts, then a plugin's settings", () => {
		const a = fakeProvider("pi-bettertui", toggles, { file: "/cfg/better-tui.json" });
		const b = fakeProvider("pi-hud", [{ kind: "bool", id: "enabled", label: "Enabled", value: false, default: true }]);
		const { view, text } = panel([a.provider, b.provider]);

		const top = text();
		expect(top).toContain("Settings");
		expect(top).toContain("2 plugins · 1 changed");
		expect(top).toContain("1 changed");
		expect(top).toContain("/ search");

		view.handleInput(ENTER);
		const inside = text();
		expect(inside).toContain("Settings › pi-bettertui");
		expect(inside).toContain("/cfg/better-tui.json");
		expect(inside).toContain("‹ on ›");
		expect(inside).toContain("(current model)");
		expect(inside).toContain("locked");

		view.handleInput(ESC);
		expect(text()).toContain("2 plugins");
	});

	it("changes a value with ←→ and resets it with d", async () => {
		const a = fakeProvider("pi-bettertui", toggles);
		const { view, text } = panel([a.provider]);
		view.handleInput(ENTER);
		view.handleInput(RIGHT);
		await view.whenIdle();
		expect(a.calls).toEqual([["enabled", false]]);
		expect(text()).toContain("• changed");
		expect(text()).toContain("default on");

		view.handleInput("d");
		await view.whenIdle();
		expect(a.calls.at(-1)).toEqual(["enabled", true]);
		expect(text()).not.toContain("• changed");
	});

	it("edits a number on an edit line, rejects out-of-range input, and asks for a reload", async () => {
		const a = fakeProvider("pi-bettertui", toggles);
		const { view, text, results } = panel([a.provider]);
		view.handleInput(ENTER);
		view.handleInput(DOWN);
		view.handleInput(ENTER);
		expect(text()).toContain("enter save · esc cancel");

		view.handleInput("\x7f");
		view.handleInput("9");
		view.handleInput(ENTER);
		expect(text()).toContain("expected 0 to 5");
		expect(a.calls).toEqual([]);

		view.handleInput("\x7f");
		view.handleInput("1");
		view.handleInput(ENTER);
		await view.whenIdle();
		expect(a.calls).toEqual([["lines", 1]]);
		expect(text()).toContain("saved · applies after /reload");
		expect(text()).toContain("r reload");

		view.handleInput("r");
		expect(results).toEqual([{ kind: "reload" }]);
	});

	it("does not change a locked setting and says what locks it", () => {
		const a = fakeProvider("pi-autotitle", toggles);
		const { view, text } = panel([a.provider]);
		view.handleInput(ENTER);
		for (let i = 0; i < 3; i += 1) view.handleInput(DOWN);
		expect(text()).toContain("set by PI_AUTOTITLE_FORMAT");
		view.handleInput(RIGHT);
		view.handleInput(ENTER);
		expect(a.calls).toEqual([]);
	});

	it("closes with the command of a command row", () => {
		const a = fakeProvider("pi-provider", toggles);
		const { view, results } = panel([a.provider]);
		view.handleInput(ENTER);
		for (let i = 0; i < 4; i += 1) view.handleInput(DOWN);
		view.handleInput(ENTER);
		expect(results).toEqual([{ kind: "command", command: "/provider" }]);
	});

	it("searches every setting via / (or 、), changes and resets with d, and filters inside a plugin too", async () => {
		const a = fakeProvider("pi-bettertui", toggles);
		const b = fakeProvider("pi-hud", [{ kind: "bool", id: "enabled", label: "Enabled", value: true, default: true }]);
		const { view, text, results } = panel([a.provider, b.provider]);
		view.handleInput("/");
		for (const char of "hud en") view.handleInput(char);
		const searching = text();
		expect(searching).toContain("search hud en");
		expect(searching).toContain("1/6 settings");
		expect(searching).toContain("pi-hud");

		view.handleInput(ENTER);
		const kept = text();
		expect(kept).toContain('/ search "hud en"');
		expect(kept).toContain("esc clear");

		view.handleInput(LEFT);
		await view.whenIdle();
		expect(b.calls).toEqual([["enabled", false]]);
		expect(text()).toContain("d default");

		view.handleInput("d");
		await view.whenIdle();
		expect(b.calls.at(-1)).toEqual(["enabled", true]);

		view.handleInput(ESC);
		expect(text()).toContain("/ search");
		expect(results).toEqual([]);

		// Search works on the second level too, with 、 as a silent alias; esc peels filter → level → close.
		view.handleInput(ENTER);
		view.handleInput("、");
		for (const char of "think") view.handleInput(char);
		expect(text()).toContain("1/5 settings");
		view.handleInput(ENTER);
		expect(text()).toContain("esc clear");
		view.handleInput(ESC);
		expect(text()).toContain("esc back");
		view.handleInput("q");
		expect(results).toEqual([{ kind: "close" }]);
	});

	it("leaves search mode when backspace is pressed on an empty query", () => {
		const a = fakeProvider("pi-bettertui", toggles);
		const { view, text } = panel([a.provider]);
		view.handleInput("/");
		expect(text()).toContain("enter keep · esc clear");
		view.handleInput(BACKSPACE);
		expect(text()).toContain("/ search");
	});

	it("shows a rejected value as an error notice that expires", async () => {
		let now = 0;
		const a = fakeProvider("pi-bettertui", toggles, { reject: "cannot write better-tui.json" });
		const { view, text } = panel([a.provider], () => now);
		view.handleInput(ENTER);
		view.handleInput(RIGHT);
		await view.whenIdle();
		expect(text()).toContain("cannot write better-tui.json");
		now = NOTICE_MS + 1;
		expect(text()).not.toContain("cannot write better-tui.json");
	});

	it("keeps every line within the width and ends with the key line", () => {
		const a = fakeProvider("pi-bettertui", toggles, { file: "/a/very/long/path/to/the/config/file/better-tui.json" });
		const { view } = panel([a.provider]);
		for (const width of [20, 40, 100]) {
			const lines = view.render(width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(lines.at(-1)).toMatch(/esc close/);
		}
		view.handleInput(ENTER);
		for (const width of [12, 30]) for (const line of view.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	});

	it("says so when no plugin exposes settings", () => {
		const { view, text, results } = panel([]);
		expect(text()).toContain("No plugin exposes settings");
		view.handleInput(ESC);
		expect(results).toEqual([{ kind: "close" }]);
	});

	it("accepts xterm modifyOtherKeys shifted characters when searching", () => {
		const a = fakeProvider("pi-bettertui", toggles);
		const { view, text } = panel([a.provider]);
		view.handleInput("/");
		view.handleInput("\x1b[27;2;66~"); // Shift+B via modifyOtherKeys
		expect(text()).toContain("search B");
		expect(printable("\x1b[27;2;58~")).toBe(":");
		expect(printable("\x1b[27;5;66~")).toBeUndefined();
	});
});
