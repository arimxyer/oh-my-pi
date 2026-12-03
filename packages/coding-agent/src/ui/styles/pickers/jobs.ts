/**
 * The jobs sheet in the terminal (`term.role = "omp.jobs.sheet"`): a box titled
 * with the running and recent counts holding the job tree (`>` marks the
 * selected job), then the selected job's caption or command, its facts on one
 * line, its widget and the tail of the output it shows; its keys close the box.
 *
 * The box spans the conversation lane (`term.lane.columns`) and at most half
 * the rows above the lower dock, so the conversation stays visible above it,
 * the draft below it, and a sidebar beside it. A short box keeps the selected
 * job in its list window and drops detail by priority: facts, output, command, widget.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { jobWidgetRows } from "../tools/jobs/widget";
import { bindingGlyph, boxRows, selectNavGlyphs, termOf } from "../panels/common";

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
	| { readonly kind: "agent" }
	| {
			readonly kind: "job";
			readonly id: string;
			readonly status: string;
			readonly type: string;
			readonly age: string;
	  }
);

/** The selected job's facts. */
export interface JobsTermDetail {
	/** A task's caption (shown instead of a command). */
	readonly caption?: string;
	readonly command?: string;
	/** `cwd … · pid … · exit … · local://….log`. */
	readonly facts: string;
	readonly widget?: JobWidgetView;
	/** The shown output's text. */
	readonly output?: string;
}

/** The sheet's term facts. */
export type JobsSheetTerm = {
	readonly role: "omp.jobs.sheet";
	readonly running: number;
	readonly recent: number;
	readonly rows: readonly JobsTermRow[];
	/** Index of the selected job, not counting headings (-1: none). */
	readonly selected: number;
	/** The selected job runs and the sheet may cancel it (`x`). */
	readonly cancellable: boolean;
	/** The conversation lane above the lower dock, and the dock rows to leave visible below. */
	readonly lane?: { readonly columns: number; readonly rows: number; readonly below: number };
	readonly detail?: JobsTermDetail;
};

/** Command lines shown before the count of the rest. */
const COMMAND_LINES = 12;
/** Output lines shown from its end. */
const OUTPUT_TAIL_LINES = 8;
/** Detail rows are indented under the list. */
const DETAIL_INDENT = "   ";
/** The widget never draws wider. */
const WIDGET_MAX_WIDTH = 80;
/** Box rows around the body: the top border, the rule over the keys, the keys, the bottom border. */
const CHROME_ROWS = 4;
/** The box takes up to half the available rows, never fewer than this (space permitting). */
const MIN_SHEET_ROWS = 10;
/** Marks the rule row until the box is drawn. */
const RULE = "\u0000";

/** The selected job's detail rows, at most `budget` of them, dropped by priority when short. */
function detailRows(theme: Theme, detail: JobsTermDetail, inner: number, budget: number): string[] {
	const width = Math.max(1, inner - DETAIL_INDENT.length);
	let head: string[] = [];
	if (detail.caption) head = wrap(detail.caption, width).map(line => theme.fg("muted", line));
	else if (detail.command !== undefined) {
		const lines = replaceTabs(detail.command).split("\n");
		head = lines.slice(0, COMMAND_LINES);
		if (lines.length > COMMAND_LINES) head.push(`… ${lines.length - COMMAND_LINES} more command lines`);
	}
	const facts = detail.facts ? [detail.facts] : [];
	const widget = detail.widget ? jobWidgetRows(theme, detail.widget, Math.min(width, WIDGET_MAX_WIDTH)) : [];
	const text = (detail.output ?? "").replace(/\n+$/, "");
	const output = text ? text.split("\n").slice(-OUTPUT_TAIL_LINES).map(replaceTabs) : [];
	let left = budget;
	const take = (count: number): number => {
		const taken = Math.max(0, Math.min(count, left));
		left -= taken;
		return taken;
	};
	const shownFacts = take(facts.length);
	const shownOutput = take(output.length);
	const shownHead = take(head.length);
	// A widget cut short reads as a different chart: all of it or none.
	const shownWidget = widget.length <= left ? take(widget.length) : 0;
	const headRows = head.slice(0, shownHead);
	if (shownHead > 0 && shownHead < head.length)
		headRows[shownHead - 1] = theme.fg("muted", `… ${head.length - shownHead + 1} more lines`);
	return [
		...headRows,
		...facts.slice(0, shownFacts),
		...widget.slice(0, shownWidget),
		...output.slice(output.length - shownOutput),
	].map(line => `${DETAIL_INDENT}${line}`);
}

