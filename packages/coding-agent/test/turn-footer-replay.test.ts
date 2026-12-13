import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { setNativeRenderingForTest, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import {
	DEFAULT_USAGE_ITEMS,
	USAGE_ITEMS,
	type UsageItem,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { termOf } from "../src/ui/styles/panels/common";

const AT = new Date(2026, 0, 2, 3, 4, 5).getTime();
const user = (timestamp = AT): AgentMessage => ({ role: "user", content: "go", timestamp });
const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } } as const;
const result: AgentMessage = {
	role: "toolResult",
	toolCallId: call.id,
	toolName: call.name,
	content: [{ type: "text", text: "a.txt" }],
	isError: false,
	timestamp: AT + 2_000,
};

function assistant(text: string, input: number, output: number, offset = 3_000, cost = 0): AssistantMessage {
	const message = createAssistantMessage(text);
	return {
		...message,
		usage: {
			...message.usage,
			input,
			output,
			totalTokens: input + output,
			cost: { ...message.usage.cost, total: cost },
		},
		timestamp: AT + offset,
		completedAt: AT + offset + 1_000,
	};
}

function toolRequest(): AssistantMessage {
	return { ...assistant("", 1_000, 10, 1_000, 0.0042), content: [call], stopReason: "toolUse" };
}

function withRole(node: UiNode, role: string): UiNode[] {
	return untrack(() => [
		...(node.props().role === role ? [node] : []),
		...node.children().flatMap(child => withRole(child, role)),
	]);
}

function values(node: UiNode): string[] {
	return untrack(() => (termOf<{ metrics?: { value: string }[] }>(node).metrics ?? []).map(metric => metric.value));
}

function replay(
	messages: AgentMessage[],
	items: readonly UsageItem[] = DEFAULT_USAGE_ITEMS,
	enabled = true,
	clipped = false,
) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({ "display.usage.items": items, "display.usage.enabled": enabled }),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	const context: SessionContext & { clipped: boolean } = {
		messages,
		clipped,
		models: {},
		injectedTtsrRules: [],
		mode: "none",
	};
	helpers.renderSessionContext(context);
	const rows = () => ctx.shell.transcript.blocks().flatMap(block => withRole(block.node, "omp.usage.turn"));
	return { ctx, helpers, context, rows };
}

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(() => resetSettingsForTest());

