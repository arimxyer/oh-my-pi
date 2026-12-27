/** Failed focused submissions keep their attachments in the original editor or in recall history after a view switch. */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { keyEvent } from "./helpers/input-harness";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

describe("InputController focused submit restore-on-error", () => {
	it.each([
		["look at this [Image #1]", 'look at this <IMG id="1" path="local://draft.png"/>', "local://draft.png"],
		["[Image #1]", '<IMG id="1"/>', undefined],
	])("restores %p and its pending image when the focused prompt rejects", async (text, expected, link) => {
		const image = pngImage("aW1hZ2U=");
		const prompt = vi.fn(async () => {
			throw new Error("focused dispatch rejected");
		});
		const viewSession = { isStreaming: true, queuedMessageCount: 0, prompt, abort: vi.fn() };
		const t = createInputContext({ ctx: { viewSession, focusedAgentId: "Worker" }, session: { isStreaming: true } });
		t.editor.pendingImages.push(image);
		t.editor.pendingImageLinks.push(link);
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();
		// Enter took the text; the images stay for the submit handler.
		submitDraft(t.editor, text);
		await controller.waitForSubmissionDispatches();

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(t.ctx.showError).toHaveBeenCalledWith("focused dispatch rejected");
		expect(t.editor.expandedText()).toBe(expected);
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual([link]);
	});

	it.each(["enter", "followUp"] as const)(
		"forwards compacted audio and restores it beside newer input on %s failure",
		async via => {
			const audio = {
				type: "audio",
				data: "c291bmQ=",
				mimeType: "audio/wav",
				sourcePath: "/tmp/voice.wav",
			} as const;
			const image = pngImage();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const prompt = vi.fn(async (_text: string, _options?: unknown) => {
				entered.resolve();
				await release.promise;
				throw new Error("audio dispatch rejected");
			});
			const t = createInputContext({
				ctx: { focusedAgentId: "Worker", viewSession: { isStreaming: true, queuedMessageCount: 0, prompt } },
				session: { isStreaming: true },
			});
			const controller = new InputController(t.ctx);
			controller.setupEditorSubmitHandler();
			t.editor.setRichText(
				["listen ", { type: "image", n: 2 }, { type: "audio", n: 3 }],
				[pngImage("unused"), image],
				[undefined, "/tmp/image.png"],
				[audio, audio, audio],
				[undefined, undefined, "/tmp/voice.wav"],
			);
			if (via === "enter") t.editor.submit();
			const sending = via === "followUp" ? controller.handleFollowUp() : controller.waitForSubmissionDispatches();
			await entered.promise;
			expect(prompt.mock.calls[0]?.[1]).toMatchObject({
				images: [image],
				audios: [audio],
				richText: [
					"listen ",
					{ type: "image", n: 1, link: "/tmp/image.png" },
					{ type: "audio", n: 1, link: "/tmp/voice.wav" },
				],
			});
			const newer = { ...audio, data: "bmV3", sourcePath: "/tmp/new.wav" };
			t.editor.setRichText(["newer ", { type: "audio", n: 1 }], [], [], [newer], ["/tmp/new.wav"]);
			release.resolve();
			await sending;
			expect(t.editor.pendingImages).toEqual([image]);
			expect(t.editor.pendingImageLinks).toEqual(["/tmp/image.png"]);
			expect(t.editor.pendingAudios).toEqual([newer, audio]);
			expect(t.editor.pendingAudioLinks).toEqual(["/tmp/new.wav", "/tmp/voice.wav"]);
			expect(t.editor.richText()).toEqual([
				"listen ",
				{ type: "image", n: 1, link: "/tmp/image.png" },
				{ type: "audio", n: 2, link: "/tmp/voice.wav" },
				"\n\nnewer ",
				{ type: "audio", n: 1, link: "/tmp/new.wav" },
			]);
		},
	);

	it("recalls dropped follow-up media after a view switch without replacing main's draft", async () => {
		const entered = Promise.withResolvers<void>();
		const dropped = Promise.withResolvers<boolean>();
		const prompt = vi.fn(() => {
			entered.resolve();
			return dropped.promise;
		});
		const t = createInputContext({ ctx: { focusedAgentId: "Worker", viewSession: { prompt } } });
		const controller = new InputController(t.ctx);
		const image = pngImage();
		const audio = { type: "audio", data: "c291bmQ=", mimeType: "audio/wav" } as const;
		t.editor.setRichText(
			["review ", { type: "image", n: 1 }, { type: "audio", n: 1 }],
			[image],
			["/tmp/task.png"],
			[audio],
			["/tmp/task.wav"],
		);
		const original = t.editor.richText();
		const sending = controller.handleFollowUp();
		await entered.promise;
		Object.assign(t.ctx, { focusedAgentId: undefined, viewSession: t.session });
		t.editor.setText("main draft");
		dropped.reject(new PromptDroppedError());
		await sending;
		expect(t.editor.text()).toBe("main draft");
		expect(t.fn.showWarning).toHaveBeenCalledWith(expect.stringContaining("Worker"));
		expect(t.fn.showError).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();

		t.editor.clearDraft({ recall: false });
		t.editor.field.handlers.onKey?.(keyEvent("up"));
		expect(t.editor.richText()).toEqual(original);
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual(["/tmp/task.png"]);
		expect(t.editor.pendingAudios).toEqual([audio]);
		expect(t.editor.pendingAudioLinks).toEqual(["/tmp/task.wav"]);
	});

	it.each(["enter", "followUp"] as const)("keeps unsupported side-route audio without dispatch on %s", async via => {
		const audio = { type: "audio", data: "c291bmQ=", mimeType: "audio/wav" } as const;
		const t = createInputContext({ ctx: { isBtwFocused: true } });
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();
		t.editor.setRichText(["listen ", { type: "audio", n: 1 }], [], [], [audio], ["/tmp/voice.wav"]);
		if (via === "enter") {
			t.editor.submit();
			await controller.waitForSubmissionDispatches();
		} else await controller.handleFollowUp();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.pendingAudios).toEqual([audio]);
		expect(t.editor.pendingAudioLinks).toEqual(["/tmp/voice.wav"]);
		expect(t.editor.richText()).toEqual(["listen ", { type: "audio", n: 1, link: "/tmp/voice.wav" }]);
		expect(t.fn.showWarning).toHaveBeenCalledWith(expect.stringContaining("not supported"));
	});
});
