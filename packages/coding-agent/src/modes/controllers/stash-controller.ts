import { errorMessage } from "@oh-my-pi/pi-utils";
import { signal } from "@oh-my-pi/pi-tui";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { ExtensionUISelectItem } from "../../extensibility/extensions/types";
import {
	assertDraftSecretsAvailable,
	combineSavedDrafts,
	DraftStash,
	draftHasContent,
	sameSavedDraft,
	savedDraftContent,
	savedDraftPreview,
	type SavedDraft,
	type SavedDraftContent,
} from "../../session/draft-stash";
import { cfgStashDefaultRestoreMode } from "../settings";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import type { SidebarStash } from "../../ui/sidebar/model";
import type { InteractiveModeContext } from "../types";
import { stripDraftPrefix } from "../view-model/prompt/queue-input";

type StashInput = {
	richText?: readonly RichTextPart[];
	images?: readonly ImageContent[];
	imageLinks?: readonly (string | undefined)[];
	audios?: readonly AudioContent[];
	audioLinks?: readonly (string | undefined)[];
};

type StashContext = Pick<
	InteractiveModeContext,
	| "composer"
	| "settings"
	| "sessionManager"
	| "session"
	| "viewSession"
	| "collabGuest"
	| "showHookSelector"
	| "showStatus"
	| "showWarning"
>;

/** Local draft actions have no submission, prompt history, or model-dispatch path. */
export class StashController {
	#busy = false;
	readonly #revision = signal(0);
	#sidebarDrafts?: readonly SavedDraft[];
	#sidebar?: SidebarStash;
	#sidebarStore?: DraftStash;
	#sidebarManager?: StashContext["sessionManager"];
	#sidebarAction = false;
	#actionAbort?: AbortController;
	#restoreGeneration = 0;

	constructor(private readonly ctx: StashContext) {}

	/** Stop open or queued menus before another view or session takes the input. */
	cancel(): void {
		this.#actionAbort?.abort();
		this.#restoreGeneration++;
		this.ctx.composer.setPromptReceipt(undefined);
	}

