import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext, ShowStatusOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { initTheme } from "../../../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

function entry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message } as SessionEntry;
}

const prompt = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const answer = (timestamp: number) =>
	({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp }) as unknown as AgentMessage;

/** In-place navigation a rewind asks for: picker/turn-action defaults, never a summary. */
const REWIND = { summarize: false, customInstructions: undefined, allowAskReopen: true, requireIdle: true };

/** u1 (t=10) → a1 (t=11) → u2 (t=20) → a2 (t=21), the leaf at a2. */
function harness(draft = "", cursor = draft.length) {
	const branch = [
		entry("u1", null, prompt("first prompt", 10)),
		entry("a1", "u1", answer(11)),
		entry("u2", "a1", prompt("second prompt", 20)),
		entry("a2", "u2", answer(21)),
	];
	const prompts: Record<string, string> = { u1: "first prompt", u2: "second prompt" };
	const editor = {
		text: draft,
		richText: [draft] as readonly RichTextPart[],
		images: [] as ImageContent[],
		links: [] as (string | undefined)[],
		cursor,
		submitted: [] as string[],
	};
	const statuses: [string, ShowStatusOptions | undefined][] = [];
	const undone = Promise.withResolvers<void>();
	let leaf = "a2";
	// A user prompt rewinds past itself and hands its draft back; any other entry becomes the leaf.
	const navigateTree = vi.fn(async (id: string, _options?: object) => {
		const target = branch.find(e => e.id === id)!;
		leaf = id in prompts ? (target.parentId ?? "") : id;
		return { cancelled: false, editorText: prompts[id] };
	});
	const preserveDraft = vi.fn(async () => {});
	const abortForRewind = vi.fn(async (_options?: { preserveAsyncJobs?: boolean }) => {});
	const ctx = {
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => branch.find(e => e.id === id),
			getLeafId: () => leaf,
		},
		session: { navigateTree, isBusyForSnapshot: false, abortForRewind },
		eventController: { resetTranscriptAnchors: () => {} },
		statusLine: { refresh: () => {} },
		preserveDraft,
		cancelGoalContinuation: () => {},
		cancelPendingSubmission: () => false,
		updatePendingMessagesDisplay: () => {},
		clearTransientSessionUi: () => {},
		composer: {
			text: () => editor.text,
			richText: () => editor.richText,
			cursor: () => editor.cursor,
			get pendingImages() {
				return editor.images;
			},
			get pendingImageLinks() {
				return editor.links;
			},
			setRichText: (rich: RichText, images: ImageContent[] = [], links: (string | undefined)[] = []) => {
				editor.richText = flattenRichText(rich);
				editor.images = images;
				editor.links = links;
				editor.text = editor.richText.filter(part => typeof part === "string").join("");
				editor.cursor = editor.text.length;
			},
			setDraft: (text: string, images: ImageContent[] = []) => {
				editor.text = text;
				editor.richText = [text];
				editor.images = images;
				editor.links = [];
				editor.cursor = text.length;
			},
			setCursor: (offset: number) => {
				editor.cursor = offset;
			},
			submit: () => {
				editor.submitted.push(editor.text);
				editor.text = "";
			},
		},
		truncateTranscriptFromMessage: () => false,
		renderInitialMessages: vi.fn(async () => {}),
		reloadTodos: vi.fn(async () => {}),
		showStatus: (message: string, options?: ShowStatusOptions) => {
			statuses.push([message, options]);
			if (message === "Rewind undone") undone.resolve();
		},
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return {
		controller: new SelectorController(ctx),
		navigateTree,
		abortForRewind,
		ctx,
		preserveDraft,
		editor,
		statuses,
		undone: undone.promise,
	};
}

