/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Grouped activity: thinking, tools and completion notices share one summary at the first block.
 * Visible reply text, prompts and other blocks end a run; a reply's leading thinking joins it.
 * Opening a run keeps its summary as a clickable header above its thinking and cards.
 */
import { type Accessor, computed, type JSXNode, type Signal, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { TranscriptBlock } from "../../ui/shell";
import type { TranscriptEntry } from "../types";

/** A block's contribution to its activity summary. */
export interface ToolRunMember {
	readonly names: Accessor<readonly string[]>;
	readonly running: Accessor<boolean>;
	readonly failed: Accessor<number>;
	readonly latest: Accessor<string | undefined>;
	readonly thinking?: Accessor<number>;
	readonly completions?: number;
	readonly endsRun?: Accessor<boolean>;
	/** Request statistics join existing work without starting a group of their own. */
	readonly usage?: boolean;
}

export interface ToolRunsHost {
	readonly blocks: Accessor<readonly TranscriptBlock[]>;
	entryOf(block: TranscriptBlock): TranscriptEntry | undefined;
	readonly grouped: Accessor<boolean>;
	readonly expandAll: Accessor<boolean>;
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
	readonly #runs: Accessor<WeakMap<TranscriptBlock, readonly TranscriptBlock[]>>;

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
			const runs = new WeakMap<TranscriptBlock, readonly TranscriptBlock[]>();
			let run: TranscriptBlock[] = [];
			const close = (): void => {
				for (const block of run) runs.set(block, run);
				run = [];
			};
			for (const block of host.blocks()) {
				const member = members.get(block);
				if (member) {
					if (member.usage ? run.length > 0 : !member.thinking || member.thinking() > 0) run.push(block);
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
			close();
			return runs;
		});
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

	#choiceOf(first: TranscriptBlock): Signal<{ readonly open: boolean; readonly epoch: number } | undefined> {
		let choice = this.#choices.get(first);
		if (!choice) {
			choice = signal<{ readonly open: boolean; readonly epoch: number } | undefined>(undefined);
			this.#choices.set(first, choice);
		}
		return choice;
	}

	#open(first: TranscriptBlock): boolean {
		const epoch = this.#epoch();
		const choice = this.#choiceOf(first)();
		if (choice !== undefined && choice.epoch === epoch) return choice.open;
		const all = this.#all();
		return all !== undefined && all.epoch === epoch ? all.open : this.#host.expandAll();
	}

	#setOpen(run: readonly TranscriptBlock[], open: boolean): void {
		this.#choiceOf(run[0]!).set({ open, epoch: untrack(this.#epoch) });
		this.#host.redraw(run);
	}

	folded(block: TranscriptBlock | undefined): boolean {
		if (!block || !this.#host.grouped()) return false;
		const run = this.#runs().get(block);
		return run !== undefined && !this.#open(run[0]!);
	}

	/** The newest activity run, including runs containing only thinking. */
	toggleNewest(): { readonly state: "opened" | "folded"; readonly blocks: readonly TranscriptBlock[] } | undefined {
		if (!untrack(this.#host.grouped)) return undefined;
		const runs = untrack(this.#runs);
		const block = untrack(this.#host.blocks).findLast(block => runs.has(block));
		if (!block) return undefined;
		const blocks = runs.get(block)!;
		const state = this.toggleRun(block)!;
		return { state, blocks };
	}

	toggleRun(block: TranscriptBlock): "opened" | "folded" | undefined {
		if (!untrack(this.#host.grouped)) return undefined;
		const run = untrack(this.#runs).get(block);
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
			const first = runs.get(block)?.[0];
			return first !== undefined && untrack(() => this.#open(first));
		});
		this.#resets.set(untrack(this.#resets) + 1);
		this.#all.set({ open: !anyOpen, epoch: untrack(this.#epoch) });
		this.#host.redraw(members);
		return anyOpen ? "folded" : "opened";
	}

	stickyHead(block: TranscriptBlock, row: number): UiNode | undefined {
		if (!this.#host.grouped()) return undefined;
		const run = this.#runs().get(block);
		const first = run?.[0];
		if (!first || (block === first && row <= 0) || !this.#open(first)) return undefined;
		return summaryNode(first.node);
	}

	summary(block: TranscriptBlock | undefined): JSXNode {
		if (!block || !this.#host.grouped()) return undefined;
		const run = this.#runs().get(block);
		if (!run || run[0] !== block) return undefined;
		const members = this.#members();
		const counts = new Map<string, number>();
		let running = false;
		let thoughts = 0;
		let completions = 0;
		let failed = 0;
		let latest: string | undefined;
		let latestRunning: string | undefined;
		for (const member of run) {
			const info = members.get(member);
			if (!info) continue;
			thoughts += info.thinking?.() ?? 0;
			completions += info.completions ?? 0;
			for (const name of info.names()) counts.set(name, (counts.get(name) ?? 0) + 1);
			const live = info.running();
			if (live) running = true;
			failed += info.failed();
			const title = info.latest();
			latest = title ?? latest;
			if (live) latestRunning = title ?? latestRunning;
		}
		let calls = 0;
		for (const count of counts.values()) calls += count;
		if (calls === 0 && thoughts === 0 && completions === 0) return undefined;
		const shown = this.#open(block);
		const countsLabel = [
			thoughts > 0 ? `${thoughts} thinking block${thoughts === 1 ? "" : "s"}` : undefined,
			calls > 0 ? `${calls} tool call${calls === 1 ? "" : "s"}` : undefined,
			completions > 0 ? `${completions} completion${completions === 1 ? "" : "s"}` : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		const label = `${shown ? "▾" : "▸"} ${countsLabel}`;
		const names = [...counts].map(([name, count]) => (count === 1 ? name : `${name} ×${count}`)).join(", ");
		const newest = latestRunning ?? latest;
		const detail = [names, failed > 0 ? `${failed} failed` : undefined, newest].filter(Boolean).join(" · ");
		return (
			<tool
				key="tool-run"
				name="tool-run"
				title={label}
				status={running ? "running" : "done"}
				frame="inline"
				collapsible
				collapsed={!shown}
				role="omp.tool.run"
				term={{ compact: "bare", activity: { label, detail }, running, spinning: running, expanded: shown }}
				onToggle={collapsed => this.#setOpen(run, !collapsed)}
			/>
		);
	}
}
