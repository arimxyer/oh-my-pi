import { expect, test } from "bun:test";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ActivityBranch } from "../../../src/ui/transcript/activity-tree";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import "../../../src/ui/styles/tools/todo";
import { todoPresenter } from "../../../src/ui/tools/todo";
import { toolScreenSuite } from "./screens";

toolScreenSuite({
	dir: "tools/todo",
	name: "todo",
	presenter: todoPresenter,
	/** The capture drove the completion strike by spinner frame. */
	frames: {
		"strike frame 0": 0,
		"strike frame 5": 5,
		"strike frame 14": 14,
		"strike done": undefined,
	},
});

test.each(["nerd", "unicode", "ascii"] as const)(
	"Todo keeps its marker and title aligned with sibling grouped tools in %s",
	preset => {
		const theme = loadThemeSync("dark", { symbolPreset: preset });
		const env = staticEnvironment(theme, { reduceMotion: true });
		for (const isError of [false, true]) {
			createRoot(dispose => {
				try {
					const todo = new ToolCall({ id: "todo", name: "todo", args: { op: "read" } });
					const learn = new ToolCall({ id: "learn", name: "learn", label: "Learn", args: {} });
					for (const call of [todo, learn]) {
						call.setArgsComplete();
						call.setExecutionStarted();
						call.updateResult(
							{
								content: [{ type: "text", text: isError ? "Operation failed" : "Saved" }],
								isError,
								details: {
									phases: [{ name: "Work", tasks: [{ content: "Keep the list", status: "pending" }] }],
								},
							},
							false,
						);
					}
					todo.setExpanded(true);
					learn.setPresentation("compact");
					const nodes = resolveChildren(
						jsx("col", {
							children: [todo, learn].map((call, index) =>
								jsx(ActivityBranch, {
									edge: () => (index === 0 ? "branch" : "last"),
									children: jsx("col", {
										role: "omp.tool.child",
										term: { nested: true },
										children: jsx(ToolBlock, { call }),
									}),
								}),
							),
						}),
					)();
					for (const width of [1, 3, 8, 44, 80]) {
						const rows = paintNode(env, nodes[0]!, width).rows.map(row => Bun.stripANSI(row));
						for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
						if (width < 44) continue;
						const todoRow = rows.find(row => row.includes("Todo"))!;
						const learnRow = rows.find(row => row.includes("Learn"))!;
						const marker = theme.symbols.symbol("activity.execution");
						expect(visibleWidth(todoRow.slice(0, todoRow.indexOf(marker)))).toBe(
							visibleWidth(learnRow.slice(0, learnRow.indexOf(marker))),
						);
						expect(visibleWidth(todoRow.slice(0, todoRow.indexOf("Todo")))).toBe(
							visibleWidth(learnRow.slice(0, learnRow.indexOf("Learn"))),
						);
						expect(rows.join("\n")).toContain(isError ? "Operation failed" : "Keep the list");
					}
				} finally {
					dispose();
				}
			});
		}
	},
);
