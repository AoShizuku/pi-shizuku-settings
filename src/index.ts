import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { applyValue, collectProviders, describeAll, findProvider, formatValue, itemsOf, parseValue } from "./model.js";
import { type PanelResult, SettingsPanel } from "./panel.js";

const COMMAND = "shizuku";

/**
 * pi-shizuku-settings — one panel for the settings of every Shizuku pi plugin.
 *
 * The plugins declare their settings through the protocol in protocol.ts (copied into each of them as
 * shizuku-settings.ts) and keep validating, saving and applying them themselves; this plugin only collects
 * the declarations and edits them. See DESIGN.md.
 */
export default function piShizukuSettings(pi: ExtensionAPI): void {
	pi.registerCommand(COMMAND, {
		description: "Settings of all Shizuku pi plugins (usage: /shizuku [set <plugin> <id> <value>])",
		handler: async (args, ctx) => {
			const providers = collectProviders(pi.events);
			const tokens = args.trim().split(/\s+/).filter(Boolean);

			if (tokens[0]?.toLowerCase() === "set") {
				await setFromCommand(ctx, providers, args.trim().slice(3).trim());
				return;
			}
			if (tokens.length > 0 && tokens[0]?.toLowerCase() !== "list") {
				ctx.ui.notify(`usage: /${COMMAND} [list | set <plugin> <id> <value>]`, "warning");
				return;
			}
			if (tokens.length > 0 || !ctx.hasUI || ctx.mode !== "tui") {
				ctx.ui.notify(describeAll(providers), "info");
				return;
			}

			let result: PanelResult;
			try {
				result = await ctx.ui.custom<PanelResult>(
					(tui, theme, keybindings, done) => new SettingsPanel(tui, theme, keybindings, providers, done),
				);
			} catch (error) {
				ctx.ui.notify(`/${COMMAND} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			if (result?.kind === "command") ctx.ui.setEditorText(result.command);
			else if (result?.kind === "reload") await ctx.reload();
		},
	});
}

/** `/shizuku set <plugin> <id> <value>`: the same change as the panel, for RPC, print mode and scripts. */
async function setFromCommand(
	ctx: Pick<ExtensionCommandContext, "ui">,
	providers: ReturnType<typeof collectProviders>,
	rest: string,
): Promise<void> {
	const match = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
	if (!match) {
		ctx.ui.notify(`usage: /${COMMAND} set <plugin> <id> <value>`, "warning");
		return;
	}
	const [, pluginName = "", itemId = "", raw = ""] = match;
	const provider = findProvider(providers, pluginName);
	if (!provider) {
		ctx.ui.notify(`No plugin ${pluginName} exposes settings. Known: ${providers.map((entry) => entry.id).join(", ") || "none"}`, "warning");
		return;
	}
	const item = itemsOf(provider).find((entry) => entry.id === itemId);
	if (!item) {
		ctx.ui.notify(`${provider.id} has no setting ${itemId}. Known: ${itemsOf(provider).map((entry) => entry.id).join(", ")}`, "warning");
		return;
	}
	const parsed = parseValue(item, raw);
	if (!parsed.ok) {
		ctx.ui.notify(parsed.error, "warning");
		return;
	}
	const result = await applyValue(provider, item, parsed.value);
	if (!result.ok) {
		ctx.ui.notify(result.error, "error");
		return;
	}
	const updated = itemsOf(provider).find((entry) => entry.id === itemId) ?? item;
	ctx.ui.notify(result.message ?? `${provider.id} ${itemId} = ${formatValue(updated) || "(empty)"}`, "info");
}
