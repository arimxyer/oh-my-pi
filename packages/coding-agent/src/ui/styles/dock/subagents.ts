/**
 * Terminal look of the subagents HUD (`col` `omp.hud.subagents`): a blank
 * row; inset `Subagents` (bold accent) ` · 2 running` (dim) with the
 * hub key dim at the right edge and, in a subagent view, a main-agent link;
 * agents form a dim tree one cell further in, with model/type badges and
 * descriptions or assignment previews. A waiting agent's mark is muted.
 * Live tool previews show the current call; finished calls carry ✔/✘.
 * Calls running longer than five seconds show elapsed time in warning.
 * The dim expander follows the agents. Every row is cut to the width.
 * Agent rows send `subagents.focus=<id>`; the main link uses the main id.
 * The expander sends `subagents.toggle`; the rest of the header folds the list.
 */
import type { Accessor, UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth, wrap, wrapBeside } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../../../registry/agent-hub-types";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { terminalPaddingX } from "../terminal-padding";
import { FEED_MODEL_BADGE_WIDTH, previewLine, shortenEmbeddedPaths } from "../../../utils/render-utils";
import { keyLabel } from "../../keys/hints";
import { type SubagentCall, type SubagentEntry, type SubagentHudModel, subagentLayout } from "../../dock/subagents";
import { termOf } from "../messages/fill";
import { styledModelBadge } from "../tools/agent-common";

/** A running call earns an elapsed marker past this, ms. */
const ELAPSED_MIN_MS = 5000;
/** Narrowest detail worth showing after a tool name. */
const MIN_DETAIL = 8;
/** Widest detail. */
const MAX_DETAIL = 40;

function headLine(theme: Theme, entry: SubagentEntry, width?: number): string {
	const full = width === undefined;
	const room = width ?? Number.MAX_SAFE_INTEGER;
	const fit = (value: string, cells: number): string => (full ? value : truncate(value, cells));
	const text = (value: string): string => (full ? shortenEmbeddedPaths(sanitizeDisplaySingleLine(value)) : value);
	const accent = (value: string): string => theme.fg("accent", value);
	const dot = theme.fg(entry.waiting ? "muted" : "accent", theme.symbols.symbol("status.running"));
	const id = fit(text(entry.displayId), Math.max(0, room - 2));
	const type = entry.agent?.trim();
	const badge =
		type && type !== "task"
			? fit(
					` ${theme.fg("dim", `${theme.symbols.symbol("format.bracketLeft")}${text(type)}${theme.symbols.symbol("format.bracketRight")}`)}`,
					Math.max(0, room - 2 - visibleWidth(id)),
				)
			: "";
	const titleRoom = Math.max(0, room - 2 - visibleWidth(id) - visibleWidth(badge));
	const model = entry.model
		? styledModelBadge(theme, entry.model, full ? room : Math.min(FEED_MODEL_BADGE_WIDTH, titleRoom - 1))
		: "";
	let line = `${dot} ${model ? `${model} ` : ""}${theme.style("strong", accent(id))}${badge}`;
	if (entry.description) {
		const detailRoom = room - visibleWidth(line) - 2;
		if (detailRoom > 0) line += `${accent(":")} ${accent(fit(text(entry.description), detailRoom))}`;
	} else if (entry.preview) {
		const detailRoom = room - visibleWidth(line) - 1;
		if (detailRoom > 0) line += ` ${theme.fg("muted", fit(text(entry.preview), detailRoom))}`;
	}
	return full ? line : truncate(line, room, "");
}

function callLine(theme: Theme, call: SubagentCall, width: number | undefined, now: number): string {
	const full = width === undefined;
	const maxWidth = width ?? Number.MAX_SAFE_INTEGER;
	const elapsed = call.live && call.startedAt ? now - call.startedAt : 0;
	const marker =
		elapsed > ELAPSED_MIN_MS
			? `${theme.symbols.symbol("sep.dot")}${theme.fg("warning", formatDuration(elapsed))}`
			: "";
	const hook = full ? "" : `${theme.fg("dim", theme.symbols.symbol("tree.hook"))} `;
	const status = call.live
		? ""
		: `${call.error ? theme.fg("error", theme.symbols.symbol("status.error")) : theme.fg("success", theme.symbols.symbol("status.success"))} `;
	const lead = visibleWidth(hook) + visibleWidth(status);
	const tool = full
		? sanitizeDisplaySingleLine(call.tool)
		: truncate(call.tool, Math.max(0, maxWidth - lead - visibleWidth(marker)), "");
	let line = `${hook}${status}${theme.fg(call.live ? "muted" : "dim", tool)}`;
	const room = maxWidth - lead - visibleWidth(tool) - visibleWidth(marker) - 2;
	if (call.detail && room >= MIN_DETAIL)
		line += `: ${theme.fg("dim", full ? shortenEmbeddedPaths(sanitizeDisplaySingleLine(call.detail)) : previewLine(call.detail, Math.min(MAX_DETAIL, room)))}`;
	return full ? `${line}${marker}` : truncate(`${line}${marker}`, maxWidth, "");
}

