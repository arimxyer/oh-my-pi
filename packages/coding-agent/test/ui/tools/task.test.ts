import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { AgentProgress, SingleResult, TaskToolDetails } from "../../../src/task/task-details";
import { decodeStreamedToolArgs } from "../../../src/modes/controllers/tool-args-reveal";
import { stageTest } from "../deviations";
import "../../../src/ui/styles/tools/task";
import { AgentRegistry, MAIN_AGENT_ID } from "../../../src/registry/agent-registry";
import { resetAgentIdentities } from "../../../src/ui/tools/agent-identity";
import { taskPresenter } from "../../../src/ui/tools/task";
import { registerSubprocessToolView } from "../../../src/ui/tools/task/subprocess-views";
import { checkFlowCase, flowCaseFiles, loadFlowCase } from "../transcript/tool-flows";
import { loadScreenCase, plainToolRows, screenCaseFiles, toolScreenSuite } from "./screens";
import { ToolCall } from "../../../src/ui/transcript/tool-block";

/**
 * The fixtures register every agent id they draw, sorted, before any case
 * (subagent colours follow arrival order); `agentColorSlots` records it.
 */
const slots = screenCaseFiles("tools/task")
	.map(
		file =>
			(
				loadScreenCase("tools/task", file).inputs as {
					agentColorSlots?: string[];
				}
			).agentColorSlots,
	)
	.find(Boolean);
// Colour slots are session state: start from the capture's arrivals, not whatever earlier files left.
resetAgentIdentities();
const arrivals = new AgentRegistry();
slots?.forEach((id, index) => {
	if (id !== MAIN_AGENT_ID) arrivals.register({ id, displayName: id, kind: "sub", session: null, createdAt: index });
});

/** The capture's child tool: inline `lint N` (dim), final `lint final N`. */
registerSubprocessToolView<{ n: number }>("lint_case", {
	inline: data => [{ s: "dim", t: `lint ${data.n}` }],
	final: all => all.map(data => `lint final ${data.n}`).join("\n"),
});

toolScreenSuite({ dir: "tools/task", name: "task", presenter: taskPresenter });

/** transcript/tool/task: rows only; the native tree is a listed deviation (the capture described the generic card). */
const flowFiles = flowCaseFiles("task");
describe.skipIf(flowFiles.length === 0)("transcript/tool/task corpus", () => {
	for (const file of flowFiles) {
		const results = checkFlowCase(loadFlowCase("task", file));
		for (const result of results) stageTest("transcript/tool/task", file, result);
	}
});

/**
 * A TASK result saved by the abort and synthetic paths carries details without
 * a `results` array; resuming a session holding one crashed the transcript.
 * The card shows the cancellation text cleaned, with the home path shortened.
 */
test("a saved task result without results paints the cancellation text", () => {
	const home = os.homedir();
	const call = new ToolCall({ id: "call_task_saved", name: "task", args: { i: "saved task" } });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [
				{
					type: "text",
					text: `Tool was not executed: ${home}/.omp/settings.json is unreadable\t(raw)`,
				},
			],
			details: {},
			isError: true,
		},
		false,
	);
	const rendered = plainToolRows(call, corpusEnvironment("dark")).join("\n");
	expect(rendered).toContain("Tool was not executed");
	expect(rendered).toContain("~/.omp/settings.json");
	expect(rendered).not.toContain(home);
	expect(rendered).not.toContain("\t");
});

