import * as path from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { PipeStreams } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type AsyncJobDetails,
	type AsyncJobManagerApi,
	type AsyncJobProcess,
	type AsyncJobRunContext,
	formatAsyncJobLabel,
} from "../async/job-manager";
import type { Settings } from "../config/settings";
import {
	type BashPtyOptions,
	type BashResult,
	drainAbortedShells,
	executeBash as executeBashCommand,
	releaseShellSessions,
	sessionShellEnv,
} from "../exec/bash-executor";
import type { ExtensionRunner } from "../extensibility/extensions";
import { outputMeta } from "../tools/output-meta";
import { clampTimeout } from "../tools/tool-timeouts";
import type { BashExecutionMessage } from "./messages";
import type { SessionManager } from "./session-manager";

import { cfgToolsMaxTimeout } from "../tools/settings";

/** Destination that owns a bash result after a session or branch transition. */
export type BashAppendDestination =
	| { kind: "current"; manager: SessionManager }
	| { kind: "detached"; manager: SessionManager }
	| { kind: "branch"; manager: SessionManager; parentId: string | null };

/** Reference-counted session target captured when a bash execution starts. */
export interface BashSessionTarget {
	sessionId: string;
	refs: number;
	destination?: BashAppendDestination;
	pending?: Promise<BashAppendDestination>;
}

interface PendingBashMessage {
	target: BashSessionTarget;
	message: BashExecutionMessage;
}

export interface BashExecuteOptions {
	excludeFromContext?: boolean;
	useUserShell?: boolean;
	pty?: BashPtyOptions;
	/** Receives the `bashExecution` message the run is recorded as, once it is persisted or queued for a mid-turn flush. */
	onRecorded?: (message: BashExecutionMessage) => void;
}

/** Ownership snapshot spanning a session or branch transition. */
export interface BashSessionTransition {
	oldTarget: BashSessionTarget;
	newTarget: BashSessionTarget;
	oldSessionId: string;
	oldSessionFile: string | undefined;
	oldLeafId: string | null;
	detachedManager: SessionManager | undefined;
	resolveOld: ((destination: BashAppendDestination) => void) | undefined;
	resolveNew: (destination: BashAppendDestination) => void;
}

/** Capabilities the bash runner borrows from its owning session. */
export interface BashRunnerHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	extensionRunner(): ExtensionRunner | undefined;
	isStreaming(): boolean;
	asyncJobManager(): AsyncJobManagerApi | undefined;
	ownerId(): string | undefined;
}

interface ManualBashExecution {
	abortController: AbortController;
	target: BashSessionTarget;
	command: string;
	process?: AsyncJobProcess;
	completion: Promise<ManualBashOutcome>;
	finish: (outcome: ManualBashOutcome) => void;
	running: boolean;
	preview: string;
	outputModified?: number;
	reportProgress?: AsyncJobRunContext["reportProgress"];
	jobId?: string;
	disableTimeout?: () => boolean;
}

type ManualBashOutcome = { result: BashResult } | { error: unknown };

/** Owns bash execution and preserves result ownership across transcript transitions. */
export class BashRunner {
	readonly #host: BashRunnerHost;
	#executions = new Set<ManualBashExecution>();
	#disposed = false;
	/** Session ids of cancelled commands; a command keeps the id it started under across transitions. */
	#cancelledSessionIds = new Set<string>();
	#pendingMessages: PendingBashMessage[] = [];
	#sessionTarget: BashSessionTarget;
	/** Spill files running commands are still writing. */
	#openSpills = new Set<string>();
	/** Artifact writes admitted before a pause; a fork copy waits them out. */
	#artifactWrites = new Set<Promise<unknown>>();
	#spillPauses = new Set<Promise<void>>();

