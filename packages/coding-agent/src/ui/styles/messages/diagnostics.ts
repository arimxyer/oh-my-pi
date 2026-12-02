/** Late diagnostics (`card` `omp.diagnostics.late`): the edit/write diagnostics tree, capped while collapsed. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { type FileDiagnostics, parseDiagnostic } from "../../tools/file-common";
import { diagnosticsRows } from "../tools/file-common";
import { paddedText, propsOf, termOf } from "./fill";
import { activityMarker } from "../activity-marker";

function paintLateDiagnostics(node: UiNode, cx: PaintContext): Block {
	const report = termOf<{ diagnostics: FileDiagnostics }>(node).diagnostics;
	if (!report) return { rows: [] };
	const theme = cx.theme;
	const expanded = propsOf<{ collapsed: boolean }>(node).collapsed === false;
	const state = report.errored
		? "error"
		: report.messages.some(message => {
					const diagnostic = parseDiagnostic(message);
					return !diagnostic || diagnostic.severity === "warning";
			  })
			? "warning"
			: "info";
	const tree = diagnosticsRows(
		theme,
		report,
		expanded,
		file => theme.symbols.langIcon(languageFromPath(file)),
		"Late diagnostics",
		activityMarker(cx, "notice", state),
	);
	return { rows: paddedText(tree.join("\n"), cx.width) };
}

defineRolePainter("card", "omp.diagnostics.late", paintLateDiagnostics);
