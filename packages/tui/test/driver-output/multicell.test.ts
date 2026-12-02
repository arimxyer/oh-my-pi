import { describe, expect, it } from "bun:test";
import { coveredCells, drawRow } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { joinViewportColumns } from "@oh-my-pi/pi-tui/driver/images/viewport";
import { Vt } from "./vt";

const TITLE = "\x1b]66;s=2;Title\x1b\\";

describe("OSC 66 multicell rows", () => {
	it("skips the covered cells when blanking a row under a scaled span", () => {
		expect(coveredCells([TITLE, ""], 1)).toBe(10);
		expect(coveredCells([TITLE, "", ""], 2)).toBe(0);
		expect(drawRow("", 30, 10)).toBe("\r\x1b[0m\x1b[10C\x1b[K");
		expect(drawRow("", 8, 10)).toBe("\r");
		expect(drawRow("", 30)).toBe("\r\x1b[2K");
		// Padding after the span covers nothing; an indented spacer is still a spacer.
		expect(coveredCells([`  ${TITLE}    `, "  "], 1)).toBe(12);
		expect(drawRow("  \x1b[0m", 30, 12)).toBe("\r\x1b[0m\x1b[12C\x1b[K");
	});

	it("repaints sidebar text beside a scaled heading without erasing its continuation cells", () => {
		const vt = new Vt({ columns: 30, rows: 6 });
		const paint = (text: string) =>
			vt.present({
				viewport: [],
				cursor: null,
				fullscreen: [
					joinViewportColumns(TITLE, "side", 20, 10),
					joinViewportColumns("", text, 20, 10, 10),
					joinViewportColumns("body", "end", 20, 10),
				],
			});
		paint("tools");
		// line() omits multicell trails; use physical cells to exclude the sidebar.
		const heading = Array.from({ length: 2 }, (_, row) =>
			Array.from({ length: 20 }, (_, col) => vt.term.cell(col, row)),
		);
		paint("next");
		expect(
			Array.from({ length: 2 }, (_, row) => Array.from({ length: 20 }, (_, col) => vt.term.cell(col, row))),
		).toEqual(heading);
		expect(vt.term.cell(20, 1)?.ch).toBe("n");
		expect(vt.term.cell(23, 1)?.ch).toBe("t");
		expect(vt.term.cell(24, 1)?.ch).toBe(" ");
	});

	it.each([false, true])("keeps a scaled glyph after repaint (fullscreen=%s)", fullscreen => {
		const vt = new Vt({ columns: 30, rows: 8 });
		const paint = (tail: string) => {
			const rows = [TITLE, "", tail];
			vt.present(fullscreen ? { viewport: [], cursor: null, fullscreen: rows } : { viewport: rows, cursor: null });
			return vt.screen();
		};
		const screen = paint("body");
		const top = screen.findIndex(row => row.includes("T"));
		expect(top).toBeGreaterThanOrEqual(0);
		expect(screen[top + 2]).toBe("body");
		const repainted = paint("next");
		expect(repainted.slice(top, top + 3)).toEqual([screen[top], screen[top + 1], "next"]);
	});
});
