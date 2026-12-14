/** A bash call's shell presentation across its result frames. */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { RunTrace, Shell, ShellVisualization } from "@oh-my-pi/pi-natives";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import type { ShellInspectorSource } from "../../../src/ui/apps/shell-visualizer/model";
import {
	attachShellTrace,
	attachedShellVisualization,
	decodeShellPresentation,
	defaultShellVizPreferences,
	persistedShellTrace,
	shellPresentationOptions,
} from "../../../src/tools/shell-viz";
import "../../../src/ui/tools";
import { presentShellTrace } from "../../../src/ui/tools/shell-viz";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { liveAfterGc } from "../../helpers/gc";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { plainToolRows } from "../tools/screens";

/**
 * Run `command` and give its final result to a card, as a session does: the persisted trace is what
 * the transcript keeps. Returns that trace, the card, and a weak handle on the run itself.
 */
async function settledRun(command: string, cwd: string, id: string) {
	const run = await executeBash(command, { cwd, timeout: 5000, onTrace: () => {} });
	const trace = run.trace && persistedShellTrace(run.trace);
	const live = trace && attachedShellVisualization(trace);
	if (!trace || !live) throw new Error("Expected a persisted trace bound to its run");
	const call = new ToolCall({ id, name: "bash", args: { command } });
	call.setArgsComplete();
	call.updateResult({ content: [{ type: "text", text: "done\n" }], details: { trace } }, false);
	return { trace, call, run: new WeakRef<object>(live) };
}

function presentationOf(call: ToolCall): ShellVizPresentation | undefined {
	return call.state().renderContext?.shellPresentation as ShellVizPresentation | undefined;
}

async function nextPresentation(
	call: ToolCall,
	match: (frame: ShellVizPresentation) => boolean,
): Promise<ShellVizPresentation> {
	const { promise, resolve } = Promise.withResolvers<ShellVizPresentation>();
	const dispose = createRoot(dispose => {
		effect(() => {
			const frame = presentationOf(call);
			if (frame && match(frame)) resolve(frame);
		});
		return dispose;
	});
	try {
		return await promise;
	} finally {
		dispose();
	}
}

