/**
 * `read-group`: a run of reads with the standard prose inset. No read yet:
 * `• Read`. One read: `✔ Read src/a.ts:1-20` (status glyph, then the path)
 * with usage indented below. Several: `• Read (2)` over a branch tree of rows
 * (a status glyph unless it succeeded, then the path) with each request's
 * usage under its last row. The single head, tree rows and preview titles paint
 * their path alike: dim directory, colored file name (a URL whole), muted selectors.
 * At the edge, content previews are framed code or Markdown cells titled
 * `Read <path>`, three rows while folded, each followed by its read's usage.
 * A presenter's compact read keeps its glyph and label at the edge over its rows;
 * a concise read (`display.toolActivity: concise`) is its recent-activity row.
 * Reads {@link ReadGroupTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { terminalPaddingX } from "../terminal-padding";
import {
	READ_PREVIEW_LINES,
	type ReadGroupTerm,
	type ReadStatus,
	type ReadTermPreview,
	type ReadTermRow,
} from "../../transcript/read-group";
import { paintPresenterRows } from "../figures/presented";
import { recentActivityRow } from "../pickers/agent-hub";
import { codeCellRows, markdownCellRows } from "../tools/code-cell";
import { fileLink, webLink } from "../tools/file-common";
import { frameInner, hangingWrap } from "../tools/frame";
import { defineToolLook, toolProps } from "../tools/look";
import { pathText } from "../tools/search";
import { activityLead, activityState } from "../activity-marker";
import { toolActivityLabel } from "../../transcript/activity-label";

function bold(text: string): string {
	return `\x1b[1m${text}\x1b[22m`;
}

function glyph(cx: PaintContext, status: ReadStatus): string {
	return activityLead(cx, "execution", activityState(status));
}

/** A row's path linked to its file (at its first selected line) or web URL. */
function link(cx: PaintContext, row: ReadTermRow, text: string): string {
	if (row.link?.file) return fileLink(cx, text, row.link.file, row.link.line);
	return webLink(cx, text, row.link?.url);
}

/** A read's path: dim directory, the name in the file color (a URL whole), muted selectors, then the notes. */
function readPath(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = row.path
		? link(cx, row, row.url ? theme.fg("customMessageLabel", row.path) : pathText(theme, row.path))
		: theme.fg("toolOutput", "…");
	if (row.selectors) out += theme.fg("muted", row.selectors);
	return out + notes(cx, row);
}

function notes(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = "";
	if (row.correctedFrom) out += theme.fg("dim", ` (corrected from ${row.correctedFrom})`);
	if (row.conflicts)
		out += ` ${theme.fg("warning", `(${theme.symbols.symbol("status.warning")} ${row.conflicts} conflict${row.conflicts === 1 ? "" : "s"})`)}`;
	return out;
}

function title(cx: PaintContext, label: string): string {
	return cx.theme.fg("toolTitle", bold(label));
}

function previewRows(cx: PaintContext, preview: ReadTermPreview, width: number): string[] {
	const theme = cx.theme;
	const label = toolActivityLabel("read", { path: preview.path });
	const head = preview.head.path ? `${label} ${readPath(cx, preview.head)}` : label;
	const status = preview.status === "success" ? "complete" : preview.status;
	const rows = preview.markdown
		? markdownCellRows(
				cx,
				{
					rendered: preview.text.trim() ? renderMarkdown(preview.text, frameInner(width), { theme }) : [],
					title: head,
					status,
					expanded: preview.expanded,
					contentMaxLines: READ_PREVIEW_LINES,
				},
				width,
			)
		: codeCellRows(
				cx,
				{
					code: preview.text,
					language: languageFromPath(preview.path),
					title: head,
					status,
					expanded: preview.expanded,
					...(preview.expanded ? {} : { codeMaxLines: READ_PREVIEW_LINES }),
					...(preview.startLine !== undefined ? { codeStartLine: preview.startLine } : {}),
					...(preview.lineNumbers ? { codeLineNumbers: preview.lineNumbers } : {}),
				},
				width,
			);
	if (preview.usage) {
		const paddingX = terminalPaddingX(3);
		const pad = " ".repeat(paddingX);
		rows.push(...wrap(theme.fg("dim", preview.usage), Math.max(1, width - 2 * paddingX)).map(row => pad + row));
	}
	return rows;
}

function paintReadGroup(node: UiNode, cx: PaintContext): Block {
	const term = toolProps(node).term as unknown as ReadGroupTerm;
	const theme = cx.theme;
	const width = cx.width;
	const nodeTitle = toolProps(node).title;
	const label = title(cx, typeof nodeTitle === "string" ? nodeTitle : "read");
	if (term.presented) {
		const compact = term.presented;
		if (compact.activityLine)
			return {
				rows: [
					truncate(
						`${glyph(cx, compact.status)} ${recentActivityRow(theme, { ...compact.activityLine, glyph: undefined }, Math.max(1, width - 4))}`,
						width,
					),
				],
			};
		const mark = glyph(cx, compact.status);
		const text =
			compact.label !== undefined
				? styledText(theme, compact.label)
				: `${label}${compact.path ? theme.fg("muted", ` ${compact.path}`) : ""}`;
		return { rows: [truncate(`${mark} ${text}`, width), ...paintPresenterRows(compact.rows, cx)] };
	}
	const bullet = glyph(cx, term.count ? "success" : "pending");
	const pad = " ".repeat(terminalPaddingX());
	const indent = `${pad}  `;
	const previews = (term.previews ?? []).flatMap(preview => previewRows(cx, preview, width));
	const bulletPrefix = `${pad}${bullet} `;
	const bulletHang = " ".repeat(visibleWidth(bulletPrefix));
	if (!term.count) return { rows: hangingWrap(bulletPrefix, bulletHang, label, width) };
	if (term.count === 1) {
		const rows: string[] = [];
		const single = term.single;
		if (single) {
			const prefix = `${pad}${glyph(cx, single.status)} `;
			rows.push(...hangingWrap(prefix, " ".repeat(visibleWidth(prefix)), `${label} ${readPath(cx, single)}`, width));
			for (const usage of single.usage) rows.push(...hangingWrap(indent, indent, theme.fg("dim", usage), width));
		}
		return { rows: [...rows, ...previews] };
	}
	const rows = hangingWrap(bulletPrefix, bulletHang, label, width);
	const tree = term.tree ?? [];
	const branch = theme.symbols.symbol("tree.branch");
	const last = theme.symbols.symbol("tree.last");
	const vertical = theme.symbols.symbol("tree.vertical");
	tree.forEach((row, index) => {
		const end = index === tree.length - 1;
		const connector = end ? last : branch;
		const continuation = end
			? " ".repeat(visibleWidth(connector))
			: `${vertical}${" ".repeat(Math.max(0, visibleWidth(connector) - visibleWidth(vertical)))}`;
		const status = `${glyph(cx, row.status)} `;
		rows.push(
			...hangingWrap(
				`${indent}${theme.fg("dim", connector)} `,
				`${indent}${continuation} `,
				`${status}${readPath(cx, row)}`,
				width,
			),
		);
		const usagePrefix = theme.fg("dim", `${indent}${continuation} `);
		for (const usage of row.usage) rows.push(...hangingWrap(usagePrefix, usagePrefix, theme.fg("dim", usage), width));
	});
	return { rows: [...rows, ...previews] };
}

defineToolLook("read-group", { paint: paintReadGroup, animated: true });
