/** The terminal session report: themed groups and a context meter inside a scrolling box. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, visibleWidth, wrap, wrapBeside } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import type { ReportSection, SessionContextUsage } from "../../overlays/panels/session-info";
import { bindingGlyph, boxRows, selectNavGlyphs, termOf } from "./common";
import type { ReportGeometry } from "./report-panel";

interface InfoTerm {
	readonly report: readonly ReportSection[];
	readonly context?: SessionContextUsage;
	readonly rows: number;
	readonly offset: number;
	readonly geometry: ReportGeometry;
}

/** Rows around the body: top border, rule, hint, bottom border. */
const CHROME = 4;

const SECTION_ICONS: Readonly<Record<string, string>> = {
	Identity: "session",
	"Context window": "context",
	Modes: "job",
	Provider: "model",
	Messages: "input",
	Tokens: "tokens",
	"Prompt Cache": "cache",
	Cost: "cost",
	"LSP Servers": "server",
	"MCP Servers": "server",
};

function heading(theme: Theme, head: string, width: number): string[] {
	const glyph = theme.symbols.icon(SECTION_ICONS[head] ?? "") || theme.symbols.symbol("md.bullet");
	const title = theme.style("accent strong", `${glyph} ${sanitizeDisplaySingleLine(head)}`);
	const room = width - visibleWidth(title) - 1;
	return room > 0 ? [`${title} ${theme.fg("border", theme.symbols.box.horizontal.repeat(room))}`] : wrap(title, width);
}

/** Keep report status colors; add semantic styling to its otherwise unstyled values. */
function valueStyle(head: string | undefined, key: string, text: string): string {
	if (key === "File" || key === "Local") return "path";
	if (/^(?:active|enabled|on|connected|ready)\b/.test(text)) return "success";
	if (/^(?:error|failed)\b/.test(text)) return "error";
	if (/^(?:connecting|pending|expired)\b/.test(text)) return "warning";
	if (/^(?:inactive|disabled|off|unavailable)\b/.test(text)) return "muted";
	if ((head === "Messages" || head === "Tokens" || head === "Cost") && /^[$€£]?\d[\d,.]*(?:%|\b)/.test(text))
		return head === "Cost" ? "success" : "num";
	return "text";
}

function contextRows(theme: Theme, usage: SessionContextUsage, width: number): string[] {
	const tone = usage.percent >= 90 ? "error" : usage.percent >= 70 ? "warning" : "success";
	const used = theme.style("num", usage.tokens.toLocaleString("en-US"));
	const total = theme.style("num", usage.contextWindow.toLocaleString("en-US"));
	const percent = theme.style(`${tone} strong`, `${Math.round(usage.percent)}%`);
	const cells = Math.max(1, Math.min(40, width));
	const filled = Math.round(Math.min(1, Math.max(0, usage.percent / 100)) * cells);
	return [
		...heading(theme, "Context window", width),
		...wrap(`${theme.fg("dim", "Tokens:")} ${used} ${theme.fg("dim", "/")} ${total}  ${percent}`, width),
		theme.fg(tone, theme.symbols.symbol("progress.filled").repeat(filled)) +
			theme.fg("dim", theme.symbols.symbol("progress.empty").repeat(cells - filled)),
	];
}

function reportRows(theme: Theme, term: Partial<InfoTerm>, width: number): string[] {
	const rows: string[] = [];
	const context = term.context && term.context.contextWindow > 0 ? term.context : undefined;
	let shownContext = false;
	const addContext = () => {
		if (!context || shownContext) return;
		if (rows.length > 0) rows.push("");
		rows.push(...contextRows(theme, context, width));
		shownContext = true;
	};
	for (const section of term.report ?? []) {
		if (section.head !== undefined) addContext();
		if (rows.length > 0) rows.push("");
		rows.push(...heading(theme, section.head ?? "Identity", width));
		const indent = width >= 12 ? "  " : "";
		const labelWidth = Math.min(
			24,
			Math.floor(width / 3),
			section.entries.reduce(
				(widest, entry) =>
					"key" in entry ? Math.max(widest, visibleWidth(sanitizeDisplaySingleLine(entry.key)) + 1) : widest,
				0,
			),
		);
		for (const entry of section.entries) {
			const style = "key" in entry ? valueStyle(section.head, entry.key, entry.text.trim()) : "muted";
			const spans = "key" in entry ? entry.value : entry.line;
			let value = spans.map(span => theme.style(span.s ?? style, sanitizeDisplaySingleLine(span.t))).join("");
			if (!("key" in entry)) {
				rows.push(...wrapBeside(indent, value, width));
				continue;
			}
			const label = `${sanitizeDisplaySingleLine(entry.key)}:`;
			if (section.head === "Cost" && entry.key === "Total" && /^\d/.test(entry.text.trim())) {
				value = theme.fg(style, "$") + value;
			}
			if (visibleWidth(label) <= labelWidth) {
				rows.push(...wrapBeside(`${indent}${theme.fg("dim", padTo(label, labelWidth))} `, value, width));
			} else {
				rows.push(...wrapBeside(indent, `${theme.fg("dim", label)} ${value}`, width));
			}
		}
	}
	addContext();
	return rows;
}

defineRolePainter("col", "omp.info", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 6) return EMPTY_BLOCK;
	const term = termOf<InfoTerm>(node);
	const inner = cx.width - 4;
	const viewport = Math.max(1, (term.rows ?? 24) - CHROME);
	let body = reportRows(theme, term, inner);
	let maxOffset = 0;
	if (body.length > viewport) {
		body = reportRows(theme, term, inner - 1);
		const total = body.length;
		maxOffset = total - viewport;
		const start = Math.max(0, Math.min(term.offset ?? 0, maxOffset));
		const thumb = Math.max(1, Math.round((viewport * viewport) / total));
		const at = Math.round((start / maxOffset) * (viewport - thumb));
		body = body.slice(start, start + viewport).map((row, i) => {
			const rail = theme.symbols.box.vertical;
			const bar = i >= at && i < at + thumb ? theme.style("accent inverse", rail) : theme.fg("dim", rail);
			return `${padTo(row, inner - 1)}${bar}`;
		});
	}
	if (term.geometry) term.geometry.maxOffset = maxOffset;
	const box = theme.symbols.box;
	const rows = boxRows(
		theme,
		"Session Info",
		[
			...body,
			"\u0000",
			theme.fg(
				"dim",
				`${selectNavGlyphs(theme)} scroll${theme.symbols.symbol("sep.dot")}${bindingGlyph("tui.select.cancel", "escape", theme)} close`,
			),
		],
		cx.width,
	);
	const ruleAt = rows.findIndex(row => row.includes("\u0000"));
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(cx.width - 2)}${box.teeLeft}`);
	return { rows };
});