describe("a bash call's shell presentation", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-tool-shell-trace-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		tempDir.removeSync();
		resetSettingsForTest();
	});

	it("prepares only the latest trace when a hidden activity body opens", async () => {
		const script = "for n in 1 2 3; do printf 'lazy-row-%s\\n' \"$n\"; done";
		const shell = new Shell({ sessionEnv: { PATH: "/nonexistent" } });
		const live = new RunTrace(script);
		const snapshot = (): ShellTrace => {
			const trace: unknown = JSON.parse(live.snapshot());
			if (!isShellTrace(trace)) throw new Error("Expected a native trace");
			attachShellTrace(trace, live);
			return trace;
		};
		const advance = async (): Promise<void> => {
			const revision = live.version();
			const result = await shell.run({ command: script, trace: live, timeoutMs: 500 });
			expect(result.exitCode).toBe(0);
			expect(live.version()).toBeGreaterThan(revision);
		};
		await advance();
		const present = spyOn(live, "present");
		const presentAsync = spyOn(live, "presentAsync");
		const owned = createRoot(dispose => ({ dispose, ctx: createInteractiveModeContext() }));
		try {
			const ctx = owned.ctx;
			contextDisplay(ctx).toolActivity.set("grouped");
			const pending = ctx.presentToolCall({
				id: "lazy-shell",
				name: "bash",
				args: { command: script, i: "Read synthetic rows" },
				tool: undefined,
				cwd: tempDir.path(),
			});
			pending.setArgsComplete("lazy-shell");
			pending.setExecutionStarted("lazy-shell");
			const call = pending.call;
			if (!call) throw new Error("Expected a real tool call");
			// Completed builtin-only runs marked partial exercise the live, synchronous presentation path
			// without a long-running child. Reusing the run advances its native revision deterministically.
			const publish = (): void =>
				pending.updateResult(
					{ content: [{ type: "text", text: "lazy-body-output\n" }], details: { trace: snapshot() } },
					true,
					"lazy-shell",
				);
			const metadata = (): string => {
				expect(call.activity().detail).not.toContain("lazy-body-output");
				expect(call.summary()).toBe("Read synthetic rows");
				return renderTranscript(ctx).join("\n");
			};
			publish();
			expect(metadata()).toContain("▸ 1 tool call");
			expect(metadata()).not.toContain("lazy-body-output");
			expect(present).not.toHaveBeenCalled();
			expect(presentAsync).not.toHaveBeenCalled();

			await advance();
			publish();
			metadata();
			expect(present).not.toHaveBeenCalled();
			expect(presentAsync).not.toHaveBeenCalled();

			ctx.toggleToolRuns();
			call.setExpanded(true);
			expect(metadata()).toContain("lazy-body-output");
			expect(present).toHaveBeenCalledTimes(1);
			const first = presentationOf(call)!;
			expect(first.timeline.length).toBeGreaterThan(0);
			metadata();
			expect(presentationOf(call)).toBe(first);
			expect(present).toHaveBeenCalledTimes(1);

			ctx.toggleToolRuns();
			expect(metadata()).not.toContain("lazy-body-output");
			await advance();
			publish();
			metadata();
			expect(present).toHaveBeenCalledTimes(1);
			expect(presentAsync).not.toHaveBeenCalled();

			ctx.toggleToolRuns();
			expect(metadata()).toContain("lazy-body-output");
			const latest = presentationOf(call)!;
			expect(latest).not.toBe(first);
			expect(latest.timeline.length).toBeGreaterThan(first.timeline.length);
			expect(present).toHaveBeenCalledTimes(2);
			metadata();
			expect(present).toHaveBeenCalledTimes(2);

			await advance();
			const concise = new ToolCall({ id: "concise-shell", name: "bash", args: { command: script } });
			try {
				concise.setExecutionStarted();
				concise.setPresentation("concise");
				concise.updateResult(
					{ content: [{ type: "text", text: "lazy-body-output\n" }], details: { trace: snapshot() } },
					true,
				);
				concise.activity();
				concise.summary();
				const env = staticEnvironment(PLAIN_THEME);
				expect(plainToolRows(concise, env).join("\n")).not.toContain("lazy-body-output");
				expect(present).toHaveBeenCalledTimes(2);
				concise.setExpanded(true);
				concise.setPresentation("full");
				expect(plainToolRows(concise, env).join("\n")).toContain("lazy-body-output");
				expect(present).toHaveBeenCalledTimes(3);
				expect(presentAsync).not.toHaveBeenCalled();
			} finally {
				concise.dispose();
			}
		} finally {
			owned.dispose();
			present.mockRestore();
			presentAsync.mockRestore();
			await shell.abort();
		}
	});

	it("keeps inspector demand independent and preserves host overrides and redaction", async () => {
		const command = "printf 'synthetic-private-value\\n'";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		const trace = run.trace && persistedShellTrace(run.trace);
		const live = trace && attachedShellVisualization(trace);
		if (!trace || !live) throw new Error("Expected a real native trace");
		const present = spyOn(live, "present");
		const presentAsync = spyOn(live, "presentAsync");
		const inspected: { source?: ShellInspectorSource } = {};
		const owned = createRoot(dispose => {
			const call = new ToolCall({
				id: "inspected",
				name: "bash",
				args: { command },
				inspectShell: source => {
					inspected.source = source;
					return { close: () => (inspected.source = undefined) };
				},
			});
			call.setExecutionStarted();
			call.setActivityVisible(false);
			call.updateResult(
				{ content: [{ type: "text", text: "synthetic-private-value\n" }], details: { trace } },
				true,
			);
			return { dispose, call };
		});
		try {
			const call = owned.call;
			call.activity();
			call.summary();
			expect(present).not.toHaveBeenCalled();
			call.setRenderContext({
				shellPresentation: undefined,
				shellRanIn: undefined,
				shellReplayEpoch: undefined,
				shellStep: undefined,
				shellEvent: undefined,
			});
			const context = call.state().renderContext;
			expect(context?.shellPresentation).toBeUndefined();
			expect(context?.shellRanIn).toBeUndefined();
			expect(context?.shellReplayEpoch).toBeUndefined();
			expect(context?.shellStep).toBeUndefined();
			expect(context?.shellEvent).toBeUndefined();
			call.activity();
			call.summary();
			expect(present).not.toHaveBeenCalled();

			call.shellVizAction("inspect");
			const inspector = inspected.source;
			if (!inspector) throw new Error("Expected the inspector source");
			expect(inspector.presentation()?.timeline.length).toBeGreaterThan(0);
			expect(present).toHaveBeenCalledTimes(1);
			expect(call.facts.activityVisible()).toBe(false);
			call.closeShellInspector();
			expect(inspected.source).toBeUndefined();

			const obfuscator = new SecretObfuscator([], "K".repeat(43));
			const named = obfuscator.registerNamedSecret("synthetic", "synthetic-private-value");
			const redacted = new ToolCall({
				id: "redacted",
				name: "bash",
				args: { command: `printf '${named}\\n'` },
				obfuscator: () => obfuscator,
			});
			try {
				redacted.setExecutionStarted();
				redacted.setActivityVisible(false);
				redacted.updateResult(
					{
						content: [{ type: "text", text: "synthetic-private-value\n" }],
						details: { trace, cwd: "/synthetic-private-value" },
					},
					true,
				);
				expect(redacted.summary()).not.toContain("synthetic-private-value");
				expect(redacted.activity().detail).not.toContain("synthetic-private-value");
				expect(redacted.state().renderContext?.shellRanIn).toBeUndefined();
				expect(redacted.state().renderContext?.shellScript).toBeUndefined();
				expect(presentationOf(redacted)).toBeUndefined();
				expect(present).toHaveBeenCalledTimes(1);
				expect(presentAsync).not.toHaveBeenCalled();
			} finally {
				redacted.dispose();
			}
		} finally {
			owned.dispose();
			present.mockRestore();
			presentAsync.mockRestore();
		}
	});

	it("keeps showing what a stopped command ran once its last result arrives without a trace", async () => {
		const command = "for n in 1 2; do echo $n; done";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		const call = new ToolCall({ id: "run1", name: "bash", args: { command } });
		const presentation = () => presentationOf(call)!;
		call.setExecutionStarted();
		// Before the first trace the engine presents the command as written: nothing ran yet.
		expect(presentation().timeline.length).toBe(0);
		call.updateResult({ content: [{ type: "text", text: "1" }], details: { trace: run.trace } }, true);
		const steps = presentation().timeline.length;
		expect(steps).toBeGreaterThan(0);
		call.updateResult({ content: [{ type: "text", text: "Command aborted" }], isError: true }, false);
		expect(presentation().timeline.length).toBe(steps);
		expect(presentation().output).toBe("Command aborted");
	});

	// A backgrounded job's card on a plain terminal takes the job's frames as settled results.
	it("follows a running job's trace and its final frame without falling back to the plain command", async () => {
		const command = "for n in 1 2 3 4; do echo $n; sleep 0.1; done";
		const call = new ToolCall({ id: "parked", name: "bash", args: { command } });
		call.setExecutionStarted();
		expect(presentationOf(call)).toBeDefined();
		const drawn: { frame: ShellVizPresentation | undefined; running: boolean; steps: number }[] = [];
		const run = await executeBash(command, {
			cwd: tempDir.path(),
			timeout: 5000,
			onTrace: trace => {
				const running = trace.status === undefined;
				const state = running ? "running" : "completed";
				const details = { trace, async: { state, jobId: "parked", type: "bash" } };
				call.updateResult({ content: [{ type: "text", text: "" }], details }, false);
				drawn.push({ frame: presentationOf(call), running, steps: trace.history?.length ?? 0 });
			},
		});
		expect(run.exitCode).toBe(0);
		expect(drawn.filter(entry => entry.running).length).toBeGreaterThan(1);
		expect(drawn.at(-1)?.running).toBe(false);
		for (const { frame, running, steps } of drawn) {
			// The finished run renders off-thread; until it lands the card keeps its last frame.
			expect(frame).toBeDefined();
			// A running one is drawn at once, from the revision just polled.
			if (running) expect(frame!.timeline.length).toBeGreaterThanOrEqual(steps);
		}
		// The finished run's frame lands.
		await nextPresentation(call, frame => !frame.executing);
	});

	it("paints a reconstructed command before its archived frame is ready and replays journal output", async () => {
		const command = "printf 'first\\n'; printf 'second\\n'";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		if (!run.trace) throw new Error("Expected a run trace");
		const trace: unknown = JSON.parse(JSON.stringify(persistedShellTrace(run.trace)));
		if (!isShellTrace(trace)) throw new Error("Expected a persisted trace");
		const firstOutput = (trace.history?.findIndex(event => event.kind === "Output") ?? -1) + 1;
		expect(firstOutput).toBeGreaterThan(0);

		const rawCommand = `cd ${tempDir.path()}; ${command}`;
		const args = { command: rawCommand, env: { LAZY_TEST: "safe" } };
		const origin = { cwd: tempDir.path(), cdSeparator: ";" };
		const call = new ToolCall({ id: "restored", name: "bash", args });
		call.setArgsComplete();
		call.updateResult({ content: [{ type: "text", text: "Stored result\n" }], details: { ...origin, trace } }, false);
		expect(call.view()?.head?.command).toContain(rawCommand);
		expect(presentationOf(call)).toBeUndefined();
		const coldRows = plainToolRows(call, staticEnvironment(PLAIN_THEME)).join("\n");
		expect(coldRows.match(/\bcd /g)).toHaveLength(1);
		expect(coldRows).toContain('LAZY_TEST="safe"');
		expect(coldRows).toContain("printf 'first\\n'");

		const live = await nextPresentation(call, frame => frame.timeline.length > 0);
		expect(live.rows.some(row => row.state === "ok")).toBe(true);
		expect(live.output).toBe("Stored result\n");

		const rebuilt = new ToolCall({ id: "rebuilt", name: "bash", args });
		rebuilt.setArgsComplete();
		rebuilt.updateResult(
			{ content: [{ type: "text", text: "Rebuilt result\n" }], details: { ...origin, trace } },
			false,
		);
		expect(presentationOf(rebuilt)?.output).toBe("Rebuilt result\n");

		call.shellVizAction(`seek:${firstOutput}`);
		call.shellVizAction("view:raw");
		const replay = await nextPresentation(call, frame => frame.preferences.view === "raw");
		expect(replay.timeline.cursor).toBe(firstOutput);
		expect(replay.output).toBe("first\n");
	});

	// A result lives in the transcript for the whole session; the native run it was bound to must not.
	it("keeps a finished run for the card drawing it, not for the result the transcript keeps", async () => {
		const cwd = tempDir.path();
		// Several: the collector may pin the most recently dropped object (see `liveAfterGc`).
		const settled = await Promise.all([0, 1, 2, 3].map(n => settledRun(`echo run-${n}`, cwd, `run-${n}`)));
		const runs = settled.map(entry => entry.run);
		const traces = settled.map(entry => entry.trace);
		const calls = settled.map(entry => entry.call);
		settled.length = 0;

		expect(await liveAfterGc(runs)).toBe(runs.length);

		for (const call of calls.splice(0)) call.dispose();
		expect(await liveAfterGc(runs)).toBeLessThanOrEqual(1);

		// The kept result still replays, from its archive.
		const rebuilt = new ToolCall({ id: "rebuilt", name: "bash", args: { command: "echo run-0" } });
		rebuilt.setArgsComplete();
		rebuilt.updateResult({ content: [{ type: "text", text: "done\n" }], details: { trace: traces[0] } }, false);
		const replay = await nextPresentation(rebuilt, frame => frame.timeline.length > 0);
		expect(replay.output).toBe("done\n");
		rebuilt.dispose();
	});

	it("advances live output without rebuilding the rows, but replays the requested journal position", async () => {
		const command = "echo hello";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		const trace = run.trace;
		if (!trace?.history) throw new Error("Missing execution journal");
		const index = trace.history.findIndex(event => event.kind === "Output");
		const output = trace.history[index];
		if (!output || index < 1) throw new Error("Missing output after command start");

		// Replay two successive snapshots deterministically, without racing a native poll timer.
		const prev = trace.history[index - 1]!;
		const before: ShellTrace = {
			...trace,
			status: undefined,
			seq: prev.seq,
			t_ns: prev.t_ns,
			history: trace.history.slice(0, index),
		};
		const after: ShellTrace = {
			...before,
			seq: output.seq,
			t_ns: output.t_ns,
			history: trace.history.slice(0, index + 1),
		};
		const live = new RunTrace(command);
		let current = before;
		let source = await ShellVisualization.restore(JSON.stringify(current));
		const version = vi.spyOn(live, "version").mockImplementation(() => current.seq);
		const present = vi.spyOn(live, "present").mockImplementation(options => source.present(options));
		try {
			const prefs = defaultShellVizPreferences();
			const previous = source;
			const latest = await ShellVisualization.restore(JSON.stringify(after));
			for (const options of [prefs, { ...prefs, cursor: index }]) {
				current = before;
				source = previous;
				const initial = presentShellTrace(before, options, true, live);
				current = after;
				source = latest;
				const updated = presentShellTrace(after, options, true, live);
				expect(updated).toEqual(
					decodeShellPresentation(latest.present(shellPresentationOptions(options, after, true))),
				);
				if (options.cursor === undefined) expect(updated?.rows).toBe(initial?.rows);
				else expect(updated?.timeline.cursor).toBe(index);
			}
		} finally {
			present.mockRestore();
			version.mockRestore();
		}
	});
});
