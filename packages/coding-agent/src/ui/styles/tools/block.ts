/**
 * The transcript's tool block (`tool` nodes with role `omp.tool.*`): what
 * every tool shares around its look.
 *
 * - Hidden activity paints nothing (handled by the paint cache).
 * - An extension presenter's compact line (`term.compact`): the status glyph
 *   and the label, then the presenter's rows; a bare one says what runs.
 * - A concise row (`display.toolActivity: concise`): the Agent Hub's
 *   recent-activity row (clock, status, tool, intent) and the elapsed time.
 * - A viewport allocation (the transcript paints the block at a fixed
 *   height): 3 or more rows keep the look's head (through its title row)
 *   above its newest rows, 2 rows open a frame edge with the title, 1 row is
 *   the status line, 0 rows nothing.
 * - Otherwise the tool's look, set off by a blank row above and below when
 *   the look is framed.
 * - Under the look, the result's images where the terminal draws images
 *   (while images are on), each after a blank row; the look leaves their
 *   placeholders out.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { anchoredRise, holdsImage } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { coveredCells, hasGraphics } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { activityLead, activityMarker, toolActivityState } from "../activity-marker";
import { imageLabel } from "@oh-my-pi/pi-tui/term/painters/image";
import { terminalPaddingX } from "../terminal-padding";
import { paintTranscriptImage } from "../image";
import { tint, tintRow } from "./default";
import { imageLink, resultPictures } from "./file-common";
import { bodySpans, paintPresenterRows } from "../figures/presented";
import { type HubRecentLine, recentActivityRow } from "../pickers/agent-hub";
import { isActive } from "./frame";
import { isExpanded, lookFor, type ToolProps, toolProps } from "./look";

/** `cx` with some fields replaced (its getters keep reading the paint environment). */
function withContext(
	cx: PaintContext,
	fields: {
		readonly width?: number;
		readonly height?: number;
		readonly reduceMotion?: boolean;
		readonly spinnerInterval?: number;
	},
): PaintContext {
	const descriptors: PropertyDescriptorMap = {};
	for (const key in fields)
		descriptors[key] = {
			value: fields[key as keyof typeof fields],
			enumerable: true,
		};
	return Object.create(cx, descriptors) as PaintContext;
}

/** The look of `node` without the transcript's margins (a `tools/<name>` view). */
export function paintToolLook(node: UiNode, cx: PaintContext): Block {
	return linkImagePlaceholders(node, cx, withPictures(node, cx, lookFor(node).paint(node, cx)));
}

/** `block` with the result images it draws as pictures under it (placeholder text where one cannot be drawn). */
function withPictures(node: UiNode, cx: PaintContext, block: Block): Block {
	const pictures = resultPictures(node, cx);
	if (pictures.length === 0) return block;
	const links = toolProps(node).term?.imageLinks;
	const rows = [...block.rows];
	const hits = [...(block.hits ?? [])];
	pictures.forEach((picture, i) => {
		const text = links?.[i]?.text;
		const label = text ? cx.theme.fg("toolOutput", text) : imageLabel(picture, cx);
		const drawn = paintTranscriptImage(picture, cx, label);
		rows.push("");
		for (const hit of drawn.hits ?? []) hits.push({ ...hit, row: hit.row + rows.length });
		rows.push(...drawn.rows);
	});
	return { ...block, rows, ...(hits.length > 0 ? { hits } : {}) };
}

/** The compact summary text: bold label, reserved error badge, muted detail and dim live seconds. */
function compactText(props: ToolProps, cx: PaintContext, width = Math.max(1, cx.width - 4)): string {
	const theme = cx.theme;
	const term = props.term;
	const label = term?.activity?.label ?? styledText(theme, props.title);
	const detail = term?.activity?.detail ? oneLine(term.activity.detail) : "";
	let text = theme.style("toolTitle strong", oneLine(label));
	if (term?.activity?.failure) {
		const failure = oneLine(term.activity.failure);
		const badge = theme.fg("error", failure);
		const labelWidth = width - visibleWidth(failure) - 3;
		text = labelWidth > 0 ? `${truncate(text, labelWidth)} · ${badge}` : truncate(badge, width);
	}
	let tail = detail ? theme.fg("muted", ` · ${detail}`) : "";
	if (term?.running && term.startedAt !== undefined)
		tail += theme.fg("dim", ` ${Math.max(0, Math.floor((cx.now() - term.startedAt) / 1000))}s`);
	return term?.activity?.failure
		? text + truncate(tail, Math.max(0, width - visibleWidth(text)))
		: truncate(text + tail, width);
}

