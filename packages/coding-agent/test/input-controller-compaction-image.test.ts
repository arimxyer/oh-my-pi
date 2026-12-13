/**
 * Attachments queued during compaction survive delivery and return to the editor.
 * Restoring queued media into a draft that already holds attachments keeps
 * image and audio atoms aligned with their own pending slots (#2531).
 */
import { beforeAll, describe, expect, test, vi } from "bun:test";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";
import { pngImage as img } from "./helpers/tcodingagen16";

beforeAll(() => {
	initTheme();
});

function makeCtx(
	queue: CompactionQueuedMessage[] = [],
	sessionQueue: RestoredQueuedMessage[][] = [[], []],
	draft?: { text: string; images: ImageContent[] },
) {
	const composer = new Composer({ text: draft?.text ?? "" });
	composer.pendingImages.push(...(draft?.images ?? []));
	composer.pendingImageLinks.push(...(draft?.images ?? []).map(() => undefined));
	const session = {
		isStreaming: false,
		isCompacting: false,
		extensionRunner: undefined,
		customCommands: [],
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
		clearQueue: () => ({ steering: sessionQueue[0], followUp: sessionQueue[1] }),
		dropQueuedMessages: () => {},
		prompt: vi.fn(
			async (
				_text: string,
				_options?: { images?: ImageContent[]; audios?: AudioContent[]; richText?: readonly RichTextPart[] },
			) => {},
		),
		followUp: vi.fn(async (_text: string, _images?: ImageContent[], _options?: { audios?: AudioContent[] }) => {}),
	};
	const ctx = {
		session,
		compactionQueuedMessages: [...queue],
		composer,
		fileSlashCommands: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text.startsWith("/"),
		recordLocalSubmission: () => () => {},
		withLocalSubmission: async <T>(_text: string, run: () => Promise<T>) => run(),
		updatePendingMessagesDisplay: () => {},
		showError: () => {},
		showStatus: () => {},
	} as unknown as InteractiveModeContext;
	const restore = () => new InputController(ctx).restoreQueuedMessagesToEditor();
	return { ctx, session, composer, restore };
}

describe("compaction queue attachment forwarding", () => {
	test("queueCompactionMessage stores attachments, consumes pending state, and normalizes empty media", () => {
		const image = img("aGVsbG8=");
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" };
		const { ctx, composer } = makeCtx();
		composer.pendingImages.push(image);
		composer.pendingImageLinks.push("clipboard");
		composer.pendingAudios.push(audio);
		composer.pendingAudioLinks.push("/tmp/queued.mp3");
		const helpers = new UiHelpers(ctx);
		helpers.queueCompactionMessage("look at this screenshot", "steer", [image], {
			audios: [audio],
			audioLinks: ["/tmp/queued.mp3"],
		});
		helpers.queueCompactionMessage("no attachments here", "followUp", [], { audios: [], audioLinks: [] });

		expect(ctx.compactionQueuedMessages).toEqual([
			{
				text: "look at this screenshot",
				mode: "steer",
				images: [image],
				audios: [audio],
				audioLinks: ["/tmp/queued.mp3"],
			},
			{ text: "no attachments here", mode: "followUp", images: undefined },
		]);
		// Pending state is consumed so the next message does not resend the attachments.
		expect(composer.pendingImages).toEqual([]);
		expect(composer.pendingImageLinks).toEqual([]);
		expect(composer.pendingAudios).toEqual([]);
		expect(composer.pendingAudioLinks).toEqual([]);
	});

	test("queues safe text and still delivers an anonymous secret atom after compaction", async () => {
		const { ctx, session } = makeCtx();
		const richText = ["use ", { type: "secret", id: "", ref: "opaque-token" }] as const;
		const helpers = new UiHelpers(ctx);
		helpers.queueCompactionMessage("use $$opaque-token$$", "steer", undefined, { richText });

		expect(ctx.compactionQueuedMessages[0]?.text).toBe("use ");
		await helpers.flushCompactionQueue();
		expect(session.prompt.mock.calls[0]?.[0]).toBe("use ");
		expect(session.prompt.mock.calls[0]?.[1]?.richText).toEqual(richText);
	});

	test("flush forwards attachments to the prompt consumer and the willRetry follow-up consumer", async () => {
		const image = img("d29ybGQ=");
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" };
		const first = makeCtx([{ text: "describe this", mode: "steer", images: [image], audios: [audio] }]);
		await new UiHelpers(first.ctx).flushCompactionQueue({ willRetry: false });
		await Promise.resolve();
		await Promise.resolve();
		expect(first.session.prompt).toHaveBeenCalledTimes(1);
		expect(first.session.prompt.mock.calls[0]?.[0]).toBe("describe this");
		expect(first.session.prompt.mock.calls[0]?.[1]?.images).toEqual([image]);
		expect(first.session.prompt.mock.calls[0]?.[1]?.audios).toEqual([audio]);

		const retry = makeCtx([{ text: "and this one", mode: "followUp", images: [image], audios: [audio] }]);
		await new UiHelpers(retry.ctx).flushCompactionQueue({ willRetry: true });
		expect(retry.session.followUp.mock.calls.map(call => call.slice(0, 2))).toEqual([["and this one", [image]]]);
		expect(retry.session.followUp.mock.calls[0]?.[2]?.audios).toEqual([audio]);
	});

	test.each([
		["/skill:review this", false],
		["/skill:review this", true],
		["/new", false],
		["/new", true],
	] as const)("keeps unsupported %s audio queued on a willRetry=%s flush", async (text, willRetry) => {
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" };
		const queued: CompactionQueuedMessage = {
			text,
			richText: [text, " ", { type: "audio", n: 1, link: "/tmp/review.mp3" }],
			mode: "followUp",
			audios: [audio],
			audioLinks: ["/tmp/review.mp3"],
		};
		const { ctx, session } = makeCtx([queued]);
		ctx.skillCommands = new Map([
			["skill:review", { name: "review", description: "", filePath: "", baseDir: "", source: "test" }],
		]);
		ctx.isKnownSlashCommand = command => command === "/new";
		ctx.handleNewCommand = vi.fn(async () => {});
		const errors: string[] = [];
		ctx.showError = error => errors.push(error);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry });

		expect(errors).toEqual([expect.stringContaining("Audio attachments are not supported")]);
		expect(ctx.compactionQueuedMessages).toEqual([queued]);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(session.followUp).not.toHaveBeenCalled();
		expect(ctx.handleNewCommand).not.toHaveBeenCalled();
	});
});

