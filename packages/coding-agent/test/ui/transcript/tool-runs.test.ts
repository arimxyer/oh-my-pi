/**
 * Collapsed activity (`display.toolActivity: grouped`): thinking and tool cards between visible
 * replies share one summary; clicking it shows their individual sections in order.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	attachTerminal,
	contextDisplay,
	createInteractiveModeContext,
	renderTranscript,
} from "../../helpers/interactive-mode-context";

function bash(ctx: InteractiveModeContext, id: string, output: string, isError = false): void {
	const pending = ctx.presentToolCall({
		id,
		name: "bash",
		args: { command: `echo ${id}` },
		tool: undefined,
		cwd: "/",
	});
	pending.setArgsComplete(id);
	pending.setExecutionStarted(id);
	pending.updateResult({ content: [{ type: "text", text: output }], isError }, false, id);
	pending.seal();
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
		const child = term.screen().findIndex(line => line.includes("echo one"));
		term.mouse({ row: child, col: 2, button: "left", action: "press", mods: [] });
		expect(term.screen().join("\n")).toContain("first-output");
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

	it("ends a run's row with its newest call's title and target", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		bash(ctx, "first", "ok");
		bash(ctx, "second", "ok");

		const [row] = renderTranscript(ctx, 160).filter(line => line.includes("tool call"));
		expect(row).toMatch(/echo second\s*$/);
		expect(row).not.toContain("echo first");
	});

	it("names the call still running over a newer one that already finished", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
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

		const [row] = renderTranscript(ctx, 160).filter(line => line.includes("tool call"));
		expect(row).toContain("echo slow");
		expect(row).not.toContain("echo fast");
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

	it("pins an open group's row on top in fullscreen while scrolled into it, and folds it from there", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).toolActivity.set("grouped");
		for (const id of ["one", "two", "three"])
			bash(ctx, id, Array.from({ length: 8 }, (_, i) => `${id} line ${i}`).join("\n"));
		ctx.toolOutputExpanded = true;
		const term = attachTerminal(ctx, { columns: 100, rows: 16, fullscreen: true });
		// The window follows the tail: the group's own row is far above, its pinned copy on top.
		expect(term.screen()[0]).toContain("▾ 3 tool calls");
		expect(term.screen().join("\n")).toContain("three line 7");
		term.mouse({ row: 0, col: 2, button: "left", action: "press", mods: [] });
		const folded = term.screen().join("\n");
		expect(folded).toContain("▸ 3 tool calls");
		expect(folded).not.toContain("line");
		term.dispose();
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
			const toolRow = rows.find(line => /^\s+▸/.test(line) && line.includes("echo one"))!;
			expect(thoughtRow.indexOf("▸")).toBe(2);
			expect(toolRow.indexOf("▸")).toBe(2);
			expect(rows.filter(line => line.includes("▸ Thought"))).toHaveLength(2);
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
							line.includes(label) && (label.startsWith("▸") || label.startsWith("▾") || /^\s+[▸▾]/.test(line)),
					);
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			expect(screen()).toContain("▸ 3 thinking blocks · 2 tool calls");
			expect(screen()).toContain("Before the work.");
			expect(screen()).toContain("The answer stays visible.");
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
			click("▾ Thought");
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
	it("keeps request statistics in one outer fold and preserves individually opened tools", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "grouped";
		bash(ctx, "one", "first-output");
		ctx.presentUsage({ usage: { input: 12345, output: 200, cacheRead: 0, cacheWrite: 0 }, durationMs: 1000 });
		bash(ctx, "two", "second-output");
		ctx.presentUsage({ usage: { input: 23456, output: 350, cacheRead: 0, cacheWrite: 0 }, durationMs: 1000 });
		ctx.presentAssistant(reply("The answer remains visible."));
		const term = attachTerminal(ctx, { columns: 140, rows: 50, fullscreen: true });
		try {
			const click = (label: string) => {
				const row = term
					.screen()
					.findIndex(
						line =>
							line.includes(label) && (label.startsWith("▸") || label.startsWith("▾") || /^\s+[▸▾]/.test(line)),
					);
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			};
			let text = term.screen().join("\n");
			expect(text).toContain("▸ 2 tool calls");
			expect(text).not.toContain("12K");
			expect(text).not.toContain("23K");
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).toContain("12K");
			expect(text).toContain("23K");
			expect(text).toContain("200.0/s");
			expect(text).toContain("350.0/s");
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
			expect(text).toContain("The answer remains visible.");
			click("▸ 2 tool calls");
			text = term.screen().join("\n");
			expect(text).toContain("first-output");
			expect(text).not.toContain("second-output");
		} finally {
			term.dispose();
		}
	});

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
							line.includes(label) && (label.startsWith("▸") || label.startsWith("▾") || /^\s+[▸▾]/.test(line)),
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
});