/** Compact and full tool rows use the same state-aware execution identity. */
function compactGlyph(_node: UiNode | undefined, props: ToolProps, cx: PaintContext, _allocated = false): string {
	const category = props.term?.activityCategory ?? "execution";
	const state = props.term?.activityState ?? toolActivityState(props);
	// The failure count already describes the outcome; do not label the entire group "Failed".
	return props.term?.activity?.failure && state === "error"
		? activityMarker(cx, category, state)
		: activityLead(cx, category, state);
}

function oneLine(text: string): string {
	return Bun.stripANSI(text).replace(/[\r\n\t]+/g, " ");
}

/** The block at a fixed number of rows (the transcript's viewport allocation). */
function paintAllocated(node: UiNode, cx: PaintContext, rows: number): Block {
	if (rows <= 0) return EMPTY_BLOCK;
	// The look's own rows when they fit (margins dropped), else its head over its newest rows, else the compact rows.
	const own = paintLook(node, withContext(cx, { height: undefined }));
	if (own.rows.length > 0 && own.rows.length <= rows) return own;
	const cut = rows >= 3 ? headAndTail(own, rows) : undefined;
	if (cut) return cut;
	const props = toolProps(node);
	const theme = cx.theme;
	const prefix = rows === 1 ? `${compactGlyph(node, props, cx, true)} ` : `${theme.fg("dim", "╭─")} `;
	const text = compactText(props, cx, Math.max(0, cx.width - visibleWidth(prefix)));
	if (rows === 1) return { rows: [truncate(`${prefix}${text}`, cx.width)] };
	return {
		rows: [truncate(`${prefix}${text}`, cx.width), theme.fg("dim", "╰")],
	};
}

/**
 * A concise row: the recent-activity row, then how long the call has run (whole seconds, ticking)
 * or ran, when the transcript saw it run.
 */
function paintConcise(props: ToolProps, line: HubRecentLine, cx: PaintContext): Block {
	const term = props.term;
	const elapsed =
		term?.running && term.startedAt !== undefined
			? `${Math.max(0, Math.floor((cx.now() - term.startedAt) / 1000))}s`
			: props.took !== undefined
				? formatDuration(props.took)
				: undefined;
	const tail = elapsed ? cx.theme.fg("dim", ` ${elapsed}`) : "";
	const row = recentActivityRow(
		cx.theme,
		{ ...line, glyph: undefined },
		Math.max(1, cx.width - visibleWidth(tail) - 4),
	);
	return {
		rows: cx.height === 0 ? [] : [truncate(`${compactGlyph(undefined, props, cx)} ${row}${tail}`, cx.width)],
	};
}

/**
 * `block` cut to `rows` rows: its heading (the look's `heading` rows, else
 * through its first non-blank row: a framed look's titled edge) over the
 * newest rows that fit. An image is kept whole or dropped: its draw rides on
 * its last row and moves up over the reserved rows above it (`anchoredRise`,
 * which a look's tint or indent does not hide), so a cut image would paint
 * over the rows above it; older rows fill the room a dropped image leaves.
 * Rows that draw nothing (blank rows, a pending or demoted image's reserved
 * rows, tinted or not, the separator above a dropped image) spend no room,
 * but a row under a scaled (OSC 66) glyph above it is that glyph's and stays.
 * Hits are clipped to the rows kept; a cursor in a dropped row goes.
 * Undefined when the heading leaves no room or no row fits.
 */
function headAndTail(block: Block, rows: number): Block | undefined {
	const total = block.rows.length;
	const head = block.heading ?? block.rows.findIndex(row => Bun.stripANSI(row).trim().length > 0) + 1;
	if (head <= 0 || head >= rows) return undefined;
	// Newest first, one row or one whole image at a time.
	const tail: number[] = [];
	let room = rows - head;
	for (let end = total; end > head && room > 0;) {
		const row = block.rows[end - 1]!;
		const start = end - 1 - anchoredRise(row);
		const drawsNothing =
			!hasGraphics(row) && Bun.stripANSI(row).trim().length === 0 && coveredCells(block.rows, end - 1) === 0;
		if (!drawsNothing && start >= head && end - start <= room) {
			for (let source = end - 1; source >= start; source--) tail.push(source);
			room -= end - start;
		}
		end = start;
	}
	if (tail.length === 0) return undefined;
	tail.reverse();
	// Where each source row lands; -1 when dropped.
	const to = new Int32Array(total).fill(-1);
	for (let source = 0; source < head; source++) to[source] = source;
	tail.forEach((source, at) => {
		to[source] = head + at;
	});
	const hits = block.hits?.flatMap(hit => {
		const kept: Hit[] = [];
		for (let source = hit.row; source < hit.row + hit.height; source++) {
			const row = to[source] ?? -1;
			if (row < 0) continue;
			const last = kept.at(-1);
			if (last && last.row + last.height === row) kept[kept.length - 1] = { ...last, height: last.height + 1 };
			else kept.push({ ...hit, row, height: 1 });
		}
		return kept;
	});
	const cursorRow = block.cursor ? (to[block.cursor.row] ?? -1) : -1;
	return {
		rows: [...block.rows.slice(0, head), ...tail.map(source => block.rows[source]!)],
		...(hits && hits.length > 0 ? { hits } : {}),
		...(block.cursor && cursorRow >= 0 ? { cursor: { row: cursorRow, col: block.cursor.col } } : {}),
	};
}

