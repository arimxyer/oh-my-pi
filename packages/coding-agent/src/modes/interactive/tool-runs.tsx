/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Grouped activity: thinking, tools and completion notices share one summary at the first block.
 * Visible reply text, prompts and other blocks end a run; a reply's leading thinking joins it.
 * Opening a run keeps its summary as a clickable header above its thinking and cards.
 */
import {
	type Accessor,
	computed,
	effect,
	type JSXNode,
	type Signal,
	read,
	signal,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { TranscriptBlock } from "../../ui/shell";
import type { ActivityEdge } from "../../ui/transcript/activity-tree";
import { activityLabelSummary, messageActivityLabel } from "../../ui/transcript/activity-label";
import { StepSummary, UsageRow, type UsageRowProps } from "../../ui/overlays/panels/usage-row";
import type { TranscriptEntry } from "../types";
import { billedCacheRead, billedInput, billedOutput } from "../view-model/overlays/usage-row";

/** A block's contribution to its activity summary. */
export interface ToolRunMember {
	/** Semantic call labels; their count remains the number of calls. */
	readonly names: Accessor<readonly string[]>;
	readonly running: Accessor<boolean>;
	readonly failed: Accessor<number>;
	/** Failed background work is separate from a failed tool call. */
	readonly failedJobs?: Accessor<number>;
	readonly latest: Accessor<string | undefined>;
	readonly thinking?: Accessor<number>;
	readonly completions?: number;
	readonly messages?: number;
	/** The direction's activity label; omitted legacy members are incoming messages. */
	readonly messageLabel?: string;
	/** A bounded automatic body preview; membership and manual card expansion are independent. */
	readonly preview?: Accessor<boolean>;
	readonly endsRun?: Accessor<boolean>;
	/** Request statistics join existing work without starting a group of their own. */
	readonly usage?: UsageRowProps;
	readonly visible?: Accessor<boolean>;
}

export interface ToolRunsHost {
	readonly blocks: Accessor<readonly TranscriptBlock[]>;
	entryOf(block: TranscriptBlock): TranscriptEntry | undefined;
	readonly grouped: Accessor<boolean>;
	readonly expandAll: Accessor<boolean>;
	readonly followActive: Accessor<boolean>;
	redraw(blocks: readonly TranscriptBlock[]): void;
}

function summaryNode(node: UiNode): UiNode | undefined {
	const props = node.props();
	if ("role" in props && props.role === "omp.tool.run") return node;
	for (const child of node.children()) {
		const found = summaryNode(child);
		if (found) return found;
	}
	return undefined;
}

interface ToolRun {
	readonly blocks: readonly TranscriptBlock[];
	readonly follow: boolean;
}

export class ToolRuns {
	readonly #host: ToolRunsHost;
	readonly #members = signal<ReadonlyMap<TranscriptBlock, ToolRunMember>>(new Map());
	/** Per-run choices expire when the global expansion state changes. */
	readonly #choices = new WeakMap<
		TranscriptBlock,
		Signal<{ readonly open: boolean; readonly epoch: number } | undefined>
	>();
	readonly #epoch: Accessor<number>;
	readonly #resets = signal(0);
	readonly #all = signal<{ readonly open: boolean; readonly epoch: number } | undefined>(undefined);
	/** Weak lookup: an unread computed value must not retain blocks removed from the transcript. */
	readonly #runs: Accessor<WeakMap<TranscriptBlock, ToolRun>>;
	/** Only live event delivery marks a block; replay construction never does. */
	readonly #live = new WeakMap<TranscriptBlock, number>();
	readonly #liveRevision = signal(0);
	readonly #active = signal<number | undefined>(undefined);
	#generation = 0;

	constructor(host: ToolRunsHost) {
		this.#host = host;
		let epoch = 0;
		let last: boolean | undefined;
		this.#epoch = computed(() => {
			const expandAll = host.expandAll();
			if (last !== undefined && expandAll !== last) epoch++;
			last = expandAll;
			return epoch + this.#resets();
		});
		this.#runs = computed(() => {
			const members = this.#members();
			this.#liveRevision();
			const active = this.#active();
			const runs = new WeakMap<TranscriptBlock, ToolRun>();
			let run: TranscriptBlock[] = [];
			let live = false;
			const close = (tail = false): void => {
				if (run.length > 0) {
					const info: ToolRun = { blocks: run, follow: tail && live };
					for (const block of run) runs.set(block, info);
				}
				live = false;
				run = [];
			};
			for (const block of host.blocks()) {
				const member = members.get(block);
				if (member) {
					if (member.usage ? run.length > 0 : !member.thinking || member.thinking() > 0) {
						run.push(block);
						if (active !== undefined && this.#live.get(block) === active) live = true;
					}
					if (member.endsRun?.()) close();
					continue;
				}
				const entry = host.entryOf(block);
				if (
					entry?.kind === "assistant" &&
					!entry.view.message()?.content.some(part => part.type === "text" && part.text.trim() !== "")
				)
					continue;
				close();
			}
			close(true);
			return runs;
		});
	}

	/** A live event's block, or no block when the run ends or the viewed session changes. */
	noteActivity(block?: TranscriptBlock): void {
		if (!block) {
			this.#active.set(undefined);
			return;
		}
		if (!untrack(this.#members).has(block)) return;
		const active = this.#active.peek() ?? ++this.#generation;
		if (this.#live.get(block) === active) return;
		this.#live.set(block, active);
		this.#active.set(active);
		this.#liveRevision.set(this.#liveRevision.peek() + 1);
	}

	add(block: TranscriptBlock, member: ToolRunMember): void {
		const next = new Map(untrack(this.#members));
		next.set(block, member);
		this.#members.set(next);
	}

	remove(block: TranscriptBlock | undefined): void {
		if (!block || !untrack(this.#members).has(block)) return;
		const next = new Map(untrack(this.#members));
		next.delete(block);
		this.#members.set(next);
	}

	/** Retired rows need a replay when a growing run moves its footer or changes a branch. */
	watch(block: Accessor<TranscriptBlock | undefined>): void {
		let previous: string | undefined;
		effect(() => {
			const current = block();
			const grouped = this.#host.grouped();
			const run = current && grouped ? this.#runs().get(current)?.blocks : undefined;
			const member = current && grouped ? this.#members().get(current) : undefined;
			const key =
				run && current && member
					? [
							run[0] === current ? run.length : 0,
							run.at(-1) === current,
							this.#open(run[0]!),
							this.edge(current),
							member.thinking?.(),
							member.names().join("\0"),
							member.endsRun?.(),
							member.visible?.(),
							member.preview?.(),
							member.running(),
							member.failed(),
							member.failedJobs?.(),
							read(member.usage?.summary),
						].join(":")
					: "";
			if (previous !== undefined && previous !== key && current) {
				untrack(() => this.#host.redraw(run ?? [current]));
			}
			previous = key;
		});
	}

	#choiceOf(first: TranscriptBlock): Signal<{ readonly open: boolean; readonly epoch: number } | undefined> {
		let choice = this.#choices.get(first);
		if (!choice) {
			choice = signal<{ readonly open: boolean; readonly epoch: number } | undefined>(undefined);
			this.#choices.set(first, choice);
		}
		return choice;
	}

	#open(first: TranscriptBlock, follow = true): boolean {
		const epoch = this.#epoch();
		const choice = this.#choiceOf(first)();
		if (choice !== undefined && choice.epoch === epoch) return choice.open;
		const all = this.#all();
		if (all !== undefined && all.epoch === epoch) return all.open;
		// A global toggle, including Ctrl+O back to folded, outranks automatic following.
		return (
			this.#host.expandAll() ||
			(follow && epoch === 0 && this.#host.followActive() && this.#runs().get(first)?.follow === true)
		);
	}

	#setOpen(run: readonly TranscriptBlock[], open: boolean): void {
		this.#choiceOf(run[0]!).set({ open, epoch: untrack(this.#epoch) });
		this.#host.redraw(run);
	}

	folded(block: TranscriptBlock | undefined): boolean {
		if (!block || !this.#host.grouped()) return false;
		const run = this.#runs().get(block)?.blocks;
		if (!run) return false;
		return !this.#open(run[0]!);
	}

	/** Explicit group expansion restores previews; automatic following keeps them bounded. */
	bodyPreview(block: TranscriptBlock | undefined): boolean {
		if (!block) return true;
		const preview = this.#members().get(block)?.preview;
		if (preview?.() !== false) return true;
		if (!this.#host.grouped()) return false;
		const first = this.#runs().get(block)?.blocks[0];
		return first !== undefined && this.#open(first, false);
	}

	/** Sibling position within the activity run; layout never invents tool dependencies. */
	edge(block: TranscriptBlock | undefined): ActivityEdge | undefined {
		if (!block || !this.#host.grouped()) return undefined;
		const run = this.#runs().get(block)?.blocks;
		if (!run || !this.#open(run[0]!)) return undefined;
		const members = this.#members();
		// Read visibility in the mounted branch's scope, never in a long-lived computed that can retain calls.
		for (let i = run.length - 1; i >= 0; i--) {
			const last = run[i]!;
			const member = members.get(last);
			if (member && !member.usage && member.visible?.() !== false) return last === block ? "last" : "branch";
		}
		return undefined;
	}

	/** Explicit expansion restores each request; automatic following keeps one bounded aggregate. */
	usageRow(block: TranscriptBlock | undefined, props: UsageRowProps): JSXNode {
		if (!block || !this.#host.grouped()) return <UsageRow {...props} />;
		const run = this.#runs().get(block)?.blocks;
		if (!run) return <UsageRow {...props} />;
		if (!this.#open(run[0]!, false)) return this.footer(block);
		return (
			<col gap="none">
				<UsageRow {...props} completedTurn={undefined} requests={props.usage ? 1 : undefined} />
				{this.footer(block)}
			</col>
		);
	}

	footer(block: TranscriptBlock | undefined): JSXNode {
		if (!block || !this.#host.grouped()) return undefined;
		const run = this.#runs().get(block)?.blocks;
		if (!run || run.at(-1) !== block) return undefined;
		const members = this.#members();
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		let requests = 0;
		let durationMs = 0;
		let timed = true;
		let cost = 0;
		let priced = true;
		let timestamp: number | undefined;
		let turnElapsedMs: number | undefined;
		let completedTurn: UsageRowProps["completedTurn"];
		let onlyRequest: UsageRowProps | undefined;
		let last: UsageRowProps | undefined;
		let captions: JSXNode[] | undefined;
		for (const entry of run) {
			const props = members.get(entry)?.usage;
			if (!props) continue;
			last = props;
			if (props.completedTurn) completedTurn = props.completedTurn;
			if (props.summary !== undefined && !this.#open(run[0]!, false)) {
				const summary = props.summary;
				(captions ??= []).push(() => StepSummary({ summary }));
			}
			if (!props.usage) continue;
			onlyRequest = props;
			requests++;
			// Fold provider orchestration into the billed buckets before rendering the combined row.
			usage.input += billedInput(props.usage);
			usage.output += billedOutput(props.usage);
			usage.cacheRead += billedCacheRead(props.usage);
			if (props.durationMs === undefined) timed = false;
			else durationMs += props.durationMs;
			if (props.usage.cost === undefined) priced = false;
			else cost += props.usage.cost.total;
			if (props.timestamp !== undefined) timestamp = Math.max(timestamp ?? props.timestamp, props.timestamp);
			// This is prompt-to-yield time, already cumulative: never add repeated turn measurements.
			if (props.turnElapsedMs !== undefined) turnElapsedMs = Math.max(turnElapsedMs ?? 0, props.turnElapsedMs);
		}
		if (!last) return undefined;
		const metrics = (
			<UsageRow
				usage={requests > 0 ? { ...usage, ...(priced ? { cost: { total: cost } } : {}) } : undefined}
				completedTurn={completedTurn}
				requests={requests}
				durationMs={requests > 0 && timed ? durationMs : undefined}
				ttftMs={requests === 1 ? onlyRequest?.ttftMs : undefined}
				timestamp={timestamp}
				turnElapsedMs={turnElapsedMs}
				hour12={last.hour12}
				items={last.items}
			/>
		);
		if (!captions) return metrics;
		return (
			<col gap="none">
				{captions}
				{metrics}
			</col>
		);
	}

	/** The newest activity run, including runs containing only thinking. */
	toggleNewest(): { readonly state: "opened" | "folded"; readonly blocks: readonly TranscriptBlock[] } | undefined {
		if (!untrack(this.#host.grouped)) return undefined;
		const runs = untrack(this.#runs);
		const block = untrack(this.#host.blocks).findLast(block => runs.has(block));
		if (!block) return undefined;
		const blocks = runs.get(block)!.blocks;
		const state = this.toggleRun(block)!;
		return { state, blocks };
	}

	toggleRun(block: TranscriptBlock): "opened" | "folded" | undefined {
		if (!untrack(this.#host.grouped)) return undefined;
		const run = untrack(this.#runs).get(block)?.blocks;
		if (!run) return undefined;
		const open = !untrack(() => this.#open(run[0]!));
		this.#setOpen(run, open);
		return open ? "opened" : "folded";
	}

	/** Fold every run if any is open; otherwise open every run, keeping each card's own fold. */
	toggleAll(): "opened" | "folded" | undefined {
		if (!untrack(this.#host.grouped)) return undefined;
		const runs = untrack(this.#runs);
		const members = [...untrack(this.#members).keys()];
		const anyOpen = members.some(block => {
			const first = runs.get(block)?.blocks[0];
			return first !== undefined && untrack(() => this.#open(first));
		});
		this.#resets.set(untrack(this.#resets) + 1);
		this.#all.set({ open: !anyOpen, epoch: untrack(this.#epoch) });
		this.#host.redraw(members);
		return anyOpen ? "folded" : "opened";
	}

	stickyHead(block: TranscriptBlock, row: number): UiNode | undefined {
		if (!this.#host.grouped()) return undefined;
		const run = this.#runs().get(block)?.blocks;
		const first = run?.[0];
		if (!first || (block === first && row <= 0) || !this.#open(first)) return undefined;
		return summaryNode(first.node);
	}

	summary(block: TranscriptBlock | undefined): JSXNode {
		if (!block || !this.#host.grouped()) return undefined;
		const run = this.#runs().get(block)?.blocks;
		if (!run || run[0] !== block) return undefined;
		const members = this.#members();
		const counts = new Map<string, number>();
		let running = false;
		let thoughts = 0;
		let completions = 0;
		let messages = 0;
		const messageCounts = new Map<string, number>();
		let failed = 0;
		let failedJobs = 0;
		let latest: string | undefined;
		let latestRunning: string | undefined;
		for (const member of run) {
			const info = members.get(member);
			if (!info) continue;
			thoughts += info.thinking?.() ?? 0;
			completions += info.completions ?? 0;
			messages += info.messages ?? 0;
			if (info.messages) {
				const label = info.messageLabel ?? messageActivityLabel("incoming");
				messageCounts.set(label, (messageCounts.get(label) ?? 0) + info.messages);
			}
			for (const name of info.names()) counts.set(name, (counts.get(name) ?? 0) + 1);
			const live = info.running();
			if (live) running = true;
			failed += info.failed();
			failedJobs += info.failedJobs?.() ?? 0;
			const title = info.latest();
			latest = title ?? latest;
			if (live) latestRunning = title ?? latestRunning;
		}
		let calls = 0;
		for (const count of counts.values()) calls += count;
		if (calls === 0 && thoughts === 0 && completions === 0 && messages === 0) return undefined;
		const shown = this.#open(block);
		const countsLabel = [
			thoughts > 0 ? `${thoughts} thinking block${thoughts === 1 ? "" : "s"}` : undefined,
			calls > 0 ? `${calls} tool call${calls === 1 ? "" : "s"}` : undefined,
			completions > 0 ? `${completions} completion${completions === 1 ? "" : "s"}` : undefined,
			...Array.from(messageCounts, ([label, count]) => `${label}${count === 1 ? "" : ` ×${count}`}`),
		]
			.filter(Boolean)
			.join(" · ");
		const label = `${shown ? "▾" : "▸"} ${countsLabel}`;
		const names = activityLabelSummary(counts);
		const newest = latestRunning ?? latest;
		const failure = [
			failed > 0 ? `${failed} failed` : undefined,
			failedJobs > 0 ? `${failedJobs} job${failedJobs === 1 ? "" : "s"} failed` : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		const detail = [names, newest].filter(Boolean).join(" · ");
		return (
			<tool
				key="tool-run"
				name="tool-run"
				title={label}
				badges={failure ? [{ text: failure, tone: "error" }] : undefined}
				status={running ? "running" : "done"}
				frame="inline"
				collapsible
				collapsed={!shown}
				role="omp.tool.run"
				term={{
					compact: "bare",
					activity: { label, detail, failure },
					activityCategory: calls > 0 ? "execution" : thoughts > 0 ? "thinking" : "completion",
					activityState: running
						? "running"
						: failed > 0 || failedJobs > 0
							? "muted"
							: calls === 0 && thoughts > 0
								? "muted"
								: "success",
					running,
					spinning: running,
					expanded: shown,
				}}
				onToggle={collapsed => this.#setOpen(run, !collapsed)}
			/>
		);
	}
}
