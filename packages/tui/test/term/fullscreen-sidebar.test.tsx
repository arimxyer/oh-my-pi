/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, it } from "bun:test";
import { createSurface, signal, type JSXNode, type Surface } from "@oh-my-pi/pi-tui";
import { TermBackend, type TerminalSidebar } from "@oh-my-pi/pi-tui/term/backend";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget, nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { createTestTerminal, type TestTerminal, type TestTerminalOptions } from "@oh-my-pi/pi-tui/testing/terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { Vt } from "../driver-output/vt";
import { FakeDriver } from "../helpers/ttui1";

let term: TestTerminal | undefined;
let side: Surface | undefined;

afterEach(() => {
	term?.dispose();
	side?.dispose();
	term = undefined;
	side = undefined;
});

// An app role owns its viewport and scroll state, including blank rows.
defineRolePainter("col", "test.sidebar.viewport", (node, cx) => {
	const offset = nodeState(node, "offset", () => 0)();
	const height = cx.height ?? 1;
	return {
		rows: [`S${offset}`, ...Array<string>(Math.max(0, height - 1)).fill("")],
		hits: [{ node, row: 0, col: 0, width: cx.width, height, act: "open" }],
	};
});
defineRoleWidget("col", "test.sidebar.viewport", {
	mouse: (_node, mouse, _at, cx) => {
		if (mouse.action !== "press" || !mouse.button.startsWith("wheel-")) return false;
		cx.state("offset", () => 0).update(n => Math.max(0, n + (mouse.button === "wheel-up" ? 1 : -1)));
		return true;
	},
});

defineRolePainter("col", "test.sidebar.clipped", (node, cx) => ({
	rows: Array<string>((cx.height ?? 1) + 2).fill("X"),
	cursor: { row: cx.height ?? 1, col: cx.width },
	hits: [{ node, row: -1, col: -1, width: cx.width + 2, height: (cx.height ?? 1) + 2, act: "open" }],
}));

defineRolePainter("overlay", "test.sidebar.sheet", (_node, cx) => ({
	rows: ["S".repeat(cx.width), "S".repeat(cx.width)],
}));

function sidebar(node: JSXNode, width = 6): TerminalSidebar {
	side = createSurface(() => ({ main: node }));
	return { nodes: side.main(), width };
}

function open(options: TestTerminalOptions = {}, dock: JSXNode = <rows lines={["> draft"]} />): TestTerminal {
	return (term = createTestTerminal(
		() => ({ main: <rows lines={Array.from({ length: 16 }, (_, i) => `line ${i}`)} />, dock }),
		{
			columns: 24,
			rows: 6,
			screen: () => "fullscreen",
			separator: () => 0,
			scrollbar: () => false,
			wheelLines: () => 2,
			...options,
		},
	));
}

const mouse = (t: TestTerminal, col: number, row = 0, button: "wheel-up" | "left" = "wheel-up") =>
	t.mouse({ row, col, button, action: "press", mods: [] });
const left = (t: TestTerminal, width = 18) => t.screen().map(row => row.slice(0, width).trimEnd());

it("toggles a full-height right region beside both transcript and composer, retaining the reading anchor", () => {
	const region = sidebar(<rows lines={["SIDE", "", "", "", "", "BOTTOM"]} />);
	const enabled = signal(false);
	const t = open({ sidebar: () => (enabled() ? region : undefined) });
	t.backend.scroll("start");
	t.render();
	const first = t.screen()[0];
	enabled.set(true);
	t.render();
	expect(left(t)[0]).toBe(first);
	expect(t.screen()[0]?.slice(18)).toBe("SIDE");
	expect(t.screen()[5]).toBe("> draft           BOTTOM");
	enabled.set(false);
	t.render();
	expect(t.screen()[0]).toBe(first);
	expect(t.screen()[5]).toBe("> draft");
	expect(t.history()).toEqual([]);
});

