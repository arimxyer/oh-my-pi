import { errorMessage } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	assertDraftSecretsAvailable,
	DraftStash,
	draftHasContent,
	sameSavedDraft,
	savedDraftContent,
	savedDraftPreview,
} from "../../session/draft-stash";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import type { InteractiveModeContext } from "../types";
import { stripDraftPrefix } from "../view-model/prompt/queue-input";

type StashInput = {
	richText?: readonly RichTextPart[];
	images?: readonly ImageContent[];
	imageLinks?: readonly (string | undefined)[];
};

type StashContext = Pick<
	InteractiveModeContext,
	"composer" | "sessionManager" | "session" | "collabGuest" | "showHookSelector" | "showStatus" | "showWarning"
>;

/** Local draft actions have no submission, prompt history, or model-dispatch path. */
export class StashController {
	#busy = false;

	constructor(private readonly ctx: StashContext) {}

	async shortcut(): Promise<void> {
		await this.#run(async stash => {
			if (!(await this.#settleAttachments(stash))) return;
			const composer = this.ctx.composer;
			const content = this.#capture();
			if (!draftHasContent(content)) {
				await this.#browse(stash);
				return;
			}
			const revision = composer.draftRevision();
			await stash.save(content);
			if (this.#current(stash) && composer.draftRevision() === revision) {
				composer.clearDraft({ recall: false });
				this.ctx.showStatus("Draft saved. /stash opens saved drafts.");
			} else {
				this.ctx.showStatus("Draft saved. Newer input was kept.");
			}
		});
	}

	/** The submitted command is detached; failed saves return it without overwriting later typing. */
	async command(args: string, input: StashInput = {}): Promise<void> {
		const source = input.richText ?? [`/stash${args ? ` ${args}` : ""}`];
		let saved = false;
		const isSave = /^save(?:\s|$)/.test(args);
		await this.#run(
			async stash => {
				if (!args.trim() || args.trim() === "list") {
					if (input.images?.length) {
						throw new Error("Use /stash save before the draft, or the stash shortcut, to save attachments.");
					}
					await this.#browse(stash);
					return;
				}
				if (!isSave) throw new Error("Usage: /stash [list | save <draft>]");
				const prefix =
					typeof source[0] === "string" ? /^\/stash(?:\s+|:)save\s*/.exec(source[0].trimStart()) : undefined;
				const body = stripDraftPrefix(source, prefix?.[0].length ?? 0);
				const content = savedDraftContent(body ?? [], input.images, input.imageLinks, this.ctx.session.obfuscator);
				if (!draftHasContent(content))
					throw new Error("Use /stash save <draft>, or save the current input with the stash shortcut.");
				await stash.save(content);
				saved = true;
				this.ctx.showStatus("Draft saved. /stash opens saved drafts.");
			},
			() => {
				// A browse cancellation consumes only /stash, never the draft it would have restored.
				if (!saved && (isSave || args.trim() || input.images?.length)) {
					restoreDetachedDraft(this.ctx.composer, source, input.images, input.imageLinks);
				}
			},
		);
	}

	async restore(id: string): Promise<void> {
		await this.#run(stash => this.#restore(stash, id));
	}

	async #restore(stash: DraftStash, id: string): Promise<void> {
		if (!(await this.#settleAttachments(stash))) return;
		const selected = stash.list().find(draft => draft.id === id);
		if (!selected) throw new Error("This saved draft is no longer available. Open /stash again.");
		assertDraftSecretsAvailable(selected, this.ctx.session.obfuscator);
		const composer = this.ctx.composer;
		const revision = composer.draftRevision();
		const current = this.#capture();
		if (sameSavedDraft(current, selected)) {
			this.ctx.showStatus("This draft is already in the input. Its saved copy is unchanged.");
			return;
		}
		const occupied = draftHasContent(current);
		if (occupied) await stash.save(current);
		if (!this.#current(stash) || composer.draftRevision() !== revision) {
			this.ctx.showStatus("Restore cancelled because the input changed. All saved copies were kept.");
			return;
		}
		assertDraftSecretsAvailable(selected, this.ctx.session.obfuscator);
		composer.setRichText(selected.richText, selected.images, selected.imageLinks);
		this.ctx.showStatus(
			occupied
				? "Draft restored; previous input saved. The selected saved copy was kept."
				: "Draft restored. Its saved copy was kept.",
		);
	}

	async #browse(stash: DraftStash): Promise<void> {
		while (this.#current(stash)) {
			const drafts = stash.list();
			if (!drafts.length) {
				this.ctx.showStatus("No saved drafts in this session. Use the stash shortcut to save the current input.");
				return;
			}
			const labels = drafts.map((draft, index) => `${index + 1}. ${savedDraftPreview(draft)}`);
			const choice = await this.ctx.showHookSelector(
				"Saved drafts · this session",
				drafts.map((draft, index) => ({
					label: labels[index]!,
					description: `${new Date(draft.createdAt).toLocaleString()}${draft.images.length ? ` · ${draft.images.length} attachment(s)` : ""}`,
				})),
			);
			if (choice === undefined || !this.#current(stash)) return;
			const selected = drafts[labels.indexOf(choice)];
			if (!selected) return;
			const action = await this.ctx.showHookSelector(savedDraftPreview(selected), [
				{ label: "Restore", description: "Keep saved copy; save occupied input first. Never sends." },
				{ label: "Remove", description: "Remove from the saved list; session history is not erased." },
				"Back",
			]);
			if (action === undefined || !this.#current(stash)) return;
			if (action === "Restore") {
				await this.#restore(stash, selected.id);
				return;
			}
			if (action === "Remove") {
				await stash.remove(selected.id);
				this.ctx.showStatus("Draft removed from the saved list.");
			}
		}
	}

	#capture() {
		const composer = this.ctx.composer;
		return savedDraftContent(
			composer.richText(),
			composer.pendingImages,
			composer.pendingImageLinks,
			this.ctx.session.obfuscator,
		);
	}

	async #settleAttachments(stash: DraftStash): Promise<boolean> {
		let settled = false;
		if (
			this.ctx.composer.afterAttachments(() => {
				settled = true;
			})
		) {
			this.ctx.showStatus("Waiting for draft attachments before saving or restoring…");
			await this.ctx.composer.whenAttached();
			if (!settled) return false;
		}
		return this.#current(stash);
	}

	#current(stash: DraftStash): boolean {
		return stash.isCurrent() && this.ctx.sessionManager === this.#manager;
	}

	#manager?: InteractiveModeContext["sessionManager"];

	async #run(action: (stash: DraftStash) => Promise<void>, failed?: () => void): Promise<void> {
		if (this.#busy || this.ctx.collabGuest) {
			failed?.();
			this.ctx.showWarning(
				this.#busy
					? "Finish the current stash action first."
					: "Draft stash is unavailable in a shared guest session.",
			);
			return;
		}
		this.#busy = true;
		this.#manager = this.ctx.sessionManager;
		try {
			await action(new DraftStash(this.#manager));
		} catch (error) {
			failed?.();
			this.ctx.showWarning(`Could not change saved drafts: ${errorMessage(error)}`);
		} finally {
			this.#busy = false;
			this.#manager = undefined;
		}
	}
}
