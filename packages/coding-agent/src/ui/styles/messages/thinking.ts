/**
 * A side answer's thinking (`omp.thinking`, `omp.thinking.live` sections with `term.bodyOnly`): the body alone, in the
 * transcript's thinking style. Terminals never fold it. `assistant.ts` registers both roles and sends those here.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import type { TspMarkdownProps } from "@oh-my-pi/pi-wire";
import { propsOf } from "./fill";

/** Text style of thinking Markdown. */
export const THINKING_TEXT_STYLE = "thinkingText em";

export function paintThinkingBody(node: UiNode, cx: PaintContext): Block {
	const body = node.children().find(child => child.kind === "md");
	const props = body && propsOf<TspMarkdownProps>(body);
	if (!props?.text?.trim()) return EMPTY_BLOCK;
	const { rows } = renderMarkdownFrame(props.text, cx.width, {
		theme: cx.theme,
		textStyle: THINKING_TEXT_STYLE,
		stream: props.stream === true,
		marks: props.marks,
		hyperlinks: cx.hyperlinks,
	});
	return { rows };
}