it("keeps sidebar cells fixed through every unsynchronized scrolling step", () => {
	const sidebarRows = ["A", "B", ...Array<string>(8).fill("")];
	const region = sidebar(<rows lines={sidebarRows} />);
	const body = signal(Array.from({ length: 10 }, (_, row) => `L${row}`));
	const surface = createSurface(() => ({ main: <rows lines={body} /> }));
	const driver = new FakeDriver();
	driver.columns = 16;
	driver.rows = 10;
	driver.capabilities = { ...driver.capabilities, synchronizedOutput: false };
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => PLAIN_THEME,
		screen: () => "fullscreen",
		sidebar: () => region,
		scrollbar: () => false,
		frameInterval: 0,
	});
	const vt = new Vt({ columns: 16, rows: 10, sync: false });
	try {
		backend.start();
		vt.present(driver.frames.at(-1)!);
		body.set(Array.from({ length: 10 }, (_, row) => `L${row + 1}`));
		backend.renderNow();
		const { screens } = vt.presentObserved(driver.frames.at(-1)!);
		for (const screen of screens) {
			expect(screen.map(row => row.slice(10).trimEnd())).toEqual(sidebarRows);
		}
		expect(vt.screen().map(row => row.slice(0, 10).trimEnd())).toEqual(body());
	} finally {
		backend.stop();
		surface.dispose();
		vt.writer.stop();
	}
});

it("restores an anchored reading position after sidebar-driven text reflow", () => {
	const region = sidebar(<rows lines={["SIDE"]} />, 8);
	const enabled = signal(false);
	const body = "...!?+=_[]ABCDEFGHIJklmnopqrstUVWXYZ".repeat(5);
	term = createTestTerminal(
		() => ({
			main: <text text={body} />,
			dock: <rows lines={["> draft"]} />,
		}),
		{
			columns: 20,
			rows: 5,
			screen: () => "fullscreen",
			scrollbar: () => false,
			sidebar: () => (enabled() ? region : undefined),
		},
	);
	term.backend.scroll("start");
	term.backend.scroll(2);
	term.render();
	const before = term.screen()[0];
	enabled.set(true);
	term.render();
	expect(term.screen()[0]?.slice(0, 12)).toBe(body.slice(36, 48));
	enabled.set(false);
	term.render();
	expect(term.screen()[0]).toBe(before);
});

it("lets the app control resize eligibility and reacts to new nodes and widths", () => {
	const region = sidebar(<rows lines={["SIDE"]} />);
	const columns = signal(24);
	const width = signal(6);
	const nodes = signal(region.nodes);
	const t = open({ sidebar: () => (columns() >= 20 ? { nodes: nodes(), width: width() } : undefined) });
	t.backend.scroll("start");
	t.render();
	columns.set(19);
	t.resize(19, 6);
	expect(t.screen()[0]).toBe("line 0");
	columns.set(25);
	width.set(8);
	t.resize(25, 6);
	expect(t.screen()[0]?.slice(17)).toBe("SIDE");
	nodes.set([]);
	t.render();
	expect(t.screen()[0]).toBe("line 0");
});

it("rejects invalid widths and clamps a requested region to the physical screen", () => {
	const region = sidebar(<text text="SIDE" />);
	const width = signal(Number.NaN);
	const t = open({ sidebar: () => ({ ...region, width: width() }) });
	for (const value of [Number.NaN, Infinity, -2, 0, 0.5]) {
		width.set(value);
		t.render();
		expect(t.screen().some(row => row.includes("SIDE"))).toBe(false);
	}
	width.set(100);
	t.render();
	expect(t.screen()[0]?.slice(1)).toBe("SIDE");
	t.resize(1, 6);
	expect(t.screen().some(row => row.includes("SIDE"))).toBe(false);
});