function paintSubagents(node: UiNode, cx: PaintContext): Block {
	const {
		subagents: model,
		presentation,
		entries: projected,
	} = termOf<{
		subagents: SubagentHudModel;
		presentation?: "sidebar";
		entries?: Accessor<readonly SubagentEntry[]>;
	}>(node);
	const entries = projected?.() ?? model?.entries() ?? [];
	if (!model || (entries.length === 0 && !model.viewing())) return EMPTY_BLOCK;
	const sidebar = presentation === "sidebar";
	const theme = cx.theme;
	const dim = (text: string): string => theme.fg("dim", text);
	const symbols = theme.symbols;
	const paddingX = sidebar ? 0 : terminalPaddingX();
	const pad = " ".repeat(paddingX);
	const content = Math.max(0, cx.width - 2 * paddingX);
	const rows: string[] = [];
	const hits: Hit[] = [];
	if (sidebar) {
		if (model.viewing()) {
			rows.push(...wrap(theme.style("underline", "← Main agent"), content));
			hits.push({
				row: 0,
				col: 0,
				width: cx.width,
				height: rows.length,
				node,
				act: `subagents.focus=${MAIN_AGENT_ID}`,
			});
		}
	} else {
		const back = model.viewing() ? truncate(theme.style("accent underline", "← Main agent"), content) : "";
		const backWidth = visibleWidth(back);
		const title = truncate(
			`${theme.fg("accent", symbols.symbol(model.collapsed() ? "nav.expand" : "nav.collapse"))} ${theme.style("strong", theme.fg("accent", "Subagents"))}${dim(`${symbols.symbol("sep.dot")}${entries.length} running`)}`,
			Math.max(0, content - backWidth - (back ? 2 : 0)),
		);
		const titleWidth = visibleWidth(title);
		const backGap = back && title ? "  " : "";
		const heading = `${title}${backGap}${back}`;
		const hubKey = model.hubKey();
		const hint = hubKey ? dim(keyLabel(theme, hubKey)) : "";
		const gap = content - visibleWidth(heading) - visibleWidth(hint);
		rows.push(
			"",
			truncate(`${pad}${hint && gap >= 2 ? `${heading}${" ".repeat(gap)}${hint}` : heading}`, cx.width, ""),
		);
		if (backWidth > 0) {
			const col = paddingX + titleWidth + backGap.length;
			if (col > 0) hits.push({ row: 1, col: 0, width: col, height: 1, node, act: "subagents.collapse" });
			hits.push({ row: 1, col, width: backWidth, height: 1, node, act: `subagents.focus=${MAIN_AGENT_ID}` });
			const end = col + backWidth;
			if (end < cx.width)
				hits.push({ row: 1, col: end, width: cx.width - end, height: 1, node, act: "subagents.collapse" });
		} else hits.push({ row: 1, col: 0, width: cx.width, height: 1, node, act: "subagents.collapse" });
	}
	if (model.collapsed()) return { rows, hits };
	const layout = subagentLayout(entries.length, model.expanded());
	const preview = model.livePreview();
	// Rows are the tree's content width: the outer indent and the branch take four cells.
	const rowWidth = sidebar ? content : Math.max(0, content - 4);
	const shown = entries.slice(0, layout.items);
	const live = preview && shown.some(entry => entry.call?.live && entry.call.startedAt !== undefined);
	const now = live ? cx.now() : 0;
	shown.forEach((entry, index) => {
		const last = index === shown.length - 1;
		const top = rows.length;
		if (sidebar) {
			rows.push(...wrap(headLine(theme, entry), rowWidth));
			if (preview && entry.call)
				rows.push(
					...wrapBeside(
						" ".repeat(Math.min(2, Math.max(0, rowWidth - 1))),
						callLine(theme, entry.call, undefined, now),
						rowWidth,
					),
				);
		} else {
			const branch = `${dim(symbols.symbol(last ? "tree.last" : "tree.branch"))} `;
			rows.push(`${pad}${truncate(` ${branch}${headLine(theme, entry, rowWidth)}`, content, "")}`);
			if (preview && entry.call) {
				const hang = last ? "   " : `${dim(symbols.symbol("tree.vertical"))}  `;
				rows.push(`${pad}${truncate(` ${hang}${callLine(theme, entry.call, rowWidth, now)}`, content, "")}`);
			}
		}
		hits.push({
			row: top,
			col: 0,
			width: cx.width,
			height: rows.length - top,
			node,
			act: `subagents.focus=${entry.id}`,
		});
	});
	if (layout.toggle) {
		const label = layout.toggle === "expand" ? `… ${entries.length - layout.items} more — expand` : "… show less";
		hits.push({
			row: rows.length,
			col: 0,
			width: cx.width,
			height: sidebar ? wrap(label, content).length : 1,
			node,
			act: "subagents.toggle",
		});
		rows.push(...(sidebar ? wrap(dim(label), content) : [`${pad}${truncate(` ${dim(label)}`, content, "")}`]));
	}
	return { rows, hits };
}

defineRolePainter("col", "omp.hud.subagents", paintSubagents);
