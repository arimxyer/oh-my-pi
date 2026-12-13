import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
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

describe("collapsed task agent counts", () => {
	test.each(["compact", "concise"] as const)(
		"%s rows update counts while args stream without exposing names",
		mode => {
			const call = new ToolCall({ id: "task-stream", name: "task", args: { i: "Inspecting assigned files" } });
			call.setPresentation(mode);
			const text = () => plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
			try {
				expect(text()).not.toMatch(/\d+ agents?/);
				for (const [tasks, expected] of [
					[[{ name: "PrivateOne", task: "First assignment" }], "1 agent"],
					[
						[
							{ name: "PrivateOne", task: "First assignment" },
							{ name: "PrivateTwo", steps: ["Stage one", "Stage two", "Stage three"] },
						],
						"2 agents",
					],
				] as const) {
					call.updateArgs(
						decodeStreamedToolArgs(JSON.stringify({ i: "Inspecting assigned files", tasks }).slice(0, -2), {
							rawInput: false,
							fullArgs: {},
							streamingStringKeys: undefined,
						}),
					);
					expect(text()).toContain(expected);
					expect(text()).toContain("Inspecting assigned files");
					expect(text()).not.toContain("Private");
					expect(text()).not.toContain("3 agents");
				}
			} finally {
				call.dispose();
			}
		},
	);

	test.each(["compact", "concise"] as const)(
		"%s flat pipelines count one agent through failure and cancellation",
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
					expect(text()).toContain("1 agent");
					call.setArgsComplete();
					call.setExecutionStarted();
					if (cancelled) call.seal();
					else
						call.updateResult(
							{ content: [{ type: "text", text: "Task failed" }], details: {}, isError: true },
							false,
						);
					expect(text()).toContain("1 agent");
					expect(text()).toContain("Inspecting staged work");
					expect(text()).not.toContain("3 agents");
				} finally {
					call.dispose();
				}
			}
		},
	);

	test("live and saved result rows count top-level dispatches once across progress and results", () => {
		const nested: TaskToolDetails = {
			projectAgentsDir: null,
			results: [taskResult(0, "NestedOne"), taskResult(1, "NestedTwo"), taskResult(2, "NestedThree")],
			totalDurationMs: 1,
		};
		const first = { ...taskResult(0), extractedToolData: { task: [nested] } };
		const details: TaskToolDetails = {
			projectAgentsDir: null,
			results: [first, taskResult(0, "Worker0-repeated")],
			progress: [taskProgress(0), taskProgress(1), taskProgress(1, "Worker1-repeated")],
			totalDurationMs: 1,
		};
		const call = new ToolCall({ id: "task-saved", name: "task", args: {} });
		call.setPresentation("concise");
		call.setExecutionStarted();
		const text = () => plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
		try {
			call.updateResult({ content: [], details }, true);
			expect(text()).toContain("2 agents");
			expect(text()).not.toContain("Worker");
			expect(text()).not.toContain("Nested");
			call.updateResult({ content: [], details }, false);
			call.seal();
			expect(text()).toContain("2 agents");
			call.setExpanded(true);
			expect(text()).toContain("2 agents");
			expect(text()).toContain("Finished the assigned work");
			call.setExpanded(false);
			expect(text()).toContain("2 agents");
			expect(text()).not.toContain("Finished the assigned work");
		} finally {
			call.dispose();
		}
	});

	test.each(["failed", "aborted"] as const)(
		"retains the requested batch count after a partial %s snapshot",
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
			const result = taskResult(0);
			const details: TaskToolDetails = {
				projectAgentsDir: null,
				results: [
					outcome === "aborted"
						? { ...result, aborted: true, abortReason: "Stopped" }
						: { ...result, exitCode: 1, error: "Failed" },
				],
				progress: [taskProgress(0)],
				totalDurationMs: 1,
			};
			try {
				call.updateResult({ content: [], details, isError: true }, false);
				call.seal();
				const text = plainToolRows(call, corpusEnvironment("dark"), 180).join("\n");
				expect(text).toContain("3 agents");
				expect(text).toContain("Inspecting independent areas");
				expect(text).not.toContain("4 agents");
				expect(text).not.toContain("1 agent");
			} finally {
				call.dispose();
			}
		},
	);
});