it("rewraps the composer and caret at the left width, then restores the full-width draft", () => {
	const region = sidebar(<rows lines={["SIDE"]} />, 8);
	const enabled = signal(true);
	const draft = "abcdefghijklmnopqrstu";
	const t = open({ sidebar: () => (enabled() ? region : undefined) }, <editor text={draft} cursor={draft.length} />);
	t.focus(t.surface.dock()[0]!);
	const splitCaret = t.cursor();
	expect(splitCaret?.row).toBe(5);
	expect(splitCaret?.col).toBeLessThan(16);
	expect(t.screen()[4]?.slice(0, 16)).toBe("abcdefghijklmnop");
	enabled.set(false);
	t.render();
	expect(t.screen()[5]).toContain(draft);
	expect(t.cursor()?.col).toBeGreaterThan(splitCaret?.col ?? 0);
});

it("routes wheel and clicks to their lane, including blank sidebar rows, while keeping transcript drag capture", () => {
	const actions: string[] = [];
	const copied: string[] = [];
	const region = sidebar(<col role="test.sidebar.viewport" onAction={act => actions.push(act)} />);
	const t = open({ sidebar: () => region, copySelection: text => copied.push(text) });
	const before = left(t);
	mouse(t, 20, 4);
	expect(t.screen()[0]?.slice(18)).toBe("S1");
	expect(left(t)).toEqual(before);
	mouse(t, 20, 5, "left");
	expect(actions).toEqual(["open"]);
	mouse(t, 1);
	expect(left(t)[0]).not.toBe(before[0]);
	t.mouse({ action: "press", row: 0, col: 0, button: "left", mods: [] });
	t.mouse({ action: "drag", row: 0, col: 20, button: "left", mods: [] });
	t.mouse({ action: "release", row: 0, col: 20, button: "left", mods: [] });
	expect(copied).toHaveLength(1);
	expect(copied[0]).toMatch(/^line \d+$/);
});

it("clips oversized hits and cursors, and routes keys only through displayed sidebar roots", () => {
	const actions: string[] = [];
	const keys: string[] = [];
	side = createSurface(() => ({
		main: [
			<col
				role="test.sidebar.clipped"
				onAction={act => actions.push(act)}
				onKey={key => {
					keys.push(key.id);
					return true;
				}}
			/>,
			<col
				onKey={key => {
					keys.push(`hidden:${key.id}`);
					return true;
				}}
			/>,
		],
	}));
	const roots = side.main();
	const t = open({ sidebar: () => ({ nodes: roots, width: 6 }) });
	expect(t.cursor()).toBeNull();
	mouse(t, 17, 0, "left");
	mouse(t, 18, -1, "left");
	mouse(t, 18, 6, "left");
	expect(actions).toEqual([]);
	mouse(t, 18, 5, "left");
	expect(actions).toEqual(["open"]);
	t.focus(roots[0]!);
	t.press("x");
	t.focus(roots[1]!);
	t.press("y");
	expect(keys).toEqual(["x"]);
});

it("blocks transcript wheel and selection over sidebar padding without a widget hit", () => {
	const region = sidebar(<rows lines={["SIDE"]} />);
	const t = open({ sidebar: () => region });
	const before = left(t);
	mouse(t, 22, 4);
	mouse(t, 22, 0, "left");
	t.mouse({ action: "release", row: 0, col: 22, button: "left", mods: [] });
	expect(left(t)).toEqual(before);
	expect(t.backend.copySelection()).toBe(false);
});

it("keeps the find bar inside the left lane without consuming sidebar mouse input", () => {
	const region = sidebar(<col role="test.sidebar.viewport" />);
	const t = open({ sidebar: () => region });
	expect(t.backend.openSearch()).toBe(true);
	t.type("line");
	expect(t.cursor()?.col).toBeLessThan(18);
	expect(t.screen()[0]?.slice(18)).toBe("S0");
	const before = left(t);
	mouse(t, 20, 4);
	expect(t.screen()[0]?.slice(18)).toBe("S1");
	expect(left(t)).toEqual(before);
	mouse(t, 1);
	expect(left(t)[0]).not.toBe(before[0]);
	t.press("escape");
	expect(t.screen().at(-1)?.slice(0, 18).trimEnd()).toBe("> draft");
});

