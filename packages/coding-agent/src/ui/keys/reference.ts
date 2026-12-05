import type { TspPickerItem, TspPickerScope } from "@oh-my-pi/pi-wire";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import { fuzzyMatch } from "../../utils/fuzzy";
import { formatKeyHints } from "./hints";
import { hotkeyGroups } from "./hotkeys";

/** A read-only picker scope, not a mention category or an insertable reference. */
export const KEYS_SCOPE: TspPickerScope = { id: "keys", label: "Keys", icon: "keyboard" };

export interface KeyReference {
	readonly item: TspPickerItem;
	readonly search: string;
}

/** Search both configured key ids and the aliases/glyphs the shortcut reference displays. */
function searchText(text: string): string {
	return text
		.replace(/⌥|\boption\b/gi, " alt ")
		.replace(/⌃|\bcontrol\b/gi, " ctrl ")
		.replace(/⇧/g, " shift ")
		.replace(/⌘|\bcommand\b|\bcmd\b/gi, " super ")
		.replace(/⎋|\besc\b/gi, " escape ")
		.replace(/⏎|↵|\breturn\b/gi, " enter ")
		.replace(/↑/g, " up ")
		.replace(/↓/g, " down ")
		.replace(/←/g, " left ")
		.replace(/→/g, " right ");
}

export function keyReferences(keybindings: KeybindingsManager): KeyReference[] {
	return hotkeyGroups(keybindings).flatMap((group, groupIndex) =>
		group.rows.map((row, rowIndex) => {
			const label = row.keys
				.map(part =>
					"keys" in part
						? part.keys.length
							? formatKeyHints(part.keys)
							: "Disabled"
						: "token" in part
							? part.token
							: part.text,
				)
				.join("");
			const detail = row.action.replace(/`/g, "");
			const ids = row.keys.flatMap(part => ("keys" in part ? part.keys : []));
			return {
				item: { id: `key:${groupIndex}:${rowIndex}`, label, detail, facts: { meta: group.title } },
				search: searchText(`${ids.join(" ")} ${label} ${detail} ${group.title}`),
			};
		}),
	);
}

export function matchingKeyReferences(references: readonly KeyReference[], query: string): TspPickerItem[] {
	const needle = searchText(query);
	return references
		.map(reference => ({ reference, match: fuzzyMatch(needle, reference.search) }))
		.filter(result => result.match.matches)
		.sort((a, b) => a.match.score - b.match.score)
		.map(result => result.reference.item);
}
