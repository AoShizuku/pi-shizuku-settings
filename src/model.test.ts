import { describe, expect, it } from "vitest";

import { applyValue, collectProviders, describeAll, findProvider, matchesQuery, parseValue, shortPath, stepValue } from "./model.js";
import { exposeSettings, SETTINGS_CHANNEL, type SettingItem, type SettingsProvider } from "./protocol.js";

function bus() {
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const listener of listeners.get(channel) ?? []) listener(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			const list = listeners.get(channel) ?? [];
			list.push(handler);
			listeners.set(channel, list);
			return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((entry) => entry !== handler));
		},
	};
}

function provider(id: string, items: SettingItem[], set: SettingsProvider["set"] = () => ({ ok: true })): SettingsProvider {
	return { id, title: id, items: () => items, set };
}

const bool: SettingItem = { kind: "bool", id: "enabled", label: "Enabled", value: true, default: true };
const level: SettingItem = { kind: "enum", id: "header", label: "Header", value: "compact", default: "compact", values: ["off", "compact"] };
const lines: SettingItem = { kind: "int", id: "thinking.lines", label: "Thinking lines", value: 5, default: 3, min: 0, max: 5 };

describe("collectProviders", () => {
	it("gathers providers registered through exposeSettings, sorted, last one per id wins", () => {
		const events = bus();
		const shutdown: Array<() => void> = [];
		const host = { events, on: (_event: "session_shutdown", handler: () => void) => void shutdown.push(handler) };
		exposeSettings(host, provider("pi-hud", []));
		exposeSettings(host, provider("pi-bettertui", []));
		const replaced = provider("pi-hud", [bool]);
		exposeSettings(host, replaced);

		const found = collectProviders(events);
		expect(found.map((entry) => entry.id)).toEqual(["pi-bettertui", "pi-hud"]);
		expect(found[1]).toBe(replaced);

		// session_shutdown takes the runtime's providers away.
		for (const handler of shutdown) handler();
		expect(collectProviders(events)).toEqual([]);
	});

	it("ignores other protocol versions and malformed providers", () => {
		const events = bus();
		events.on(SETTINGS_CHANNEL, (data) => (data as { register(value: unknown): void }).register({ id: "broken" }));
		expect(collectProviders(events)).toEqual([]);
	});
});

describe("values", () => {
	it("steps bool, enum and int, stopping int at its bounds", () => {
		expect(stepValue(bool, 1)).toBe(false);
		expect(stepValue(level, 1)).toBe("off");
		expect(stepValue(level, -1)).toBe("off");
		expect(stepValue(lines, 1)).toBeUndefined();
		expect(stepValue(lines, -1)).toBe(4);
		expect(stepValue({ ...bool, locked: "PI_X" }, 1)).toBeUndefined();
	});

	it("parses typed text per kind", () => {
		expect(parseValue(bool, "off")).toEqual({ ok: true, value: false });
		expect(parseValue(level, "OFF")).toEqual({ ok: true, value: "off" });
		expect(parseValue(lines, "2")).toEqual({ ok: true, value: 2 });
		expect(parseValue(lines, "9").ok).toBe(false);
		expect(parseValue(lines, "1.5").ok).toBe(false);
		expect(parseValue({ kind: "info", id: "i", label: "I", value: "x" }, "y").ok).toBe(false);
	});

	it("turns a throwing or locked set into an error", async () => {
		const throwing = provider("p", [bool], () => {
			throw new Error("disk full");
		});
		expect(await applyValue(throwing, bool, false)).toEqual({ ok: false, error: "disk full" });
		expect((await applyValue(throwing, { ...bool, locked: "PI_X" }, false)).ok).toBe(false);
	});
});

describe("text helpers", () => {
	it("matches every word against plugin, label, id and description", () => {
		const hud = provider("pi-bettertui", [lines]);
		expect(matchesQuery("better think", hud, lines)).toBe(true);
		expect(matchesQuery("hud", hud, lines)).toBe(false);
	});

	it("finds a plugin with or without the pi- prefix", () => {
		const list = [provider("pi-hud", [])];
		expect(findProvider(list, "hud")?.id).toBe("pi-hud");
		expect(findProvider(list, "PI-HUD")?.id).toBe("pi-hud");
	});

	it("shortens the home directory", () => {
		expect(shortPath("/home/me/.pi/agent/x.json", "/home/me")).toBe("~/.pi/agent/x.json");
		expect(shortPath("C:\\Users\\me\\x.json", "C:\\Users\\me")).toBe("~\\x.json");
		expect(shortPath("/etc/x", "/home/me")).toBe("/etc/x");
	});

	it("lists everything in plain text with defaults, locks and timing", () => {
		const text = describeAll([provider("pi-bettertui", [{ ...lines, applies: "reload" }, { ...bool, locked: "PI_X" }])]);
		expect(text).toContain("thinking.lines  5  [default 3; applies after /reload]");
		expect(text).toContain("enabled         on  [set by PI_X]");
		expect(describeAll([])).toContain("No plugin exposes settings");
	});
});
