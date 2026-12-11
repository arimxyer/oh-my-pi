import { describe, expect, it, spyOn } from "bun:test";
import { agentLoop, normalizeMessagesForProvider } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, AssistantMessageEvent, Message, ThinkingContent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";

const EPOCH = 1_700_000_000_000;

interface TimedEvent {
	at: number;
	event?: AssistantMessageEvent;
	abort?: boolean;
}

/** Drive the real loop with immutable provider snapshots and deterministic receipt times. */
async function capture(steps: TimedEvent[], final: AssistantMessage) {
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	// Deliberately run the wall clock backwards: durations must use the monotonic clock.
	const wall = spyOn(Date, "now").mockImplementation(() => EPOCH - now);
	const controller = new AbortController();
	const context: AgentContext = { systemPrompt: [], messages: [], tools: [] };
	const model = createMockModel().model;
	const response = new AssistantMessageEventStream();
	// Deliver real stream events when the consumer requests them, keeping receipt times deterministic.
	response[Symbol.asyncIterator] = async function* () {
		for (const step of steps) {
			now = step.at;
			if (step.abort) controller.abort();
			if (step.event) {
				response.push(step.event);
				yield step.event;
			}
		}
		if (!response.done) response.end(final);
	};
	try {
		const events: AgentEvent[] = [];
		const stream = agentLoop(
			[createUserMessage("think")],
			context,
			{
				model,
				convertToLlm: messages =>
					messages.filter(message => ["user", "assistant", "toolResult"].includes(message.role)) as Message[],
			},
			controller.signal,
			() => response,
		);
		for await (const event of stream) events.push(event);
		const messages = await stream.result();
		const assistant = messages.find((message): message is AssistantMessage => message.role === "assistant");
		if (!assistant) throw new Error("Expected a completed assistant message");
		return { assistant, events, model, context };
	} finally {
		clock.mockRestore();
		wall.mockRestore();
	}
}

function thought(thinking = "reasoning"): ThinkingContent {
	return { type: "thinking", thinking };
}

function snapshot(content: AssistantMessage["content"]): AssistantMessage {
	return createAssistantMessage(content);
}

function timings(message: AssistantMessage) {
	return message.content.flatMap(block => (block.type === "thinking" ? [block.duration] : []));
}

