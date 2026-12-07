import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { PtySession, Shell, type ShellRunResult } from "@oh-my-pi/pi-natives";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import * as bashExecutor from "../src/exec/bash-executor";
import type { BashExecutorOptions, BashResult } from "../src/exec/bash-executor";
import { cfgShellPath } from "../src/exec/settings";
import type { ExtensionRunner } from "../src/extensibility/extensions";
import { BashRunner } from "../src/session/bash-runner";
import { SessionManager } from "../src/session/session-manager";
import { cfgToolsMaxTimeout } from "../src/tools/settings";

const deadlineBackends: ("embedded" | "pty")[] = Bun.env.PI_NO_PTY === "1" ? ["embedded"] : ["embedded", "pty"];

const result: BashResult = {
	output: "done",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 4,
	outputLines: 1,
	outputBytes: 4,
};

interface PendingExecution {
	command: string;
	options: BashExecutorOptions | undefined;
	finish: (result: BashResult) => void;
}

describe("manual bash background ownership", () => {
	let dir: TempDir;
	let manager: AsyncJobManager;
	let sessionManager: SessionManager;
	let agent: Agent;
	let runner: BashRunner;
	let extensionRunner: ExtensionRunner | undefined;
	let streaming: boolean;
	let pending: PendingExecution[];
	let delivered: string[];
	let settings: Settings;

	beforeEach(async () => {
		resetSettingsForTest();
		dir = TempDir.createSync("@omp-manual-bg-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		delivered = [];
		manager = new AsyncJobManager({
			onJobComplete: id => {
				delivered.push(id);
			},
		});
		sessionManager = SessionManager.inMemory(dir.path());
		agent = new Agent({ initialState: { systemPrompt: ["test"], tools: [] } });
		extensionRunner = undefined;
		streaming = false;
		settings = Settings.isolated({});
		runner = new BashRunner({
			agent,
			sessionManager,
			settings,
			extensionRunner: () => extensionRunner,
			isStreaming: () => streaming,
			asyncJobManager: () => manager,
			ownerId: () => undefined,
		});
		pending = [];
		vi.spyOn(bashExecutor, "executeBash").mockImplementation((command, options) => {
			const completion = Promise.withResolvers<BashResult>();
			pending.push({ command, options, finish: completion.resolve });
			options?.onStart?.(() => []);
			options?.signal?.addEventListener(
				"abort",
				() => completion.resolve({ ...result, cancelled: true, exitCode: undefined }),
				{ once: true },
			);
			return completion.promise;
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		runner.beginDispose();
		await runner.drain();
		await manager.dispose();
		await sessionManager.close();
		vi.restoreAllMocks();
		await dir.remove();
		resetSettingsForTest();
	});

	/** Exercises the real executor deadline with a gated native run and a monotonic fake clock. */
	async function startTimedExecution(backend: "embedded" | "pty") {
		vi.restoreAllMocks();
		vi.useFakeTimers();
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		cfgToolsMaxTimeout.set(settings, 1);
		const started = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<ShellRunResult>();
		let nativeTimeoutMs: number | undefined;
		let nativeSignal: AbortSignal | undefined;
		const start = (options: { timeoutMs?: number; signal?: unknown }) => {
			nativeTimeoutMs = options.timeoutMs;
			nativeSignal = options.signal as AbortSignal;
			nativeSignal.addEventListener(
				"abort",
				() =>
					completion.resolve({
						cancelled: true,
						timedOut: false,
						exited: false,
						movedCwd: false,
						errexit: false,
						outputIncomplete: false,
					}),
				{ once: true },
			);
			started.resolve();
			return completion.promise;
		};
		if (backend === "pty") {
			cfgShellPath.set(Settings.instance, "/test/zsh");
			vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
				shell: "/test/zsh",
				args: ["-c"],
				env: { PATH: Bun.env.PATH ?? "", HOME: dir.path() },
				prefix: undefined,
			});
			vi.spyOn(PtySession.prototype, "startArgv").mockImplementation((options, _onChunk, onStart) => {
				const running = start(options);
				onStart?.(null, 123);
				return running;
			});
		} else {
			vi.spyOn(Shell.prototype, "run").mockImplementation(start);
			vi.spyOn(Shell.prototype, "abort").mockResolvedValue(undefined);
		}
		const running = runner.executeBash(
			"timed command",
			undefined,
			backend === "pty"
				? {
						useUserShell: true,
						pty: { cols: 80, rows: 24, onChunk: () => {} },
					}
				: undefined,
		);
		await started.promise;
		return {
			running,
			nativeTimeoutMs,
			nativeSignal: nativeSignal!,
			finish: (exitCode: number) =>
				completion.resolve({
					exitCode,
					cancelled: false,
					timedOut: false,
					exited: false,
					movedCwd: false,
					errexit: false,
					outputIncomplete: false,
				}),
			advance: (ms: number) => {
				now += ms;
				vi.advanceTimersByTime(ms);
			},
		};
	}

	it.each(deadlineBackends)(
		"retains the %s foreground deadline and reports timeout rather than user cancellation",
		async backend => {
			const execution = await startTimedExecution(backend);
			execution.advance(1_000);
			expect(await execution.running).toMatchObject({ cancelled: true, timedOut: true });
			expect(agent.state.messages).toMatchObject([
				{ role: "bashExecution", output: expect.stringContaining("timed out") },
			]);
			expect(runner.background()).toBeUndefined();
			execution.advance(5_000);
		},
	);

	it.each(deadlineBackends)(
		"removes the same %s process deadline on promotion and still permits explicit cancellation",
		async backend => {
			const execution = await startTimedExecution(backend);
			const id = runner.background()!;
			execution.advance(2_000);
			expect(execution.nativeTimeoutMs).toBeUndefined();
			expect(execution.nativeSignal.aborted).toBe(false);
			expect(manager.getJob(id)?.status).toBe("running");
			manager.cancel(id);
			const finalResult = await execution.running;
			expect(finalResult.cancelled).toBe(true);
			expect(finalResult.timedOut).not.toBe(true);
			execution.advance(5_000);
			await manager.getJob(id)!.promise;
			expect(manager.getJob(id)?.status).toBe("cancelled");
		},
	);

	it.each(
		deadlineBackends.flatMap(
			backend =>
				[
					[backend, 0],
					[backend, 7],
				] as const,
		),
	)("retains %s exit %p after a promoted command passes its old deadline", async (backend, exitCode) => {
		const execution = await startTimedExecution(backend);
		const id = runner.background()!;
		execution.advance(2_000);
		execution.finish(exitCode);
		expect(await execution.running).toMatchObject({ exitCode, cancelled: false });
		await manager.getJob(id)!.promise;
		expect(manager.getJob(id)?.status).toBe(exitCode === 0 ? "completed" : "failed");
		expect(delivered).toEqual([]);
	});

	it.each(deadlineBackends)(
		"does not turn an earlier %s user abort into timeout while cleanup unwinds",
		async backend => {
			const execution = await startTimedExecution(backend);
			execution.advance(900);
			runner.abort();
			execution.advance(200);
			const finalResult = await execution.running;
			expect(finalResult.cancelled).toBe(true);
			expect(finalResult.timedOut).not.toBe(true);
			execution.advance(5_000);
		},
	);

	it("keeps one execution and one bash record while jobs receive live output and process metadata", async () => {
		const recorded = vi.fn();
		const running = runner.executeBash("serve", undefined, { onRecorded: recorded });
		const execution = pending[0]!;
		execution.options?.onPreview?.("ready\n");
		let livePids = [123];
		execution.options?.onStart?.(() => livePids);
		const id = runner.background()!;
		// The promoted job keeps the slug id the manager derives from its command.
		expect(id).toBe("serve");
		expect(runner.isRunning).toBe(false);
		expect(runner.background()).toBeUndefined();
		expect(manager.getRunningJobs()).toHaveLength(1);
		const job = manager.getJob(id)!;
		expect(job.process?.command).toBe("serve");
		expect(job.process?.cwd).toBe(dir.path());
		expect(job.process?.pids()).toEqual([123]);
		expect(job.process?.streams).toBe(execution.options?.streams);
		expect(job.progressText).toBe("ready\n");
		execution.options?.onPreview?.("ready\nrequest\n");
		expect(job.progressText).toBe("ready\nrequest\n");
		expect(job.process?.outputModified?.()).toBeNumber();
		livePids = [123, 456];
		expect(job.process?.pids()).toEqual([123, 456]);
		execution.finish(result);
		expect(await running).toBe(result);
		await job.promise;
		expect(pending).toHaveLength(1);
		expect(recorded).toHaveBeenCalledTimes(1);
		expect(agent.state.messages).toMatchObject([{ role: "bashExecution", command: "serve", output: "done" }]);
		expect(job.status).toBe("completed");
		expect(job.resultText).toBe("done");
		expect(job.process?.pids()).toEqual([]);
		expect(manager.hasPendingDeliveries()).toBe(false);
		expect(delivered).toEqual([]);
	});

	it("separates multiple promoted commands from later foreground cancellation", async () => {
		const first = runner.executeBash("first");
		const firstId = runner.background()!;
		const second = runner.executeBash("second");
		const secondId = runner.background()!;
		const third = runner.executeBash("third");
		expect(runner.isRunning).toBe(true);
		runner.abort();
		expect((await third).cancelled).toBe(true);
		expect(pending[0]!.options?.signal?.aborted).toBe(false);
		expect(pending[1]!.options?.signal?.aborted).toBe(false);
		expect(manager.getRunningJobs().map(job => job.id)).toEqual([firstId, secondId]);
		expect(manager.cancel(firstId)).toBe(true);
		expect((await first).cancelled).toBe(true);
		pending[1]!.finish(result);
		await second;
		await manager.waitForAll();
		expect(manager.getJob(firstId)?.status).toBe("cancelled");
		expect(manager.getJob(secondId)?.status).toBe("completed");
	});

	it("keeps the process foreground when capacity rejects promotion", async () => {
		await manager.dispose();
		manager = new AsyncJobManager({ maxRunningJobs: 1 });
		const first = runner.executeBash("first");
		const firstId = runner.background()!;
		const second = runner.executeBash("second");
		expect(() => runner.background()).toThrow("Background job limit reached (1)");
		expect(runner.isRunning).toBe(true);
		expect(pending[1]!.options?.signal?.aborted).toBe(false);
		runner.abort();
		expect((await second).cancelled).toBe(true);
		expect(manager.getJob(firstId)?.status).toBe("running");
		pending[0]!.finish(result);
		await first;
	});

	it.each([
		["nonzero exit", { ...result, exitCode: 7 }, "Command exited with code 7"],
		["timeout", { ...result, cancelled: true, timedOut: true, exitCode: undefined }, "Command timed out"],
	] as const)(
		"reports %s as a failed job without rejecting the original bash result",
		async (_label, finalResult, reason) => {
			const running = runner.executeBash("failure");
			const id = runner.background()!;
			pending[0]!.finish(finalResult);
			expect(await running).toBe(finalResult);
			await manager.getJob(id)!.promise;
			expect(manager.getJob(id)).toMatchObject({
				status: "failed",
				errorText: expect.stringContaining(reason),
				progressText: "done",
			});
			expect(delivered).toEqual([]);
		},
	);

	it("rejects promotion after cancellation or completion, including persistence still pending", async () => {
		const cancelled = runner.executeBash("cancelled");
		runner.abort();
		expect(runner.background()).toBeUndefined();
		await cancelled;
		const running = runner.executeBash("finished");
		const transition = runner.beginSessionTransition();
		pending[1]!.finish(result);
		await Promise.resolve();
		expect(runner.isRunning).toBe(false);
		expect(runner.background()).toBeUndefined();
		runner.finishSessionTransition(transition, false);
		await running;
		expect(manager.getAllJobs()).toEqual([]);
	});

	it("keeps excluded output in its original branch and queues only one manual record mid-turn", async () => {
		streaming = true;
		const originalLeaf = sessionManager.getLeafId();
		const running = runner.executeBash("private", undefined, { excludeFromContext: true });
		const id = runner.background()!;
		runner.withBranchTransition(() =>
			sessionManager.appendMessage({ role: "user", content: "new branch", timestamp: Date.now() }),
		);
		pending[0]!.finish(result);
		await running;
		await manager.getJob(id)!.promise;
		expect(agent.state.messages).toEqual([]);
		const records = sessionManager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "bashExecution");
		expect(records).toMatchObject([
			{ parentId: originalLeaf, message: { command: "private", excludeFromContext: true } },
		]);
		expect(delivered).toEqual([]);
		const midturn = runner.executeBash("midturn");
		const midturnId = runner.background()!;
		pending[1]!.finish(result);
		await midturn;
		await manager.getJob(midturnId)!.promise;
		expect(runner.hasPendingMessages).toBe(true);
		streaming = false;
		await runner.flushPending();
		expect(agent.state.messages).toMatchObject([{ role: "bashExecution", command: "midturn" }]);
	});

	it("preserves the captured session env when a user hook spans a session transition", async () => {
		const hook = Promise.withResolvers<undefined>();
		extensionRunner = { hasHandlers: () => true, emitUserBash: () => hook.promise } as unknown as ExtensionRunner;
		const oldId = sessionManager.getSessionId();
		const running = runner.executeBash("deferred hook");
		expect(runner.background()).toBeUndefined();
		const transition = runner.beginSessionTransition();
		await sessionManager.newSession();
		runner.markSessionTransition(transition);
		runner.finishSessionTransition(transition, true);
		hook.resolve(undefined);
		await Promise.resolve();
		expect(pending[0]!.options?.env).toMatchObject({ PI_SESSION_ID: oldId, PI_SESSION_FILE: "" });
		expect(runner.background()).toBeUndefined();
		pending[0]!.finish(result);
		await running;
		expect(agent.state.messages).toEqual([]);
	});

	it.each(["result", "error"] as const)(
		"drains a hook %s during disposal without launching or promoting a command",
		async outcome => {
			const hook = Promise.withResolvers<{ result: BashResult }>();
			extensionRunner = { hasHandlers: () => true, emitUserBash: () => hook.promise } as unknown as ExtensionRunner;
			const recorded = vi.fn();
			const running = runner.executeBash("hook-owned", undefined, { onRecorded: recorded });
			const settled = running.then(
				value => ({ result: value }),
				error => ({ error }),
			);
			expect(runner.isRunning).toBe(true);
			expect(runner.background()).toBeUndefined();
			expect(pending).toEqual([]);
			runner.beginDispose();
			let drained = false;
			const draining = runner.drain().then(() => {
				drained = true;
			});
			await Promise.resolve();
			expect(drained).toBe(false);
			const error = new Error("hook failed");
			if (outcome === "result") hook.resolve({ result });
			else hook.reject(error);
			expect(await settled).toEqual(outcome === "result" ? { result } : { error });
			await draining;
			expect(runner.isRunning).toBe(false);
			expect(runner.background()).toBeUndefined();
			expect(pending).toEqual([]);
			expect(manager.getAllJobs()).toEqual([]);
			expect(recorded).toHaveBeenCalledTimes(outcome === "result" ? 1 : 0);
			expect(agent.state.messages).toMatchObject(
				outcome === "result" ? [{ role: "bashExecution", command: "hook-owned", output: "done" }] : [],
			);
		},
	);

	it("drains promoted processes during disposal without routing a completion to the model", async () => {
		const running = runner.executeBash("serve");
		const id = runner.background()!;
		runner.beginDispose();
		await runner.drain();
		expect((await running).cancelled).toBe(true);
		await manager.getJob(id)!.promise;
		expect(manager.getJob(id)?.status).toBe("cancelled");
		expect(runner.background()).toBeUndefined();
		expect(runner.executeBash("too late")).rejects.toThrow("session disposal");
		expect(delivered).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"stops the actual promoted process before its managed promise settles",
		async () => {
			vi.restoreAllMocks();
			const ready = Promise.withResolvers<void>();
			const running = runner.executeBash("/bin/sh -c 'printf ready; while :; do sleep 10; done'", chunk => {
				if (chunk.includes("ready")) ready.resolve();
			});
			await ready.promise;
			const id = runner.background()!;
			const job = manager.getJob(id)!;
			const pids = [...job.process!.pids()];
			expect(pids.length).toBeGreaterThan(0);
			expect((await runner.executeBash("printf foreground")).output).toBe("foreground");
			runner.abort();
			expect(job.status).toBe("running");
			expect(manager.cancel(id)).toBe(true);
			expect((await running).cancelled).toBe(true);
			await job.promise;
			for (const pid of pids) {
				expect(() => process.kill(pid, 0)).toThrow();
			}
			expect(job.status).toBe("cancelled");
			expect(job.progressText).toContain("ready");
			expect(delivered).toEqual([]);
		},
		5_000,
	);

	it.skipIf(process.platform === "win32" || !$which("zsh"))(
		"keeps PTY output and its real process inspectable after promotion",
		async () => {
			vi.restoreAllMocks();
			const shell = $which("zsh")!;
			cfgShellPath.set(Settings.instance, shell);
			await Bun.write(dir.join(".zshrc"), "");
			vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
				shell,
				args: ["-c"],
				env: { PATH: Bun.env.PATH ?? "", HOME: dir.path(), ZDOTDIR: dir.path(), SHELL: shell },
				prefix: undefined,
			});
			const ready = Promise.withResolvers<void>();
			let writeStdin: ((data: string) => void) | undefined;
			const running = runner.executeBash(
				"printf 'before\\n'; read reply; printf 'after:%s\\n' \"$reply\"; read stop",
				undefined,
				{
					useUserShell: true,
					pty: {
						cols: 80,
						rows: 24,
						onChunk: chunk => {
							if (chunk.includes("before")) ready.resolve();
						},
						onStdin: write => {
							writeStdin = write;
						},
					},
				},
			);
			await ready.promise;
			const id = runner.background()!;
			const job = manager.getJob(id)!;
			const pids = [...job.process!.pids()];
			expect(pids.length).toBeGreaterThan(0);
			const updated = Promise.withResolvers<void>();
			const unsubscribe = manager.onJobsChanged(() => {
				if (job.progressText?.includes("after:answer")) updated.resolve();
			}, [id]);
			try {
				writeStdin!("answer\n");
				await updated.promise;
				expect(job.progressText).toContain("before");
				expect(job.progressText).toContain("after:answer");
				manager.cancel(id);
				expect((await running).cancelled).toBe(true);
				await job.promise;
				for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
				expect(delivered).toEqual([]);
			} finally {
				unsubscribe();
			}
		},
		5_000,
	);
});
