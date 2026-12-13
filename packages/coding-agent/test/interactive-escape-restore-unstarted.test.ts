/**
 * Esc on a turn the model has not answered yet (no text, no reasoning, no tool call) withdraws
 * the turn instead of leaving an empty reply: the prompt goes back into the composer and the
 * branch no longer carries it, so resending cannot duplicate it.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeHarness } from "./helpers/tcodingagen19";
import { gate, pngImage } from "./helpers/tcodingagen16";

const PROMPT = "explain the build";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the escape restore");
		await Bun.sleep(5);
	}
}

describe("Esc before the model answers", () => {
	it("merges live attachments after abort cleanup without cancelling an earlier promoted manual job or changing its result owner", async () => {
		// The first token never arrives: the request sits in the mock's delay until the abort.
		const model = createMockModel({ responses: [{ delayMs: 60_000, content: ["late"] }] });
		const jobs = new AsyncJobManager({});
		const result = {
			output: "server stopped",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 14,
			outputLines: 1,
			outputBytes: 14,
		};
		const completion = Promise.withResolvers<typeof result>();
		vi.spyOn(bashExecutor, "executeBash").mockImplementation((_command, options) => {
			options?.onStart?.(() => []);
			options?.signal?.addEventListener("abort", () => completion.resolve({ ...result, cancelled: true }), {
				once: true,
			});
			return completion.promise;
		});
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			session: () => ({ ownedAsyncJobManager: jobs, agentId: "Main" }),
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		const cleanup = gate();
		const abortForRewind = h.session.abortForRewind.bind(h.session);
		vi.spyOn(h.session, "abortForRewind").mockImplementation(async options => {
			await abortForRewind(options);
			await cleanup.hold();
		});
		const originalImage = pngImage("b3JpZ2luYWw=");
		const liveImage = pngImage("bGl2ZQ==");
		const audio = (data: string): AudioContent => ({ type: "audio", data, mimeType: "audio/mpeg" });
		const originalAudios = [audio("Zmlyc3Q="), audio("c2Vjb25k")];
		const liveAudio = audio("bGl2ZQ==");
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const running = h.session.executeBash("private server", undefined, { excludeFromContext: true });
			const jobId = h.session.backgroundBash()!;
			expect(jobs.getJob(jobId)?.status).toBe("running");
			h.mode.composer.setRichText(
				[PROMPT, " ", { type: "image", n: 1 }, { type: "audio", n: 1 }, { type: "audio", n: 2 }],
				[originalImage],
				[undefined],
				originalAudios,
			);
			h.mode.composer.submit();
			await until(() => model.calls.length === 1);
			h.mode.composer.setText("draft before cleanup");

			pressKey(h.mode.shell, "escape");
			await cleanup.entered;
			expect(jobs.getJob(jobId)?.status).toBe("running");
			h.mode.composer.setRichText(
				[
					"live during cleanup ",
					{ type: "image", n: 1, link: "/tmp/live.png" },
					{ type: "audio", n: 1, link: "/tmp/live.mp3" },
				],
				[liveImage],
				["/tmp/live.png"],
				[liveAudio],
				["/tmp/live.mp3"],
			);
			cleanup.release();
			await until(() => h.mode.composer.text().startsWith(PROMPT));
			await h.term.settle();

			expect(h.mode.composer.text()).toStartWith(PROMPT);
			expect(h.mode.composer.text()).toContain("live during cleanup");
			expect(h.mode.composer.text()).not.toContain("draft before cleanup");
			expect(h.mode.composer.pendingImages.map(({ data, mimeType }) => ({ data, mimeType }))).toEqual(
				[originalImage, liveImage].map(({ data, mimeType }) => ({ data, mimeType })),
			);
			const restoredImageLink = h.mode.composer.pendingImageLinks[0]!;
			expect(Buffer.from(await Bun.file(restoredImageLink).arrayBuffer()).toString("base64")).toBe(
				originalImage.data,
			);
			expect(h.mode.composer.pendingImageLinks[1]).toBe("/tmp/live.png");
			expect(h.mode.composer.pendingAudios.map(({ data, mimeType }) => ({ data, mimeType }))).toEqual(
				[...originalAudios, liveAudio].map(({ data, mimeType }) => ({ data, mimeType })),
			);
			expect(h.mode.composer.pendingAudioLinks[2]).toBe("/tmp/live.mp3");
			const attachments = h.mode.composer
				.richText()
				.filter(part => typeof part !== "string" && (part.type === "image" || part.type === "audio"));
			expect(attachments).toMatchObject([
				{ type: "image", n: 1 },
				{ type: "audio", n: 1 },
				{ type: "audio", n: 2 },
				{ type: "image", n: 2, link: "/tmp/live.png" },
				{ type: "audio", n: 3, link: "/tmp/live.mp3" },
			]);
			const branch = h.session.sessionManager.getBranch();
			expect(branch.some(entry => entry.type === "message" && entry.message.role === "user")).toBe(false);
			expect(transcriptText(h.mode.shell)).not.toContain(PROMPT);
			expect(jobs.getJob(jobId)?.status).toBe("running");

			completion.resolve(result);
			expect((await running).cancelled).toBe(false);
			await jobs.getJob(jobId)?.promise;
			expect(jobs.getJob(jobId)?.status).toBe("completed");
			expect(
				h.session.sessionManager
					.getBranch()
					.some(entry => entry.type === "message" && entry.message.role === "bashExecution"),
			).toBe(false);
			expect(
				h.session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "bashExecution"),
			).toMatchObject({
				message: { command: "private server", output: result.output, excludeFromContext: true, cancelled: false },
			});
		} finally {
			cleanup.release();
			completion.resolve(result);
			await h.dispose();
		}
	});

	it("withdraws an unanswered user-invoked skill without removing the previous answer", async () => {
		const model = createMockModel({
			responses: [{ content: ["previous answer"] }, { delayMs: 60_000, content: ["late"] }],
		});
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			await h.session.prompt("previous prompt");
			await h.session.waitForIdle();
			const previousAnswer = h.session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant")!;
			const running = h.session.promptCustomMessage({
				customType: "skill-prompt",
				content: "Expanded review instructions",
				display: true,
				attribution: "user",
				details: { name: "review", args: "the build" },
			});
			await until(() => model.calls.length === 2);

			expect(h.mode.restoreUnstartedTurn()).toBe(true);
			await until(() => h.mode.composer.text() === "/skill:review the build");
			await running;
			await h.term.settle();

			const branch = h.session.sessionManager.getBranch();
			expect(branch.some(entry => entry.id === previousAnswer.id)).toBe(true);
			expect(branch.some(entry => entry.type === "custom_message" && entry.customType === "skill-prompt")).toBe(
				false,
			);
			expect(transcriptText(h.mode.shell)).toContain("previous answer");
		} finally {
			await h.dispose();
		}
	});

	for (const context of ["kept", "compacted"] as const) {
		it(`stops only the approval turn after a silently aborted plan proposal (${context} context)`, async () => {
			const model = createMockModel({
				responses: [{ content: ["finished work"] }, { delayMs: 60_000, content: ["late"] }],
			});
			const h = await createModeHarness({
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
				agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
				startTerminal: true,
				terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
			});
			try {
				await h.mode.init({ suppressWelcomeIntro: true });
				await h.session.prompt(PROMPT);
				await h.session.waitForIdle();
				const proposal = createAssistantMessage("");
				proposal.content = [];
				proposal.stopReason = "aborted";
				h.session.sessionManager.appendMessage(proposal);
				// Compaction leaves the typed prompt on the branch but not in the model's context.
				if (context === "kept") h.session.agent.appendMessage(proposal);
				else h.session.agent.replaceMessages([]);
				const before = h.session.sessionManager.getBranch().map(entry => entry.id);

				const approval = h.session.prompt("Plan approved", { synthetic: true });
				await until(() => model.calls.length === 2);
				pressKey(h.mode.shell, "escape");
				await approval;
				await h.session.waitForIdle();
				await h.term.settle();

				const after = h.session.sessionManager.getBranch().map(entry => entry.id);
				expect(after.slice(0, before.length)).toEqual(before);
				expect(h.mode.composer.text()).toBe("");
			} finally {
				await h.dispose();
			}
		});
	}

	it("leaves a turn that already reasoned to the ordinary abort", async () => {
		const h = await createModeHarness({});
		try {
			h.session.agent.state.isStreaming = true;
			h.session.agent.state.messages.push({ role: "user", content: "keep going", timestamp: Date.now() });
			const assistant = createAssistantMessage("");
			assistant.content = [{ type: "thinking", thinking: "weighing the options" }];
			h.session.agent.state.messages.push(assistant);

			expect(h.mode.restoreUnstartedTurn()).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});