describe("provider-independent measured thinking timing", () => {
	it("measures each block, preserves immutable updates, and attaches timing to replaced final content", async () => {
		const first = thought("first");
		const second = thought("second");
		const final = snapshot([first, second, { type: "text", text: "answer" }]);
		const { assistant, events, model } = await capture(
			[
				{ at: 0, event: { type: "start", partial: snapshot([]) } },
				{ at: 1000, event: { type: "thinking_start", contentIndex: 0, partial: snapshot([{ ...first }]) } },
				{
					at: 2000,
					event: { type: "thinking_delta", contentIndex: 0, delta: "first", partial: snapshot([{ ...first }]) },
				},
				{
					at: 3400,
					event: { type: "thinking_end", contentIndex: 0, content: "first", partial: snapshot([{ ...first }]) },
				},
				{
					at: 5000,
					event: { type: "thinking_start", contentIndex: 1, partial: snapshot([{ ...first }, { ...second }]) },
				},
				{
					at: 8600,
					event: {
						type: "thinking_end",
						contentIndex: 1,
						content: "second",
						partial: snapshot([{ ...first }, { ...second }]),
					},
				},
				{ at: 999_000, event: { type: "done", reason: "stop", message: final } },
			],
			final,
		);
		expect(timings(assistant)).toEqual([2400, 3600]);
		const starts = events.filter(
			event => event.type === "message_update" && event.assistantMessageEvent.type === "thinking_start",
		);
		const firstStart = starts[0];
		const firstThought =
			firstStart?.type === "message_update" ? (firstStart.message as AssistantMessage).content[0] : undefined;
		expect(firstThought?.type === "thinking" && firstThought.thinkingTiming).toEqual({ startedAt: EPOCH - 1000 });
		const replay = JSON.parse(JSON.stringify(assistant)) as AssistantMessage;
		expect(timings(replay)).toEqual(timings(assistant));
		const [outbound] = normalizeMessagesForProvider([assistant], model);
		expect(
			outbound?.role === "assistant" &&
				outbound.content.flatMap(block => (block.type === "thinking" ? [block.thinkingTiming] : [])),
		).toEqual([undefined, undefined]);
		expect(timings(assistant)[0]).toBe(2400);
	});

	it("stops an unclosed thought when answer text starts, not when the request finishes", async () => {
		const content: AssistantMessage["content"] = [thought(), { type: "text", text: "answer" }];
		const final = snapshot(content);
		const { assistant } = await capture(
			[
				{ at: 0, event: { type: "start", partial: snapshot([]) } },
				{ at: 1000, event: { type: "thinking_start", contentIndex: 0, partial: snapshot([thought()]) } },
				{ at: 4500, event: { type: "text_start", contentIndex: 1, partial: snapshot(content) } },
				{ at: 999_000, event: { type: "done", reason: "stop", message: final } },
			],
			final,
		);
		expect(timings(assistant)).toEqual([3500]);
	});

	for (const ending of ["done", "error", "timeout", "trailing", "abort"] as const) {
		it(`closes an open thought on ${ending} without thinking_end`, async () => {
			const final = snapshot(ending === "timeout" ? [] : [thought()]);
			const steps: TimedEvent[] = [
				{ at: 0, event: { type: "start", partial: snapshot([]) } },
				{ at: 1000, event: { type: "thinking_start", contentIndex: 0, partial: snapshot([thought()]) } },
			];
			if (ending === "done") steps.push({ at: 4800, event: { type: "done", reason: "stop", message: final } });
			else if (ending === "error" || ending === "timeout") {
				final.stopReason = "error";
				final.errorMessage = ending === "timeout" ? "stream stalled" : "provider failed";
				if (ending === "timeout") final.errorId = AIError.create(AIError.Flag.Transient, AIError.Flag.Timeout);
				steps.push({ at: 4800, event: { type: "error", reason: "error", error: final } });
			} else if (ending === "abort") {
				steps.push({
					at: 4800,
					abort: true,
					event: { type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial: snapshot([thought()]) },
				});
			} else steps.push({ at: 4800 });
			const { assistant, events } = await capture(steps, final);
			expect(timings(assistant)).toEqual([3800]);
			expect(timings(JSON.parse(JSON.stringify(assistant)) as AssistantMessage)).toEqual([3800]);
			const firstStart = events.find(
				event => event.type === "message_update" && event.assistantMessageEvent.type === "thinking_start",
			);
			expect(firstStart?.type === "message_update" && (firstStart.message as AssistantMessage).content[0]).toEqual({
				...thought(),
				thinkingTiming: { startedAt: EPOCH - 1000 },
			});
		});
	}

	it("does not invent timing for an unobserved thought or retain timing across a provider restart", async () => {
		const final = snapshot([thought("replacement")]);
		const { assistant } = await capture(
			[
				{ at: 0, event: { type: "start", partial: snapshot([]) } },
				{ at: 1000, event: { type: "thinking_start", contentIndex: 0, partial: snapshot([thought("discarded")]) } },
				{ at: 3000, event: { type: "start", partial: snapshot([]) } },
				{
					at: 4000,
					event: {
						type: "thinking_end",
						contentIndex: 0,
						content: "replacement",
						partial: snapshot([thought("replacement")]),
					},
				},
				{ at: 5000, event: { type: "done", reason: "stop", message: final } },
			],
			final,
		);
		expect(timings(assistant)).toEqual([undefined]);
	});
});

it("closes a preceding unended block at the next thought's start", async () => {
	const final = snapshot([thought("one"), thought("two")]);
	const { assistant } = await capture(
		[
			{ at: 0, event: { type: "start", partial: snapshot([]) } },
			{ at: 1000, event: { type: "thinking_start", contentIndex: 0, partial: snapshot([thought("one")]) } },
			{
				at: 2000,
				event: { type: "thinking_start", contentIndex: 1, partial: snapshot([thought("one"), thought("two")]) },
			},
			{ at: 4000, event: { type: "done", reason: "stop", message: final } },
		],
		final,
	);
	expect(timings(assistant)).toEqual([1000, 2000]);
});

it("measures from the first observed thinking delta when the provider omits its start event", async () => {
	const final = snapshot([thought()]);
	const { assistant } = await capture(
		[
			{ at: 0, event: { type: "start", partial: snapshot([]) } },
			{
				at: 1000,
				event: { type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial: snapshot([thought()]) },
			},
			{ at: 4000, event: { type: "done", reason: "stop", message: final } },
		],
		final,
	);
	expect(timings(assistant)).toEqual([3000]);
});