	/** Reuse previews across token, animation, and sidebar clock updates. */
	sidebar(): SidebarStash {
		this.#revision();
		const manager = this.ctx.sessionManager;
		const sessionId = manager.getSessionId();
		if (manager !== this.#sidebarManager || !this.#sidebarStore?.isCurrent()) {
			this.#sidebarManager = manager;
			this.#sidebarStore = new DraftStash(manager);
		}
		const drafts = this.#sidebarStore.list();
		if (drafts !== this.#sidebarDrafts || this.#sidebar?.sessionId !== sessionId) {
			this.#sidebarDrafts = drafts;
			this.#sidebar = {
				sessionId,
				total: drafts.length,
				previews: drafts.slice(0, 3).map(draft => ({ id: draft.id, text: savedDraftPreview(draft) })),
			};
		}
		return this.#sidebar!;
	}

	/** A sidebar row carries its owner, so an old painted row cannot act on a replacement session. */
	async open(sessionId: string, id?: string): Promise<void> {
		await this.#run(
			async stash => {
				if (id) await this.#choose(stash, id);
				else await this.#browse(stash);
			},
			undefined,
			sessionId,
		);
	}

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

	/** Preserve occupied input before a selected transcript prompt replaces it. */
	async preserveInput(): Promise<void> {
		if (this.#busy || this.ctx.collabGuest || this.ctx.viewSession !== this.ctx.session) {
			throw new Error("Cannot replace input while its saved drafts are unavailable.");
		}
		const manager = this.ctx.sessionManager;
		const stash = new DraftStash(manager);
		await this.ctx.composer.whenAttached();
		const composer = this.ctx.composer;
		const revision = composer.draftRevision();
		const content = this.#capture();
		if (!draftHasContent(content)) return;
		await stash.save(content);
		this.#revision.update(value => value + 1);
		if (!stash.isCurrent() || this.ctx.sessionManager !== manager || composer.draftRevision() !== revision) {
			throw new Error("Input changed during rewind. Your input and saved copies were kept.");
		}
	}

	/** The submitted command is detached; failed saves return it without overwriting later typing. */
	async command(args: string, input: StashInput = {}): Promise<void> {
		const source = input.richText ?? [`/stash${args ? ` ${args}` : ""}`];
		let saved = false;
		const isSave = /^save(?:\s|$)/.test(args);
		await this.#run(
			async stash => {
				if (!args.trim() || args.trim() === "list") {
					if (input.images?.length || input.audios?.length) {
						throw new Error("Use /stash save before the draft, or the stash shortcut, to save attachments.");
					}
					await this.#browse(stash);
					return;
				}
				if (!isSave) throw new Error("Usage: /stash [list | save <draft>]");
				const prefix =
					typeof source[0] === "string" ? /^\/stash(?:\s+|:)save\s*/.exec(source[0].trimStart()) : undefined;
				const body = stripDraftPrefix(source, prefix?.[0].length ?? 0);
				const content = savedDraftContent(
					body ?? [],
					input.images,
					input.imageLinks,
					this.ctx.session.obfuscator,
					input.audios,
					input.audioLinks,
				);
				if (!draftHasContent(content))
					throw new Error("Use /stash save <draft>, or save the current input with the stash shortcut.");
				await stash.save(content);
				saved = true;
				this.ctx.showStatus("Draft saved. /stash opens saved drafts.");
			},
			() => {
				// A browse cancellation consumes only /stash, never the draft it would have restored.
				if (!saved && (isSave || args.trim() || input.images?.length || input.audios?.length)) {
					restoreDetachedDraft(
						this.ctx.composer,
						source,
						input.images,
						input.imageLinks,
						input.audios,
						input.audioLinks,
					);
				}
			},
		);
	}

	async restore(
		ids: string | readonly string[],
		mode = cfgStashDefaultRestoreMode.get(this.ctx.settings),
	): Promise<void> {
		await this.#run(stash => this.#restore(stash, typeof ids === "string" ? [ids] : ids, mode));
	}

	async #restore(stash: DraftStash, ids: readonly string[], mode: "keep" | "once"): Promise<void> {
		if (!(await this.#settleAttachments(stash))) return;
		if (!ids.length || new Set(ids).size !== ids.length) throw new Error("Select distinct saved drafts.");
		const selected = ids
			.map(id => {
				const draft = stash.list().find(draft => draft.id === id);
				if (!draft) throw new Error("This saved draft is no longer available. Open /stash again.");
				assertDraftSecretsAvailable(draft, this.ctx.session.obfuscator);
				return draft;
			})
			.sort((a, b) => stash.list().indexOf(b) - stash.list().indexOf(a));
		const combined = combineSavedDrafts(selected);
		const composer = this.ctx.composer;
		const revision = composer.draftRevision();
		const current = this.#capture();
		const already = sameSavedDraft(current, combined);
		const occupied = !already && draftHasContent(current);
		const validate = () => {
			if (!this.#current(stash) || composer.draftRevision() !== revision) {
				throw new Error("Restore cancelled because the input changed. All saved copies were kept.");
			}
			assertDraftSecretsAvailable(combined, this.ctx.session.obfuscator);
		};
		if (occupied) await stash.prepareRestore(selected, current, validate);
		validate();
		if (
			selected.some(
				draft =>
					!stash
						.list()
						.some(
							current =>
								current.id === draft.id &&
								current.createdAt === draft.createdAt &&
								sameSavedDraft(current, draft),
						),
			)
		) {
			throw new Error("Selected drafts changed during restore. All remaining saved copies were kept.");
		}
		if (!already)
			composer.setRichText(
				combined.richText,
				combined.images,
				combined.imageLinks,
				combined.audios,
				combined.audioLinks,
			);
		this.#setRestoreReceipt(stash, selected, this.#capture(), mode);
		this.ctx.showStatus(
			`${selected.length > 1 ? `${selected.length} drafts combined` : "Draft restored"}${occupied ? "; previous input saved" : ""}. ${
				mode === "once" ? "Saved copies will be removed after sending unchanged." : "Saved copies will be kept."
			}`,
		);
	}

	#setRestoreReceipt(
		stash: DraftStash,
		selected: readonly SavedDraft[],
		combined: SavedDraftContent,
		mode: "keep" | "once",
	): void {
		const generation = this.#restoreGeneration;
		const session = this.ctx.session;
		const manager = this.ctx.sessionManager;
		let accepted = false;
		this.ctx.composer.setPromptReceipt(
			mode === "keep"
				? undefined
				: {
						matchesDraft: (richText, images, imageLinks, audios, audioLinks) =>
							sameSavedDraft(
								combined,
								savedDraftContent(richText, images, imageLinks, session.obfuscator, audios, audioLinks),
							),
						accept: async owner => {
							if (
								accepted ||
								owner !== session ||
								generation !== this.#restoreGeneration ||
								this.ctx.sessionManager !== manager ||
								this.ctx.viewSession !== session ||
								this.ctx.collabGuest ||
								!stash.isCurrent()
							)
								return;
							accepted = true;
							try {
								await stash.removeMany(
									selected.map(draft => draft.id),
									() => {
										if (
											owner !== session ||
											generation !== this.#restoreGeneration ||
											this.ctx.sessionManager !== manager ||
											this.ctx.viewSession !== session ||
											this.ctx.collabGuest
										) {
											throw new Error("The draft owner changed before removal.");
										}
									},
									selected,
								);
								this.#revision.update(value => value + 1);
							} catch (error) {
								this.ctx.showWarning(
									`Message accepted, but saved drafts could not be removed. All saved copies were kept: ${errorMessage(error)}`,
								);
							}
						},
					},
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
			const choice = await this.#select("Saved drafts · this session", [
				...drafts.map((draft, index) => ({
					label: labels[index]!,
					description: `${new Date(draft.createdAt).toLocaleString()}${draft.images.length + draft.audios.length ? ` · ${draft.images.length + draft.audios.length} attachment(s)` : ""}`,
				})),
				...(drafts.length > 1
					? [
							{
								label: "Combine drafts…",
								description: "Select several; replace input after saving occupied input.",
							},
						]
					: []),
			]);
			if (choice === undefined || !this.#current(stash)) return;
			if (choice === "Combine drafts…") {
				await this.#combine(stash);
				return;
			}
			const selected = drafts[labels.indexOf(choice)];
			if (!selected) return;
			if ((await this.#choose(stash, selected.id)) === "done") return;
		}
	}

	async #combine(stash: DraftStash): Promise<void> {
		const selected = new Set<string>();
		while (this.#current(stash)) {
			const drafts = stash.list();
			const labels = drafts.map(
				(draft, index) => `${selected.has(draft.id) ? "✓" : "○"} ${index + 1}. ${savedDraftPreview(draft)}`,
			);
			const finish = `Combine ${selected.size} drafts`;
			const choice = await this.#select("Combine saved drafts · oldest first", [
				...labels,
				...(selected.size >= 2
					? [{ label: finish, description: "Blank lines between drafts; save occupied input first." }]
					: []),
				"Cancel",
			]);
			if (!choice || choice === "Cancel" || !this.#current(stash)) return;
			if (choice === finish && selected.size >= 2) {
				const mode = await this.#select(
					"Combined draft",
					[
						{ label: "1. Restore once", description: "Remove all selected copies only after sending unchanged." },
						{ label: "2. Restore and keep", description: "Keep all selected saved copies." },
						"Cancel",
					],
					cfgStashDefaultRestoreMode.get(this.ctx.settings) === "once" ? 0 : 1,
				);
				if (mode === "1. Restore once" || mode === "2. Restore and keep") {
					await this.#restore(stash, [...selected], mode === "1. Restore once" ? "once" : "keep");
				}
				return;
			}
			const draft = drafts[labels.indexOf(choice)];
			if (draft) {
				if (selected.has(draft.id)) selected.delete(draft.id);
				else selected.add(draft.id);
			}
		}
	}

	/** Both entry points use the same menu and the same guarded restore/remove paths. */
	async #choose(stash: DraftStash, id: string): Promise<"back" | "done"> {
		const selected = stash.list().find(draft => draft.id === id);
		if (!selected) throw new Error("This saved draft is no longer available. Open /stash again.");
		const action = await this.#select(
			savedDraftPreview(selected),
			[
				{
					label: "1. Restore once",
					description: "Remove saved copy only after sending unchanged; save occupied input first.",
				},
				{ label: "2. Restore and keep", description: "Keep saved copy after sending; save occupied input first." },
				{ label: "3. Remove", description: "Remove from the saved list; session history is not erased." },
				"4. Back",
			],
			cfgStashDefaultRestoreMode.get(this.ctx.settings) === "once" ? 0 : 1,
		);
		if (action === undefined || !this.#current(stash)) return "done";
		if (action === "1. Restore once" || action === "2. Restore and keep") {
			await this.#restore(stash, [selected.id], action === "1. Restore once" ? "once" : "keep");
			return "done";
		}
		if (action === "3. Remove") {
			await stash.remove(selected.id);
			this.#revision.update(value => value + 1);
			this.ctx.showStatus("Draft removed from the saved list.");
		}
		return "back";
	}

	#select(title: string, options: ExtensionUISelectItem[], initialIndex?: number): Promise<string | undefined> {
		return this.ctx.showHookSelector(
			title,
			options,
			{ signal: this.#actionAbort?.signal, initialIndex },
			this.#sidebarAction ? { overlay: true } : undefined,
		);
	}

	#capture() {
		const composer = this.ctx.composer;
		return savedDraftContent(
			composer.richText(),
			composer.pendingImages,
			composer.pendingImageLinks,
			this.ctx.session.obfuscator,
			composer.pendingAudios,
			composer.pendingAudioLinks,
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
		return (
			stash.isCurrent() &&
			this.ctx.sessionManager === this.#manager &&
			!this.ctx.collabGuest &&
			!this.#actionAbort?.signal.aborted &&
			(!this.#sidebarAction || this.ctx.viewSession === this.ctx.session)
		);
	}

	#manager?: InteractiveModeContext["sessionManager"];

	async #run(action: (stash: DraftStash) => Promise<void>, failed?: () => void, owner?: string): Promise<void> {
		if (
			owner !== undefined &&
			(owner !== this.ctx.sessionManager.getSessionId() || this.ctx.viewSession !== this.ctx.session)
		) {
			this.ctx.showWarning("Saved drafts belong to the local main session. Open its Stash again.");
			return;
		}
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
		this.#actionAbort = new AbortController();
		this.#sidebarAction = owner !== undefined;
		try {
			await action(new DraftStash(this.#manager));
		} catch (error) {
			failed?.();
			this.ctx.showWarning(`Could not change saved drafts: ${errorMessage(error)}`);
		} finally {
			this.#busy = false;
			this.#manager = undefined;
			this.#sidebarAction = false;
			this.#actionAbort = undefined;
			this.#revision.update(value => value + 1);
		}
	}
}