describe("compaction queue Alt+Up restore", () => {
	test("drains a compaction-queued skill and returns its images to the pending buffer", () => {
		const image = img("YmF6");
		const t = makeCtx([
			{ text: "/skill:foo bar", mode: "followUp", images: undefined },
			{ text: "look", mode: "steer", images: [image] },
		]);
		expect(t.restore()).toBe(2);
		expect(t.composer.expandedText()).toBe("look\n\n/skill:foo bar");
		expect(t.composer.pendingImages).toEqual([image]);
		expect(t.ctx.compactionQueuedMessages).toEqual([]);
	});

	test("session and compaction queues restore in pending-bar order", () => {
		const t = makeCtx(
			[
				{ text: "compaction steer", mode: "steer", images: undefined },
				{ text: "compaction followup", mode: "followUp", images: undefined },
			],
			[[{ text: "session steer" }], [{ text: "session followup" }]],
		);
		expect(t.restore()).toBe(4);
		expect(t.composer.expandedText()).toBe(
			"session steer\n\ncompaction steer\n\nsession followup\n\ncompaction followup",
		);
	});
});

describe("restoreQueuedMessagesToEditor image marker alignment", () => {
	const draftImg = img("ZHJhZnQ=");
	const restoreOver = (draftText: string, draftImages: ImageContent[], queued: RestoredQueuedMessage[]) => {
		const t = makeCtx([], [queued, []], { text: draftText, images: draftImages });
		t.restore();
		return t.composer;
	};

	test("renumbers queued markers past the draft's pending images, keeping WxH metadata", () => {
		const queuedImg = img("cXVldWVk");
		const composer = restoreOver(
			"[Image #1, 100x100] draft",
			[draftImg],
			[{ text: "look [Image #1, 800x600] now", images: [queuedImg] }],
		);
		// The draft image keeps slot 0; the queued image is appended at slot 1, so its marker becomes #2.
		expect(composer.expandedText()).toBe('look <IMG id="2" size="800x600"/> now\n\n[Image #1, 100x100] draft');
		expect(composer.pendingImages).toEqual([draftImg, queuedImg]);
	});

	test("accumulates the offset across multiple queued image-messages", () => {
		const [q1, q2a, q2b] = [img("cTE="), img("cTJh"), img("cTJi")];
		const composer = restoreOver(
			"see [Image #1]",
			[draftImg],
			[
				{ text: "first [Image #1]", images: [q1] },
				{ text: "second [Image #1] and [Image #2]", images: [q2a, q2b] },
			],
		);
		expect(composer.expandedText()).toBe(
			'first <IMG id="2"/>\n\nsecond <IMG id="3"/> and <IMG id="4"/>\n\nsee [Image #1]',
		);
		expect(composer.pendingImages).toEqual([draftImg, q1, q2a, q2b]);
	});

	test("leaves the queued text untouched when the draft has no pending images", () => {
		const queuedImg = img("cXVldWVk");
		const composer = restoreOver("", [], [{ text: "[Image #1] queued", images: [queuedImg] }]);
		expect(composer.expandedText()).toBe('<IMG id="1"/> queued');
		expect(composer.pendingImages).toEqual([queuedImg]);
	});
});
