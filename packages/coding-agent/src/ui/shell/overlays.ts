/**
 * The overlay stack: pickers, dialogs, sheets and toasts in the layer region.
 *
 * Opening an overlay moves keyboard focus into it (unless it opts out);
 * closing it gives focus back to whatever held it before, if that node is
 * still mounted, else to the shell's default focus (the composer).
 *
 * A layer that hides what it covers (a modal sheet, a terminal fullscreen
 * screen), or a focused dock panel, holds focus requests for nodes beneath
 * it: the latest becomes its return target, so a prompt that asks for the
 * keys meanwhile gets them when the panel closes.
 */
import {
	type Accessor,
	createRoot,
	isModalOverlay,
	type JSXNode,
	structuralEffect,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { mountNode, type ViewEntry, ViewList } from "./views";

/** Options of {@link Overlays.show}. */
export interface OverlayOptions {
	/**
	 * Take keyboard focus: the overlay (default), a node inside it, or none (toasts).
	 * A selector keeps focus on its pick ({@link followFocus}): a rebuild that replaces the pick, or takes it out
	 * of the tree, hands focus to the new pick; focus that moved elsewhere stays there.
	 */
	readonly focus?: boolean | ((root: UiNode) => UiNode);
	/**
	 * Hold focus requests for the views this layer hides until it closes (a terminal fullscreen screen); a
	 * modal `overlay` holds them without it.
	 */
	readonly blockUnderlyingFocus?: boolean;
	/**
	 * Mouse reporting while this screen is on top; omitted overlays inherit the underlying setting.
	 * Read-only text screens that take no pointer input pass `off`: the terminal then selects
	 * their text itself (fullscreen mode's drag tracking would swallow the drag) and its
	 * alternate-scroll wheel arrives as arrow keys.
	 */
	readonly mouse?: MouseTracking;
	/** Runs once when the overlay closes, however it closes. */
	readonly onClose?: () => void;
}

/** An open overlay. */
export interface OverlayHandle {
	readonly node: UiNode;
	readonly closed: boolean;
	/** Close it (idempotent). */
	close(): void;
}

/** The focus operations the stack needs from the surface. */
export interface FocusHost {
	readonly focused: Accessor<UiNode | null>;
	focus(node: UiNode | null): void;
	/** Where focus goes when the node that held it is gone. */
	fallback(): UiNode | null;
}

interface FocusEntry {
	readonly node: UiNode;
	readonly blockUnderlyingFocus: boolean;
	previous: UiNode | null;
	readonly handle: OverlayHandle;
}

interface OverlayEntry extends ViewEntry {
	readonly mouse: MouseTracking | undefined;
	readonly handle: OverlayHandle;
}

/** See the module docs. */
export class Overlays {
	readonly #list = new ViewList<OverlayEntry>();
	readonly #stack: FocusEntry[] = [];
	readonly #focus: FocusHost;

	/** The layer region's nodes, bottom to top (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = this.#list.nodes;

	/** Mouse reporting requested by the foremost screen with an override (reactive). */
	readonly mouse: Accessor<MouseTracking | undefined> = () =>
		this.#list.entries().findLast(entry => entry.mouse !== undefined)?.mouse;

	/** Whether any overlay is open (reactive). */
	readonly open: Accessor<boolean> = () => this.#list.entries().length > 0;

	constructor(focus: FocusHost) {
		this.#focus = focus;
	}

	/** Move focus to `node`, or make it the return target of the lowest layer above it that holds focus requests. */
	focus(node: UiNode | null): void {
		const cover = untrack(() => {
			let found: FocusEntry | undefined;
			for (let i = this.#stack.length - 1; i >= 0; i--) {
				const entry = this.#stack[i]!;
				if (node && (node === entry.node || within(node, entry.node))) break;
				if (entry.blockUnderlyingFocus || isModalOverlay(entry.node)) found = entry;
			}
			return found;
		});
		if (cover) cover.previous = node;
		else this.#focus.focus(node);
	}

	/** Mount an overlay on top; `factory` must build exactly one node. */
	show(factory: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		const view = mountNode(factory, "An overlay");
		return this.#register(view.node, options, view);
	}

	/** Hold focus in an already mounted panel without moving it into the layer region. */
	captureFocus(node: UiNode, options?: Pick<OverlayOptions, "onClose">): OverlayHandle {
		return this.#register(node, { ...options, blockUnderlyingFocus: true });
	}

	#register(node: UiNode, options?: OverlayOptions, view?: ViewEntry): OverlayHandle {
		let closed = false;
		let stopFocus: (() => void) | undefined;
		let layer: OverlayEntry | undefined;
		const handle: OverlayHandle = {
			node,
			get closed() {
				return closed;
			},
			close: () => {
				if (closed) return;
				closed = true;
				const holder = this.#focus.focused();
				const held = holder !== null && (holder === node || within(holder, node));
				stopFocus?.();
				const previous = entry.previous;
				// A layer that outlives this one inherits its return target, not its disposed focus node.
				for (const other of this.#stack) {
					const target = other.previous;
					if (other !== entry && target && (target === node || within(target, node))) {
						other.previous = previous;
					}
				}
				this.#stack.splice(this.#stack.indexOf(entry), 1);
				if (layer) this.#list.remove(layer);
				if (held) this.#focus.focus(previous && !previous.disposed ? previous : this.#focus.fallback());
				options?.onClose?.();
			},
		};
		const entry: FocusEntry = {
			node,
			handle,
			blockUnderlyingFocus: options?.blockUnderlyingFocus ?? false,
			previous: this.#focus.focused(),
		};
		this.#stack.push(entry);
		if (view) {
			layer = { ...view, handle, mouse: options?.mouse };
			this.#list.push(layer);
		}
		const focus = options?.focus ?? true;
		if (focus === true) this.#focus.focus(node);
		else if (focus) stopFocus = followFocus(node, focus, this.#focus);
		return handle;
	}

	/** The topmost open overlay. */
	top(): OverlayHandle | undefined {
		return this.#list.peek().at(-1)?.handle;
	}

	/** Move open overlay `handle` to the top of the stack, as it is (focus untouched). */
	raise(handle: OverlayHandle): void {
		const index = this.#stack.findIndex(entry => entry.handle === handle);
		if (index < 0 || index === this.#stack.length - 1) return;
		this.#stack.push(this.#stack.splice(index, 1)[0]!);
		const entry = this.#list.peek().find(candidate => candidate.handle === handle);
		if (entry) this.#list.move(entry);
	}

	/** Close every overlay and focus capture, topmost first. */
	closeAll(): void {
		for (const entry of this.#stack.toReversed()) entry.handle.close();
	}
}

/**
 * Focus what `select` picks under `root`, then keep following it: the selector re-runs whenever the nodes it read
 * change, and a new pick takes focus while the previous pick still holds it. A pick that was replaced, or only taken
 * out of the tree, would otherwise keep focus on a node no key reaches; focus another view or node took is left
 * alone. Returns the stop.
 */
export function followFocus(
	root: UiNode,
	select: (root: UiNode) => UiNode,
	host: Pick<FocusHost, "focused" | "focus">,
): () => void {
	return createRoot(dispose => {
		let target: UiNode | undefined;
		structuralEffect(() => {
			const next = select(root);
			if (next !== target && (!target || untrack(host.focused) === target)) host.focus(next);
			target = next;
		});
		return dispose;
	});
}

/** Whether `node` is a descendant of `root` (a node inside an overlay's tree). */
export function within(node: UiNode, root: UiNode): boolean {
	const stack = [...root.children()];
	while (stack.length > 0) {
		const next = stack.pop()!;
		if (next === node) return true;
		stack.push(...next.children());
	}
	return false;
}
