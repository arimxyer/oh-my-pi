/** Transcript pictures share the terminal's image sizing and expose only their drawn cell box to clicks. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { imageLabel, type Picture, pictureRows } from "@oh-my-pi/pi-tui/term/painters/image";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { imageSelectItem } from "../transcript/image-links";

/** Paint without resolving a file target: the host writes image bytes only when the user opens it. */
export function paintTranscriptImage(
	node: UiNode,
	cx: PaintContext,
	label = imageLabel(node, cx),
	picture: Picture = node.props() as Picture,
): Block {
	const drawn = pictureRows(picture, cx, { label });
	const rows = drawn?.rows ?? [truncate(label, cx.width)];
	if (!drawn || drawn.state === "fallback" || !picture.blob) return { rows };
	const width = Math.min(drawn.columns, cx.width);
	const height = Math.min(rows.length, cx.height ?? rows.length);
	return {
		rows,
		...(width > 0 && height > 0
			? { hits: [{ row: 0, col: 0, width, height, node, item: imageSelectItem(picture.blob) }] }
			: {}),
	};
}
