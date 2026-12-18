import { describe, expect, it, vi } from "bun:test";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { acceptPromptReceipt, hasPromptReceipt } from "@oh-my-pi/pi-coding-agent/session/prompt-receipt";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/**
 * An editor wired for Enter while main streams, with `overrides` on `steeringTarget: aside` and the /btw side
 * taking `takes`.
 */
function streaming(
	overrides: Parameters<typeof Settings.isolated>[0] = {},
	{ takes = true }: { takes?: boolean } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({ steeringTarget: "aside", ...overrides }),
			askBtwWhileWorking,
		},
		session: { isStreaming: true },
	});
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
	return { ...t, askBtwWhileWorking, submit };
}

describe("Enter while main works", () => {
	it("with aside, hands a plain message to the side conversation as typed, and main gets nothing", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({
			question: "also add new arrivals",
			draft: { text: "also add new arrivals" },
		});
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("steers as before with steer, for slash input, and when no side turn took the message", async () => {
		for (const [t, text] of [
			[streaming({ steeringTarget: "steer" }), "also add new arrivals"],
			[streaming(), "/unknown thing"],
			[streaming({}, { takes: false }), "also add new arrivals"],
		] as const) {
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});

	it("steers once, without asking the side conversation, on a quick second Enter", async () => {
		const t = streaming();
		const first = t.submit("also add new arrivals");
		await t.submit("");
		await first;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
	});

	it("keeps the aside when the second Enter comes late", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		await t.submit("");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps two messages sent in quick succession as two asides, in order", async () => {
		const t = streaming();
		await Promise.all([t.submit("first"), t.submit("second")]);
		expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["first", "second"]);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("prompts main when the run ends while the message is held", async () => {
		const t = streaming();
		const sent = t.submit("also add new arrivals");
		t.session.isStreaming = false;
		await sent;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("keeps a detached restore-once receipt on the aside submission without consuming it at routing", async () => {
		const t = streaming();
		t.editor.setText("restored question");
		const accept = vi.fn(async () => {});
		t.editor.setPromptReceipt({ accept });
		const richText = t.editor.richText();
		t.editor.clearDraft({ recall: false });
		await t.editor.onSubmit?.("restored question", richText);
		const message = t.askBtwWhileWorking.mock.calls[0]![0];
		expect(accept).not.toHaveBeenCalled();
		expect(hasPromptReceipt(message.draft.richText)).toBe(true);
		await acceptPromptReceipt(message.draft.richText!, t.ctx.session);
		expect(accept).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps audio on the main steer path when aside is enabled", async () => {
		const t = streaming();
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" };
		t.editor.setRichText(["listen ", { type: "audio", n: 1 }], [], [], [audio], ["/clip.wav"]);
		const richText = t.editor.richText();
		await t.editor.onSubmit?.("listen", richText);
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({
			streamingBehavior: "steer",
			audios: [audio],
		});
	});
});
