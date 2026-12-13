import { randomUUID } from "node:crypto";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import {
	compactAudioAtoms,
	compactImageAtoms,
	obfuscateRichText,
	richTextToPlainCopy,
	shiftAudioAtoms,
	shiftImageAtoms,
} from "../atoms";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { DraftImage } from "../ui/composer/attachments";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { currentRuntimeIdentity } from "./runtime-identity";
import { generateId } from "./session-migrations";
import { copyPromptReceipt } from "./prompt-receipt";

const STASH_ENTRY = "draft-stash";

/** Unsent input only: secret atoms remain references, never resolved values. */
export interface SavedDraftContent {
	readonly richText: readonly RichTextPart[];
	readonly images: readonly DraftImage[];
	readonly imageLinks: readonly (string | undefined)[];
	readonly audios: readonly AudioContent[];
	readonly audioLinks: readonly (string | undefined)[];
}

export interface SavedDraft extends SavedDraftContent {
	readonly id: string;
	readonly createdAt: number;
}

type StashChange = { sessionId: string } & (
	| { operation: "save"; draft: SavedDraft }
	| { operation: "remove"; id: string }
);

function applyStashChange(saved: Map<string, SavedDraft>, entry: SessionEntry, sessionId: string): boolean {
	if (entry.type !== "custom" || entry.customType !== STASH_ENTRY) return false;
	const change = entry.data as StashChange | undefined;
	if (change?.sessionId !== sessionId) return false;
	if (change.operation === "save") {
		const draft = change.draft;
		// Older saves have no audio slots; JSON encodes missing links as null.
		const audioLinks = draft.audioLinks ?? [];
		saved.set(
			draft.id,
			!draft.audios ||
				!draft.audioLinks ||
				draft.imageLinks.some(link => link === null) ||
				audioLinks.some(link => link === null)
				? {
						...draft,
						imageLinks: draft.imageLinks.map(link => link ?? undefined),
						audios: draft.audios ?? [],
						audioLinks: audioLinks.map(link => link ?? undefined),
					}
				: draft,
		);
		return true;
	}
	return change.operation === "remove" && saved.delete(change.id);
}

/** Compact only referenced media, and apply the same secret masking used by submissions. */
export function savedDraftContent(
	rich: RichText,
	images: readonly DraftImage[] = [],
	links: readonly (string | undefined)[] = [],
	obfuscator?: SecretObfuscator,
	audios: readonly AudioContent[] = [],
	audioLinks: readonly (string | undefined)[] = [],
): SavedDraftContent {
	const masked = obfuscateRichText(rich, obfuscator);
	const compacted = compactImageAtoms(masked, images);
	const keep = compacted?.keep ?? images.map((_, index) => index);
	const compactedAudios = compactAudioAtoms(compacted?.richText ?? masked, audios);
	const keepAudios = compactedAudios?.keep ?? audios.map((_, index) => index);
	const richText = compactedAudios?.richText ?? compacted?.richText ?? masked;
	copyPromptReceipt(typeof rich === "object" ? rich : undefined, richText);
	return {
		richText,
		images: keep.map(index => images[index]!),
		imageLinks: keep.map(index => {
			const link = links[index];
			return link && obfuscator && obfuscator.obfuscate(link) !== link ? undefined : link;
		}),
		audios: keepAudios.map(index => audios[index]!),
		audioLinks: keepAudios.map(index => {
			const link = audioLinks[index];
			return link && obfuscator && obfuscator.obfuscate(link) !== link ? undefined : link;
		}),
	};
}

export function draftHasContent(draft: SavedDraftContent): boolean {
	return (
		draft.images.length > 0 ||
		draft.audios.length > 0 ||
		draft.richText.some(part => typeof part !== "string" || part.trim() !== "")
	);
}

export function sameSavedDraft(a: SavedDraftContent, b: SavedDraftContent): boolean {
	return (
		JSON.stringify(a.richText) === JSON.stringify(b.richText) &&
		JSON.stringify(a.imageLinks) === JSON.stringify(b.imageLinks) &&
		JSON.stringify(a.audioLinks) === JSON.stringify(b.audioLinks) &&
		a.audios.length === b.audios.length &&
		a.audios.every((audio, index) => {
			const other = b.audios[index]!;
			return (
				audio.data === other.data &&
				audio.mimeType === other.mimeType &&
				audio.durationSeconds === other.durationSeconds &&
				audio.sourcePath === other.sourcePath &&
				audio.format?.type === other.format?.type &&
				audio.format?.sampleRate === other.format?.sampleRate
			);
		}) &&
		a.images.length === b.images.length &&
		a.images.every(
			(image, index) => image.data === b.images[index]!.data && image.mimeType === b.images[index]!.mimeType,
		)
	);
}