	constructor(host: BashRunnerHost) {
		this.#host = host;
		this.#sessionTarget = {
			sessionId: host.sessionManager.getSessionId(),
			refs: 0,
			destination: { kind: "current", manager: host.sessionManager },
		};
	}

	/** Executes a bash command while retaining the session and branch that owned its start. */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: BashExecuteOptions,
	): Promise<BashResult> {
		if (this.#disposed) throw new Error("Cannot execute bash after session disposal");
		const target = this.#captureSessionTarget();
		let targetTransferred = false;
		const excludeFromContext = options?.excludeFromContext === true;
		const cwd = this.#host.sessionManager.getCwd();
		const sessionFile = this.#host.sessionManager.getSessionFile();
		const abortController = new AbortController();
		const completion = Promise.withResolvers<ManualBashOutcome>();
		let pids: () => readonly number[] = () => [];
		const execution: ManualBashExecution = {
			abortController,
			target,
			command,
			completion: completion.promise,
			finish: completion.resolve,
			running: true,
			preview: "",
		};
		// Hooks are foreground work too, but only onStart makes a process promotable.
		this.#executions.add(execution);
		try {
			let result: BashResult | undefined;
			const spills: string[] = [];
			try {
				try {
					const extensionRunner = this.#host.extensionRunner();
					if (extensionRunner?.hasHandlers("user_bash")) {
						const hookResult = await extensionRunner.emitUserBash({
							type: "user_bash",
							command,
							excludeFromContext,
							cwd,
						});
						result = hookResult?.result;
					}
					if (!result) {
						if (this.#disposed) throw new Error("Cannot execute bash after session disposal");

						// The hook's adapter forwards only entries that differ from the baseline
						// it is handed, and the child shell starts from the (cached, filtered)
						// spawn env — NOT from live process.env. Diffing against process.env
						// cancels out any variable an extension both mirrors into process.env
						// and injects via its hook (e.g. the secretsd session token file), so
						// hand the hook the env the child will actually receive. Pass a copy:
						// this.#host.settings.getShellConfig().env is a cached, shared object,
						// and a legacy hook that mutates its context.env in place (a supported
						// pattern) would otherwise poison that cache for every later command.
						const shellEnv =
							options?.useUserShell === true && !abortController.signal.aborted
								? extensionRunner?.getRegisteredTool("bash")?.definition.shellEnv?.({
										command,
										cwd,
										env: { ...this.#host.settings.getShellConfig().env },
									})
								: undefined;
						const streams = this.#host.asyncJobManager() ? new PipeStreams() : undefined;
						result = await executeBashCommand(command, {
							onChunk,
							onPreview: text => {
								execution.preview = text;
								execution.outputModified = Date.now();
								void execution.reportProgress?.(text);
							},
							onStart: probe => {
								pids = probe;
								execution.process = {
									command,
									cwd,
									pids: () => pids(),
									streams,
									outputModified: () => execution.outputModified,
								};
							},
							streams,
							signal: abortController.signal,
							sessionKey: target.sessionId,
							// A command still pending when its session was left must not keep a
							// shell under that session after the transition released its shells.
							isSessionCurrent: () => this.#host.sessionManager.getSessionId() === target.sessionId,
							cwd,
							timeout: clampTimeout("bash", undefined, cfgToolsMaxTimeout.get(this.#host.settings)) * 1000,
							onTimeoutControl: disable => {
								execution.disableTimeout = disable;
							},
							allocateArtifact: () => this.#claimSpill(target, spills),
							onMinimizedSave: originalText => this.#saveOriginalArtifact(target, originalText),
							env: {
								...shellEnv,
								...sessionShellEnv({ id: target.sessionId, file: sessionFile }),
							},
							useUserShell: options?.useUserShell,
							pty: options?.pty,
						});
					}
				} finally {
					// Completion wins before persistence awaits; a finished process cannot be promoted.
					execution.running = false;
					execution.disableTimeout = undefined;
					pids = () => [];
					for (const spill of spills) this.#openSpills.delete(spill);
				}
				if (result.cancelled) this.#cancelledSessionIds.add(target.sessionId);
				targetTransferred = true;
				await this.#recordResultForTarget(target, command, result, options);
			} finally {
				if (!targetTransferred) await this.#releaseSessionTarget(target);
			}
			execution.finish({ result });
			return result;
		} catch (error) {
			execution.finish({ error });
			throw error;
		} finally {
			this.#executions.delete(execution);
		}
	}

	/** Records a bash result supplied outside executeBash in the current ownership scope. */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const target = this.#captureSessionTarget();
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
			return;
		}
		if (target.destination) {
			try {
				this.#appendMessage(target.destination, message);
			} finally {
				void this.#releaseSessionTarget(target);
			}
			return;
		}
		void this.#appendOwnedMessage(target, message).catch(error => {
			logger.error("Failed to record bash result in its owning session", { error: String(error) });
		});
	}

	/**
	 * Promote the current manual command without restarting it. Registration is
	 * synchronous, so a capacity error leaves its process and foreground ownership intact.
	 */
	background(): string | undefined {
		let execution: ManualBashExecution | undefined;
		for (const run of this.#executions) {
			if (
				run.running &&
				run.process &&
				!run.jobId &&
				!run.abortController.signal.aborted &&
				run.target === this.#sessionTarget
			) {
				execution = run;
			}
		}
		if (!execution?.process || this.#disposed) return undefined;
		const manager = this.#host.asyncJobManager();
		if (!manager) throw new Error("Background job manager unavailable for this session.");
		const jobId = manager.register(
			"bash",
			formatAsyncJobLabel(execution.command),
			async ({ jobId, signal, reportProgress }) => {
				const abort = () => execution.abortController.abort(signal.reason);
				signal.addEventListener("abort", abort, { once: true });
				execution.reportProgress = reportProgress;
				void reportProgress(execution.preview);
				try {
					const outcome = await execution.completion;
					if ("error" in outcome) throw outcome.error;
					const { result } = outcome;
					const details: AsyncJobDetails = {
						images: result.images,
						meta: outputMeta()
							.truncationFromSummary(result, { direction: "tail" })
							.minimized(result.minimized)
							.get(),
						exitCode: result.exitCode,
						cancelled: result.cancelled,
						timedOut: result.timedOut,
					};
					await reportProgress(result.output, details);
					if (result.cancelled) await drainAbortedShells(execution.target.sessionId);
					if (result.cancelled && !result.timedOut) {
						manager.cancel(jobId);
						return result.output;
					}
					if (result.timedOut || result.exitCode !== 0) {
						const reason = result.timedOut
							? "Command timed out"
							: `Command exited with code ${result.exitCode ?? "unknown"}`;
						throw new Error(result.output ? `${result.output}\n\n${reason}` : reason);
					}
					return result.output;
				} finally {
					execution.reportProgress = undefined;
					signal.removeEventListener("abort", abort);
				}
			},
			{ foreground: true, ownerId: this.#host.ownerId(), process: execution.process },
		);
		if (execution.abortController.signal.aborted || execution.disableTimeout?.() === false) {
			manager.releaseForegroundJob(jobId);
			return undefined;
		}
		execution.jobId = jobId;
		execution.disableTimeout = undefined;
		manager.backgroundJob(jobId);
		// bashExecution already records this output on its captured owner. Never
		// inject a duplicate async-result or start a model turn for manual work.
		manager.acknowledgeDeliveries([jobId]);
		return jobId;
	}

	/** Cancels foreground commands only; managed jobs own promoted commands. */
	abort(): void {
		for (const execution of this.#executions) {
			if (!execution.jobId) execution.abortController.abort();
		}
	}

	/** Cancel only promoted commands owned by this runner, including unregistered SDK owners. */
	cancelBackground(reason?: unknown): void {
		const manager = this.#host.asyncJobManager();
		for (const execution of this.#executions) {
			if (!execution.jobId) continue;
			manager?.cancel(execution.jobId);
			execution.abortController.abort(reason);
		}
	}

	/** Stop all manual processes before the session writer and shell resources close. */
	beginDispose(): void {
		this.#disposed = true;
		for (const execution of this.#executions) execution.abortController.abort();
	}

	async drain(): Promise<void> {
		await Promise.all([...this.#executions].map(execution => execution.completion));
	}

	/** Waits for every cancelled command's native TERM→KILL cleanup, whichever session it started under. */
	async drainCancelled(): Promise<void> {
		await Promise.all([...this.#cancelledSessionIds].map(drainAbortedShells));
	}

	/** Whether a foreground bash command is currently running. */
	get isRunning(): boolean {
		for (const execution of this.#executions) {
			if (execution.running && !execution.jobId) return true;
		}
		return false;
	}

	/** Whether bash results are waiting for a safe persistence boundary. */
	get hasPendingMessages(): boolean {
		return this.#pendingMessages.length > 0;
	}

	/** Flushes deferred bash results without changing their captured ownership. */
	async flushPending(): Promise<void> {
		if (this.#pendingMessages.length === 0) return;
		const pending = this.#pendingMessages;
		this.#pendingMessages = [];
		for (const { target, message } of pending) await this.#appendOwnedMessage(target, message);
	}

	/** Runs a leaf rewrite while retaining in-flight bash on its originating branch. */
	withBranchTransition<T>(mutate: () => T): T {
		const transition = this.beginSessionTransition();
		let transitioned = false;
		try {
			const result = mutate();
			this.markSessionTransition(transition);
			transitioned = true;
			return result;
		} finally {
			this.finishSessionTransition(transition, transitioned);
		}
	}

	/** Snapshots the owner of in-flight bash before a session or branch transition. */
	beginSessionTransition(options?: { persistDetached?: boolean }): BashSessionTransition {
		const oldTarget = this.#sessionTarget;
		let detachedManager: SessionManager | undefined;
		let resolveOld: ((destination: BashAppendDestination) => void) | undefined;
		if (oldTarget.refs > 0) {
			detachedManager = this.#host.sessionManager.cloneCurrentSession({ persist: options?.persistDetached });
			const pendingOld = Promise.withResolvers<BashAppendDestination>();
			oldTarget.destination = undefined;
			oldTarget.pending = pendingOld.promise;
			resolveOld = pendingOld.resolve;
		}
		const pendingNew = Promise.withResolvers<BashAppendDestination>();
		return {
			oldTarget,
			newTarget: {
				sessionId: this.#host.sessionManager.getSessionId(),
				refs: 0,
				pending: pendingNew.promise,
			},
			oldSessionId: this.#host.sessionManager.getSessionId(),
			oldSessionFile: this.#host.sessionManager.getSessionFile(),
			oldLeafId: this.#host.sessionManager.getLeafId(),
			detachedManager,
			resolveOld,
			resolveNew: pendingNew.resolve,
		};
	}

	/** Adopts a transition's new target as the live bash owner. */
	markSessionTransition(transition: BashSessionTransition): void {
		transition.newTarget.sessionId = this.#host.sessionManager.getSessionId();
		this.#sessionTarget = transition.newTarget;
	}

	/** Resolves destinations opened by beginSessionTransition. */
	finishSessionTransition(transition: BashSessionTransition, success: boolean): void {
		const manager = this.#host.sessionManager;
		const currentDestination: BashAppendDestination = { kind: "current", manager };
		let oldDestination: BashAppendDestination = currentDestination;
		if (success && transition.resolveOld) {
			const currentFile = manager.getSessionFile();
			const sameFile =
				transition.oldSessionFile === currentFile ||
				(transition.oldSessionFile !== undefined &&
					currentFile !== undefined &&
					path.resolve(transition.oldSessionFile) === path.resolve(currentFile));
			const sameSession = transition.oldSessionId === manager.getSessionId() && sameFile;
			if (sameSession) {
				oldDestination =
					transition.oldLeafId === manager.getLeafId()
						? currentDestination
						: { kind: "branch", manager, parentId: transition.oldLeafId };
			} else if (transition.detachedManager) {
				oldDestination = { kind: "detached", manager: transition.detachedManager };
			}
		}
		if (transition.resolveOld) {
			transition.oldTarget.pending = undefined;
			transition.oldTarget.destination = oldDestination;
			transition.resolveOld(oldDestination);
		}
		transition.newTarget.pending = undefined;
		transition.newTarget.destination = currentDestination;
		if (!success) transition.newTarget.sessionId = manager.getSessionId();
		transition.resolveNew(currentDestination);
		// The left session's persistent shells are unreachable under the new id; drop
		// them as dispose does, rather than holding each one until process exit.
		if (success && transition.oldSessionId !== manager.getSessionId()) {
			releaseShellSessions(transition.oldSessionId);
		}
		if (transition.detachedManager && (oldDestination.kind !== "detached" || transition.oldTarget.refs === 0)) {
			void transition.detachedManager.close().catch(error => {
				logger.warn("Failed to close detached bash session writer", { error: String(error) });
			});
		}
	}

	/** Holds new artifact writes until the returned resume runs, so an artifact copy never races one. */
	pauseSpillClaims(): () => void {
		const pause = Promise.withResolvers<void>();
		this.#spillPauses.add(pause.promise);
		return () => {
			this.#spillPauses.delete(pause.promise);
			pause.resolve();
		};
	}

	/** Spills running commands are still writing, once every artifact write admitted before the pause has settled. */
	async settledOpenSpills(): Promise<ReadonlySet<string>> {
		await Promise.allSettled(this.#artifactWrites);
		return this.#openSpills;
	}

	/** The session that records the command's result, even after a fork or switch. */
	async #targetManager(target: BashSessionTarget): Promise<SessionManager | undefined> {
		return (target.destination ?? (await target.pending))?.manager;
	}

	/** Starts `write` once no pause holds artifact writes, and lets a later pause wait for it. */
	async #admitArtifactWrite<T>(write: () => Promise<T>): Promise<T> {
		while (this.#spillPauses.size) await Promise.all(this.#spillPauses);
		const pending = write();
		const settle = () => this.#artifactWrites.delete(pending);
		this.#artifactWrites.add(pending);
		pending.then(settle, settle);
		return await pending;
	}

	/** Claims an overflow log in the session that records the result; a failed claim reaches the sink. */
	#claimSpill(target: BashSessionTarget, spills: string[]): Promise<{ id?: string; path?: string }> {
		return this.#admitArtifactWrite(async () => {
			const manager = await this.#targetManager(target);
			if (!manager) return {};
			const spill = await manager.allocateArtifactPath();
			if (spill.path) {
				this.#openSpills.add(spill.path);
				spills.push(spill.path);
			}
			return spill;
		});
	}

	async #saveOriginalArtifact(target: BashSessionTarget, originalText: string): Promise<string | undefined> {
		try {
			return await this.#admitArtifactWrite(async () =>
				(await this.#targetManager(target))?.saveArtifact(originalText),
			);
		} catch {
			return undefined;
		}
	}

	#createMessage(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).minimized(result.minimized).get();
		return {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			images: result.images,
			meta,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
	}

	#captureSessionTarget(): BashSessionTarget {
		this.#sessionTarget.refs++;
		return this.#sessionTarget;
	}

	async #releaseSessionTarget(target: BashSessionTarget): Promise<void> {
		if (target.refs <= 0) throw new Error("Bash session target released more than once");
		target.refs--;
		if (target.refs === 0 && target.destination?.kind === "detached") await target.destination.manager.close();
	}

	#appendMessage(destination: BashAppendDestination, message: BashExecutionMessage): void {
		switch (destination.kind) {
			case "current":
				this.#host.agent.appendMessage(message);
				destination.manager.appendMessage(message);
				break;
			case "detached":
				destination.manager.appendMessage(message);
				break;
			case "branch":
				destination.parentId = destination.manager.appendMessageToBranch(message, destination.parentId);
				break;
		}
	}

	async #appendOwnedMessage(target: BashSessionTarget, message: BashExecutionMessage): Promise<void> {
		try {
			const destination = target.destination ?? (await target.pending);
			if (!destination) throw new Error("Bash session target has no append destination");
			this.#appendMessage(destination, message);
		} finally {
			await this.#releaseSessionTarget(target);
		}
	}

	async #recordResultForTarget(
		target: BashSessionTarget,
		command: string,
		result: BashResult,
		options?: BashExecuteOptions,
	): Promise<void> {
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
		} else {
			await this.#appendOwnedMessage(target, message);
		}
		try {
			options?.onRecorded?.(message);
		} catch (error) {
			logger.error("bash onRecorded callback failed", { error: String(error) });
		}
	}
}