/** An extension presenter's compact presentation: glyph and label (or the summary), then its rows. */
function paintCompact(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const line = props.term?.activityLine;
	if (props.term?.compact === "concise" && line) return paintConcise(props, line, cx);
	const glyph = compactGlyph(node, props, cx);
	const withLabel = props.term?.compact === "label";
	const shown = withLabel
		? styledText(cx.theme, props.target)
		: compactText(props, cx, Math.max(0, cx.width - visibleWidth(glyph) - 1));
	const rows = [truncate(`${glyph} ${shown}`, cx.width)];
	if (withLabel) rows.push(...paintPresenterRows(bodySpans(node), cx));
	const limit = cx.height;
	return {
		rows: limit === undefined ? rows : rows.slice(0, Math.max(0, limit)),
	};
}

function paintToolBlock(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	if (props.term?.compact) return paintCompact(node, cx);
	if (cx.height !== undefined) return paintAllocated(node, cx, cx.height);
	const own = paintLook(node, cx);
	// A view may override its look's margins (`term.margin`).
	const block =
		(props.term?.margin ?? lookFor(node).margin) && own.rows.length > 0
			? {
					...own,
					rows: ["", ...own.rows, ""],
					...(own.hits ? { hits: own.hits.map(hit => ({ ...hit, row: hit.row + 1 })) } : {}),
					...(own.cursor ? { cursor: { row: own.cursor.row + 1, col: own.cursor.col } } : {}),
				}
			: own;
	if (!props.collapsible || !isExpanded(props)) return block;
	const row = block.rows.findIndex(text => Bun.stripANSI(text).trim() !== "");
	if (row < 0) return block;
	let end = block.rows.length;
	while (end > row + 1 && !holdsImage(block.rows[end - 1]!) && Bun.stripANSI(block.rows[end - 1]!).trim() === "")
		end--;
	if (row + 1 >= end) return block;
	const fold: Hit = {
		row,
		col: 0,
		width: cx.width,
		height: 1,
		node,
		toggle: true,
		sticky: end - row,
	};
	return { ...block, hits: block.hits ? [fold, ...block.hits] : [fold] };
}

/**
 * `block` with the result's image placeholders linked to their images (on a
 * terminal that draws links): each placeholder, in order, at its first
 * occurrence at or below the previous one.
 */
function linkImagePlaceholders(node: UiNode, cx: PaintContext, block: Block): Block {
	const links = toolProps(node).term?.imageLinks;
	if (!cx.hyperlinks || !links || links.length === 0) return block;
	const rows = [...block.rows];
	let row = 0;
	for (const link of links) {
		for (let index = row; index < rows.length; index++) {
			const at = rows[index]!.indexOf(link.text);
			if (at < 0) continue;
			const text = rows[index]!;
			rows[index] =
				text.slice(0, at) + imageLink(cx, link.text, link.blob, link.source) + text.slice(at + link.text.length);
			row = index + 1;
			break;
		}
	}
	return { ...block, rows };
}

/** The look's rows (a boxed look in its tinted box), without margins; image placeholders linked. */
function paintLook(node: UiNode, cx: PaintContext): Block {
	return linkImagePlaceholders(node, cx, withPictures(node, cx, paintLookRows(node, cx)));
}

function paintLookRows(node: UiNode, cx: PaintContext): Block {
	const look = lookFor(node);
	// An animated look ticks only while its call is pending or running; settled, or a look that does
	// not animate, draws its still frame in the transcript (its spinner never ticks there).
	const moves = look.clocked || (look.animated && isActive(toolProps(node)));
	const still = moves ? cx : withContext(cx, { reduceMotion: true, spinnerInterval: 0 });
	if (look.boxed) {
		const inner = look.paint(node, withContext(still, { width: Math.max(1, cx.width - 2) }));
		if (inner.rows.length === 0) return EMPTY_BLOCK;
		const key = tint(toolProps(node));
		const rows = ["", ...inner.rows.map(row => ` ${row}`), ""].map(row => tintRow(cx.theme, key, row, cx.width));
		return { rows, ...(inner.heading === undefined ? {} : { heading: inner.heading + 1 }) };
	}
	const paddingX = look.inset ? terminalPaddingX() : 0;
	if (paddingX > 0) {
		const pad = " ".repeat(paddingX);
		const inner = look.paint(node, withContext(still, { width: Math.max(1, cx.width - paddingX) }));
		return {
			...inner,
			rows: inner.rows.map(row => (row === "" ? row : pad + row)),
			...(inner.hits ? { hits: inner.hits.map(hit => ({ ...hit, col: hit.col + paddingX })) } : {}),
			...(inner.cursor ? { cursor: { row: inner.cursor.row, col: inner.cursor.col + paddingX } } : {}),
		};
	}
	return look.paint(node, still);
}