function taskResult(index: number, id = `Worker${index}`): SingleResult {
	return {
		index,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "Inspect the assigned files",
		exitCode: 0,
		output: "Finished the assigned work",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

function taskProgress(index: number, id = `Worker${index}`): AgentProgress {
	return {
		index,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "Inspect the assigned files",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 1,
	};
}

describe("collapsed task agent facts", () => {
	test.each(["compact", "concise"] as const)(
		"%s rows show intent, count and explicit names while args stream",
		mode => {
			const call = new ToolCall({ id: "task-stream", name: "task", args: { i: "Reviewing cache policy" } });
			call.setPresentation(mode);
			const text = () => plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
			try {
				expect(call.summary()).toBe("Reviewing cache policy");
				for (const [tasks, suffix] of [
					[[{ name: "Alpha", task: "First private assignment" }], "agent · Alpha"],
					[
						[
							{ name: "Alpha", task: "First private assignment" },
							{ name: "Beta", steps: ["Stage one", "Stage two", "Stage three"] },
						],
						"agents ×2 · Alpha, Beta",
					],
				] as const) {
					call.updateArgs(
						decodeStreamedToolArgs(JSON.stringify({ i: "Reviewing cache policy", tasks }).slice(0, -2), {
							rawInput: false,
							fullArgs: {},
							streamingStringKeys: undefined,
						}),
					);
					expect(call.summary()).toBe(`Reviewing cache policy · ${suffix}`);
					expect(text()).toContain(`Reviewing cache policy · ${suffix}`);
					expect(text()).not.toContain("private assignment");
					expect(text()).not.toContain("Stage");
					expect(text()).not.toContain("×3");
				}
			} finally {
				call.dispose();
			}
		},
	);

	test.each(["compact", "concise"] as const)(
		"%s flat pipelines omit placeholder names and retain one agent through failure and cancellation",
		mode => {
			for (const cancelled of [false, true]) {
				const call = new ToolCall({
					id: `task-flat-${cancelled}`,
					name: "task",
					args: { i: "Inspecting staged work", steps: ["Inspect", "Repair", "Report"] },
				});
				call.setPresentation(mode);
				const text = () => plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
				try {
					expect(call.summary()).toBe("Inspecting staged work · agent");
					call.setArgsComplete();
					call.setExecutionStarted();
					if (cancelled) call.seal();
					else
						call.updateResult(
							{ content: [{ type: "text", text: "Task failed" }], details: {}, isError: true },
							false,
						);
					expect(call.summary()).toBe("Inspecting staged work · agent");
					expect(text()).toContain("Inspecting staged work · agent");
					expect(text()).not.toContain("×3");
					expect(text()).not.toContain("agent · agent");
				} finally {
					call.dispose();
				}
			}
		},
	);

	test("live and saved rows prefer runtime names, deduplicate dispatches and ignore nested agents", () => {
		const nested: TaskToolDetails = {
			projectAgentsDir: null,
			results: [taskResult(0, "NestedOne"), taskResult(1, "NestedTwo"), taskResult(2, "NestedThree")],
			totalDurationMs: 1,
		};
		const details: TaskToolDetails = {
			projectAgentsDir: null,
			results: [
				{ ...taskResult(0, "Parent.Alpha"), extractedToolData: { task: [nested] } },
				taskResult(0, "Parent.Alpha"),
			],
			progress: [taskProgress(1, "Beta"), taskProgress(0, "StaleAlpha"), taskProgress(1, "Beta")],
			totalDurationMs: 1,
		};
		const call = new ToolCall({
			id: "task-saved",
			name: "task",
			args: {
				i: "Reviewing cache policy",
				tasks: [
					{ name: "RequestedAlpha", task: "First" },
					{ name: "RequestedBeta", task: "Second" },
				],
			},
		});
		call.setPresentation("concise");
		call.setExecutionStarted();
		const text = () => plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
		const summary = "Reviewing cache policy · agents ×2 · Parent>Alpha, Beta";
		try {
			call.updateResult({ content: [], details }, true);
			expect(call.summary()).toBe(summary);
			expect(text()).toContain(summary);
			expect(text()).not.toContain("Requested");
			expect(text()).not.toContain("StaleAlpha");
			expect(text()).not.toContain("Nested");
			call.updateResult({ content: [], details }, false);
			call.seal();
			expect(text()).toContain(summary);
			call.setExpanded(true);
			expect(text()).toContain("2 agents");
			expect(text()).toContain("Finished the assigned work");
			call.setExpanded(false);
			expect(text()).toContain(summary);
			expect(text()).not.toContain("Finished the assigned work");
		} finally {
			call.dispose();
		}
	});

	test.each(["failed", "aborted"] as const)(
		"retains the total requested count and known names after a partial %s snapshot",
		outcome => {
			const call = new ToolCall({
				id: `task-batch-${outcome}`,
				name: "task",
				args: {
					i: "Inspecting independent areas",
					tasks: [{ task: "First area" }, { task: "Second area" }, { task: "Third area" }],
				},
			});
			call.setPresentation("concise");
			call.setExecutionStarted();
			const result = taskResult(0, "Alpha");
			const details: TaskToolDetails = {
				projectAgentsDir: null,
				results: [
					outcome === "aborted"
						? { ...result, aborted: true, abortReason: "Stopped" }
						: { ...result, exitCode: 1, error: "Failed" },
				],
				progress: [taskProgress(0, "Alpha")],
				totalDurationMs: 1,
			};
			try {
				call.updateResult({ content: [], details, isError: true }, false);
				call.seal();
				const text = plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
				expect(call.summary()).toBe("Inspecting independent areas · agents ×3 · Alpha");
				expect(text).toContain("agents ×3 · Alpha");
				expect(text).not.toContain("#2");
				expect(text).not.toContain("#3");
				expect(text).not.toContain("×4");
			} finally {
				call.dispose();
			}
		},
	);

	test.each(["compact", "concise"] as const)("%s bounds name lists without reducing the total count", mode => {
		const call = new ToolCall({
			id: "task-overflow",
			name: "task",
			args: {
				i: "Reviewing cache policy",
				tasks: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].map(name => ({ name, task: "Hidden brief" })),
			},
		});
		call.setPresentation(mode);
		try {
			const summary = "Reviewing cache policy · agents ×6 · Alpha, Beta, Gamma, Delta, … 2 more agents";
			expect(call.summary()).toBe(summary);
			const text = plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
			expect(text).toContain(summary);
			expect(text).not.toContain("Epsilon");
			expect(text).not.toContain("Zeta");
			expect(text).not.toContain("Hidden brief");
		} finally {
			call.dispose();
		}
	});

	test.each(["compact", "concise"] as const)("%s sanitizes long names and clips narrow rows after the count", mode => {
		const call = new ToolCall({
			id: "task-long-name",
			name: "task",
			args: { i: "Inspect", tasks: [{ name: `Alpha\u001b[31m\n${"界".repeat(100)}`, task: "Hidden brief" }, {}] },
		});
		call.setPresentation(mode);
		try {
			expect(call.summary()).toStartWith("Inspect · agents ×2 · Alpha ");
			expect(call.summary()).not.toMatch(/[\r\n\u001b]/);
			for (const width of [60, 80]) {
				const rows = plainToolRows(call, corpusEnvironment("dark"), width);
				expect(rows.join("\n")).toContain("Inspect · agents ×2 · Alpha");
				expect(rows.join("\n")).not.toContain("Hidden brief");
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			}
		} finally {
			call.dispose();
		}
	});

	test("unknown facts remain absent and known facts do not expose argument fallbacks without an intent", () => {
		const call = new ToolCall({ id: "task-unknown", name: "task", args: {} });
		call.setPresentation("concise");
		try {
			expect(call.summary()).toBe("task");
			call.updateArgs({ tasks: [{ task: "Hidden first brief" }, { name: "Beta", task: "Hidden second brief" }] });
			expect(call.summary()).toBe("agents ×2 · Beta");
			const text = plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
			expect(text).toContain("agents ×2 · Beta");
			expect(text).not.toContain("Hidden");
			expect(text).not.toContain("#1");
			call.updateArgs({ name: "Alpha", task: "Hidden flat brief", steps: ["First", "Second"] });
			expect(call.summary()).toBe("agent · Alpha");
			expect(plainToolRows(call, corpusEnvironment("dark"), 180).join("\n")).toContain("agent · Alpha");
		} finally {
			call.dispose();
		}
	});
});
