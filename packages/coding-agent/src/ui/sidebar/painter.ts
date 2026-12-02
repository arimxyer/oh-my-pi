import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { termOf } from "../styles/messages/fill";
import type { SidebarModel } from "./model";
import type { TspSpan } from "@oh-my-pi/pi-wire";

interface SidebarTerm {
	readonly model: SidebarModel;
	readonly rows: number;
	readonly lane: boolean;
}

defineRolePainter("col", "omp.sidebar", (node, cx): Block => {
	const { model, rows: height, lane } = termOf<SidebarTerm>(node);
	if (!model || height === undefined) return EMPTY_BLOCK;
	if (cx.width < 2)
		return { rows: Array.from({ length: Math.max(0, height) }, () => " ".repeat(Math.max(0, cx.width))) };
	const separator = lane ? 1 : 0;
	const width = Math.max(0, cx.width - separator - 1);
	const body = node.children().find(child => child.key() === "body");
	const block = body ? cx.paint(body, width) : { rows: [] };
	const rows = Math.max(0, height);
	const maxOffset = Math.max(0, block.rows.length - rows);
	model.geometry.maxOffset = maxOffset;
	model.geometry.rows = rows;
	const offset = Math.min(maxOffset, model.offset());
	const prefix = lane ? cx.theme.fg("dim", "│") : "";
	const shown = Array.from({ length: rows }, (_, i) => {
		const content = truncate(block.rows[offset + i] ?? "", width, "");
		return `${prefix} ${content}${" ".repeat(Math.max(0, width - visibleWidth(content)))}`;
	});
	const hits: Hit[] = [{ row: 0, col: 0, width: cx.width, height: rows, node }];
	for (const hit of block.hits ?? []) {
		const top = Math.max(0, hit.row - offset);
		const bottom = Math.min(rows, hit.row + hit.height - offset);
		if (bottom <= top) continue;
		hits.push({ ...hit, row: top, col: hit.col + separator + 1, height: bottom - top, node });
	}
	return { rows: shown, hits };
});

defineRoleWidget("col", "omp.sidebar", {
	mouse(_node, mouse, _at, cx) {
		if (mouse.action !== "press") return false;
		const act = mouse.button === "wheel-up" ? "scroll-up" : mouse.button === "wheel-down" ? "scroll-down" : undefined;
		if (!act) return false;
		cx.emit({ type: "action", key: cx.keypath, act, mods: mouse.mods });
		return true;
	},
});

/** Generic text has no terminal click hit; sidebar lines explicitly open existing detail views. */
defineRolePainter("text", "omp.sidebar.line", (node, cx): Block => {
	const props = node.props() as { text?: string; spans?: readonly TspSpan[]; actions?: { click?: string } };
	const text = props.spans
		? props.spans.map(span => (span.s ? cx.theme.style(span.s, span.t) : span.t)).join("")
		: (props.text ?? "");
	const row = truncate(text, cx.width, cx.theme.symbols.ellipsis);
	return {
		rows: [row],
		...(props.actions?.click
			? { hits: [{ row: 0, col: 0, width: cx.width, height: 1, node, act: props.actions.click }] }
			: {}),
	};
});