defineRolePainter("tool", "omp.tool", paintToolBlock, { prefix: true });

// A streaming write/edit's fold prop reads open before the user opens its full body.
defineRoleWidget(
	"tool",
	"omp.tool",
	{
		mouse(node, mouse, _at, cx, hit) {
			if (
				mouse.action !== "press" ||
				mouse.button !== "left" ||
				hit.toggle !== true ||
				hit.item !== undefined ||
				hit.act !== undefined
			)
				return false;
			const props = toolProps(node);
			if (!props.collapsible) return false;
			cx.emit({ type: "toggle", key: cx.keypath, collapsed: props.term?.expanded === true });
			return true;
		},
	},
	{ prefix: true },
);

/** A group header and its card share one root, preserving the card's allocated height and hits. */
function paintSlot(node: UiNode, cx: PaintContext): Block {
	const children = node.children();
	const last = children.at(-1);
	if (!last) return EMPTY_BLOCK;
	if (children.length === 1) return cx.paint(last, cx.width, cx.height);
	const lastProps = last.props();
	const footer = "role" in lastProps && lastProps.role === "omp.usage.turn" ? cx.paint(last, cx.width) : undefined;
	const bodyNode = footer ? children.at(-2) : last;
	if (!bodyNode) return footer ?? EMPTY_BLOCK;
	const rows: string[] = [];
	const hits: Hit[] = [];
	for (const child of children.slice(0, footer ? -2 : -1)) {
		const head = cx.paint(child, cx.width);
		for (const hit of head.hits ?? []) hits.push({ ...hit, row: hit.row + rows.length });
		rows.push(...head.rows);
	}
	const top = rows.length;
	const body = cx.paint(
		bodyNode,
		cx.width,
		cx.height === undefined ? undefined : Math.max(0, cx.height - top - (footer?.rows.length ?? 0)),
	);
	for (const hit of body.hits ?? []) hits.push({ ...hit, row: hit.row + top });
	rows.push(...body.rows);
	if (footer) {
		for (const hit of footer.hits ?? []) hits.push({ ...hit, row: hit.row + rows.length });
		rows.push(...footer.rows);
	}
	return {
		rows: cx.height === undefined ? rows : rows.slice(0, cx.height),
		...(hits.length > 0 ? { hits } : {}),
		...(body.stable === undefined ? {} : { stable: top + body.stable }),
		...(body.cursor ? { cursor: { row: body.cursor.row + top, col: body.cursor.col } } : {}),
	};
}

defineRolePainter("col", "omp.tool.slot", paintSlot);

/** A nested tool keeps a clickable title while its body opens independently of its activity group. */
defineRolePainter("col", "omp.tool.child", (node, cx): Block => {
	const child = node.children()[0];
	if (!child) return EMPTY_BLOCK;
	const own = node.props();
	const term = "term" in own ? own.term : undefined;
	const nested = term !== null && typeof term === "object" && "nested" in term && term.nested === true;
	const props = toolProps(child);
	// Message cards own their directional heading, disclosure and title hit.
	if (!nested || props.term?.activityCategory === "message") return cx.paint(child, cx.width, cx.height);
	const mark = props.term?.expanded === true ? "▾" : "▸";
	const prefix = `${cx.theme.fg("muted", mark)} `;
	const indent = visibleWidth(prefix);
	if (cx.width <= indent) return cx.paint(child, cx.width, cx.height);
	const block = cx.paint(child, cx.width - indent, cx.height);
	const first = block.rows.findIndex(row => Bun.stripANSI(row).trim().length > 0);
	if (first < 0) return block;
	const rows = block.rows.map((row, index) => `${index === first ? prefix : " ".repeat(indent)}${row}`);
	const hits: Hit[] = (block.hits ?? []).map(hit => ({ ...hit, col: hit.col + indent }));
	if (props.collapsible) hits.push({ row: first, col: 0, width: cx.width, height: 1, node: child, toggle: true });
	return {
		...block,
		rows,
		hits,
		...(block.cursor ? { cursor: { row: block.cursor.row, col: block.cursor.col + indent } } : {}),
	};
});
