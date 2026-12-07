import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { offsetBlock, stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { truncate, visibleWidth, wrap, wrapBeside } from "@oh-my-pi/pi-tui/text/width";
import { FG_DEFAULT, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { sessionAccentHex } from "../status/accent";
import { termOf } from "../styles/messages/fill";
import type { SidebarModel } from "./model";
import type { TspSpan } from "@oh-my-pi/pi-wire";

interface SidebarTerm {
	readonly model: SidebarModel;
	readonly rows: number;
	readonly lane: boolean;
	readonly focused: boolean;
}

/** Clip rows and click regions together before placing either viewport in the lane. */
function viewport(block: Block, offset: number, rows: number, width: number): Block {
	const hits: Hit[] = [];
	for (const hit of block.hits ?? []) {
		const top = Math.max(0, hit.row - offset);
		const bottom = Math.min(rows, hit.row + hit.height - offset);
		const left = Math.max(0, hit.col);
		const right = Math.min(width, hit.col + hit.width);
		if (bottom > top && right > left)
			hits.push({ ...hit, row: top, col: left, width: right - left, height: bottom - top });
	}
	return {
		rows: Array.from({ length: rows }, (_, i) => truncate(block.rows[offset + i] ?? "", width, "")),
		hits,
	};
}

defineRolePainter("col", "omp.sidebar", (node, cx): Block => {
	const { model, rows: height, lane, focused } = termOf<SidebarTerm>(node);
	if (!model || height === undefined) return EMPTY_BLOCK;
	const rows = Math.max(0, height);
	const separator = lane && cx.width >= 3 ? 1 : 0;
	const inset = separator + (cx.width >= 2 ? 1 : 0);
	const width = Math.max(0, cx.width - inset);
	const body = node.children().find(child => child.key() === "body");
	const block = body && width > 0 ? cx.paint(body, width) : EMPTY_BLOCK;
	const footerNode = node
		.children()
		.find(child => child.key() === "footer")
		?.children()
		.find(child => child.key() === (focused ? "focused" : "unfocused"));
	// Drop whole optional hint groups before sacrificing the content viewport.
	const gap = rows >= 4 ? 1 : 0;
	const footerBudget = Math.max(0, Math.floor(rows / 2) - gap);
	let footer = EMPTY_BLOCK;
	if (width > 0 && footerBudget > 0) {
		for (const candidate of footerNode?.children() ?? []) {
			const painted = cx.paint(candidate, width);
			if (painted.rows.length <= footerBudget) {
				footer = painted;
				break;
			}
		}
	}
	const footerRows = footer.rows.length;
	const contentRows = rows - footerRows - (footerRows ? gap : 0);
	const maxOffset = Math.max(0, block.rows.length - contentRows);
	model.geometry.maxOffset = maxOffset;
	model.geometry.rows = contentRows;
	const offset = Math.min(maxOffset, model.offset());
	const combined = stack(
		[viewport(block, offset, contentRows, width), viewport(footer, 0, footerRows, width)],
		footerRows ? gap : 0,
	);
	const prefix = separator ? cx.theme.fg("dim", "│") : "";
	const shifted = offsetBlock(combined, 0, inset);
	return {
		rows: combined.rows.map(
			row => `${prefix}${" ".repeat(inset - separator)}${row}${" ".repeat(Math.max(0, width - visibleWidth(row)))}`,
		),
		hits: [
			{ row: 0, col: 0, width: cx.width, height: rows, node },
			...(shifted.hits ?? []).map(hit => ({ ...hit, node })),
		],
	};
});

defineRoleWidget("col", "omp.sidebar", {
	mouse(_node, mouse, _at, cx, hit) {
		if (mouse.action !== "press") return false;
		if (mouse.button === "left") {
			if (hit.act !== "close" && hit.act !== "toggle-sidebar" && hit.act !== "focus-sidebar")
				cx.emit({ type: "action", key: cx.keypath, act: "focus-sidebar", mods: mouse.mods });
			return !hit.act;
		}
		const act = mouse.button === "wheel-up" ? "scroll-up" : mouse.button === "wheel-down" ? "scroll-down" : undefined;
		if (!act) return false;
		cx.emit({ type: "action", key: cx.keypath, act, mods: mouse.mods });
		return true;
	},
});

/** Section content shares one inset; dock HUDs keep their own layout outside the sidebar. */
defineRolePainter("col", "omp.sidebar.content", (node, cx): Block => {
	const inset = Math.min(2, Math.max(0, cx.width - 1));
	const block = stack(
		node.children().map(child => cx.paint(child, Math.max(0, cx.width - inset))),
		0,
	);
	return {
		...block,
		rows: block.rows.map(row => `${" ".repeat(inset)}${row}`),
		...offsetBlock(block, 0, inset),
	};
});

/** Footer controls share one dot-separated row when they fit, each part its own click target; else they stack. */
defineRolePainter("row", "omp.sidebar.controls", (node, cx): Block => {
	const blocks = node.children().map(child => cx.paint(child, cx.width));
	const sep = cx.theme.fg("dim", cx.theme.symbols.symbol("sep.dot"));
	const sepWidth = visibleWidth(sep);
	const widths = blocks.map(block => visibleWidth(block.rows[0] ?? ""));
	const total = widths.reduce((sum, width) => sum + width, 0) + sepWidth * Math.max(0, blocks.length - 1);
	if (total > cx.width || blocks.some(block => block.rows.length !== 1)) return stack(blocks, 0);
	const hits: Hit[] = [];
	let col = 0;
	blocks.forEach((block, index) => {
		const width = widths[index]!;
		for (const hit of block.hits ?? []) hits.push({ ...hit, col: hit.col + col, width: Math.min(hit.width, width) });
		col += width + sepWidth;
	});
	return { rows: [blocks.map(block => block.rows[0]).join(sep)], hits };
});

/**
 * Generic text has no terminal click hit; sidebar lines explicitly open existing detail views. The
 * first `term.lead` spans (a tree guide, a status glyph) stay beside the rest, which wraps under itself;
 * `term.hang` spans (a tree's continuing rails) start each wrapped row in place of blank cells.
 */
defineRolePainter("text", "omp.sidebar.line", (node, cx): Block => {
	const props = node.props() as { spans?: readonly TspSpan[]; wrap?: string; actions?: { click?: string } };
	const spans = props.spans ?? [];
	const term = termOf<{ lead?: number; hang?: readonly TspSpan[]; accent?: string }>(node);
	const accent = sessionAccentHex(cx.theme, term.accent);
	const styled = (part: readonly TspSpan[]): string =>
		part
			.map(span =>
				accent && span.s === "accent"
					? `${fgSgr(accent, cx.theme.depth)}${span.t}${FG_DEFAULT}`
					: span.s
						? cx.theme.style(span.s, span.t)
						: span.t,
			)
			.join("");
	const leadSpans = term.lead ?? 0;
	const lead = styled(spans.slice(0, leadSpans));
	const hang = term.hang ? styled(term.hang) : undefined;
	const indent = Math.max(visibleWidth(lead), hang ? visibleWidth(hang) : 0);
	// An indent wider than half the column would starve its text; then everything wraps flush instead.
	const rows =
		props.wrap === "none"
			? [truncate(styled(spans), cx.width)]
			: (lead || hang) && indent * 2 <= cx.width
				? wrapBeside(lead, styled(spans.slice(leadSpans)), cx.width, hang)
				: wrap(styled(spans), cx.width);
	return {
		rows,
		...(props.actions?.click && rows.length > 0
			? { hits: [{ row: 0, col: 0, width: cx.width, height: rows.length, node, act: props.actions.click }] }
			: {}),
	};
});
