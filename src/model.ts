// Panel-independent logic: collecting providers, reading items safely, stepping and parsing values, the plain-text
// listing for modes without a TUI. Everything the panel and the command share lives here so it can be tested
// without a terminal.

import { homedir } from "node:os";

import {
	SETTINGS_CHANNEL,
	SETTINGS_PROTOCOL,
	type CollectRequest,
	type SetResult,
	type SettingItem,
	type SettingsProvider,
	type SettingValue,
} from "./protocol.js";

export interface EventEmitterLike {
	emit(channel: string, data: unknown): void;
}

/**
 * Ask every loaded plugin for its provider. pi's event bus runs listeners synchronously, so all answers are in
 * when emit() returns. A later provider with the same id replaces an earlier one; malformed ones are dropped.
 */
export function collectProviders(events: EventEmitterLike): SettingsProvider[] {
	const found = new Map<string, SettingsProvider>();
	const request: CollectRequest = {
		protocol: SETTINGS_PROTOCOL,
		register: (provider) => {
			if (isProvider(provider)) found.set(provider.id, provider);
		},
	};
	events.emit(SETTINGS_CHANNEL, request);
	return [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
}

function isProvider(value: unknown): value is SettingsProvider {
	if (typeof value !== "object" || value === null) return false;
	const provider = value as Partial<SettingsProvider>;
	return (
		typeof provider.id === "string" &&
		provider.id !== "" &&
		typeof provider.title === "string" &&
		typeof provider.items === "function" &&
		typeof provider.set === "function"
	);
}

/** A provider's items; a provider that throws shows no items instead of taking the panel down. */
export function itemsOf(provider: SettingsProvider): readonly SettingItem[] {
	try {
		const items = provider.items();
		return Array.isArray(items) ? items : [];
	} catch {
		return [];
	}
}

/** Kinds whose value the user can change. */
export function isValueItem(item: SettingItem): item is Extract<SettingItem, { kind: "bool" | "enum" | "int" | "text" }> {
	return item.kind === "bool" || item.kind === "enum" || item.kind === "int" || item.kind === "text";
}

export function isEditable(item: SettingItem): boolean {
	return isValueItem(item) && item.locked === undefined;
}

/** Can be changed with ←→ (the rest are edited with enter, or not at all). */
export function isSteppable(item: SettingItem): boolean {
	return isEditable(item) && (item.kind === "bool" || item.kind === "enum" || item.kind === "int");
}

export function isChanged(item: SettingItem): boolean {
	return isValueItem(item) && item.value !== item.default;
}

export function changedCount(provider: SettingsProvider): number {
	return itemsOf(provider).filter(isChanged).length;
}

/** The value one ←/→ press gives: bool flips, enum cycles round, int moves by its step and stops at the ends. */
export function stepValue(item: SettingItem, direction: 1 | -1): SettingValue | undefined {
	if (!isSteppable(item)) return undefined;
	switch (item.kind) {
		case "bool":
			return !item.value;
		case "enum": {
			if (item.values.length === 0) return undefined;
			const index = item.values.indexOf(item.value);
			const next = index < 0 ? 0 : (index + direction + item.values.length) % item.values.length;
			const value = item.values[next];
			return value === item.value ? undefined : value;
		}
		case "int": {
			const next = Math.max(item.min, Math.min(item.max, item.value + direction * (item.step ?? 1)));
			return next === item.value ? undefined : next;
		}
		default:
			return undefined;
	}
}

export function formatValue(item: SettingItem): string {
	switch (item.kind) {
		case "bool":
			return item.value ? "on" : "off";
		case "enum":
			return item.value;
		case "int":
			return String(item.value);
		case "text":
			return item.value;
		case "info":
			return item.value;
		case "command":
			return item.command;
	}
}

export function formatDefault(item: SettingItem): string | undefined {
	switch (item.kind) {
		case "bool":
			return item.default ? "on" : "off";
		case "enum":
			return item.default;
		case "int":
			return String(item.default);
		case "text":
			return item.default === "" ? (item.placeholder ?? "empty") : item.default;
		default:
			return undefined;
	}
}

const APPLIES_TEXT = {
	live: undefined,
	reload: "applies after /reload",
	"new-session": "applies from the next session",
	restart: "applies after restarting pi",
} as const;

export function appliesText(item: SettingItem): string | undefined {
	return APPLIES_TEXT[item.applies ?? "live"];
}

export type Parsed = { ok: true; value: SettingValue } | { ok: false; error: string };

/** Typed text (the edit line, `/shizuku set`) to a value of the item's kind. */
export function parseValue(item: SettingItem, raw: string): Parsed {
	const text = raw.trim();
	switch (item.kind) {
		case "bool": {
			const lower = text.toLowerCase();
			if (["on", "true", "yes", "1"].includes(lower)) return { ok: true, value: true };
			if (["off", "false", "no", "0"].includes(lower)) return { ok: true, value: false };
			return { ok: false, error: `${item.label}: expected on or off` };
		}
		case "enum": {
			const match = item.values.find((value) => value.toLowerCase() === text.toLowerCase());
			return match !== undefined ? { ok: true, value: match } : { ok: false, error: `${item.label}: expected one of ${item.values.join(", ")}` };
		}
		case "int": {
			const value = Number(text);
			if (text === "" || !Number.isInteger(value)) return { ok: false, error: `${item.label}: expected a whole number` };
			if (value < item.min || value > item.max) return { ok: false, error: `${item.label}: expected ${item.min} to ${item.max}` };
			return { ok: true, value };
		}
		case "text":
			return { ok: true, value: text };
		default:
			return { ok: false, error: `${item.label} is read-only` };
	}
}

/** Call a provider's set(), turning a throw or a malformed answer into an error result. */
export async function applyValue(provider: SettingsProvider, item: SettingItem, value: SettingValue): Promise<SetResult> {
	if (!isValueItem(item)) return { ok: false, error: `${item.label} is read-only` };
	if (item.locked !== undefined) return { ok: false, error: `${item.label} is set by ${item.locked}` };
	try {
		const result = await provider.set(item.id, value);
		if (typeof result === "object" && result !== null && typeof result.ok === "boolean") return result;
		return { ok: false, error: `${provider.id} gave no result` };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Case-insensitive match on every word of the query against the plugin, label, id and description. */
export function matchesQuery(query: string, provider: SettingsProvider, item: SettingItem): boolean {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return true;
	const haystack = [provider.title, provider.id, item.label, item.id, item.description ?? ""].join("\n").toLowerCase();
	return words.every((word) => haystack.includes(word));
}

/** `~` for the home directory, so a path fits on the top edge. */
export function shortPath(path: string, home = homedir()): string {
	if (home && (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`))) return `~${path.slice(home.length)}`;
	return path;
}

/** Everything in plain text, for /shizuku outside the TUI. */
export function describeAll(providers: readonly SettingsProvider[]): string {
	if (providers.length === 0) return "No plugin exposes settings. Install Shizuku pi plugins such as pi-bettertui or pi-hud.";
	const blocks = providers.map((provider) => {
		const head = provider.file ? `${provider.title}  (${shortPath(provider.file)})` : provider.title;
		const items = itemsOf(provider);
		const width = Math.max(0, ...items.map((item) => item.id.length));
		const lines = items.map((item) => {
			const notes: string[] = [];
			if (isChanged(item)) notes.push(`default ${formatDefault(item)}`);
			if (item.locked) notes.push(`set by ${item.locked}`);
			const applies = appliesText(item);
			if (applies) notes.push(applies);
			const value = formatValue(item) || (item.kind === "text" ? `(${item.placeholder ?? "empty"})` : "");
			return `  ${item.id.padEnd(width)}  ${value}${notes.length ? `  [${notes.join("; ")}]` : ""}`;
		});
		return [head, ...lines].join("\n");
	});
	return `${blocks.join("\n\n")}\n\nChange one with /shizuku set <plugin> <id> <value>.`;
}

export function findProvider(providers: readonly SettingsProvider[], name: string): SettingsProvider | undefined {
	const lower = name.toLowerCase();
	return providers.find((provider) => provider.id.toLowerCase() === lower) ?? providers.find((provider) => provider.id.toLowerCase() === `pi-${lower}`);
}
