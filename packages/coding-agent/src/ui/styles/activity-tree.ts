import { holdsImage } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { ActivityEdge } from "../transcript/activity-tree";
import { termOf } from "./messages/fill";

/** Remove card padding at the branch boundary, keeping image rows and interior content intact. */
defineRolePainter("col", "omp.activity.branch", (node, cx): Block => {
	const child = node.children()[0];
	if (!child) return EMPTY_BLOCK;
	const edge = termOf<{ edge?: ActivityEdge }>(node).edge;
	if (!edge) return cx.paint(child, cx.width, cx.height);
	const symbol = cx.theme.symbols.symbol(edge === "last" ? "tree.last" : "tree.branch");
	const vertical = cx.theme.symbols.symbol("tree.vertical");
	const prefix = `${symbol} `;
	const indent = visibleWidth(prefix);
	if (cx.width <= indent) return cx.paint(child, cx.width, cx.height);
	const block = cx.paint(child, cx.width - indent, cx.height);
	const blank = (row: string): boolean => !holdsImage(row) && Bun.stripANSI(row).trim() === "";
	let start = 0;
	let end = block.rows.length;
	while (start < end && blank(block.rows[start]!)) start++;
	while (end > start && blank(block.rows[end - 1]!)) end--;
	if (start === end) return EMPTY_BLOCK;
	const rail =
		edge === "last" ? " ".repeat(indent) : `${vertical}${" ".repeat(Math.max(0, indent - visibleWidth(vertical)))}`;
	return {
		...block,
		rows: block.rows.slice(start, end).map((row, i) => `${cx.theme.fg("dim", i === 0 ? prefix : rail)}${row}`),
		...(block.hits
			? {
					hits: block.hits
						.filter(hit => hit.row >= start && hit.row < end)
						.map(hit => ({
							...hit,
							row: hit.row - start,
							col: hit.row === start && hit.toggle ? 0 : hit.col + indent,
							width: hit.row === start && hit.toggle ? cx.width : hit.width,
						})),
				}
			: {}),
		...(block.cursor ? { cursor: { row: block.cursor.row - start, col: block.cursor.col + indent } } : {}),
		...(block.stable === undefined ? {} : { stable: Math.max(0, block.stable - start) }),
		...(block.heading === undefined ? {} : { heading: Math.max(0, block.heading - start) }),
		...(block.historyMark ? { historyMark: { ...block.historyMark, row: block.historyMark.row - start } } : {}),
	};
});