/** Join selected drafts without sharing media slots or paste chip numbers between them. */
export function combineSavedDrafts(drafts: readonly SavedDraft[]): SavedDraftContent {
	const ordered = [...drafts].sort((a, b) => a.createdAt - b.createdAt);
	if (ordered.length === 1) return ordered[0]!;
	const richText: RichTextPart[] = [];
	const images: DraftImage[] = [];
	const imageLinks: (string | undefined)[] = [];
	const audios: AudioContent[] = [];
	const audioLinks: (string | undefined)[] = [];
	let pasteNumber = 0;
	for (const draft of ordered) {
		const numbers = new Map<number, number>();
		const remap = (rich: RichText): readonly RichTextPart[] =>
			flattenRichText(rich).map(part => {
				if (typeof part === "string" || part.type !== "paste") return part;
				let n = numbers.get(part.n);
				if (n === undefined) numbers.set(part.n, (n = ++pasteNumber));
				return { ...part, n, content: remap(part.content) };
			});
		if (richText.length) richText.push("\n\n");
		richText.push(...remap(shiftAudioAtoms(shiftImageAtoms(draft.richText, images.length), audios.length)));
		images.push(...draft.images);
		imageLinks.push(...draft.imageLinks);
		audios.push(...draft.audios);
		audioLinks.push(...draft.audioLinks);
	}
	return { richText, images, imageLinks, audios, audioLinks };
}

/** Plain-copy rendering keeps secret chips masked; the picker never expands provider text. */
export function savedDraftPreview(draft: SavedDraftContent): string {
	return (
		richTextToPlainCopy(draft.richText)
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 160) ||
		(draft.images.length + draft.audios.length
			? `${draft.images.length + draft.audios.length} attachment${draft.images.length + draft.audios.length === 1 ? "" : "s"}`
			: "Draft")
	);
}

/** Reject missing session-only secrets before changing either the editor or the saved list. */
export function assertDraftSecretsAvailable(draft: SavedDraftContent, obfuscator?: SecretObfuscator): void {
	function visit(rich: RichText): void {
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") continue;
			if (part.type === "paste") visit(part.content);
			else if (part.type === "secret") {
				const available = part.id
					? obfuscator?.describeNamedSecret(part.id)
					: part.ref && obfuscator?.describePlaceholder(`$$${part.ref}$$`);
				if (!available)
					throw new Error(
						"This draft uses a secret that is unavailable. Add the secret again before restoring; the saved draft is unchanged.",
					);
			}
		}
	}
	visit(draft.richText);
}

type StashCache = {
	sessionId: string;
	entries: readonly SessionEntry[];
	cursor: number;
	tail: SessionEntry | undefined;
	saved: Map<string, SavedDraft>;
	list: SavedDraft[];
};

const stashCaches = new WeakMap<SessionManager, StashCache>();

/** Metadata-only journal entries never enter model messages or prompt history. */
export class DraftStash {
	readonly #sessionId: string;

	constructor(private readonly manager: SessionManager) {
		this.#sessionId = manager.getSessionId();
	}

	/** Private draft payloads must not travel in background or generic transcript copies. */
	static withoutEntries(entries: readonly SessionEntry[]): SessionEntry[] {
		const removed = new Map(
			entries
				.filter(entry => entry.type === "custom" && entry.customType === STASH_ENTRY)
				.map(entry => [entry.id, entry.parentId]),
		);
		const parent = (id: string | null): string | null => {
			while (id !== null && removed.has(id)) id = removed.get(id)!;
			return id;
		};
		const kept: SessionEntry[] = [];
		for (const entry of entries) {
			if (removed.has(entry.id)) continue;
			const parentId = parent(entry.parentId);
			const activeLeafId = entry.activeLeafId === undefined ? undefined : parent(entry.activeLeafId);
			kept.push(
				parentId === entry.parentId && activeLeafId === entry.activeLeafId
					? entry
					: { ...entry, parentId, activeLeafId },
			);
		}
		return kept;
	}

