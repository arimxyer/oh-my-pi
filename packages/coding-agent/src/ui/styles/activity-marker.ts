import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import type { ToolProps } from "./tools/look";

/** Terminal event identity stays fixed while its state changes treatment. */
export type ActivityCategory = "thinking" | "execution" | "completion" | "notice" | "message" | "history";
export type ActivityState =
	| "pending"
	| "running"
	| "waiting"
	| "success"
	| "error"
	| "warning"
	| "info"
	| "cancelled"
	| "interrupted"
	| "muted";

/** A category glyph centered in three display cells, including custom theme glyphs. */
export function activityGlyph(theme: Theme, category: ActivityCategory): string {
	const key = `activity.${category}`;
	let glyph = theme.symbols.symbol(key);
	const width = visibleWidth(glyph);
	if (width === 0 || width > 3) glyph = presetSymbols("ascii")[key]!;
	const room = 3 - visibleWidth(glyph);
	return " ".repeat(Math.floor(room / 2)) + glyph + " ".repeat(Math.ceil(room / 2));
}

/** Terminal event identity stays fixed while its state changes treatment. */
export function activityMarker(
	cx: PaintContext,
	category: ActivityCategory,
	state: ActivityState,
	animate = true,
): string {
	const slot = activityGlyph(cx.theme, category);
	const color =
		state === "error"
			? "error"
			: state === "warning" || state === "waiting"
				? "warning"
				: state === "success"
					? "success"
					: state === "running" || state === "info"
						? "accent"
						: "muted";
	const pulsing = animate && state === "running" && !cx.reduceMotion && cx.spinnerInterval > 0;
	return cx.theme.fg(color, pulsing && Math.floor(cx.now() / 600) % 2 === 0 ? cx.theme.style("strong", slot) : slot);
}

/** Color is supplementary: unusual outcomes retain an explicit word. */
export function activityLabel(state: ActivityState): string {
	return state === "error"
		? "Failed"
		: state === "waiting"
			? "Waiting"
			: state === "cancelled"
				? "Cancelled"
				: state === "interrupted"
					? "Interrupted"
					: "";
}

/** Frozen snapshots retain the running color without subscribing to the live clock. */
export function activityLead(
	cx: PaintContext,
	category: ActivityCategory,
	state: ActivityState,
	animate = true,
): string {
	const label = activityLabel(state);
	return `${activityMarker(cx, category, state, animate)}${label ? ` ${cx.theme.fg(state === "error" ? "error" : state === "waiting" ? "warning" : "muted", label)}` : ""}`;
}

/** A terminal card status mapped without inferring state from its displayed text. */
export function activityState(status: string | undefined): ActivityState {
	switch (status) {
		case "running":
			return "running";
		case "pending":
			return "pending";
		case "error":
		case "failed":
			return "error";
		case "warning":
			return "warning";
		case "cancelled":
		case "aborted":
			return "cancelled";
		case "interrupted":
			return "interrupted";
		case "waiting":
			return "waiting";
		case "info":
			return "info";
		default:
			return "success";
	}
}

/** Human input is not execution, and cancellation must not look like a failure. */
export function toolActivityState(props: Pick<ToolProps, "name" | "status" | "tone">): ActivityState {
	if (props.status === "cancelled") return "cancelled";
	if (props.status === "error" || props.tone === "error") return "error";
	if (props.status === "running" || props.status === "pending") return props.name === "ask" ? "waiting" : props.status;
	return props.tone === "warning" ? "warning" : "success";
}
