import { randomUUID } from "node:crypto";
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { compactImageAtoms, obfuscateRichText, richTextToPlainCopy } from "../atoms";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { DraftImage } from "../ui/composer/attachments";
import type { SessionManager } from "./session-manager";

const STASH_ENTRY = "draft-stash";

/** Unsent input only: secret atoms remain references, never resolved values. */
export interface SavedDraftContent {
	readonly richText: readonly RichTextPart[];
	readonly images: readonly DraftImage[];
	readonly imageLinks: readonly (string | undefined)[];
}

export interface SavedDraft extends SavedDraftContent {
	readonly id: string;
	readonly createdAt: number;
}

type StashChange = { sessionId: string } & (
	| { operation: "save"; draft: SavedDraft }
	| { operation: "remove"; id: string }
);

/** Compact only referenced media, and apply the same secret masking used by submissions. */
export function savedDraftContent(
	rich: RichText,
	images: readonly DraftImage[] = [],
	links: readonly (string | undefined)[] = [],
	obfuscator?: SecretObfuscator,
): SavedDraftContent {
	const masked = obfuscateRichText(rich, obfuscator);
	const compacted = compactImageAtoms(masked, images);
	const keep = compacted?.keep ?? images.map((_, index) => index);
	return {
		richText: compacted?.richText ?? masked,
		images: keep.map(index => images[index]!),
		imageLinks: keep.map(index => {
			const link = links[index];
			return link && obfuscator && obfuscator.obfuscate(link) !== link ? undefined : link;
		}),
	};
}

export function draftHasContent(draft: SavedDraftContent): boolean {
	return draft.images.length > 0 || draft.richText.some(part => typeof part !== "string" || part.trim() !== "");
}

export function sameSavedDraft(a: SavedDraftContent, b: SavedDraftContent): boolean {
	return (
		JSON.stringify(a.richText) === JSON.stringify(b.richText) &&
		JSON.stringify(a.imageLinks) === JSON.stringify(b.imageLinks) &&
		a.images.length === b.images.length &&
		a.images.every(
			(image, index) => image.data === b.images[index]!.data && image.mimeType === b.images[index]!.mimeType,
		)
	);
}

/** Plain-copy rendering keeps secret chips masked; the picker never expands provider text. */
export function savedDraftPreview(draft: SavedDraftContent): string {
	return (
		richTextToPlainCopy(draft.richText)
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 160) ||
		(draft.images.length ? `${draft.images.length} attachment${draft.images.length === 1 ? "" : "s"}` : "Draft")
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

/** Metadata-only journal entries never enter model messages or prompt history. */
export class DraftStash {
	readonly #sessionId: string;

	constructor(private readonly manager: SessionManager) {
		this.#sessionId = manager.getSessionId();
	}

	isCurrent(): boolean {
		return this.manager.getSessionId() === this.#sessionId;
	}

	list(): SavedDraft[] {
		this.#assertCurrent();
		const saved = new Map<string, SavedDraft>();
		for (const entry of this.manager.getEntriesView()) {
			if (entry.type !== "custom" || entry.customType !== STASH_ENTRY) continue;
			const change = entry.data as StashChange | undefined;
			if (change?.sessionId !== this.#sessionId) continue;
			if (change.operation === "save") {
				const draft = change.draft;
				// JSON arrays encode missing links as null; the composer uses undefined slots.
				saved.set(
					draft.id,
					draft.imageLinks.some(link => link === null)
						? { ...draft, imageLinks: draft.imageLinks.map(link => link ?? undefined) }
						: draft,
				);
			} else if (change.operation === "remove") saved.delete(change.id);
		}
		return Array.from(saved.values()).reverse();
	}

	async save(content: SavedDraftContent): Promise<SavedDraft> {
		const draft: SavedDraft = { ...content, id: randomUUID(), createdAt: Date.now() };
		await this.#write({ sessionId: this.#sessionId, operation: "save", draft });
		return draft;
	}

	async remove(id: string): Promise<void> {
		await this.#write({ sessionId: this.#sessionId, operation: "remove", id });
	}

	async #write(change: StashChange): Promise<void> {
		await this.manager.appendEntriesAtomically(() => {
			this.#assertCurrent();
			this.manager.appendCustomEntry(STASH_ENTRY, change);
		});
	}

	#assertCurrent(): void {
		if (!this.isCurrent()) throw new Error("The session changed. Open /stash again in the current session.");
	}
}