	/** Copy the active stash, not the stash at a historical transcript leaf. */
	static inheritedEntries(
		entries: readonly SessionEntry[],
		sourceSessionId: string,
		destinationSessionId: string,
		parentId: string | null,
	): SessionEntry[] {
		const saved = new Map<string, SavedDraft>();
		for (const entry of entries) applyStashChange(saved, entry, sourceSessionId);
		const usedIds = new Set(entries.map(entry => entry.id));
		const activeLeafId = parentId;
		const copies: SessionEntry[] = [];
		for (const draft of saved.values()) {
			const id = generateId(usedIds);
			usedIds.add(id);
			copies.push({
				type: "custom",
				id,
				parentId,
				activeLeafId,
				timestamp: new Date().toISOString(),
				runtime: currentRuntimeIdentity(),
				customType: STASH_ENTRY,
				data: { sessionId: destinationSessionId, operation: "save", draft: structuredClone(draft) },
			});
			parentId = id;
		}
		return copies;
	}

	isCurrent(): boolean {
		return this.manager.getSessionId() === this.#sessionId;
	}

	/** A shared read-only list; scan only journal additions until a reload or rollback replaces them. */
	list(): readonly SavedDraft[] {
		this.#assertCurrent();
		const entries = this.manager.getEntriesView();
		let cache = stashCaches.get(this.manager);
		if (
			!cache ||
			cache.sessionId !== this.#sessionId ||
			cache.entries !== entries ||
			cache.cursor > entries.length ||
			(cache.cursor > 0 && entries[cache.cursor - 1] !== cache.tail)
		) {
			cache = { sessionId: this.#sessionId, entries, cursor: 0, tail: undefined, saved: new Map(), list: [] };
			stashCaches.set(this.manager, cache);
		}
		let changed = false;
		for (; cache.cursor < entries.length; cache.cursor++) {
			changed = applyStashChange(cache.saved, entries[cache.cursor]!, this.#sessionId) || changed;
		}
		cache.tail = entries[cache.cursor - 1];
		if (changed) cache.list = Array.from(cache.saved.values()).reverse();
		return cache.list;
	}

	save(content: SavedDraftContent): Promise<SavedDraft> {
		return this.manager.appendEntriesAtomically(() => this.#save(content));
	}

	/** Validate selection and occupied input together before publishing any replacement save. */
	prepareRestore(
		selected: readonly SavedDraft[],
		occupied: SavedDraftContent | undefined,
		validate: () => void,
	): Promise<void> {
		return this.manager.appendEntriesAtomically(() => {
			validate();
			this.#selected(
				selected.map(draft => draft.id),
				selected,
			);
			if (occupied) this.#save(occupied);
		});
	}

	async remove(id: string): Promise<void> {
		await this.removeMany([id]);
	}

	/** One journal transaction: missing or changed copies never cause partial removal. */
	removeMany(
		ids: readonly string[],
		validate?: () => void,
		expected?: readonly SavedDraft[],
	): Promise<readonly SavedDraft[]> {
		return this.manager.appendEntriesAtomically(() => {
			validate?.();
			const selected = this.#selected(ids, expected);
			for (const draft of selected) {
				this.manager.appendCustomEntry(STASH_ENTRY, {
					sessionId: this.#sessionId,
					operation: "remove",
					id: draft.id,
				});
			}
			return selected;
		});
	}

	#selected(ids: readonly string[], expected?: readonly SavedDraft[]): readonly SavedDraft[] {
		const drafts = this.list();
		if (!ids.length || new Set(ids).size !== ids.length) throw new Error("Select distinct saved draft IDs.");
		return ids.map((id, index) => {
			const draft = drafts.find(draft => draft.id === id);
			if (
				!draft ||
				(expected &&
					(expected[index]?.id !== id ||
						expected[index]?.createdAt !== draft.createdAt ||
						!sameSavedDraft(draft, expected[index]!)))
			) {
				throw new Error(
					`Saved draft not found or changed in the calling session: ${id}. No saved copies were removed.`,
				);
			}
			return draft;
		});
	}

	#save(content: SavedDraftContent): SavedDraft {
		const existing = this.list().find(draft => sameSavedDraft(draft, content));
		if (existing) return existing;
		const draft: SavedDraft = { ...content, id: randomUUID(), createdAt: Date.now() };
		this.manager.appendCustomEntry(STASH_ENTRY, { sessionId: this.#sessionId, operation: "save", draft });
		return draft;
	}

	#assertCurrent(): void {
		if (!this.isCurrent()) throw new Error("The session changed. Open /stash again in the current session.");
	}
}
