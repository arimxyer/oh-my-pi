/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, type JSXNode, resolveChildren } from "@oh-my-pi/pi-tui";
import { defineRolePainter, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeJsonSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { SymbolPreset } from "@oh-my-pi/pi-tui/theme/schema";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { activityGlyph } from "../../../src/ui/styles/activity-marker";
import { ActivityBranch } from "../../../src/ui/transcript/activity-tree";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { asyncResultRows } from "../../../src/ui/transcript/messages/async-cards";
import { NoticeLine, StatusBlock } from "../../../src/ui/transcript/messages/notices";
import { BranchSummaryBlock } from "../../../src/ui/transcript/messages/summaries";
import "../../../src/ui/styles/messages";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/exec-run";

function render(
	view: () => JSXNode,
	options: {
		preset?: SymbolPreset;
		activityPreset?: SymbolPreset;
		width?: number;
		now?: number;
		reduceMotion?: boolean;
		spinnerInterval?: number;
		overrides?: Readonly<Record<string, string>>;
		styled?: boolean;
	} = {},
): string[] {
	const theme = createTheme(
		{
			...loadThemeJsonSync("dark"),
			symbols: { preset: options.preset ?? "ascii", overrides: options.overrides },
		},
		{ activitySymbolPreset: options.activityPreset },
	);
	return createRoot(dispose => {
		try {
			const node = resolveChildren(view())()[0]!;
			return paintNode(staticEnvironment(theme, options), node, options.width ?? 80).rows.map(row =>
				options.styled ? row : Bun.stripANSI(row),
			);
		} finally {
			dispose();
		}
	});
}

describe("unified terminal activity markers", () => {
	test("event faces keep six distinct categories without status-only badges", () => {
		const faces: [string, () => JSXNode][] = [
			[
				"[T]",
				() => (
					<section role="omp.thinking" collapsed>
						<text text="Thought for 2s" />
					</section>
				),
			],
			[
				"[X]",
				() => <tool role="omp.tool.custom" name="custom" title="Run" status="done" term={{ compact: "bare" }} />,
			],
			["[C]", () => <StatusBlock rows={asyncResultRows({ jobId: "build", status: "completed" })} />],
			["[i]", () => <NoticeLine tone="warning" message="Review this" />],
			["[M]", () => <card role="omp.advisor" term={{ notes: [] }} />],
			["[H]", () => <BranchSummaryBlock summary="Earlier branch work" expanded={false} />],
		];
		faces.push([
			"[i]",
			() => (
				<card role="omp.custom" head="Fallback" collapsed term={{ tag: "Fallback", border: "dim" }}>
					<md text="Generic message" />
				</card>
			),
		]);
		for (const [marker, face] of faces) {
			const text = render(face).join("\n");
			expect(text).toContain(marker);
			for (const badge of ["[+]", "[-]", "[~]", "[ ]"]) expect(text).not.toContain(badge);
		}
	});

	test("failure, cancellation and human waiting remain readable without color", () => {
		for (const [status, name, label] of [
			["error", "custom", "Failed"],
			["cancelled", "custom", "Cancelled"],
			["running", "ask", "Waiting"],
		] as const) {
			const text = render(() => (
				<tool role="omp.tool.custom" name={name} title="Action" status={status} term={{ compact: "bare" }} />
			)).join("\n");
			expect(text).toContain(`[X] ${label}`);
			expect(text).toContain("Action");
		}
		const failure = render(() => <StatusBlock rows={asyncResultRows({ jobId: "build", status: "failed" })} />).join(
			"\n",
		);
		expect(failure).toContain("[C] Failed Background job failed");
		const cancellation = render(() => (
			<StatusBlock rows={asyncResultRows({ jobId: "build", status: "cancelled" })} />
		)).join("\n");
		expect(cancellation).toContain("[C] Cancelled Background job cancelled");
	});

	test("Nerd, Unicode and ASCII markers reserve three cells and honor custom wide glyphs", () => {
		const view = () => (
			<tool role="omp.tool.custom" name="custom" title="Run" status="done" term={{ compact: "bare" }} />
		);
		for (const preset of ["nerd", "unicode", "ascii"] as const) {
			const row = render(view, { preset })[0]!;
			expect(visibleWidth(row.slice(0, row.indexOf("Run")))).toBe(4);
		}
		const wide = render(view, { overrides: { "activity.execution": "界" } })[0]!;
		expect(visibleWidth(wide.slice(0, wide.indexOf("Run")))).toBe(4);
		const invalid = render(view, { overrides: { "activity.execution": "too wide" } })[0]!;
		expect(invalid).toStartWith("[X] Run");
	});

	test("activity-only presets select all categories without changing global icons or status colors", () => {
		const json = {
			...loadThemeJsonSync("dark"),
			symbols: { preset: "unicode" as const, overrides: { "activity.message": "界", "tool.irc": "@" } },
		};
		const inherited = createTheme(json);
		expect(activityGlyph(inherited, "message")).toBe("界 ");
		for (const activitySymbolPreset of ["nerd", "unicode", "ascii"] as const) {
			const theme = createTheme(json, { activitySymbolPreset });
			expect(theme.symbols.preset).toBe("unicode");
			expect(theme.symbols.symbol("tool.irc")).toBe("@");
			expect(theme.symbols.spinnerFrames).toEqual(inherited.symbols.spinnerFrames);
			for (const category of ["thinking", "execution", "completion", "notice", "message", "history"] as const) {
				const glyph = activityGlyph(theme, category);
				expect(glyph.trim()).toBe(presetSymbols(activitySymbolPreset)[`activity.${category}`]!);
				expect(visibleWidth(glyph)).toBe(3);
			}
			for (const [status, name, color] of [
				["running", "custom", "accent"],
				["done", "custom", "success"],
				["error", "custom", "error"],
				["running", "ask", "warning"],
				["cancelled", "custom", "muted"],
			] as const) {
				const row = render(
					() => <tool role="omp.tool.custom" name={name} title="Run" status={status} term={{ compact: "bare" }} />,
					{ preset: "unicode", activityPreset: activitySymbolPreset, now: 600, styled: true },
				)[0]!;
				expect(row).toStartWith(theme.fg(color, activityGlyph(theme, "execution")));
			}
		}
	});

	test("narrow nested rows retain the viewport bound in every symbol preset", () => {
		for (const preset of ["nerd", "unicode", "ascii"] as const) {
			for (const width of [1, 3, 4, 8, 20]) {
				const rows = render(
					() => (
						<ActivityBranch edge={() => "last"}>
							<col role="omp.tool.child" term={{ nested: true }}>
								<tool
									role="omp.tool.custom"
									name="custom"
									title="Action with a long name"
									status="error"
									term={{ compact: "bare" }}
								/>
							</col>
						</ActivityBranch>
					),
					{ preset, width },
				);
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			}
		}
	});

	test("nested tool geometry keeps body targets, cursor and heading under the disclosure", () => {
		defineRolePainter("tool", "test.activity.geometry", (node, cx) => ({
			rows: [truncate("Head", cx.width), truncate("Body content wraps within its allocated width", cx.width)],
			heading: 1,
			hits: [{ row: 1, col: 1, width: 2, height: 1, node, item: "body" }],
			cursor: { row: 1, col: 1 },
		}));
		const theme = createTheme(loadThemeJsonSync("dark"));
		for (const width of [12, 20, 80]) {
			createRoot(dispose => {
				try {
					const node = resolveChildren(
						<ActivityBranch edge={() => "branch"}>
							<col role="omp.tool.child" term={{ nested: true }}>
								<tool role="test.activity.geometry" name="custom" collapsible />
							</col>
						</ActivityBranch>,
					)()[0]!;
					const block = paintNode(staticEnvironment(theme), node, width);
					const rows = block.rows.map(row => Bun.stripANSI(row));
					const body = rows[1]!.indexOf("Body");
					expect(body).toBe(rows[0]!.indexOf("Head"));
					expect(block.cursor).toEqual({ row: 1, col: body + 1 });
					expect(block.hits?.find(hit => hit.item === "body")).toMatchObject({ row: 1, col: body + 1 });
					expect(block.hits?.find(hit => hit.toggle)).toMatchObject({ row: 0, col: 0, width });
					expect(block.heading).toBe(1);
					for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				} finally {
					dispose();
				}
			});
		}
	});

	test("thought headers and wrapped bodies stay within narrow activity branches", () => {
		for (const preset of ["nerd", "unicode", "ascii"] as const) {
			for (const width of [1, 3, 4, 8, 20, 80]) {
				const rows = render(
					() => (
						<ActivityBranch edge={() => "last"}>
							<section role="omp.thinking">
								<text text="Thought for 2s" />
								<md text="Choose a clear path through these long words." />
							</section>
						</ActivityBranch>
					),
					{ preset, width },
				);
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				if (width >= 20) {
					const body = rows.find(row => row.includes("Choose"))!;
					const header = rows[0]!;
					expect(visibleWidth(body.slice(0, body.indexOf("Choose")))).toBe(
						visibleWidth(header.slice(0, header.indexOf("▾"))) + 2,
					);
				}
			}
		}
	});

	test("running motion preserves the category shape with static motion fallbacks", () => {
		const view = () => (
			<tool role="omp.tool.custom" name="custom" title="Run" status="running" term={{ compact: "bare" }} />
		);
		const initial = render(view, { now: 0 });
		expect(render(view, { now: 600 })).toEqual(initial);
		expect(render(view, { now: 600, reduceMotion: true })).toEqual(initial);
		expect(render(view, { now: 600, spinnerInterval: 0 })).toEqual(initial);
		const steady = render(view, { now: 600, styled: true });
		expect(render(view, { now: 0, styled: true })).not.toEqual(steady);
		expect(render(view, { now: 0, styled: true, reduceMotion: true })).toEqual(steady);
		expect(render(view, { now: 0, styled: true, spinnerInterval: 0 })).toEqual(steady);
	});

	test("manual shell and Python runs show execution identity and You origin", () => {
		for (const kind of ["bash", "eval"] as const) {
			const run = new ExecRun({ kind, source: "print(1)", now: () => 0 });
			run.setComplete(1, false);
			const text = render(() => <ExecRunBlock run={run} />).join("\n");
			expect(text).toContain("[X] Failed You");
			expect(text).toContain("print(1)");
			expect(text).toContain("exit 1");
		}
	});
});
