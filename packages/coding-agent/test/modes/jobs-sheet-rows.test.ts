import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { cfgTuiScreen } from "../../src/modes/settings";
import { useModeHarness } from "../helpers/tcodingagen19";

const ROWS = 32;
const shows = (screen: string[], text: string) => screen.some(row => row.includes(text));
const rowOf = (screen: string[], text: string) => screen.findIndex(row => row.includes(text));

describe("the jobs sheet over a live fullscreen session", () => {
	const h = useModeHarness({ terminal: { columns: 120, rows: ROWS }, settingsOverrides: { "git.enabled": false } });
	afterEach(() => vi.restoreAllMocks());

	/** The viewed session's jobs, served from a list the test changes like the job manager would. */
	function serveJobs(): { running: AsyncJobSnapshotItem[]; cancelled: string[] } {
		const running: AsyncJobSnapshotItem[] = [
			{ id: "bash-1", type: "bash", status: "running", label: "FIRST JOB", startTime: Date.now() },
			{ id: "task-1", type: "task", status: "running", label: "TASK AGENT", startTime: Date.now() },
		];
		const cancelled: string[] = [];
		vi.spyOn(h.session, "getAsyncJobTree").mockImplementation(() => ({
			running: [...running],
			recent: [],
			agents: [],
		}));
		vi.spyOn(h.session, "inspectAsyncJob").mockImplementation(id => ({ command: `run ${id}`, pids: [], output: "" }));
		vi.spyOn(h.session, "cancelAsyncJob").mockImplementation(id => {
			cancelled.push(id);
			return true;
		});
		return { running, cancelled };
	}

	/** Fullscreen with the sidebar lane, a long transcript, a block that keeps streaming, and a draft. */
	async function mountSession(): Promise<(text: string) => void> {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		for (let i = 0; i < 40; i++) h.mode.present(() => jsx("text", { text: `TRANSCRIPT ${i}` }));
		const streamText = (text: string) =>
			[text, ...Array.from({ length: 12 }, (_, i) => `STREAM TAIL ${i}`)].join("\n");
		const stream = signal(streamText("STREAM 0"));
		h.mode.present(() => jsx("text", { text: stream }));
		await h.term.waitFor(screen => shows(screen, "STREAM 0"));
		h.term.type("keep draft");
		await h.term.waitFor(() => h.mode.composer.text() === "keep draft");
		return text => stream.set(streamText(text));
	}

	it("opens from a sidebar job as a bounded modal box in the conversation lane while the stream stays live", async () => {
		const jobs = serveJobs();
		const streamTo = await mountSession();
		h.mode.toggleSidebar(true);
		await h.term.waitFor(screen => h.mode.shell.contentSize().columns === 84 && shows(screen, "FIRST JOB"));
		const lane = h.mode.shell.contentSize().columns;

		// The sidebar's job row opens the sheet on that job.
		h.term.mouse({ x: lane + 4, y: rowOf(h.term.screen(), "FIRST JOB") });
		await h.term.waitFor(screen => shows(screen, "Background jobs · 1 running"));
		expect(h.term.screen().join("\n")).not.toContain("TASK AGENT");
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);

		// The box ends immediately above the lower dock; the live conversation stays above it,
		// the draft below it, and the sidebar beside it.
		const sheet = () => {
			const screen = h.term.screen();
			const top = rowOf(screen, "Background jobs");
			const bottom = screen.findIndex((row, i) => i > top && row.startsWith("╰"));
			return { screen, top, bottom, rows: screen.slice(top, bottom + 1) };
		};
		let { screen, top, rows } = sheet();
		const { bottom } = sheet();
		const below = h.mode.shell.rowsBelow("report")!;
		expect(top).toBeGreaterThan(0);
		expect(bottom).toBe(ROWS - below - 1);
		expect(rows.length).toBeLessThanOrEqual(Math.max(10, Math.floor((ROWS - below) / 2)));
		for (const row of rows) {
			expect("╭│├╰").toContain(row[0]!);
			expect("╮│┤╯").toContain(row[lane - 1]!);
		}
		expect(rows.some(row => row.includes("> running  bash") && row.includes("FIRST JOB"))).toBe(true);
		expect(rows.some(row => row.includes("x cancel") && row.includes("close"))).toBe(true);
		expect(screen.some(row => row.slice(lane).includes("FIRST JOB"))).toBe(true);
		expect(shows(screen, "STREAM 0")).toBe(true);
		expect(rowOf(screen, "STREAM 0")).toBeLessThan(top);
		expect(rowOf(screen, "keep draft")).toBeGreaterThan(bottom);

		// The conversation keeps streaming above the open sheet.
		streamTo("STREAM 1");
		await h.term.waitFor(next => shows(next, "STREAM 1"));

		// The sheet owns the keys: typed text never reaches the composer.
		h.term.type("q");
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("keep draft");

		// Its poll lists a new job; a click on its row selects it, the wheel moves back.
		jobs.running.push({ id: "bash-2", type: "bash", status: "running", label: "SECOND JOB", startTime: Date.now() });
		await h.term.waitFor(next => shows(next, "Background jobs · 2 running"));
		({ rows, top } = sheet());
		h.term.mouse({ x: 6, y: top + rows.findIndex(row => row.slice(0, lane).includes("SECOND JOB")) });
		await h.term.waitFor(next => shows(next, "> running  bash") && shows(next, "run bash-2"));
		h.term.mouse({ x: 6, y: top + 1, button: "wheel-up" });
		await h.term.waitFor(next => shows(next, "run bash-1"));

		// The modal layer holds the pointer: the sidebar's focus hint below the box cannot take the keys.
		({ screen } = sheet());
		const focused = h.mode.shell.focused();
		const hint = screen.findIndex(row => row.slice(lane).includes("Alt+S"));
		h.term.mouse({ x: lane + screen[hint]!.slice(lane).indexOf("Alt+S") + 1, y: hint });
		await h.term.settle();
		expect(h.mode.shell.focused()).toBe(focused);
		expect(h.mode.shell.overlays.nodes()).toHaveLength(1);

		// Its Cancel key part cancels the selected job.
		({ rows, top } = sheet());
		const keys = rows.findIndex(row => row.includes("x cancel"));
		h.term.mouse({ x: rows[keys]!.indexOf("x cancel") + 1, y: top + keys });
		await h.term.waitFor(() => jobs.cancelled.length === 1);
		expect(jobs.cancelled).toEqual(["bash-1"]);

		// Closing a detail returns to the clicked sidebar; the conversation click returns input scope.
		h.term.press("escape");
		await h.term.waitFor(next => !shows(next, "Background jobs"));
		expect(h.mode.shell.overlays.open()).toBe(false);
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.mouse({ x: 5, y: rowOf(h.term.screen(), "STREAM 1") });
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		h.term.type(" more");
		await h.term.waitFor(() => h.mode.composer.text() === "keep draft more");
	});

	it("returns the keys to the narrow sidebar sheet it opened from, then to the draft", async () => {
		serveJobs();
		h.term.resize(90, 26);
		await mountSession();
		h.mode.toggleSidebar(true);
		await h.term.waitFor(() => h.mode.shell.overlays.open());
		const sidebar = h.mode.shell.overlays.top()!;
		expect(h.mode.shell.focused()).toBe(sidebar.node);

		h.mode.showJobsSheet("bash-1");
		await h.term.waitFor(screen => shows(screen, "Background jobs · 2 running"));
		const screen = h.term.screen();
		const bottom = screen.findIndex(row => row.startsWith("╰"));
		const top = rowOf(screen, "Background jobs");
		expect(top).toBeGreaterThan(0);
		expect(bottom).toBe(26 - h.mode.shell.rowsBelow("report")! - 1);
		for (const row of screen.slice(top, bottom + 1)) expect("╮│┤╯").toContain(row[89]!);

		h.term.press("escape");
		await h.term.waitFor(next => !shows(next, "Background jobs"));
		expect(h.mode.shell.overlays.top()).toBe(sidebar);
		expect(h.mode.shell.focused()).toBe(sidebar.node);

		h.term.press("escape");
		await h.term.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		h.term.type(" kept");
		await h.term.waitFor(() => h.mode.composer.text() === "keep draft kept");
	});

	it.each(["chooser", "detail"] as const)(
		"returns typing from a %s whose sidebar disappeared under it",
		async kind => {
			const jobs = serveJobs();
			if (kind === "chooser") jobs.running.length = 0;
			h.term.resize(120, 40);
			await mountSession();
			const draft = "private draft line one\nprivate draft line two";
			h.mode.composer.setText(draft);
			h.mode.toggleSidebar(true);
			await h.term.waitFor(screen => h.mode.shell.contentSize().columns === 84 && shows(screen, "details"));
			const lane = h.mode.shell.contentSize().columns;
			const screen = h.term.screen();
			const row = screen.findIndex(line => line.slice(lane).includes(kind === "chooser" ? "details" : "FIRST JOB"));
			const label = kind === "chooser" ? "details" : "FIRST JOB";
			h.term.mouse({ x: lane + screen[row]!.slice(lane).indexOf(label), y: row });
			const title = kind === "chooser" ? "Jobs · commands and services" : "Background jobs";
			await h.term.waitFor(next => shows(next, title));

			// Resizing hides the lane, but the covering modal must retain the keys until it closes.
			h.term.resize(80, ROWS);
			await h.term.waitFor(next => h.mode.shell.contentSize().columns === 80 && shows(next, title));
			expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
			h.term.press("escape");
			await h.term.waitFor(() => !h.mode.shell.overlays.open());
			expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
			expect(h.mode.composer.text()).toBe(draft);
			h.term.type(" kept");
			await h.term.waitFor(() => h.mode.composer.text() === `${draft} kept`);

			// A subsequent editor click and ordinary keys keep working, without a focus shortcut.
			h.term.mouse({ x: 8, y: rowOf(h.term.screen(), "private draft line two") });
			h.term.press("end");
			h.term.type(" clicked");
			await h.term.waitFor(() => h.mode.composer.text() === `${draft} kept clicked`);
		},
	);

	it.each([
		{ columns: 120, rows: ROWS },
		{ columns: 80, rows: 26 },
	])("keeps a tall draft visible below Jobs at $columns columns", async ({ columns, rows }) => {
		serveJobs();
		h.term.resize(columns, rows);
		await mountSession();
		const draftLines = Array.from({ length: 8 }, (_, i) => `DRAFT LINE ${i + 1}`);
		const draft = draftLines.join("\n");
		h.mode.composer.setText(draft);
		await h.term.waitFor(screen => draftLines.every(line => shows(screen, line)));
		const tallDockRows = h.mode.shell.rowsBelow("report")!;

		h.mode.showJobsSheet("bash-1");
		await h.term.waitFor(screen => shows(screen, "Background jobs · 2 running"));
		const screen = h.term.screen();
		const top = rowOf(screen, "Background jobs");
		const bottom = screen.findIndex((row, i) => i > top && row.startsWith("╰"));
		expect(top).toBeGreaterThanOrEqual(0);
		expect(bottom).toBe(rows - tallDockRows - 1);
		expect(bottom - top + 1).toBeLessThanOrEqual(Math.max(10, Math.floor((rows - tallDockRows) / 2)));
		for (const line of draftLines) expect(rowOf(screen, line)).toBeGreaterThan(bottom);
		expect(h.mode.composer.text()).toBe(draft);

		// A restored shorter draft changes the measured dock, not a guessed editor-row offset.
		h.mode.composer.setText("SHORT DRAFT");
		await h.term.waitFor(next => {
			const at = rowOf(next, "Background jobs");
			const end = next.findIndex((row, i) => i > at && row.startsWith("╰"));
			return at >= 0 && end === rows - h.mode.shell.rowsBelow("report")! - 1 && shows(next, "SHORT DRAFT");
		});
		expect(h.mode.shell.rowsBelow("report")!).toBeLessThan(tallDockRows);
		h.term.press("escape");
		await h.term.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(h.mode.composer.text()).toBe("SHORT DRAFT");
	});
});