it("does not show the sidebar on fullscreen pages, inline frames, or shutdown flush", () => {
	const region = sidebar(<rows lines={["SIDE"]} />);
	const page = signal(false);
	const mode = signal<"fullscreen" | "inline">("fullscreen");
	term = createTestTerminal(
		() => ({
			main: <text text={"abcdefghijklmnopqrstuvwx"} />,
			dock: <rows lines={["> draft"]} />,
			layer: () =>
				page() ? (
					<overlay size="full">
						<rows lines={["PAGE"]} />
					</overlay>
				) : undefined,
		}),
		{ columns: 24, rows: 6, screen: mode, sidebar: () => region, scrollbar: () => false },
	);
	page.set(true);
	term.render();
	expect(term.screen().some(row => row.includes("SIDE"))).toBe(false);
	page.set(false);
	mode.set("inline");
	term.render();
	expect(term.screen().some(row => row.includes("SIDE"))).toBe(false);
	mode.set("fullscreen");
	term.render();
	term.backend.flush();
	expect(term.fullscreen()).toBeUndefined();
	expect(term.history().map(row => Bun.stripANSI(row))).toEqual(["abcdefghijklmnopqrstuvwx"]);
	expect(term.screen()).toEqual(["> draft"]);
});

it("translates a sidebar field caret and routes edit events only while its roots are displayed", () => {
	const draft = signal("hi");
	const caret = signal(2);
	const enabled = signal(true);
	const region = sidebar(
		<col>
			<rows lines={["HEAD"]} />
			<input
				text={draft}
				cursor={caret}
				onEdit={edit => {
					draft.update(text => text.slice(0, edit.from) + edit.text + text.slice(edit.to));
					caret.set(edit.cursor);
				}}
			/>
		</col>,
	);
	const field = region.nodes[0]!.children()[1]!;
	const t = open({ sidebar: () => (enabled() ? region : undefined) });
	t.focus(field);
	expect(t.cursor()).toEqual({ row: 1, col: 20 });
	t.type("x");
	t.paste("yz");
	expect(draft()).toBe("hixyz");
	enabled.set(false);
	t.render();
	t.type("q");
	t.paste("not displayed");
	expect(draft()).toBe("hixyz");
});

it.each([4, 18])("places a %s-column sheet at its physical columns on a scaled-heading continuation", width => {
	const region = sidebar(<rows lines={["SIDE", "tools"]} />, 10);
	const shown = signal(false);
	term = createTestTerminal(
		() => ({
			main: <rows lines={["\x1b]66;s=2;Title\x1b\\", "", "body"]} />,
			dock: <rows lines={["> draft"]} />,
			layer: () => (shown() ? <overlay role="test.sidebar.sheet" term={{ width, anchor: "top" }} /> : undefined),
		}),
		{ columns: 30, rows: 6, screen: () => "fullscreen", sidebar: () => region, scrollbar: () => false },
	);
	const vt = new Vt({ columns: 30, rows: 6 });
	vt.present({ viewport: [], cursor: null, fullscreen: term.rows() });
	// line() omits wide trails, so character offsets are not physical screen columns.
	const before = Array.from({ length: 6 }, (_, row) => Array.from({ length: 30 }, (_, col) => vt.term.cell(col, row)));
	const heading = before.slice(0, 2).map(row => row.slice(0, 10));
	shown.set(true);
	term.render();
	vt.present({ viewport: [], cursor: null, fullscreen: term.rows() });
	const left = Math.floor((30 - width) / 2);
	expect(vt.term.cell(left, 1)?.ch).toBe("S");
	expect(vt.term.cell(left + width - 1, 1)?.ch).toBe("S");
	if (left >= 10)
		expect(
			Array.from({ length: 2 }, (_, row) => Array.from({ length: 10 }, (_, col) => vt.term.cell(col, row))),
		).toEqual(heading);
	shown.set(false);
	term.render();
	vt.present({ viewport: [], cursor: null, fullscreen: term.rows() });
	expect(
		Array.from({ length: 6 }, (_, row) => Array.from({ length: 30 }, (_, col) => vt.term.cell(col, row))),
	).toEqual(before);
});