describe("unified completed-turn usage", () => {
	it("keeps each turn's totals on one strip after its final answer", () => {
		const { ctx, rows } = replay([
			user(),
			toolRequest(),
			result,
			assistant("One file: a.txt.", 2_000, 20),
			user(AT + 10_000),
			assistant("Anytime.", 500, 5, 11_000),
		]);
		try {
			expect(rows()).toHaveLength(2);
			expect(values(rows()[0]!)).toContain("turn 3K tok");
			expect(values(rows()[1]!)).toContain("turn 505 tok");
			const screen = createTestTerminal(() => ({ main: ctx.shell.transcript.blocks().map(block => block.node) }), {
				columns: 180,
				rows: 100,
			}).screen();
			expect(screen.findIndex(row => row.includes("turn 3K tok"))).toBeGreaterThan(
				screen.findIndex(row => row.includes("One file: a.txt.")),
			);
			expect(ctx.shell.transcript.blocks().flatMap(block => withRole(block.node, "omp.turn.usage"))).toEqual([]);
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it.each([
		{ request: [], time: true, tokens: true, cost: true },
		{ request: ["request.cost"], time: true, tokens: true, cost: false },
		{ request: ["request.delta"], time: false, tokens: true, cost: true },
		{ request: ["request.duration"], time: false, tokens: true, cost: true },
		{ request: ["request.input"], time: true, tokens: true, cost: true },
		{ request: ["request.output"], time: true, tokens: true, cost: true },
		{ request: ["request.input", "request.output"], time: true, tokens: false, cost: true },
		{ request: USAGE_ITEMS, time: false, tokens: false, cost: false },
	] satisfies { request: readonly UsageItem[]; time: boolean; tokens: boolean; cost: boolean }[])(
		"uses per-fact precedence across all layouts and native rendering: $request",
		({ request, time, tokens, cost }) => {
			const answer = { ...assistant("Done.", 500, 5, 1_000, 0.25), duration: 1_000 };
			const { ctx, rows } = replay([user(), answer], [...DEFAULT_USAGE_ITEMS, ...request]);
			try {
				for (const native of [false, true]) {
					setNativeRenderingForTest(native);
					for (const mode of ["grouped", "detailed", "concise", "hidden"] as const) {
						ctx.toolActivity = mode;
						expect(rows()).toHaveLength(1);
						const metrics = values(rows()[0]!);
						expect(metrics.includes("turn 2.0s")).toBe(time);
						expect(metrics.includes("turn 505 tok")).toBe(tokens);
						expect(
							metrics
								.filter(value => value.startsWith("turn ") && value.includes("$"))
								.map(value => Number(value.slice(value.indexOf("$") + 1))),
						).toEqual(cost ? [0.25] : []);
					}
				}
			} finally {
				setNativeRenderingForTest(false);
				ctx.shell.transcript.clear();
			}
		},
	);

	it("preserves selected turn facts when matching request fields have no value", () => {
		const answer = assistant("Done.", 500, 5, 1_000);
		const { ctx, rows } = replay([user(), answer], [...DEFAULT_USAGE_ITEMS, "request.duration", "request.cost"]);
		try {
			expect(rows()).toHaveLength(1);
			expect(values(rows()[0]!)).toContain("turn 2.0s");
			expect(values(rows()[0]!)).toContain("turn 505 tok");
			expect(values(rows()[0]!)).not.toContain("took 0ms");
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it.each(["stop", "error", "aborted"] as const)(
		"retains totals after an unbilled empty %s completion",
		stopReason => {
			const final = {
				...assistant("", 0, 0),
				stopReason,
				errorMessage: stopReason === "error" ? "Failure" : undefined,
			};
			const { ctx, rows } = replay(
				[user(), toolRequest(), result, final],
				[...DEFAULT_USAGE_ITEMS, "request.cost", "request.ttft"],
			);
			try {
				for (const mode of ["grouped", "detailed", "concise", "hidden"] as const) {
					ctx.toolActivity = mode;
					const metrics = rows().flatMap(values);
					expect(metrics.filter(value => value === "turn 1K tok")).toHaveLength(1);
					expect(metrics.filter(value => value === "turn 4.0s")).toHaveLength(1);
					// A preceding real request can show its cost; the unbilled final must not invent one.
					expect(metrics.filter(value => value === "turn $0.0042")).toHaveLength(
						mode === "grouped" && stopReason === "stop" ? 0 : 1,
					);
					expect(metrics.some(value => value.includes("ttft"))).toBe(false);
				}
			} finally {
				ctx.shell.transcript.clear();
			}
		},
	);

	it("shows turn totals without timestamps or visible answer content", () => {
		const final = {
			...assistant("", 500, 5),
			timestamp: undefined,
			completedAt: undefined,
		} as unknown as AssistantMessage;
		const { ctx, rows } = replay([final]);
		try {
			expect(rows()).toHaveLength(1);
			expect(values(rows()[0]!)).toEqual(["turn 505 tok"]);
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("does not create request facts for an unbilled turn", () => {
		const { ctx, rows } = replay([user(), assistant("Done.", 0, 0)], USAGE_ITEMS);
		try {
			expect(rows()).toHaveLength(1);
			expect(values(rows()[0]!)).toEqual(["turn 4.0s", "turn 0 tok"]);
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("omits incomplete clipped totals and restores them on full replay", () => {
		const final = assistant("Done.", 500, 5);
		const { ctx, helpers, rows } = replay([final], DEFAULT_USAGE_ITEMS, true, true);
		try {
			expect(rows()).toHaveLength(0);
			helpers.renderSessionContext({ messages: [user(), toolRequest(), result, final] } as SessionContext);
			expect(rows()).toHaveLength(1);
			expect(values(rows()[0]!)).toContain("turn 1.5K tok");
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("shows no strip when disabled or when the selected facts have no data", () => {
		for (const [items, enabled] of [
			[USAGE_ITEMS, false],
			[["request.cache"], true],
		] as const) {
			const { ctx, rows } = replay([user(), assistant("Hello.", 500, 5)], items, enabled);
			try {
				expect(rows()).toHaveLength(0);
			} finally {
				ctx.shell.transcript.clear();
			}
		}
	});

	it("preserves the same totals through retained replay repair", () => {
		const { ctx, helpers, context, rows } = replay(
			[user(), toolRequest(), result, assistant("Done.", 500, 5)],
			[...DEFAULT_USAGE_ITEMS, "request.input"],
		);
		try {
			const before = rows().map(values);
			const blocks = [...ctx.shell.transcript.blocks()];
			ctx.shell.transcript.stage();
			ctx.shell.transcript.commit({ parkExcept: new Set() });
			ctx.shell.transcript.stageRepair();
			helpers.renderSessionContext(context);
			ctx.shell.transcript.commit();
			expect(rows().map(values)).toEqual(before);
			for (const [index, block] of blocks.entries()) expect(ctx.shell.transcript.at(index)).toBe(block);
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("uses orchestration tokens in request buckets and completed-turn totals", () => {
		const answer = assistant("Done.", 1_000, 10);
		answer.usage = { ...answer.usage, orchestration: { input: 1_000, output: 500, cacheRead: 0 } };
		const { ctx, rows } = replay([user(), answer], ["request.input", "turn.tokens"]);
		try {
			expect(rows()).toHaveLength(1);
			expect(values(rows()[0]!)).toContain("2K");
			expect(values(rows()[0]!)).toContain("turn 2.5K tok");
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("keeps each rendered request cost instead of adding a second cumulative cost", () => {
		const { ctx, rows } = replay(
			[user(), toolRequest(), result, assistant("Done.", 500, 5, 3_000, 0.454)],
			["request.cost", "turn.cost"],
		);
		try {
			for (const mode of ["grouped", "detailed", "concise", "hidden"] as const) {
				ctx.toolActivity = mode;
				expect(
					rows()
						.flatMap(values)
						.filter(value => value.includes("$")),
				).toEqual(["$0.0042", "$0.454"]);
			}
		} finally {
			ctx.shell.transcript.clear();
		}
	});
});
