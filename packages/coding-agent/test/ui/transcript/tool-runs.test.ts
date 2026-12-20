/**
 * Collapsed activity (`display.toolActivity: grouped`): thinking and tool cards between visible
 * replies share one summary; clicking it shows their individual sections in order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayRequestStatusDelaySeconds, usageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { decodeStreamedToolArgs } from "../../../src/modes/controllers/tool-args-reveal";
import { TranscriptReplica } from "../../../src/modes/interactive/transcript-replica";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import type { TranscriptBlock } from "../../../src/ui/shell";
import { USAGE_ITEMS, type UsageItem } from "../../../src/modes/view-model/overlays/usage-row";
import type { FigureCell } from "../../../src/ui/transcript/figures/svg";
import type { ToolCall } from "../../../src/ui/transcript/tool-block";
import { isSettled, read, setNativeRenderingForTest, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import type { CoordinationDetails, JobSnapshot } from "../../../src/tools/details/wait";
import {
	attachTerminal,
	contextDisplay,
	createInteractiveModeContext,
	renderTranscript,
} from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, toolEnd, toolStart, useControllerEnv } from "../../helpers/ucodingagen14";
import { assistant, emit } from "../../helpers/t-coding-agen-1";

function bash(ctx: InteractiveModeContext, id: string, output: string, isError = false, intent?: string) {
	const pending = ctx.presentToolCall({
		id,
		name: "bash",
		args: { command: `echo ${id}`, ...(intent ? { i: intent } : {}) },
		tool: undefined,
		cwd: "/",
	});
	pending.setArgsComplete(id);
	pending.setExecutionStarted(id);
	pending.updateResult({ content: [{ type: "text", text: output }], isError }, false, id);
	pending.seal();
	return pending;
}

function groupHeader(ctx: InteractiveModeContext): UiNode {
	const find = (nodes: readonly UiNode[]): UiNode | undefined => {
		for (const node of nodes) {
			if (node.props().role === "omp.tool.run") return node;
			const found = find(node.children());
			if (found) return found;
		}
		return undefined;
	};
	const node = find(ctx.shell.transcript.nodes());
	if (!node) throw new Error("missing activity group");
	return node;
}

function failureEnvironment() {
	return staticEnvironment({
		...PLAIN_THEME,
		fg: (color, text) => (color === "error" ? `\x1b[31m${text}\x1b[0m` : text),
	});
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fake",
		model: "fake",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	} as AssistantMessage;
}

describe("grouped tool activity", () => {
	it("uses complete individual cards for grouped mode on native hosts", () => {
		setNativeRenderingForTest(true);
		const ctx = createInteractiveModeContext();
		try {
			ctx.toolActivity = "grouped";
			const pending = bash(ctx, "native-fallback", "native-output");
			expect(pending.call!.facts.presentation()).toBe("full");
			expect(ctx.toggleToolRuns()).toBeUndefined();
			ctx.toolActivity = "concise";
			expect(pending.call!.facts.presentation()).toBe("concise");
		} finally {
			ctx.shell.transcript.clear();
			setNativeRenderingForTest(false);
		}
	});

	it("shows folded child tools when a run opens, then opens only the clicked child", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		bash(ctx, "one", "first-output");
		bash(ctx, "two", "second-output");
		ctx.presentAssistant(reply("Between the runs."));
		bash(ctx, "three", "third-output");

		const rows = renderTranscript(ctx);
		const text = rows.join("\n");
		expect(rows.filter(row => row.includes("tool call"))).toEqual([
			expect.stringContaining("▸ 2 tool calls"),
			expect.stringContaining("▸ 1 tool call"),
		]);
		expect(text).toContain("Between the runs.");
		expect(text).not.toContain("first-output");
		expect(text).not.toContain("third-output");

		const term = attachTerminal(ctx, { columns: 120, rows: 60 });
		const row = term.screen().findIndex(line => line.includes("▸ 2 tool calls"));
		term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
		const shown = term.screen().join("\n");
		expect(shown).toContain("▾ 2 tool calls");
		expect(shown).toContain("echo one");
		expect(shown).toContain("echo two");
		expect(shown).not.toContain("first-output");
		expect(shown).not.toContain("second-output");
		expect(term.screen().find(line => line.includes("echo one") && line.startsWith("├"))).toBeDefined();
		expect(term.screen().find(line => line.includes("echo two") && line.startsWith("└"))).toBeDefined();
		const child = term.screen().findIndex(line => line.includes("echo one"));
		term.mouse({ row: child, col: 2, button: "left", action: "press", mods: [] });
		expect(term.screen().join("\n")).toContain("first-output");
		expect(
			term
				.screen()
				.find(line => line.includes("first-output"))
				?.startsWith("│"),
		).toBe(true);
		expect(term.screen().join("\n")).not.toContain("second-output");
		expect(shown).not.toContain("third-output");
		term.dispose();
	});

	it("names how many calls of a run failed, only when one did", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		bash(ctx, "one", "ok");
		bash(ctx, "two", "boom", true);
		bash(ctx, "three", "boom", true);
		ctx.presentAssistant(reply("Between the runs."));
		bash(ctx, "four", "ok");

		const runs = renderTranscript(ctx).filter(row => row.includes("tool call"));
		expect(runs).toEqual([expect.stringContaining("2 failed"), expect.not.stringContaining("failed")]);
	});

	it("keeps failed jobs visible in folded waits and groups without losing a child's local fold", () => {
		const ctx = createInteractiveModeContext();
		const display = contextDisplay(ctx);
		display.toolActivity.set("grouped");
		const pending = ctx.presentToolCall({ id: "wait", name: "wait", args: {}, tool: undefined, cwd: "/" });
		const failed: JobSnapshot = {
			id: "bad",
			type: "bash",
			status: "failed",
			label: "build",
			durationMs: 1,
			errorText: "build error",
		};
		const running: JobSnapshot = { id: "live", type: "bash", status: "running", label: "check", durationMs: 2 };
		pending.setExecutionStarted("wait");
		pending.updateResult(
			{
				content: [],
				details: { op: "wait", jobs: [running, failed] } satisfies CoordinationDetails,
			},
			true,
			"wait",
		);
		const term = attachTerminal(ctx, { columns: 160, rows: 60 });
		const env = failureEnvironment();
		const expectFailureBadge = () => {
			const header = groupHeader(ctx);
			expect(paintNode(env, header, 40).rows[0]).toContain(env.theme().fg("error", "1 job failed"));
			expect(describeTree(header, env)).toMatchObject({
				p: { badges: [{ text: "1 job failed", tone: "error" }] },
			});
		};
		try {
			const screen = () => term.screen().join("\n");
			const clickGroup = () =>
				term.mouse({
					row: term.screen().findIndex(line => line.includes("tool call")),
					col: 8,
					button: "left",
					action: "press",
					mods: [],
				});
			const clickWait = () =>
				term.mouse({
					row: term.screen().findIndex(line => line.includes("1 failed") && !line.includes("tool call")),
					col: 10,
					button: "left",
					action: "press",
					mods: [],
				});
			expect(term.screen().find(line => line.includes("tool call"))).not.toContain("Failed");
			expectFailureBadge();
			expect(screen()).toContain("1 job failed");
			clickGroup();
			expectFailureBadge();
			expect(screen()).toContain("Failed");
			expect(screen()).toContain("waiting on 1 of 2 jobs");
			clickWait();
			expect(screen()).toContain("build error");
			clickGroup();
			expectFailureBadge();
			expect(screen()).not.toContain("build error");
			clickGroup();
			expect(screen()).toContain("build error");
			clickWait();
			expect(screen()).not.toContain("build error");
			clickGroup();
			clickGroup();
			expect(screen()).not.toContain("build error");
			pending.updateResult(
				{
					content: [],
					details: { op: "wait", jobs: [failed] } satisfies CoordinationDetails,
				},
				false,
				"wait",
			);
			term.render();
			expect(screen()).toContain("1 job settled");
			expect(screen()).toContain("1 failed");
			expect(pending.call?.status()).toBe("done");
			display.toolOutputExpanded.set(true);
			term.render();
			expect(screen()).toContain("build error");
			display.toolOutputExpanded.set(false);
			term.render();
			expect(screen()).toContain("▸ 1 tool call");
			expect(term.screen().find(line => line.includes("tool call"))).not.toContain("Failed");
			expectFailureBadge();
		} finally {
			term.dispose();
		}
	});

	it("ends a run's row with its newest call's title and target", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		bash(ctx, "first", "ok");
		bash(ctx, "second", "ok");

		const [row] = renderTranscript(ctx, 160).filter(line => line.includes("tool call"));
		expect(row).toMatch(/echo second\s*$/);
		expect(row).not.toContain("echo first");
	});

	it("keeps live activity primary and its failure badge visible through long names and settlement", () => {
		const ctx = createInteractiveModeContext();
		const display = contextDisplay(ctx);
		display.toolActivity.set("grouped");
		const failed = ctx.presentToolCall({
			id: "failed",
			name: `long_tool_${"name_".repeat(40)}`,
			args: {},
			tool: undefined,
			cwd: "/",
		});
		failed.setArgsComplete("failed");
		failed.setExecutionStarted("failed");
		failed.updateResult(
			{ content: [{ type: "text", text: "original failure output" }], isError: true },
			false,
			"failed",
		);
		failed.seal();
		const slow = ctx.presentToolCall({
			id: "slow",
			name: "bash",
			args: { command: "echo slow" },
			tool: undefined,
			cwd: "/",
		});
		slow.setArgsComplete("slow");
		slow.setExecutionStarted("slow");
		bash(ctx, "fast", "ok");
		const env = failureEnvironment();
		const expectBadge = (settled: boolean) => {
			const header = groupHeader(ctx);
			expect(header.props()).toMatchObject({
				status: settled ? "done" : "running",
				term: { activityState: settled ? "muted" : "running" },
			});
			expect(describeTree(header, env)).toMatchObject({
				p: { badges: [{ text: "1 failed", tone: "error" }] },
			});
			for (const width of [20, 24, 32, 40, 80, 160]) {
				const [row] = paintNode(env, header, width).rows;
				expect(row).toContain(env.theme().fg("error", "1 failed"));
				expect(row!.startsWith(env.theme().fg("error", "\0").split("\0")[0]!)).toBe(false);
				expect(stripEscapes(row!)).toContain("▸");
				expect(stripEscapes(row!)).not.toContain("Failed");
				expect(visibleWidth(row!)).toBeLessThanOrEqual(width);
			}
			for (let width = 1; width < 20; width++)
				expect(visibleWidth(paintNode(env, header, width).rows[0]!)).toBeLessThanOrEqual(width);
		};
		expectBadge(false);
		const [row] = renderTranscript(ctx, 320).filter(line => line.includes("tool call"));
		expect(row).toContain("echo slow");
		expect(row).not.toContain("echo fast");
		slow.updateResult({ content: [{ type: "text", text: "slow success output" }] }, false, "slow");
		slow.seal();
		expectBadge(true);
		display.toolOutputExpanded.set(true);
		const expanded = renderTranscript(ctx, 160).join("\n");
		expect(expanded).toContain("original failure output");
		expect(expanded).toContain("slow success output");
		expect(failed.call?.status()).toBe("error");
	});

	it("opens every run while ctrl+o expands all, and a click still folds one", () => {
		const ctx = createInteractiveModeContext();
		const display = contextDisplay(ctx);
		display.toolActivity.set("grouped");
		bash(ctx, "one", "first-output");
		ctx.presentAssistant(reply("Between the runs."));
		bash(ctx, "two", "second-output");
		display.toolOutputExpanded.set(true);
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("first-output");
		expect(text).toContain("second-output");
		expect(text).not.toContain("▸");

		const term = attachTerminal(ctx, { columns: 120, rows: 60 });
		const row = term.screen().findIndex(line => line.includes("▾ 1 tool call"));
		term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
		const shown = term.screen().join("\n");
		expect(shown).not.toContain("first-output");
		expect(shown).toContain("second-output");
		term.dispose();
	});

	it("opens the newest run with its children still folded, then folds that run on the next press", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		expect(ctx.toggleNewestToolCard()).toBe(false);
		bash(ctx, "one", "first-output");
		bash(ctx, "two", Array.from({ length: 30 }, (_, i) => `second ${i}`).join("\n"));
		expect(ctx.toggleNewestToolCard()).toBe(true);
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("▾ 2 tool calls");
		expect(text).toContain("echo two");
		expect(text).not.toContain("second 0");
		expect(text).not.toContain("second 29");

		// The next press folds the run back into its summary row.
		expect(ctx.toggleNewestToolCard()).toBe(true);
		const folded = renderTranscript(ctx).join("\n");
		expect(folded).toContain("▸ 2 tool calls");
		expect(folded).not.toContain("second 29");
	});

	it.each(["detailed", "concise"] as const)("toggles only the newest card in terminal %s mode", activity => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set(activity);
		expect(ctx.toggleNewestToolCard()).toBe(false);
		bash(ctx, "first", Array.from({ length: 40 }, (_, i) => `first row ${i}`).join("\n"));
		bash(ctx, "second", Array.from({ length: 40 }, (_, i) => `second row ${i}`).join("\n"));
		expect(ctx.toggleNewestToolCard()).toBe(true);
		const open = renderTranscript(ctx).join("\n");
		expect(open).toContain("second row 20");
		expect(open).not.toContain("first row 20");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).not.toContain("second row 20");
	});

	it.each([100, 34])("pins exact action and group titles at width %s, and folds each independently", columns => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		const [one, two, three] = ["one", "two", "three"].map(id =>
			bash(ctx, id, Array.from({ length: 30 }, (_, i) => `${id} line ${i}`).join("\n"), false, id),
		);
		ctx.toolOutputExpanded = true;
		const term = attachTerminal(ctx, { columns, rows: 16, fullscreen: true });
		try {
			// Both natural titles are above the window, but their original nodes retain their own clicks.
			expect(term.screen()[0]).toContain("▾ 3 tool calls");
			expect(term.screen()[1]).toContain("Bash: three");
			expect(term.screen().join("\n")).toContain("three line 29");
			term.mouse({ row: 1, col: 2, button: "left", action: "press", mods: [] });
			expect(term.screen()[0]).toContain("▾ 3 tool calls");
			expect(term.screen()[1]).toContain("Bash: two");
			expect(one?.call?.state().expanded).toBe(true);
			expect(two?.call?.state().expanded).toBe(true);
			expect(three?.call?.state().expanded).toBe(false);
			term.backend.scroll("start");
			term.render();
			expect(term.screen().filter(line => line.includes("Bash: one"))).toHaveLength(1);
			term.backend.scroll("end");
			term.render();
			term.mouse({ row: 0, col: 2, button: "left", action: "press", mods: [] });
			const folded = term.screen().join("\n");
			expect(folded).toContain("▸ 3 tool calls");
			expect(folded).not.toContain("line");
		} finally {
			term.dispose();
		}
	});

	it("opens every group with the toggle-all key, and folds them all when any is open, also under expand-all", () => {
		const ctx = createInteractiveModeContext();
		const display = contextDisplay(ctx);
		display.toolActivity.set("grouped");
		bash(ctx, "one", "first-output");
		ctx.presentAssistant(reply("Between the runs."));
		bash(ctx, "two", "second-output");

		// Everything folded: the key opens every group.
		expect(ctx.toggleToolRuns()).toBe("opened");
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("echo one");
		expect(text).toContain("echo two");
		expect(text).not.toContain("first-output");
		expect(text).not.toContain("second-output");

		// Any open: the key folds them all.
		expect(ctx.toggleToolRuns()).toBe("folded");
		text = renderTranscript(ctx).join("\n");
		expect(text).not.toContain("first-output");
		expect(text).not.toContain("second-output");

		// Expand-all opened them: the key folds them all.
		display.toolOutputExpanded.set(true);
		expect(renderTranscript(ctx).join("\n")).toContain("first-output");
		expect(ctx.toggleToolRuns()).toBe("folded");
		text = renderTranscript(ctx).join("\n");
		expect(text).not.toContain("first-output");
		expect(text).toContain("▸ 1 tool call");
	});
});

describe("grouped display boundaries", () => {
	it("keeps task intent, count and names in order through streamed, grouped, concise and replayed activity", () => {
		const ctx = createInteractiveModeContext();
		const display = contextDisplay(ctx);
		display.toolActivity.set("grouped");
		const pending = ctx.presentToolCall({ id: "task-count", name: "task", args: {}, tool: undefined, cwd: "/" });
		const args = {
			i: "Inspecting assigned files",
			tasks: [
				{ name: "Alpha", task: "First private assignment" },
				{ name: "Beta", steps: ["Second private assignment", "Report findings", "Finish"] },
			],
		};
		const term = attachTerminal(ctx, { columns: 180, rows: 60 });
		const screen = () => term.screen().join("\n");
		const click = (label: string, child = false) => {
			const row = term.screen().findIndex(line => line.includes(label) && (!child || !line.includes("tool call")));
			expect(row).toBeGreaterThanOrEqual(0);
			term.mouse({ row, col: 8, button: "left", action: "press", mods: [] });
		};
		const replay = createInteractiveModeContext();
		try {
			expect(screen()).not.toMatch(/\d+ agents?/);
			for (const count of [1, 2]) {
				pending.updateArgs(
					decodeStreamedToolArgs(JSON.stringify({ ...args, tasks: args.tasks.slice(0, count) }).slice(0, -2), {
						rawInput: false,
						fullArgs: {},
						streamingStringKeys: undefined,
					}),
					"task-count",
				);
				term.render();
				const header = term.screen().find(line => line.includes("1 tool call"));
				expect(header).toContain(`${args.i} · ${count === 1 ? "agent · Alpha" : "agents ×2 · Alpha, Beta"}`);
				expect(screen()).not.toContain("private assignment");
			}
			pending.updateArgs(args, "task-count");
			pending.setArgsComplete("task-count");
			pending.setExecutionStarted("task-count");
			const details = {
				projectAgentsDir: null,
				results: [],
				totalDurationMs: 1,
				progress: args.tasks.map((task, index) => ({
					index,
					id: task.name,
					agent: "task",
					agentSource: "bundled" as const,
					status: "running" as const,
					task: task.task ?? task.steps![0]!,
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					requests: 0,
					tokens: 0,
					cost: 0,
					durationMs: 1,
				})),
			};
			pending.updateResult({ content: [], details }, true, "task-count");
			term.render();
			expect(term.screen().find(line => line.includes("1 tool call"))).toContain(
				`${args.i} · agents ×2 · Alpha, Beta`,
			);
			click("1 tool call");
			const child = term.screen().find(line => line.includes(args.i) && !line.includes("tool call"));
			expect(child).toContain(`${args.i} · agents ×2 · Alpha, Beta`);
			expect(screen()).not.toContain("private assignment");
			click(args.i, true);
			expect(screen()).toContain("First private assignment");
			click("1 tool call");
			expect(screen()).not.toContain("First private assignment");
			click("1 tool call");
			expect(screen()).toContain("First private assignment");
			pending.call!.setExpanded(false);
			display.toolActivity.set("concise");
			term.render();
			expect(screen()).toContain(`${args.i} · agents ×2 · Alpha, Beta`);
			expect(screen()).not.toContain("private assignment");
			const result = {
				content: [{ type: "text" as const, text: "Both agents completed" }],
				details: {
					...details,
					progress: details.progress.map(progress => ({ ...progress, status: "completed" as const })),
				},
			};
			pending.updateResult(result, false, "task-count");
			pending.seal();
			term.render();
			expect(screen()).toContain(`${args.i} · agents ×2 · Alpha, Beta`);
			expect(screen()).not.toContain("agents ×3");
			new UiHelpers(replay).renderSessionContext({
				messages: [
					{
						...reply(""),
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "task-count", name: "task", arguments: args }],
					},
					{
						...result,
						role: "toolResult",
						toolCallId: "task-count",
						toolName: "task",
						timestamp: 1,
					},
				],
			} as SessionContext);
			for (const mode of ["concise", "grouped"] as const) {
				replay.toolActivity = mode;
				const text = renderTranscript(replay, 180).join("\n");
				expect(text).toContain(`${args.i} · agents ×2 · Alpha, Beta`);
				expect(text).not.toContain("private assignment");
			}
		} finally {
			term.dispose();
			ctx.shell.transcript.clear();
			replay.shell.transcript.clear();
		}
	});

	it("counts individual reads and keeps whitespace or thinking-only replies within their run", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		bash(ctx, "first", "ok");
		ctx.presentAssistant(reply("   "));
		ctx.presentAssistant({
			...reply(""),
			content: [{ type: "thinking", thinking: "Planning the next read." }],
		});
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/one.ts" }, "read-one", 0);
		reads.updateArgs({ path: "/two.ts" }, "read-two", 0);
		reads.updateResult({ content: [{ type: "text", text: "one" }] }, false, "read-one");
		const [row] = renderTranscript(ctx, 180).filter(line => line.includes("tool call"));
		expect(row).toContain("3 tool calls");
		expect(row).toContain("read ×2");
		expect(row).toContain("two.ts");
	});

	it.each([false, true])("stops sealed read activity while preserving live pending reads (error: %s)", failed => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/pending.ts" }, "pending", 0);
		if (failed) {
			reads.updateArgs({ path: "/failed.ts" }, "failed", 0);
			reads.updateResult({ content: [{ type: "text", text: "Read failed" }], isError: true }, false, "failed");
		}
		expect(groupHeader(ctx).props()).toMatchObject({
			status: "running",
			term: { activityState: "running", running: true, spinning: true },
		});
		reads.seal();
		expect(groupHeader(ctx).props()).toMatchObject({
			status: "done",
			term: { activityState: failed ? "muted" : "success", running: false, spinning: false },
		});
		expect(renderTranscript(ctx).join("\n")).toContain(failed ? "1 failed" : "1 tool call");
	});

	it.each(["regular", "grouped"] as const)(
		"%s reads classify changing targets without counting selectors twice",
		mode => {
			const ctx = createInteractiveModeContext();
			ctx.toolActivity = "grouped";
			const pending =
				mode === "grouped"
					? ctx.presentReadGroup()
					: ctx.presentToolCall({ id: "read", name: "read", args: {}, tool: undefined, cwd: "/" });
			pending.updateArgs({}, "read", 0);
			for (const [target, label] of [
				["/outside/project.ts:1-5,8-10", "read"],
				["C:\\outside\\project.ts:10", "read"],
				["skill://plugin:name/references/example.md:2-4", "skill"],
				["memory://root/MEMORY.md", "memory"],
				["agent://Worker/reports/0", "agent"],
				["stash://draft-id", "stash"],
				["history://Worker?turns=-1", "history"],
				["https://example.com/source", "url"],
			]) {
				// Both live reveals and replay use this decoder for an unfinished argument string.
				pending.updateArgs(
					decodeStreamedToolArgs(
						JSON.stringify({ i: "Inspecting resource: target details", path: target }).slice(0, -2),
						{
							rawInput: false,
							fullArgs: {},
							streamingStringKeys: undefined,
						},
					),
					"read",
				);
				const [row] = renderTranscript(ctx, 240).filter(line => line.includes("tool call"));
				expect(row).toContain("1 tool call");
				expect(row).toContain(label!);
				expect(row).not.toContain("workspace");
				expect(row).not.toContain("×2");
				expect(row).toContain("Inspecting resource");
				expect(row).not.toContain("target details");
				expect(row).not.toContain(target!);
				ctx.toggleToolRuns();
				expect(renderTranscript(ctx, 240).some(line => /^[├└]─/.test(line) && line.includes(label!))).toBe(true);
				ctx.toggleToolRuns();
			}
			pending.seal();
		},
	);

	it("keeps sends stable across receipt states and distinguishes controls and internal updates", () => {
		for (const outcome of ["queued", "revived", "failed", "injected", "woken", "delivered"]) {
			const ctx = createInteractiveModeContext();
			ctx.toolActivity = "grouped";
			const pending = ctx.presentToolCall({
				id: "send",
				name: "write",
				args: { path: "agent://Worker", content: "Check this" },
				tool: undefined,
				cwd: "/",
			});
			const result = {
				content: [{ type: "text" as const, text: "Receipt" }],
				details: { message: { to: "Worker", receipts: [{ to: "Worker", outcome }] } },
				isError: outcome === "failed",
			};
			pending.updateResult(result, true, "send");
			expect(renderTranscript(ctx, 240).join("\n")).toContain("send");
			ctx.toggleToolRuns();
			expect(renderTranscript(ctx, 240).join("\n")).toContain("pending");
			ctx.toggleToolRuns();
			pending.updateResult(result, false, "send");
			pending.seal();
			const [row] = renderTranscript(ctx, 240).filter(line => line.includes("tool call"));
			expect(row).toContain("1 tool call");
			expect(row).toContain("send");
			if (outcome === "failed") expect(row).toContain("1 failed");
			ctx.toggleToolRuns();
			let text = renderTranscript(ctx, 240).join("\n");
			expect(text).toContain("send");
			expect(text).toContain(outcome === "injected" || outcome === "woken" ? "delivered" : outcome);
			ctx.toolOutputExpanded = true;
			text = renderTranscript(ctx, 240).join("\n");
			expect(text).toContain("send");
			expect(text).toContain("Worker");
			expect(text).toContain("Check this");
			expect(text).not.toContain("IRC");
		}
		for (const [path, label] of [
			["agent://Worker/model", "agent control"],
			["agent://123/Worker/effort", "agent control"],
			["agent://Worker/%6dodel", "agent control"],
			["stash://draft-id", "stash update"],
			["proc://job/kill", "proc update"],
			["cfg://display/toolActivity", "cfg update"],
		]) {
			const ctx = createInteractiveModeContext();
			ctx.toolActivity = "grouped";
			ctx.presentToolCall({ id: "control", name: "write", args: { path }, tool: undefined, cwd: "/" });
			const text = renderTranscript(ctx, 240).join("\n");
			expect(text).toContain(label!);
			expect(text).not.toContain("send");
			ctx.toggleToolRuns();
			ctx.toolOutputExpanded = true;
			const opened = renderTranscript(ctx, 240).join("\n");
			expect(opened).toContain(label!);
			expect(opened).not.toContain("IRC");
		}
	});

	it.each(["batched", "sequential"] as const)(
		"%s replay preserves semantic counts for reads, writes and delivery receipts",
		chronology => {
			const specs = [
				{ id: "file", name: "read", args: { path: "/outside/file.ts:1-4,8" } },
				{ id: "skill", name: "read", args: { path: "skill://plugin:name" } },
				{ id: "memory", name: "read", args: { path: "memory://root" } },
				{ id: "agent", name: "read", args: { path: "agent://Worker" } },
				{ id: "stash", name: "read", args: { path: "stash://draft-id" } },
				{ id: "update", name: "write", args: { path: "stash://draft-id", content: '{"action":"remove"}' } },
				{ id: "patch", name: "edit", args: { path: "/outside/file.ts", edits: [] } },
				{ id: "control", name: "write", args: { path: "agent://Worker/model", content: "task" } },
				{ id: "edit", name: "write", args: { path: "/outside/new.ts", content: "x" } },
				{ id: "send", name: "write", args: { path: "agent://Worker", content: "Check this" } },
			];
			const results = specs.map(spec => ({
				role: "toolResult" as const,
				toolCallId: spec.id,
				toolName: spec.name,
				content: [{ type: "text" as const, text: "ok" }],
				isError: false,
				timestamp: 0,
				...(spec.id === "send"
					? { details: { message: { receipts: [{ to: "Worker", outcome: "injected" }] } } }
					: {}),
			}));
			const live = createInteractiveModeContext();
			live.toolActivity = "grouped";
			for (const [index, spec] of specs.entries()) {
				const pending = live.presentToolCall({ ...spec, tool: undefined, cwd: "/" });
				pending.updateResult(results[index]!, false, spec.id);
				pending.seal();
			}
			const replay = createInteractiveModeContext();
			replay.toolActivity = "grouped";
			// Batched calls can mount file reads later, when their results arrive.
			const calls = specs.map(spec => ({
				...reply(""),
				stopReason: "toolUse" as const,
				content: [{ type: "toolCall" as const, id: spec.id, name: spec.name, arguments: spec.args }],
			}));
			new UiHelpers(replay).renderSessionContext({
				messages:
					chronology === "sequential"
						? calls.flatMap((call, index): AgentMessage[] => [call, results[index]!])
						: [{ ...calls[0]!, content: calls.flatMap(call => call.content) }, ...results],
			} as SessionContext);
			const header = (ctx: InteractiveModeContext) =>
				renderTranscript(ctx, 320).find(line => line.includes("10 tool calls"));
			// Latest activity follows the display chronology, not the category order.
			expect(header(replay)?.split(" · ").slice(0, 2)).toEqual(header(live)?.split(" · ").slice(0, 2));
			for (const label of [
				"read",
				"skill",
				"memory",
				"agent",
				"stash",
				"stash update",
				"edit",
				"agent control",
				"write",
				"send",
			]) {
				expect(header(replay)).toContain(label);
			}
		},
	);

	it("preserves detailed, per-call concise and hidden presentation outside grouped mode", () => {
		const ctx = createInteractiveModeContext();
		bash(ctx, "first", "first-output");
		bash(ctx, "second", "second-output");
		expect(renderTranscript(ctx).join("\n")).toContain("first-output");
		ctx.toolActivity = "concise";
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("echo first");
		expect(text).toContain("echo second");
		expect(text).not.toContain("first-output");
		expect(text).not.toContain("tool calls");
		expect(ctx.toggleToolRuns()).toBeUndefined();
		ctx.toolActivity = "hidden";
		text = renderTranscript(ctx).join("\n");
		expect(text).not.toContain("echo first");
		expect(text).not.toContain("tool calls");
		ctx.toolActivity = "grouped";
		expect(renderTranscript(ctx).join("\n")).toContain("▸ 2 tool calls");
	});
});

describe("following live grouped activity", () => {
	useControllerEnv({ "display.smoothStreaming": false });
	const controllers: EventController[] = [];
	afterEach(() => {
		for (const controller of controllers) controller.dispose();
		controllers.length = 0;
	});

	function fixture(enabled = true) {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		contextDisplay(ctx).followActiveActivity.set(enabled);
		const controller = new EventController(ctx);
		controllers.push(controller);
		const start = (id: string) => controller.handleEvent(toolStart(id, "bash", { command: `echo ${id}` }));
		const finish = (id: string) =>
			controller.handleEvent(toolEnd(id, "bash", { content: [{ type: "text", text: `${id}-output` }] }));
		const screen = () => renderTranscript(ctx).join("\n");
		const children = () =>
			renderTranscript(ctx)
				.filter(row => /^[├└]─/.test(row))
				.join("\n");
		return { ctx, controller, start, finish, screen, children };
	}

	it.each(["folded", "open", "hidden", "child-open", "child-folded"] as const)(
		"stops live thinking at thinking_end before the next content, preserving %s presentation",
		async presentation => {
			const { ctx, controller } = fixture(false);
			ctx.hideThinkingBlock = presentation === "hidden";
			ctx.expandThinkingBlocks = false;
			if (presentation === "hidden") ctx.toolActivity = "detailed";
			let now = 1000;
			vi.spyOn(performance, "now").mockImplementation(() => now);
			const term = attachTerminal(ctx, { columns: 120, rows: 40 });
			const body = "Compare harmless colors.";
			const live = { type: "thinking" as const, thinking: body, thinkingTiming: { startedAt: 0 } };
			const screen = () => {
				term.render();
				return term.screen().join("\n");
			};
			try {
				await emit(controller, "message_start", { message: assistant() });
				for (const tokens of [10, 20]) {
					const message = assistant([live]);
					message.usage.output = tokens;
					await emit(controller, "message_update", {
						message,
						assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: body, partial: message },
					});
					now += 1000;
				}
				const view = ctx.streaming!;
				if (presentation !== "hidden") {
					screen();
					const toggle = () => {
						const row = term.screen().findIndex(line => /[▸▾] 1 thinking block/.test(line));
						expect(row).toBeGreaterThanOrEqual(0);
						term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
					};
					toggle();
					if (presentation === "folded") toggle();
				}
				if (presentation.startsWith("child-")) {
					const toggle = () => {
						const row = term.screen().findIndex(line => /^[├└]─/.test(line) && line.includes("Thinking…"));
						expect(row).toBeGreaterThanOrEqual(0);
						term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
					};
					toggle();
					if (presentation === "child-open") toggle();
				}
				expect(screen()).toContain("Thinking");
				expect(read(view.model.thinkingRate)).toBeGreaterThan(0);
				expect(screen().includes(body)).toBe(presentation === "open" || presentation === "child-open");
				if (presentation !== "hidden") {
					expect(groupHeader(ctx).props()).toMatchObject({
						status: "running",
						collapsed: presentation === "folded",
						term: { running: true },
					});
				}
				const done = { type: "thinking" as const, thinking: body, duration: 0 };
				const message = assistant([done]);
				await emit(controller, "message_update", {
					message,
					assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: body, partial: message },
				});
				expect(view.transient()).toBe(true);
				expect(view.finalized()).toBe(false);
				expect(screen()).not.toContain("Thinking");
				expect(read(view.model.thinkingRate)).toBe(0);
				expect(screen().includes(body)).toBe(presentation === "child-open");
				if (presentation !== "hidden") {
					expect(groupHeader(ctx).props()).toMatchObject({
						status: "done",
						collapsed: presentation === "folded",
						term: { running: false, spinning: false },
					});
				}
				// A subsequent thinking block starts a new live interval, not the completed block.
				const next = assistant([done, { ...live, thinking: "Choose blue." }]);
				await emit(controller, "message_update", {
					message: next,
					assistantMessageEvent: {
						type: "thinking_delta",
						contentIndex: 1,
						delta: "Choose blue.",
						partial: next,
					},
				});
				expect(screen()).toContain("Thinking");
				if (presentation !== "hidden") {
					expect(groupHeader(ctx).props()).toMatchObject({ collapsed: presentation === "folded" });
				}
				const completedNext = { type: "thinking" as const, thinking: "Choose blue.", duration: 2400 };
				const ended = assistant([done, completedNext]);
				await emit(controller, "message_update", {
					message: ended,
					assistantMessageEvent: {
						type: "thinking_end",
						contentIndex: 1,
						content: completedNext.thinking,
						partial: ended,
					},
				});
				const answer = assistant([done, completedNext, { type: "text", text: "The answer stays visible." }]);
				await emit(controller, "message_update", {
					message: answer,
					assistantMessageEvent: {
						type: "text_delta",
						contentIndex: 2,
						delta: "The answer stays visible.",
						partial: answer,
					},
				});
				expect(screen()).toContain("The answer stays visible.");
				expect(screen()).not.toContain("Thinking");
			} finally {
				term.dispose();
			}
		},
	);

	it.each([false, true])("follows call growth and quiet gaps only when enabled (%s)", async enabled => {
		const { controller, start, finish, screen, children } = fixture(enabled);
		await controller.handleEvent(AGENT_START);
		await start("one");
		expect(screen()).toContain(`${enabled ? "▾" : "▸"} 1 tool call`);
		await finish("one");
		expect(screen()).toContain(`${enabled ? "▾" : "▸"} 1 tool call`);
		expect(children().includes("echo one")).toBe(enabled);
		expect(screen()).not.toContain("one-output");
		await start("two");
		expect(screen()).toContain(`${enabled ? "▾" : "▸"} 2 tool calls`);
		expect(children().includes("echo two")).toBe(enabled);
		await finish("two");
		expect(screen()).not.toContain("two-output");
	});

	it("keeps followed request details aggregated after manual reopening", async () => {
		const { ctx, controller, start, finish, screen } = fixture();
		await controller.handleEvent(AGENT_START);
		for (const [index, id] of ["one", "two"].entries()) {
			await start(id);
			await finish(id);
			ctx.presentUsage({
				usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
				durationMs: 1_000,
				ttftMs: (index + 1) * 100,
				items: new Set<UsageItem>(["request.duration", "request.ttft"]),
			});
		}
		for (const [index, open] of [true, false, true, false, true].entries()) {
			if (index > 0) ctx.toggleToolRuns();
			const text = screen();
			expect(text).toContain(`${open ? "▾" : "▸"} 2 tool calls`);
			expect(text.match(/2 requests/g)).toHaveLength(1);
			expect(text).not.toContain("1 request");
			expect(text).not.toContain("0.1s");
			expect(text).not.toContain("0.2s");
		}
	});

	it("folds at the first visible streamed reply, including its leading thinking, then follows the next group", async () => {
		const { ctx, controller, start, finish, screen, children } = fixture();
		await controller.handleEvent(AGENT_START);
		await start("one");
		await finish("one");
		const view = ctx.presentAssistant();
		ctx.noteActivity(view.block);
		view.transient.set(true);
		view.message.set(reply("   "));
		expect(screen()).toContain("▾ 1 tool call");
		view.message.set({
			...reply(""),
			content: [{ type: "thinking", thinking: "LEADING_THOUGHT" }],
		});
		expect(screen()).toContain("▾ 1 thinking block · 1 tool call");
		view.message.set({
			...reply(""),
			content: [
				{ type: "thinking", thinking: "LEADING_THOUGHT" },
				{ type: "text", text: "An interim reply begins" },
			],
		});
		expect(view.finalized()).toBe(false);
		expect(screen()).toContain("▸ 1 thinking block · 1 tool call");
		expect(screen()).toContain("An interim reply begins");
		expect(children()).not.toContain("echo one");
		view.transient.set(false);
		view.finalized.set(true);
		await start("two");
		expect(screen()).toContain("▾ 1 tool call");
		expect(children()).toContain("echo two");
		expect(children()).not.toContain("echo one");
	});

	it("keeps manual group and child choices through growth, replies and automatic following", async () => {
		const { ctx, controller, start, finish } = fixture();
		await controller.handleEvent(AGENT_START);
		await start("one");
		await finish("one");
		const term = attachTerminal(ctx, { columns: 140, rows: 60 });
		const screen = () => term.screen().join("\n");
		const click = (label: string) => {
			const row = term
				.screen()
				.findIndex(
					line => line.includes(label) && (label.startsWith("▸") || label.startsWith("▾") || /^[├└]─/.test(line)),
				);
			expect(row).toBeGreaterThanOrEqual(0);
			term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
		};
		try {
			expect(screen()).not.toContain("one-output");
			click("echo one");
			expect(screen()).toContain("one-output");
			click("▾ 1 tool call");
			await start("two");
			await finish("two");
			term.render();
			expect(screen()).toContain("▸ 2 tool calls");
			expect(term.screen().some(line => /^[├└]─/.test(line) && line.includes("echo two"))).toBe(false);
			click("▸ 2 tool calls");
			expect(screen()).toContain("one-output");
			expect(screen()).not.toContain("two-output");
			ctx.presentAssistant(reply("A final reply."));
			term.render();
			expect(screen()).toContain("▾ 2 tool calls");
			expect(screen()).toContain("one-output");
			await start("three");
			term.render();
			expect(screen()).toContain("▾ 1 tool call");
			expect(screen()).toContain("echo three");
			expect(screen()).toContain("one-output");
		} finally {
			term.dispose();
		}
	});

	it.each(["output", "groups"] as const)("keeps the global %s toggle above automatic following", async toggle => {
		const { ctx, controller, start, finish, screen, children } = fixture();
		await controller.handleEvent(AGENT_START);
		await start("one");
		await finish("one");
		if (toggle === "output") {
			ctx.toolOutputExpanded = true;
			expect(screen()).toContain("one-output");
			ctx.toolOutputExpanded = false;
		} else {
			expect(ctx.toggleToolRuns()).toBe("folded");
		}
		expect(screen()).toContain("▸ 1 tool call");
		await start("two");
		ctx.presentAssistant(reply("An interim reply."));
		await start("three");
		expect(screen()).toContain("▸ 2 tool calls");
		expect(screen()).toContain("▸ 1 tool call");
		expect(children()).not.toContain("echo three");
		if (toggle === "output") ctx.toolOutputExpanded = true;
		else expect(ctx.toggleToolRuns()).toBe("opened");
		ctx.presentAssistant(reply("The final reply."));
		await controller.handleEvent(agentEnd());
		expect(screen()).toContain("▾ 2 tool calls");
		expect(screen()).toContain("▾ 1 tool call");
		expect(screen()).toContain("echo three");
	});

	it("never treats a replayed pending tool or restored thinking as live activity", () => {
		const { ctx, screen, children } = fixture();
		const messages: AgentMessage[] = [
			{
				...reply(""),
				content: [
					{ type: "thinking", thinking: "OLD_THOUGHT" },
					{ type: "toolCall", id: "old", name: "bash", arguments: { command: "echo old" } },
				],
				stopReason: "toolUse",
			},
		];
		const helpers = new UiHelpers(ctx);
		const steps = helpers.replaySteps(ctx, { messages });
		while (!steps.next().done) {
			expect(screen()).not.toContain("▾");
		}
		expect(screen()).toContain("▸ 1 thinking block · 1 tool call");
		expect(children()).not.toContain("echo old");
		expect(screen()).not.toContain("OLD_THOUGHT");
		contextDisplay(ctx).followActiveActivity.set(false);
		contextDisplay(ctx).followActiveActivity.set(true);
		expect(screen()).toContain("▸ 1 thinking block · 1 tool call");
	});

	it.each(["aborted", "error", "idle"] as const)(
		"settles automatic expansion after %s without reopening old work",
		async outcome => {
			const { ctx, controller, start, finish, screen, children } = fixture();
			await controller.handleEvent(AGENT_START);
			await start("one");
			await finish("one");
			expect(screen()).toContain("▾ 1 tool call");
			const message: AssistantMessage = { ...reply(""), stopReason: outcome === "idle" ? "stop" : outcome };
			if (outcome !== "idle") {
				await controller.handleEvent({ type: "message_start", message });
				await controller.handleEvent({ type: "message_end", message });
				expect(screen()).toContain("▸ 1 tool call");
			}
			await controller.handleEvent(agentEnd(outcome === "idle" ? [] : [message]));
			expect(screen()).toContain("▸ 1 tool call");
			expect(children()).not.toContain("echo one");
			contextDisplay(ctx).followActiveActivity.set(false);
			contextDisplay(ctx).followActiveActivity.set(true);
			await controller.handleEvent(AGENT_START);
			expect(screen()).toContain("▸ 1 tool call");
			// Mount the next prompt through the presenter, without the fixture's inert message sink.
			ctx.presentMessage({ role: "user", content: "Continue", attribution: "user", timestamp: 1 });
			await start("two");
			expect(screen()).toContain("▸ 1 tool call");
			expect(screen()).toContain("▾ 1 tool call");
		},
	);

	it("follows a live completion-only group, but leaves idle deliveries folded", async () => {
		const active = { value: true };
		const ctx = createInteractiveModeContext({
			session: {
				get runStartedAt() {
					return active.value ? 0 : undefined;
				},
			},
		});
		ctx.toolActivity = "grouped";
		contextDisplay(ctx).followActiveActivity.set(true);
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
		const controller = new EventController(ctx);
		controllers.push(controller);
		const completion = (id: string, timestamp: number) =>
			controller.handleEvent({
				type: "message_start",
				message: {
					role: "custom",
					customType: "async-result",
					content: "Completed",
					display: true,
					details: { jobId: id, type: "task" },
					timestamp,
				},
			});
		await completion("live-job", 1);
		expect(renderTranscript(ctx).join("\n")).toContain("▾ 1 completion");
		ctx.presentAssistant(reply("The agent replied."));
		active.value = false;
		await completion("idle-job", 2);
		const text = renderTranscript(ctx).join("\n");
		expect(text.match(/▸ 1 completion/g)).toHaveLength(2);
		expect(text).not.toContain("idle-job");
	});
});

describe("grouped thinking and tools", () => {
	function thought(ctx: InteractiveModeContext, text: string, answer?: string): void {
		ctx.presentAssistant({
			...reply(""),
			content: [{ type: "thinking", thinking: text }, ...(answer ? [{ type: "text" as const, text: answer }] : [])],
		});
	}

	it("counts merged sections per assistant message and aligns their arrows with tool children", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		ctx.presentAssistant({
			...reply(""),
			content: [
				{ type: "thinking", thinking: "one", thinkingTiming: { startedAt: 0, durationMs: 2400 } },
				{ type: "thinking", thinking: "two", thinkingTiming: { startedAt: 2400, durationMs: 3600 } },
			],
		});
		thought(ctx, "another-message");
		bash(ctx, "one", "first-output");
		expect(renderTranscript(ctx).join("\n")).toContain("▸ 2 thinking blocks · 1 tool call");
		const term = attachTerminal(ctx, { columns: 120, rows: 40 });
		try {
			const groupRow = term.screen().findIndex(line => line.includes("▸ 2 thinking blocks"));
			term.mouse({ row: groupRow, col: 2, button: "left", action: "press", mods: [] });
			const rows = term.screen();
			const thoughtRow = rows.find(line => line.includes("Thought for 6s"))!;
			const toolRow = rows.find(line => /^[├└]─\s+▸/.test(line) && line.includes("echo one"))!;
			expect(thoughtRow.indexOf("▸")).toBe(toolRow.indexOf("▸"));
			expect(rows.filter(line => /▸.*Thought/.test(line))).toHaveLength(2);
			const row = rows.findIndex(line => line.includes("Thought for 6s"));
			term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			expect(term.screen().join("\n")).toContain("one");
			expect(term.screen().join("\n")).toContain("two");
		} finally {
			term.dispose();
		}
	});

	it("folds thinking before, between and after calls without hiding the answer or losing individual folds", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		ctx.expandThinkingBlocks = true;
		ctx.presentAssistant(reply("Before the work."));
		thought(ctx, "first-thought");
		bash(ctx, "one", "first-output");
		thought(ctx, "second-thought");
		bash(ctx, "two", "second-output");
		ctx.presentUsage({
			usage: { input: 500, output: 25, cacheRead: 0, cacheWrite: 0 },
			durationMs: 500,
			items: new Set(USAGE_ITEMS),
		});
		thought(ctx, "final-thought", "The answer stays visible.");
		bash(ctx, "three", "separate-output");
		const term = attachTerminal(ctx, { columns: 140, rows: 60, fullscreen: true });
		try {
			const screen = () => term.screen().join("\n");
			const click = (label: string) => {
				const row = term
					.screen()
					.findIndex(
						line =>
							line.includes(label) &&
							(label.startsWith("▸") || label.startsWith("▾") || /^\s*(?:[├└]─\s*)?[▸▾]/.test(line)),
					);
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			expect(screen()).toContain("▸ 3 thinking blocks · 2 tool calls");
			expect(screen()).toContain("Before the work.");
			expect(screen()).toContain("The answer stays visible.");
			const rows = term.screen();
			expect(rows.findIndex(line => line.includes("1 request"))).toBeLessThan(
				rows.findIndex(line => line.includes("The answer stays visible.")),
			);
			expect(rows.filter(line => line.includes("1 request"))).toHaveLength(1);
			expect(screen()).not.toContain("first-thought");
			expect(screen()).not.toContain("first-output");
			click("▸ 3 thinking blocks");
			expect(screen()).not.toContain("first-output");
			expect(screen()).not.toContain("second-output");
			click("echo one");
			expect(screen()).toContain("first-output");
			expect(screen()).not.toContain("second-output");
			click("echo two");
			expect(screen()).toMatch(
				/first-thought[\s\S]*first-output[\s\S]*second-thought[\s\S]*second-output[\s\S]*final-thought/,
			);
			expect(screen()).not.toContain("separate-output");
			click("Thought");
			expect(screen()).not.toContain("first-thought");
			expect(screen()).toContain("second-thought");
			click("▾ 3 thinking blocks");
			expect(screen()).not.toContain("second-thought");
			expect(screen()).not.toContain("second-output");
			click("▸ 3 thinking blocks");
			expect(screen()).not.toContain("first-thought");
			expect(screen()).toContain("second-thought");
			expect(screen()).toContain("The answer stays visible.");
		} finally {
			term.dispose();
		}
	});

	it("lets the newest and all-group controls fold thinking-only work separated by replies and prompts", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		ctx.expandThinkingBlocks = true;
		thought(ctx, "first-thought", "First answer.");
		ctx.presentMessage({ role: "user", content: "Another request.", timestamp: 1 });
		thought(ctx, "second-thought", "Second answer.");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("second-thought");
		expect(text).not.toContain("first-thought");
		expect(text).toContain("First answer.");
		expect(text).toContain("Second answer.");
		expect(ctx.toggleToolRuns()).toBe("folded");
		text = renderTranscript(ctx).join("\n");
		expect(text).not.toContain("second-thought");
		expect(ctx.toggleToolRuns()).toBe("opened");
		text = renderTranscript(ctx).join("\n");
		expect(text).toContain("first-thought");
		expect(text).toContain("second-thought");
		ctx.hideThinkingBlock = true;
		text = renderTranscript(ctx).join("\n");
		expect(text).not.toContain("first-thought");
		expect(text).not.toContain("second-thought");
		expect(text).toContain("First answer.");
	});

	it("updates a folded live group and keeps errors and subsequent reply boundaries visible", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		const view = ctx.presentAssistant();
		view.transient.set(true);
		view.message.set({ ...reply(""), content: [{ type: "thinking", thinking: "live-thought" }] });
		expect(renderTranscript(ctx).join("\n")).toContain("▸ 1 thinking block");
		expect(renderTranscript(ctx).join("\n")).not.toContain("live-thought");
		bash(ctx, "one", "first-output", true);
		view.message.set({
			...reply(""),
			content: [
				{ type: "thinking", thinking: "live-thought" },
				{ type: "text", text: "A visible update." },
			],
		});
		view.finalized.set(true);
		thought(ctx, "next-thought");
		ctx.presentAssistant({ ...reply(""), stopReason: "error", errorMessage: "Service unavailable" });
		thought(ctx, "after-error");
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("A visible update.");
		expect(text).toContain("Service unavailable");
		expect(text).toContain("1 failed");
		expect(text).not.toContain("first-output");
		expect(text).not.toContain("next-thought");
		expect(text).not.toContain("after-error");
		expect(text.match(/▸ 1 thinking block/g)).toHaveLength(3);
	});
});

describe("nested activity details", () => {
	it.each([
		{ items: ["request.input", "request.output", "request.cache"] },
		{ items: ["request.output"] },
		{ items: [] },
	] as { items: UsageItem[] }[])("counts billed orchestration with selected grouped metrics: %j", ({ items }) => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		for (const id of ["one", "two"]) {
			bash(ctx, id, "tool-output");
			ctx.presentUsage({
				usage: {
					input: 21,
					output: 60,
					cacheRead: 100,
					cacheWrite: 5,
					orchestration: { input: 30, output: 50, cacheRead: 65 },
				},
				durationMs: 1000,
				summary: `Caption ${id}`,
				items: new Set(items),
			});
		}
		for (const open of [false, true]) {
			if (open) ctx.toggleToolRuns();
			const text = renderTranscript(ctx, 240).join("\n");
			expect(text).toMatch(/Caption one[\s\S]*Caption two/);
			expect(text.includes("2 requests")).toBe(items.length > 0);
			expect(text.includes("112")).toBe(items.includes("request.input"));
			expect(text.includes("220")).toBe(items.includes("request.output"));
			expect(text.includes("330")).toBe(items.includes("request.cache"));
			expect(text).not.toContain("/s");
			expect(text).not.toContain("$");
		}
	});

	it("carries an unbilled final turn once without adding a request or summing cumulative facts", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		for (const [index, id] of ["one", "two"].entries()) {
			bash(ctx, id, "tool-output");
			ctx.presentUsage({
				usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
				durationMs: 1_000,
				turnElapsedMs: (index + 1) * 2_000,
				items: new Set<UsageItem>(["request.input", "turn.tokens", "turn.cost", "turn.time"]),
			});
		}
		const caption = signal<string | undefined>(undefined);
		ctx.presentUsage({
			completedTurn: { elapsedMs: 5_000, input: 200, output: 20, cost: 0.2 },
			summary: caption,
			items: new Set<UsageItem>(["request.input", "turn.tokens", "turn.cost", "turn.time"]),
		});
		try {
			for (const open of [false, true]) {
				if (open) ctx.toggleToolRuns();
				const rows = renderTranscript(ctx, 180);
				const summary = rows.filter(row => row.includes("2 requests"));
				expect(summary).toHaveLength(1);
				expect(summary[0]).toContain("200");
				expect(summary[0]).toContain("turn 220 tok");
				expect(summary[0]).toContain("turn $0.20");
				expect(summary[0]).toContain("turn 5.0s");
				expect(rows.join("\n")).not.toContain("3 requests");
			}
			caption.set("Final caption arrived");
			expect(renderTranscript(ctx, 180).join("\n")).toMatch(/Final caption arrived[\s\S]*2 requests/);
		} finally {
			ctx.shell.transcript.clear();
		}
	});

	it("keeps one visible usage total below the group and preserves individually opened tools", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		const firstCaption = signal<string | undefined>(undefined);
		const secondCaption = signal<string | undefined>(undefined);
		const firstTool = bash(ctx, "one", "first-output");
		const firstProps = {
			usage: { input: 12345, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
			durationMs: 1000,
			turnElapsedMs: 1000,
			summary: firstCaption,
			items: new Set(USAGE_ITEMS),
		};
		const firstUsage = ctx.presentUsage(firstProps);
		const secondTool = bash(ctx, "two", "second-output");
		const secondProps = {
			usage: { input: 23456, output: 350, cacheRead: 0, cacheWrite: 0, cost: { total: 0.2 } },
			durationMs: 3000,
			turnElapsedMs: 4000,
			completedTurn: { elapsedMs: 4_000, input: 35_801, output: 550, cost: 0.3 },
			summary: secondCaption,
			items: new Set(USAGE_ITEMS),
		};
		const secondUsage = ctx.presentUsage(secondProps);
		const answer = reply("The answer remains visible.");
		ctx.presentAssistant(answer);
		const term = attachTerminal(ctx, { columns: 140, rows: 50, fullscreen: true });
		try {
			const click = (label: string) => {
				const row = term
					.screen()
					.findIndex(
						line =>
							line.includes(label) &&
							(label.startsWith("▸") || label.startsWith("▾") || /^\s*(?:[├└]─\s*)?[▸▾]/.test(line)),
					);
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			let text = term.screen().join("\n");
			expect(text).toContain("▸ 2 tool calls");
			expect(text).not.toContain("12K");
			expect(text).not.toContain("23K");
			expect(term.screen().filter(line => line.includes("2 requests"))).toHaveLength(1);
			expect(text).toContain("550");
			expect(text).toContain("$0.30");
			expect(text).toMatch(/Δ 4(?:\.0)?s/);
			expect(text).toContain("137.5/s");
			expect(isSettled(firstUsage.node)).toBe(true);
			expect(isSettled(secondUsage.node)).toBe(true);
			// Captions can finish out of order after both usage rows have settled.
			secondCaption.set("Checked the second result");
			term.render();
			expect(term.screen().join("\n")).toContain("Checked the second result");
			firstCaption.set("Checked the first result");
			term.render();
			text = term.screen().join("\n");
			expect(text).toMatch(/Checked the first result[\s\S]*Checked the second result[\s\S]*2 requests/);
			expect(text).toContain("$0.30");
			expect(isSettled(firstUsage.node)).toBe(true);
			expect(isSettled(secondUsage.node)).toBe(true);
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).not.toContain("12K");
			expect(text).not.toContain("23K");
			expect(text).not.toContain("1 request");
			expect(term.screen().filter(line => line.includes("2 requests"))).toHaveLength(1);
			expect(text).toContain("137.5/s");
			const screen = term.screen();
			expect(screen.findIndex(line => line.includes("2 requests"))).toBeGreaterThan(
				screen.findIndex(line => line.startsWith("└") && line.includes("echo two")),
			);
			expect(text).not.toContain("first-output");
			expect(text).not.toContain("second-output");
			click("echo one");
			text = term.screen().join("\n");
			expect(text).toContain("first-output");
			expect(text).not.toContain("second-output");
			click("▾ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).not.toContain("first-output");
			expect(text).not.toContain("12K");
			expect(text).not.toContain("23K");
			expect(term.screen().filter(line => line.includes("2 requests"))).toHaveLength(1);
			expect(text).toContain("550");
			expect(text).toContain("$0.30");
			expect(text).toContain("The answer remains visible.");
			expect(text.match(/Checked the first result/g)).toHaveLength(1);
			expect(text.match(/Checked the second result/g)).toHaveLength(1);
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).toContain("first-output");
			expect(text).not.toContain("second-output");
			expect(text).not.toContain("12K");
			expect(text).not.toContain("23K");
			expect(text).not.toContain("1 request");
			expect(term.screen().filter(line => line.includes("2 requests"))).toHaveLength(1);

			const transcript = ctx.shell.transcript;
			const mounted = transcript.blocks();
			transcript.stage();
			transcript.commit({ parkExcept: new Set() });
			transcript.stageRepair();
			ctx.presentUsage({ ...firstProps, summary: "Discarded caption" });
			transcript.abort();

			transcript.stageRepair();
			const replayTool = (pending: PendingTool, id: string) => {
				const result = pending.call!.facts.result()!;
				const replayed = ctx.presentToolCall({
					id,
					name: "bash",
					args: { command: `echo ${id}` },
					tool: undefined,
					cwd: "/",
					replayResult: result,
				});
				replayed.updateResult(result, false, id);
				return replayed.block;
			};
			expect(replayTool(firstTool, "one")).toBe(firstTool.block);
			const repairedCaption = signal("Checked the first result");
			expect(ctx.presentUsage({ ...firstProps, summary: repairedCaption })).toBe(firstUsage);
			expect(replayTool(secondTool, "two")).toBe(secondTool.block);
			expect(ctx.presentUsage({ ...secondProps, items: new Set<UsageItem>(["request.cost", "turn.tokens"]) })).toBe(
				secondUsage,
			);
			ctx.presentAssistant(answer);
			transcript.commit();
			for (const [index, block] of mounted.entries()) expect(transcript.at(index)).toBe(block);
			repairedCaption.set("Replayed first caption");
			firstCaption.set("Obsolete first caption");
			secondCaption.set("Updated second caption");
			term.render();
			text = term.screen().join("\n");
			expect(text).toContain("▾ 2 tool calls");
			expect(text).toContain("first-output");
			expect(text).not.toContain("second-output");
			expect(text).toMatch(/Replayed first caption[\s\S]*Updated second caption[\s\S]*2 requests/);
			expect(text).not.toContain("Obsolete first caption");
			expect(text).not.toContain("Discarded caption");
			expect(term.screen().filter(line => line.includes("2 requests"))).toHaveLength(1);
			expect(text).toContain("$0.30");
			expect(text).not.toContain("550");
			expect(text).not.toContain("137.5/s");
			expect(text.match(/turn 36K tok/g)).toHaveLength(1);
		} finally {
			term.dispose();
		}
	});

	it.each([
		{ enabled: true, items: USAGE_ITEMS },
		{ enabled: true, items: ["request.output"] },
		{ enabled: false, items: USAGE_ITEMS },
	] as { enabled: boolean; items: readonly UsageItem[] }[])(
		"keeps completed replay captions and metrics aggregated through reopening: %j",
		({ enabled, items }) => {
			const sessionManager = SessionManager.inMemory(process.cwd());
			const messages: AgentMessage[] = [];
			for (const [index, id] of ["one", "two"].entries()) {
				const call: AssistantMessage = {
					...reply(""),
					content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } }],
					stopReason: "toolUse",
					timestamp: (index + 1) * 1000,
					usage: {
						input: 100,
						output: 50,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 150,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: (index + 1) * 0.1 },
					},
				};
				const result: AgentMessage = {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: `${id}-output` }],
					isError: false,
					timestamp: call.timestamp,
				};
				messages.push(call, result);
				sessionManager.appendMessage(call);
				sessionManager.appendMessage(result);
				journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.(
					reply(`Saved caption ${id}`),
				);
			}
			const ctx = createInteractiveModeContext({
				sessionManager,
				settings: Settings.isolated({
					"display.usage.enabled": enabled,
					"display.usage.items": items,
					"display.stepSummaries": true,
				}),
			});
			ctx.toolActivity = "grouped";
			new UiHelpers(ctx).renderSessionContext({ messages } as SessionContext);
			for (const [index, open] of [false, true, false, true].entries()) {
				if (index > 0) ctx.toggleToolRuns();
				const rows = renderTranscript(ctx);
				const text = rows.join("\n");
				expect(text).toContain(`${open ? "▾" : "▸"} 2 tool calls`);
				if (!enabled) {
					expect(text).not.toContain("Saved caption");
					expect(text).not.toContain("requests");
				} else {
					expect(text).toMatch(/Saved caption one[\s\S]*Saved caption two[\s\S]*2 requests/);
					expect(text.match(/Saved caption one/g)).toHaveLength(1);
					expect(text.match(/Saved caption two/g)).toHaveLength(1);
					expect(rows.filter(line => line.includes("2 requests"))).toHaveLength(1);
					expect(text).toContain("100");
					expect(text.includes("$0.30")).toBe(items.includes("request.cost"));
				}
				expect(text).not.toContain("1 request");
				expect(text).not.toContain("$0.10");
				expect(text).not.toContain("$0.20");
			}
		},
	);

	it("opens and folds read results independently without merging opened siblings", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/one.ts" }, "one", 0);
		reads.updateArgs({ path: "/two.ts" }, "two", 0);
		reads.updateResult({ content: [{ type: "text", text: "FIRST_FILE_BODY" }] }, false, "one");
		reads.updateResult({ content: [{ type: "text", text: "SECOND_FILE_BODY" }] }, false, "two");
		reads.seal();
		const term = attachTerminal(ctx, { columns: 120, rows: 50, fullscreen: true });
		try {
			const click = (label: string) => {
				const row = term
					.screen()
					.findIndex(
						line =>
							line.includes(label) &&
							(label.startsWith("▸") || label.startsWith("▾") || /^\s*(?:[├└]─\s*)?[▸▾]/.test(line)),
					);
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			click("▸ 2 tool calls");
			expect(term.screen().join("\n")).not.toContain("FIRST_FILE_BODY");
			expect(term.screen().join("\n")).not.toContain("SECOND_FILE_BODY");
			click("one.ts");
			expect(term.screen().join("\n")).toContain("FIRST_FILE_BODY");
			expect(term.screen().join("\n")).not.toContain("SECOND_FILE_BODY");
			click("two.ts");
			expect(term.screen().join("\n")).toContain("FIRST_FILE_BODY");
			expect(term.screen().join("\n")).toContain("SECOND_FILE_BODY");
			click("one.ts");
			expect(term.screen().join("\n")).not.toContain("FIRST_FILE_BODY");
			expect(term.screen().join("\n")).toContain("SECOND_FILE_BODY");
			click("▾ 2 tool calls");
			expect(term.screen().join("\n")).not.toContain("SECOND_FILE_BODY");
			click("▸ 2 tool calls");
			expect(term.screen().join("\n")).toContain("SECOND_FILE_BODY");
		} finally {
			term.dispose();
		}
	});

	it("pins and folds the exact read within a multi-read block without folding its sibling", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		const reads = ctx.presentReadGroup();
		for (const id of ["one", "two"]) {
			reads.updateArgs({ path: `/${id}.ts` }, id, 0);
			reads.updateResult(
				{ content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `${id}_BODY_${i}`).join("\n") }] },
				false,
				id,
			);
		}
		reads.seal();
		ctx.toolOutputExpanded = true;
		const term = attachTerminal(ctx, { columns: 42, rows: 16, fullscreen: true });
		try {
			expect(term.screen()[0]).toContain("▾ 2 tool calls");
			expect(term.screen()[1]).toContain("two.ts");
			term.mouse({ row: 1, col: 2, button: "left", action: "press", mods: [] });
			expect(term.screen()[0]).toContain("▾ 2 tool calls");
			expect(term.screen()[1]).toContain("one.ts");
			expect(reads.group?.entries().map(entry => [entry.id, entry.expanded])).toEqual([
				["one", true],
				["two", false],
			]);
			term.mouse({ row: 0, col: 2, button: "left", action: "press", mods: [] });
			expect(term.screen().join("\n")).not.toContain("_BODY_");
		} finally {
			term.dispose();
		}
	});

	it("pins an ungrouped expanded action only while its own body occupies the window", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "detailed";
		const single = bash(
			ctx,
			"single",
			Array.from({ length: 40 }, (_, i) => `standalone line ${i}`).join("\n"),
			false,
			"Inspecting standalone",
		);
		ctx.toolOutputExpanded = true;
		const term = attachTerminal(ctx, { columns: 42, rows: 16, fullscreen: true });
		try {
			expect(term.screen()[0]).toContain("Inspecting standalone");
			expect(single.call?.state().expanded).toBe(true);
			term.backend.scroll("start");
			term.render();
			expect(term.screen().filter(line => line.includes("Inspecting standalone"))).toHaveLength(1);
			term.backend.scroll("end");
			term.render();
			term.mouse({ row: 0, col: 2, button: "left", action: "press", mods: [] });
			expect(single.call?.state().expanded).toBe(false);
			expect(term.screen().join("\n")).toContain("30 earlier lines");
			ctx.presentAssistant(reply(Array.from({ length: 30 }, (_, i) => `reply paragraph ${i}\n`).join("\n")));
			term.render();
			expect(term.screen().join("\n")).not.toContain("Inspecting standalone");
			expect(term.screen().join("\n")).toContain("reply paragraph 29");
		} finally {
			term.dispose();
		}
	});
});

describe("grouped background completions", () => {
	function notice(
		ctx: InteractiveModeContext,
		customType: string,
		details?: unknown,
		content = "Service exited",
	): void {
		ctx.presentMessage({ role: "custom", customType, details, content, display: true, timestamp: 0 });
	}

	it("counts failed jobs and services in a folded completion-only group, without counting cancellations", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		notice(ctx, "async-result", {
			jobs: [
				{ jobId: "failed-job", status: "failed" },
				{ jobId: "bad-exit-job", status: "completed", exitCode: 1 },
				{ jobId: "cancelled-job", status: "cancelled", exitCode: 130 },
				{ jobId: "aborted-job", status: "aborted", exitCode: 1 },
				{ jobId: "successful-job", status: "completed", exitCode: 0 },
			],
		});
		notice(ctx, "launch-completion", {
			daemons: [
				{ name: "failed-service", state: "failed", exitCode: 0 },
				{ name: "bad-exit-service", state: "exited", exitCode: 1 },
				{ name: "successful-service", state: "exited", exitCode: 0 },
			],
		});
		const header = groupHeader(ctx);
		expect(header.props()).toMatchObject({
			title: "▸ 8 completions",
			badges: [{ text: "4 jobs failed", tone: "error" }],
			status: "done",
			term: { activityState: "muted", running: false, spinning: false },
		});
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("4 jobs failed");
		expect(text).not.toContain("tool call");
		expect(text).not.toContain("failed-job");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		text = renderTranscript(ctx).join("\n");
		expect(text).toContain("Background job failed");
		expect(text).toContain("Background job cancelled");
		expect(text).toContain("Supervised process failed");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).not.toContain("failed-job");
	});

	it.each([
		["completed", 0, false],
		["cancelled", 130, false],
		["aborted", 1, false],
		["failed", 0, true],
		["completed", 1, true],
	] as const)("classifies legacy %s completion with exit %s without a tool failure", (status, exitCode, failed) => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		notice(ctx, "async-result", { jobId: "legacy-job", status, exitCode });
		expect(groupHeader(ctx).props()).toMatchObject({
			title: "▸ 1 completion",
			status: "done",
			term: { activityState: failed ? "muted" : "success", running: false, spinning: false },
		});
		expect(renderTranscript(ctx).join("\n").includes("1 job failed")).toBe(failed);
	});

	it("folds task, bash and service completions with surrounding tools without losing child choices", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		bash(ctx, "one", "FIRST_TOOL_OUTPUT");
		notice(ctx, "async-result", {
			jobs: [
				{ jobId: "task-done", type: "task", durationMs: 1200 },
				{ jobId: "bash-done", type: "bash", durationMs: 2000 },
			],
		});
		ctx.presentUsage({
			usage: { input: 12345, output: 200, cacheRead: 0, cacheWrite: 0 },
			durationMs: 1000,
			items: new Set(USAGE_ITEMS),
		});
		notice(ctx, "launch-completion", {
			daemons: [
				{
					name: "service-done",
					id: "service-id",
					state: "exited",
					createdAt: 0,
					startedAt: 0,
					exitedAt: 1000,
					exitCode: 0,
					persist: false,
					detached: false,
				},
			],
		});
		bash(ctx, "two", "SECOND_TOOL_OUTPUT");
		ctx.presentAssistant(reply("The answer stays visible."));
		const term = attachTerminal(ctx, { columns: 140, rows: 50, fullscreen: true });
		try {
			const click = (label: string) => {
				const row = term.screen().findIndex(line => line.includes(label));
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			let text = term.screen().join("\n");
			expect(text).toContain("▸ 2 tool calls · 3 completions");
			expect(text).not.toContain("Background job completed");
			expect(text).not.toContain("Supervised process completed");
			expect(text).toContain("12K");
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).toContain("task-done");
			expect(text).toContain("bash-done");
			expect(text).toContain("service-done");
			expect(text).toContain("12K");
			expect(term.screen().findLastIndex(line => line.includes("1 request"))).toBeGreaterThan(
				term.screen().findIndex(line => line.startsWith("└") && line.includes("echo two")),
			);
			expect(text).not.toContain("FIRST_TOOL_OUTPUT");
			expect(text).not.toContain("SECOND_TOOL_OUTPUT");
			click("echo one");
			expect(term.screen().join("\n")).toContain("FIRST_TOOL_OUTPUT");
			click("▾ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).not.toContain("task-done");
			expect(text).not.toContain("bash-done");
			expect(text).not.toContain("service-done");
			expect(text).toContain("The answer stays visible.");
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).toContain("FIRST_TOOL_OUTPUT");
			expect(text).not.toContain("SECOND_TOOL_OUTPUT");
			expect(text).toContain("task-done");
		} finally {
			term.dispose();
		}
	});

	it("keeps completion-only groups accessible after a reply, including legacy and fallback notices", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		bash(ctx, "earlier", "earlier-output");
		ctx.presentAssistant(reply("A visible boundary."));
		ctx.presentAssistant(reply(""));
		notice(ctx, "async-result", { jobId: "legacy-job", type: "bash" });
		notice(ctx, "launch-completion");
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("▸ 1 tool call");
		expect(text).toContain("▸ 2 completions");
		expect(text).not.toContain("legacy-job");
		expect(text).not.toContain("Service exited");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		text = renderTranscript(ctx).join("\n");
		expect(text).toContain("▾ 2 completions");
		expect(text).toContain("legacy-job");
		expect(text).toContain("Service exited");
		expect(text).toContain("▸ 1 tool call");
		expect(text).not.toContain("earlier-output");
		expect(ctx.toggleToolRuns()).toBe("folded");
		expect(renderTranscript(ctx).join("\n")).not.toContain("legacy-job");
		expect(ctx.toggleToolRuns()).toBe("opened");
		expect(renderTranscript(ctx).join("\n")).toContain("legacy-job");
	});

	it("preserves non-grouped completion visibility and leaves unrelated notices as group boundaries", () => {
		const ctx = createInteractiveModeContext();
		notice(ctx, "async-result", { jobId: "visible-job", type: "task" });
		for (const mode of ["detailed", "concise"] as const) {
			ctx.toolActivity = mode;
			const text = renderTranscript(ctx).join("\n");
			expect(text).toContain("visible-job");
			expect(text).not.toContain("▸ 1 completion");
		}
		ctx.toolActivity = "hidden";
		expect(renderTranscript(ctx).join("\n")).not.toContain("visible-job");
		ctx.toolActivity = "grouped";
		notice(ctx, "ordinary-notice", undefined, "Keep this notice visible.");
		notice(ctx, "async-result");
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("Keep this notice visible.");
		expect(text.split("▸ 1 completion")).toHaveLength(3);
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).toContain("Background job completed");
		expect(renderTranscript(ctx).join("\n")).not.toContain("visible-job");
	});

	it("folds extension-rendered completions even when global expansion opens their content", () => {
		const ctx = createInteractiveModeContext({
			session: {
				extensionRunner: {
					getMessageRenderer:
						() =>
						(_message, { expanded }) => ({
							render: () => [expanded ? "CUSTOM_COMPLETION_BODY" : "CUSTOM_COMPLETION_ROW"],
						}),
				},
			},
		});
		ctx.toolActivity = "grouped";
		notice(ctx, "async-result", { jobId: "custom-job", type: "task" });
		expect(renderTranscript(ctx).join("\n")).not.toContain("CUSTOM_COMPLETION");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).toContain("CUSTOM_COMPLETION_ROW");
		ctx.toolOutputExpanded = true;
		expect(renderTranscript(ctx).join("\n")).toContain("CUSTOM_COMPLETION_BODY");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).not.toContain("CUSTOM_COMPLETION_BODY");
		expect(ctx.toggleNewestToolCard()).toBe(true);
		expect(renderTranscript(ctx).join("\n")).toContain("CUSTOM_COMPLETION_BODY");
	});
});

describe("synthetic file-change cards in groups", () => {
	const CHANGED_AT = 1_700_000_000_000;
	const details = {
		changes: [
			{ tool: "write", args: { path: "/tmp/made.ts", content: "x" }, inner: { resolvedPath: "/tmp/made.ts" } },
			{
				tool: "edit",
				args: { path: "/tmp/kept.ts" },
				inner: { diff: "+1|y", firstChangedLine: 1, path: "/tmp/kept.ts" },
			},
		],
	};
	const history: AgentMessage[] = [
		{
			...reply(""),
			content: [{ type: "toolCall", id: "changer", name: "bash", arguments: { command: "echo changer" } }],
			stopReason: "toolUse",
		} as AssistantMessage,
		{
			role: "toolResult",
			toolCallId: "changer",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			details,
			timestamp: CHANGED_AT,
		} as AgentMessage,
		reply("Changed two files."),
	];
	const sessionContext: SessionContext = {
		messages: history,
		thinkingLevel: "off",
		serviceTier: undefined,
		models: {},
		injectedTtsrRules: [],
		mode: "none",
	};

	interface View {
		readonly ctx: InteractiveModeContext;
		readonly blocks: () => readonly TranscriptBlock[];
		readonly rows: () => readonly string[];
		readonly replayed: boolean;
	}

	function groupedContext(): InteractiveModeContext {
		const ctx = createInteractiveModeContext({
			session: {
				buildTranscriptSessionContext: () => sessionContext,
				getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
			},
		});
		ctx.toolActivity = "grouped";
		contextDisplay(ctx).followActiveActivity.set(true);
		return ctx;
	}

	const transcriptView = (ctx: InteractiveModeContext, replayed: boolean): View => ({
		ctx,
		blocks: () => ctx.shell.transcript.blocks(),
		rows: () => renderTranscript(ctx, 180),
		replayed,
	});

	const paths: [string, () => View | Promise<View>][] = [
		[
			// What the event controller does at `tool_execution_end`: the live completion carries no timestamp.
			"live",
			() => {
				const ctx = groupedContext();
				bash(ctx, "changer", "ok");
				ctx.presentFileChanges("changer", "bash", details);
				ctx.presentAssistant(reply("Changed two files."));
				return transcriptView(ctx, false);
			},
		],
		[
			// The session replay, rebuilt once more as a branch or focus switch rebuilds it.
			"replay",
			async () => {
				const ctx = groupedContext();
				const helpers = new UiHelpers(ctx);
				Object.assign(ctx, {
					addMessageToChat: helpers.addMessageToChat.bind(helpers),
					renderSessionContext: helpers.renderSessionContext.bind(helpers),
					renderSessionContextIncrementally: helpers.renderSessionContextIncrementally.bind(helpers),
					renderInitialMessages: helpers.renderInitialMessages.bind(helpers),
					updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
				});
				await helpers.renderInitialMessages();
				await helpers.renderInitialMessages();
				return transcriptView(ctx, true);
			},
		],
		[
			// The turn picker's and transcript viewer's own copy of the history.
			"replica",
			() => {
				const ctx = groupedContext();
				const display = contextDisplay(ctx);
				const helpers = new UiHelpers(ctx);
				const replica = new TranscriptReplica(
					{
						mode: ctx,
						shell: ctx.shell,
						display: {
							toolOutputExpanded: display.toolOutputExpanded,
							toolActivity: display.toolActivity,
							followActiveActivity: display.followActiveActivity,
							ircPreview: display.ircPreview,
							hideThinking: display.hideThinkingBlock,
							proseOnlyThinking: display.proseOnlyThinking,
							expandThinkingBlocks: display.expandThinkingBlocks,
							showImages: signal(false),
							renderSvg: signal(false),
							renderEmbeds: signal(false),
							figureCell: signal<FigureCell | undefined>(undefined),
							figureRows: signal<number | undefined>(undefined),
							tableCharts: () => false,
							shellVisualization: signal(true),
							mcpMarkdown: signal(false),
							readPreview: signal(false),
							usageItems: signal(usageItems(ctx.settings)),
							requestDelayMs: signal(cfgDisplayRequestStatusDelaySeconds.get(ctx.settings) * 1000),
						},
						messages: {
							expanded: () => false,
							activityVisible: () => true,
							advisorCollapsedLines: () => 0,
							renderer: () => undefined,
							onRenderError: () => {},
							imageLinks: () => undefined,
							audioFile: () => undefined,
							skillPath: () => undefined,
							actions: () => false,
							hour12: () => undefined,
							promptZones: () => false,
							magicKeywords: () => [],
							onUserAction: () => {},
						},
						replaySteps: (target, context) => helpers.replaySteps(target, context),
					},
					history.map((message, index) => ({
						type: "message",
						id: `entry-${index}`,
						parentId: index === 0 ? null : `entry-${index - 1}`,
						timestamp: new Date(CHANGED_AT).toISOString(),
						message,
					})),
					false,
				);
				const term = createTestTerminal(() => ({ main: () => replica.blocks().map(block => block.node) }), {
					columns: 180,
					rows: 200,
				});
				return { ctx, blocks: () => replica.blocks(), rows: () => term.screen(), replayed: true };
			},
		],
	];

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterEach(() => resetSettingsForTest());

	it.each(paths)("%s: draws each change once inside the run that made it", async (_path, build) => {
		const view = await build();
		const synthetic = view.blocks().flatMap((block): ToolCall[] => {
			const entry = view.ctx.transcriptEntry(block);
			const call = entry?.kind === "tool" ? entry.tool.call : undefined;
			return call?.id.includes(":change:") ? [call] : [];
		});
		expect(synthetic.map(call => [call.id, call.name])).toEqual([
			["changer:change:0", "write"],
			["changer:change:1", "edit"],
		]);
		if (view.replayed) for (const call of synthetic) expect(call.calledAt).toBe(CHANGED_AT);
		const rows = view.rows();
		// One folded run holds the call and its changes: no second group and no duplicate card.
		expect(rows.filter(line => line.includes("tool call"))).toEqual([expect.stringContaining("▸ 3 tool calls")]);
		expect(rows.join("\n")).toContain("Changed two files.");
		expect(rows.join("\n")).not.toContain("echo changer");
	});
});