/** The key row: each part with the action a click on it runs. */
function keyParts(term: Partial<JobsSheetTerm>): { readonly text: string; readonly act?: string }[] {
	const parts: { text: string; act?: string }[] = [];
	if ((term.rows ?? []).some(row => row.kind === "job")) parts.push({ text: `${selectNavGlyphs()} select` });
	if (term.cancellable) parts.push({ text: "x cancel", act: "cancel" });
	parts.push({ text: `${bindingGlyph("tui.select.cancel", "escape")} close`, act: "close" });
	return parts;
}

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	const term = termOf<JobsSheetTerm>(node);
	const theme = cx.theme;
	const width = Math.min(cx.width, term.lane?.columns ?? cx.width);
	if (width < 8) return EMPTY_BLOCK;
	const inner = width - 4;
	const available = term.lane?.rows;
	if (available !== undefined && available < CHROME_ROWS + 1) return EMPTY_BLOCK;
	const height =
		available === undefined ? undefined : Math.min(available, Math.max(MIN_SHEET_ROWS, Math.floor(available / 2)));
	const body = height === undefined ? Number.POSITIVE_INFINITY : height - CHROME_ROWS;

	const content: string[] = [];
	/** Clickable body rows (index into `content`) and the job each selects. */
	const jobRows: { readonly row: number; readonly id: string }[] = [];
	const entries = term.rows ?? [];
	if (entries.length === 0) content.push(theme.fg("muted", "No background jobs"));
	else {
		// Job index of each entry (headings: -1), and the entry that holds the selection.
		let jobs = 0;
		const jobIndex = entries.map(entry => (entry.kind === "job" ? jobs++ : -1));
		const selectedAt = Math.max(0, jobIndex.indexOf(term.selected ?? -1));
		// The detail gets what it needs up to half the body; the list window takes the rest.
		const detail = term.detail ? detailRows(theme, term.detail, inner, Number.POSITIVE_INFINITY) : [];
		const listRows = Math.min(entries.length, Math.max(1, body - Math.min(detail.length, Math.floor(body / 2))));
		const start = Math.max(0, Math.min(selectedAt - Math.floor(listRows / 2), entries.length - listRows));
		for (let i = start; i < start + listRows; i++) {
			const entry = entries[i]!;
			const guide = jobTreeGuide(entry.place, theme.symbols);
			if (entry.kind === "agent") {
				content.push(`  ${guide}${entry.label}`);
				continue;
			}
			const selected = jobIndex[i] === term.selected;
			const row = `${selected ? "> " : "  "}${guide}${entry.status}  ${entry.type} ${entry.age}  ${entry.label}`;
			jobRows.push({ row: content.length, id: entry.id });
			content.push(selected ? theme.fg("accent", row) : row);
		}
		const detailBudget = body - listRows;
		if (term.detail)
			content.push(
				...(detail.length <= detailBudget ? detail : detailRows(theme, term.detail, inner, detailBudget)),
			);
	}

	const parts = keyParts(term);
	const separator = theme.fg("dim", " · ");
	content.push(RULE, parts.map(part => theme.fg("dim", part.text)).join(separator));
	const running = term.running ?? 0;
	const recent = term.recent ?? 0;
	const title = `Background jobs · ${running} running${recent > 0 ? ` · ${recent} recent` : ""}`;
	const rows = boxRows(theme, title, content, width);
	const ruleAt = rows.findIndex(row => row.includes(RULE));
	const box = theme.symbols.box;
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(width - 2)}${box.teeLeft}`);

	// The whole box takes the wheel; rows select their job and key parts run their action.
	const hits: Hit[] = [{ row: 0, col: 0, width, height: rows.length, node }];
	for (const { row, id } of jobRows)
		hits.push({ row: row + 1, col: 1, width: width - 2, height: 1, node, act: `job:${id}` });
	const keysRow = ruleAt + 1;
	let col = 2;
	const sepWidth = visibleWidth(" · ");
	for (const part of parts) {
		const partWidth = Math.min(visibleWidth(part.text), Math.max(0, width - 2 - col));
		if (part.act && partWidth > 0) hits.push({ row: keysRow, col, width: partWidth, height: 1, node, act: part.act });
		col += visibleWidth(part.text) + sepWidth;
	}
	return { rows, hits };
});

defineRoleWidget("col", "omp.jobs.sheet", {
	mouse(_node, mouse, _at, cx) {
		if (mouse.action !== "press") return false;
		const act = mouse.button === "wheel-up" ? "wheel-up" : mouse.button === "wheel-down" ? "wheel-down" : undefined;
		if (!act) return false;
		cx.emit({ type: "action", key: cx.keypath, act, mods: mouse.mods });
		return true;
	},
});

defineRolePainter("overlay", "omp.jobs.lane", (node, cx): Block => {
	const panel = node.children()[0];
	if (!panel) return EMPTY_BLOCK;
	const block = cx.paint(panel, cx.width);
	const below = termOf<JobsSheetTerm>(panel).lane?.below ?? 0;
	// Empty cells preserve the dock underneath while the bottom anchor places the box above it.
	return below === 0 || block.rows.length === 0
		? block
		: { ...block, rows: [...block.rows, ...Array<string>(below).fill("")] };
});
