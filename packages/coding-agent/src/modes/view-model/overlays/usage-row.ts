import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { isUserTurnInitiator } from "../../../session/transcript/messages";
import { assistantUsageIsBilled } from "../../../session/transcript/transcript-render-helpers";

/** Selected request facts and completed-turn facts share one usage strip. */
export const USAGE_ITEMS = [
	"turn.time",
	"turn.tokens",
	"turn.cost",
	"request.stamp",
	"request.delta",
	"request.duration",
	"request.input",
	"request.output",
	"request.cache",
	"request.ttft",
	"request.rate",
	"request.cost",
] as const;

export type UsageItem = (typeof USAGE_ITEMS)[number];

export const DEFAULT_USAGE_ITEMS: readonly UsageItem[] = ["turn.time", "turn.tokens", "turn.cost"];

/** Whether `items` holds any of `scope`'s facts. */
export function showsUsage(items: ReadonlySet<UsageItem>, scope: "turn" | "request"): boolean {
	for (const item of items) if (item.startsWith(`${scope}.`)) return true;
	return false;
}

/** The billed token buckets and optional total cost that usage lines count. */
export type UsageCounts = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "orchestration"> & {
	readonly cost?: Pick<Usage["cost"], "total">;
};

/** Billed prompt tokens: input, cache writes and provider orchestration input (cache reads stay apart). */
export function billedInput(usage: UsageCounts): number {
	return usage.input + usage.cacheWrite + (usage.orchestration?.input ?? 0);
}

/** Billed output tokens, orchestration output included. */
export function billedOutput(usage: UsageCounts): number {
	return usage.output + (usage.orchestration?.output ?? 0);
}

/** Cache-read tokens, orchestration cache reads included. */
export function billedCacheRead(usage: UsageCounts): number {
	return usage.cacheRead + (usage.orchestration?.cacheRead ?? 0);
}

/** A usage strip's selected request facts and optional completed-turn totals. */
export interface RequestUsage {
	readonly usage?: UsageCounts;
	readonly completedTurn?: TurnUsageSummary;
	/** Whole-request duration (throughput). */
	readonly durationMs?: number;
	/** Time to first token. */
	readonly ttftMs?: number;
	/** When the request ended (ms). */
	readonly timestamp?: number;
	/** Prompt→this request wall time. */
	readonly turnElapsedMs?: number;
	readonly items: ReadonlySet<UsageItem>;
}

/**
 * Prompt→yield wall time for a turn, from pure local timestamps: the user
 * prompt's timestamp to the response's completion time (`completedAt`, stamped
 * by the session at `message_end`). No provider-reported duration is involved —
 * messages persisted before the stamp existed simply have no span.
 * Undefined when either end is unknown (mid-attach or unstamped message).
 */
export function turnElapsedMs(
	turnStartedAt: number | undefined,
	message: { completedAt?: number },
): number | undefined {
	if (turnStartedAt === undefined || message.completedAt === undefined) return undefined;
	const elapsed = message.completedAt - turnStartedAt;
	return elapsed > 0 ? Math.round(elapsed) : undefined;
}

/** Build the shared strip even when only completed-turn facts are available. */
export function requestUsage(
	message: AssistantMessage,
	turnStartedAt: number | undefined,
	items: ReadonlySet<UsageItem>,
	completedTurn?: TurnUsageSummary,
): RequestUsage | undefined {
	const billed = assistantUsageIsBilled(message.usage);
	if ((!billed || !showsUsage(items, "request")) && (!completedTurn || !showsUsage(items, "turn"))) return undefined;
	return {
		...(billed
			? {
					usage: message.usage,
					durationMs: message.duration,
					ttftMs: message.ttft,
					turnElapsedMs: turnElapsedMs(turnStartedAt, message),
				}
			: {}),
		timestamp: message.timestamp,
		completedTurn,
		items,
	};
}

/** A completed turn's totals, independent of its final request's billing and answer content. */
export interface TurnUsageSummary {
	/** Prompt→yield wall time; undefined when either end is unknown. */
	readonly elapsedMs: number | undefined;
	/**
	 * Prompt tokens: input, cache writes and orchestration input. Cache reads
	 * re-read the context each request, so they stay out (as in the status
	 * line's total).
	 */
	readonly input: number;
	/** Output tokens, orchestration output included. */
	readonly output: number;
	/** Billed cost in dollars. */
	readonly cost: number;
}

/**
 * A turn's clock and totals. {@link observe} starts a turn at its prompt; {@link add} sums its
 * requests and returns the turn's summary on the message that ends the run (any stop but
 * `toolUse`), then starts the sums over.
 */
export class TurnUsageTally {
	#startedAt: number | undefined;
	#input = 0;
	#output = 0;
	#cost = 0;

	/** When the current turn's prompt was sent; undefined when no prompt anchors it. */
	get startedAt(): number | undefined {
		return this.#startedAt;
	}

	/** Forget the turn: its clock and partial sums (a new session view). */
	reset(): void {
		this.#startedAt = undefined;
		this.#clearSums();
	}

	/**
	 * Start a turn at `message` when it is one's prompt: a user message the user wrote (not an
	 * agent's assignment or advisor redirect), a custom message that initiated the run for the user,
	 * or a synthetic developer message (a fresh run: auto-continue, an approved plan), timed only
	 * when the user set it off. Same-turn reminders (developer messages without `synthetic`) start
	 * nothing. Returns whether a turn started.
	 */
	observe(message: AgentMessage): boolean {
		if (message.role === "user") {
			if (message.attribution === "agent") return false;
			this.#startedAt = message.timestamp;
		} else if (message.role === "developer") {
			if (!message.synthetic) return false;
			this.#startedAt = message.userInitiated ? message.timestamp : undefined;
		} else if (message.role === "custom") {
			if (!isUserTurnInitiator(message)) return false;
			this.#startedAt = message.timestamp;
		} else {
			return false;
		}
		this.#clearSums();
		return true;
	}

	/** Drop a clock older than `endedAt` (the last run's end): a run that started with no prompt of its own. */
	dropStaleStart(endedAt: number | undefined): void {
		if (this.#startedAt !== undefined && endedAt !== undefined && this.#startedAt < endedAt) {
			this.#startedAt = undefined;
		}
	}

	add(message: AssistantMessage): TurnUsageSummary | undefined {
		const { usage } = message;
		this.#input += billedInput(usage);
		this.#output += billedOutput(usage);
		this.#cost += usage.cost.total;
		if (message.stopReason === "toolUse") return undefined;
		const summary = {
			elapsedMs: turnElapsedMs(this.#startedAt, message),
			input: this.#input,
			output: this.#output,
			cost: this.#cost,
		};
		this.#clearSums();
		return summary;
	}

	#clearSums(): void {
		this.#input = 0;
		this.#output = 0;
		this.#cost = 0;
	}
}
