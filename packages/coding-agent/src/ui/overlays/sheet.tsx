/** @jsxImportSource @oh-my-pi/pi-tui */
/** Sheets: Tern draws a screen inside its own titled, sized, anchored `overlay`; terminal rows draw the screen bare. */
import { type Accessor, type JSX, type JSXNode, nativeRendering, type UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import type { OverlayHandle, OverlayOptions } from "../shell/overlays";
import type { Shell } from "../shell/shell";

/** A sheet's `overlay` attributes: its role, head, size and anchor, and handlers kept on the layer. */
export type SheetAttributes = Omit<JSX.IntrinsicElements["overlay"], "children" | "page">;

/** Terminal conversation space above the measured composer and lower dock. */
export interface ComposerLane {
	readonly columns: number;
	readonly rows: number;
	readonly below: number;
}

export function composerLane(shell: Pick<Shell, "rowsBelow" | "contentSize" | "size">): ComposerLane {
	const below = shell.rowsBelow("report") ?? 0;
	return { columns: shell.contentSize().columns, rows: Math.max(0, shell.size().rows - below), below };
}

/** A compact modal above the input, preserving any parent modal's focus owner. */
export function composerRowsSheet(lane: Accessor<ComposerLane>, screen: JSXNode): JSXNode {
	return (
		<overlay
			role="omp.overlay.composer-lane"
			anchor="bottom"
			modal
			term={() => ({ width: "full", columns: lane().columns, lane })}
		>
			{screen}
		</overlay>
	);
}

defineRolePainter("overlay", "omp.overlay.composer-lane", (node, cx) => {
	const child = node.children()[0];
	if (!child) return EMPTY_BLOCK;
	// This role owns the term payload; it never comes from serialized input.
	const props = node.props() as { term: { columns: number; lane: Accessor<ComposerLane> } };
	const block = cx.paint(child, Math.min(cx.width, props.term.columns));
	// Child painting can replace the dock's measurement cache; measure below it afterward.
	const below = props.term.lane().below;
	return !block.rows.length || !below
		? block
		: {
				...block,
				rows: [...block.rows, ...Array<string>(below).fill("")],
			};
});

/** `screen` in its sheet (centered, medium and modal unless `sheet` says otherwise) where Tern draws; as it is in terminal rows. */
export function sheetView(native: boolean, sheet: SheetAttributes, screen: JSXNode): JSXNode {
	if (!native) return screen;
	return (
		<overlay anchor="center" size="md" modal {...sheet}>
			{screen}
		</overlay>
	);
}

/** Mount `screen` as a sheet; focus goes to the screen (or what `options.focus` picks under it), never the sheet. */
export function showSheet(
	shell: Pick<Shell, "native" | "overlays">,
	sheet: SheetAttributes,
	screen: () => JSXNode,
	options?: OverlayOptions,
): OverlayHandle {
	if (!shell.native()) return shell.overlays.show(screen, options);
	const focus = options?.focus ?? true;
	const inner = (root: UiNode): UiNode => root.children()[0] ?? root;
	return shell.overlays.show(() => sheetView(true, sheet, screen()), {
		...options,
		focus: focus === false ? false : focus === true ? inner : root => focus(inner(root)),
	});
}

/** A root role only terminal rows carry (their painter draws the screen); Tern gets the node bare in its sheet. */
export function rowsRole(role: string): Accessor<string | undefined> {
	return () => (nativeRendering() ? undefined : role);
}