describe("SelectorController turn actions", () => {
	it("retries an answer's turn: rewinds past its prompt and sends that prompt again", async () => {
		const h = harness();

		await h.controller.runTurnAction("retry", { role: "assistant", at: 21 });

		expect(h.navigateTree).toHaveBeenCalledWith("u2", REWIND);
		expect(h.abortForRewind).toHaveBeenCalledWith(undefined);
		expect(h.editor.submitted).toEqual(["second prompt"]);
		expect(h.statuses.map(([message]) => message)).toEqual(["Retrying the turn"]);
	});

	it("keeps an unsent draft: retry refuses instead of sending over it", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("retry", { role: "user", at: 10 });

		expect(h.navigateTree).not.toHaveBeenCalled();
		expect(h.editor).toMatchObject({ text: "half-typed", submitted: [] });
	});

	it("edits a prompt in place, preserves the occupied input, and Undo restores its rich draft and caret", async () => {
		const h = harness("half-typed", 4);
		const richText = ["half-", "typed"];
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "draft-image" }];
		const links = ["file:///draft.png"];
		h.editor.richText = richText;
		h.editor.images = images;
		h.editor.links = links;

		await h.controller.runTurnAction("edit", { role: "user", at: 10 });

		expect(h.navigateTree).toHaveBeenCalledWith("u1", REWIND);
		expect(h.abortForRewind).toHaveBeenCalledWith(undefined);
		expect(h.preserveDraft).toHaveBeenCalledTimes(1);
		expect(h.editor).toMatchObject({ text: "first prompt", submitted: [] });
		const [message, options] = h.statuses.at(-1)!;
		expect(message).toBe("Rewound 2 turns");
		expect(options?.action).toMatchObject({ act: "undo", label: "Undo" });

		options!.action!.run();
		await h.undone;
		expect(h.navigateTree).toHaveBeenLastCalledWith("a2", { requireIdle: true });
		expect(h.editor).toMatchObject({
			text: "half-typed",
			richText: flattenRichText(richText),
			images,
			links,
			cursor: 4,
		});
	});

	it("merges the live rich draft after delayed withdrawal cleanup, in attachment order", async () => {
		const h = harness("before Escape", 3);
		const restoredImage: ImageContent = { type: "image", mimeType: "image/png", data: "prompt-image" };
		const laterImage: ImageContent = { type: "image", mimeType: "image/png", data: "later-image" };
		const restoredRich: readonly RichTextPart[] = ["second prompt ", { type: "image", n: 1 }];
		h.navigateTree.mockImplementation(async () => ({
			cancelled: false,
			editorText: "second prompt",
			editorRichText: restoredRich,
			editorImages: [restoredImage],
		}));
		const abortStarted = Promise.withResolvers<void>();
		const releaseAbort = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		const releaseRebuild = Promise.withResolvers<void>();
		h.abortForRewind.mockImplementation(async () => {
			abortStarted.resolve();
			await releaseAbort.promise;
		});
		vi.spyOn(h.ctx, "renderInitialMessages").mockImplementation(async () => {
			rebuildStarted.resolve();
			await releaseRebuild.promise;
		});

		const restoring = h.controller.restoreUnstartedTurn();
		await abortStarted.promise;
		h.ctx.composer.setRichText(["typed during abort"]);
		releaseAbort.resolve();
		await rebuildStarted.promise;
		h.ctx.composer.setRichText(
			["typed during abort and rebuild ", { type: "image", n: 1 }],
			[laterImage],
			["file:///later.png"],
		);
		releaseRebuild.resolve();
		await restoring;

		expect(h.abortForRewind).toHaveBeenCalledWith({ preserveAsyncJobs: true });
		expect(h.preserveDraft).toHaveBeenCalledTimes(1);
		expect(h.editor.richText).toEqual([
			"second prompt ",
			{ type: "image", n: 1 },
			"\ntyped during abort and rebuild ",
			{ type: "image", n: 2 },
		]);
		expect(h.editor.images).toEqual([restoredImage, laterImage]);
		expect(h.editor.links).toEqual([undefined, "file:///later.png"]);
		expect(h.editor.cursor).toBe(h.editor.text.length);
		expect(h.editor.text).not.toContain("before Escape");
	});
});
