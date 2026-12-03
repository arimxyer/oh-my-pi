/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, computed, type JSXNode, nativeRendering, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { matchesSelectCancel, selectKeyId } from "../../config/keybindings/matchers";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { buildJobTree, jobTreeGuide } from "../../modes/view-model/overlays/job-tree";
import { MAIN_AGENT_ID } from "../../registry/agent-hub-types";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import { SubagentHud, type SubagentHudModel } from "../dock/subagents";
import { TodoHud, type TodoHudModel } from "../dock/todo";
import { actionHintSpans, actionKey, keyHintSpans } from "../keys/hints";
import { SIDEBAR_SECTIONS, type SidebarModel, type SidebarSection, sidebarAgents } from "./model";
import "./painter";

export function sidebarText(text: string): string {
	return shortenEmbeddedPaths(sanitizeDisplaySingleLine(text));
}

export interface SidebarProps {
	readonly model: SidebarModel;
	readonly todo: TodoHudModel;
	readonly subagents: SubagentHudModel;
	readonly rows: Accessor<number>;
	/** Keyboard focus expands the footer from the toggle line to navigation and return hints. */
	readonly focused: Accessor<boolean>;
	readonly lane?: boolean;
	onEscape(): void;
}

/** One projection, mounted either in the right lane or the temporary sheet, never both. */
export function Sidebar(props: SidebarProps): JSXNode {
	const model = props.model;
	const scrollRequest = signal<ScrollRequest | undefined>(undefined);
	const agents = computed(() => {
		model.revision();
		return model.source()?.agents() ?? [];
	});
	const listed = computed(() => {
		props.subagents.viewing();
		return sidebarAgents(agents(), model.source()?.viewedAgent());
	});
	const liveAgents = computed(() => {
		const ids = new Set(listed().shown.map(agent => agent.id));
		return props.subagents.entries().filter(entry => ids.has(entry.id));
	});
	const jobs = computed(() => {
		model.revision();
		return model.source()?.jobs();
	});
	const selectedSection = computed(() =>
		model.selectedSection() === "todo" && !props.todo.window() ? "agents" : model.selectedSection(),
	);
	const toggleSection = (section: SidebarSection): void => {
		if (section === "todo") props.todo.collapsed.set(!props.todo.collapsed.peek());
		else if (section === "agents") props.subagents.collapsed.set(!props.subagents.collapsed.peek());
		else model.toggle(section);
	};
	const collapsed = (section: SidebarSection): boolean =>
		section === "todo"
			? props.todo.collapsed()
			: section === "agents"
				? props.subagents.collapsed()
				: model.collapsed().has(section);
	/** `look.lead` leading spans hang beside the wrapped rest; `look.title` is a native tooltip. */
	const line = (spans: readonly TspSpan[], action?: string, look?: { title?: string; lead?: number }): JSXNode => (
		<text
			role="omp.sidebar.line"
			spans={spans}
			wrap="word"
			actions={action ? { click: action } : undefined}
			title={look?.title}
			term={look?.lead ? { lead: look.lead } : undefined}
		/>
	);
	/**
	 * Headings share the dock's grammar (disclosure, title, dotted summary) in quieter tones: the
	 * summary keeps a folded section informative, and accent marks only the keyboard selection.
	 */
	const section = (
		id: SidebarSection,
		title: string,
		summary: () => string | undefined,
		content: () => JSXNode,
	): JSXNode => (
		<col key={id}>
			<text
				role="omp.sidebar.line"
				spans={() => {
					const symbols = currentTheme().symbols;
					const selected = props.focused() && selectedSection() === id;
					const note = summary();
					return [
						{ t: symbols.symbol(collapsed(id) ? "nav.expand" : "nav.collapse"), s: selected ? "accent" : "dim" },
						{ t: ` ${title}`, s: selected ? "accent strong" : "strong" },
						...(note ? [{ t: `${symbols.symbol("sep.dot")}${note}`, s: "dim" }] : []),
					];
				}}
				wrap="word"
				actions={{ click: `section:${id}` }}
			/>
			{() => {
				if (collapsed(id)) return undefined;
				const body = content();
				return body && <col role="omp.sidebar.content">{body}</col>;
			}}
		</col>
	);
	const closeDescription = props.lane ? "return" : "close";
	/**
	 * The bottom row in both focus states: what the focus key does now (focus, or return like Escape),
	 * then hiding the sidebar. Each part keeps its own click target.
	 */
	const controls = (focused: boolean): JSXNode => {
		const bindings = getKeybindings();
		const focusKey = bindings.keysFor("app.sidebar.focus").slice(0, 1);
		const returnKeys = [...bindings.keysFor("tui.select.cancel").slice(0, 1), ...focusKey];
		return (
			<row role="omp.sidebar.controls">
				{focused
					? line(
							returnKeys.length
								? keyHintSpans(returnKeys, closeDescription)
								: [{ t: closeDescription, s: "muted" }],
							"close",
						)
					: focusKey.length > 0 && line(keyHintSpans(focusKey, "focus"), "focus-sidebar")}
				{line(
					actionKey("app.sidebar.toggle")
						? actionHintSpans("app.sidebar.toggle", "hide")
						: [{ t: "/sidebar off", s: "dim" }],
					"toggle-sidebar",
				)}
			</row>
		);
	};
	const navigationHint = (): JSXNode => {
		const bindings = getKeybindings();
		const pages = [
			...bindings.keysFor("tui.select.pageUp").slice(0, 1),
			...bindings.keysFor("tui.select.pageDown").slice(0, 1),
		];
		const spans = selectKeyId("tab", bindings) === "tab" ? keyHintSpans("tab", "section") : [];
		if (actionKey("tui.select.confirm")) {
			if (spans.length) spans.push({ t: " · ", s: "muted" });
			spans.push(...actionHintSpans("tui.select.confirm", "fold"));
		}
		return (
			<col>
				{spans.length > 0 && line(spans)}
				{pages.length > 0 && line(keyHintSpans(pages, "scroll"))}
			</col>
		);
	};
	// The controls keep the bottom row in every mode; focus only grows navigation hints above them.
	const footer = (mode: SidebarFooter): JSXNode => (
		<col key={mode}>
			{mode === "full" && navigationHint()}
			{(mode === "full" || mode === "focused") && controls(true)}
			{mode === "unfocused" && controls(false)}
			{mode === "close-key" &&
				line([{ t: actionKey("tui.select.cancel") || "×", s: "dim" }], "close", { title: closeDescription })}
			{mode === "toggle-key" &&
				line([{ t: actionKey("app.sidebar.toggle") || "/sidebar", s: "dim" }], "toggle-sidebar", {
					title: "hide sidebar",
				})}
		</col>
	);
	const Body = nativeRendering() ? "list" : "col";
	return (
		<col
			gap={() => (props.rows() >= 4 ? "sm" : "none")}
			role={() => (nativeRendering() ? undefined : "omp.sidebar")}
			// Focus is read when painting, never while children resolve: the host's focus check walks this tree.
			term={() => ({ model, rows: props.rows(), lane: props.lane === true, focused: props.focused() })}
			min={() => (nativeRendering() ? { h: `${Math.max(0, props.rows())}lines` } : undefined)}
			max={() => (nativeRendering() ? { h: `${Math.max(0, props.rows())}lines` } : undefined)}
			onKey={key => {
				if (key.kind === "release") return false;
				const bindings = getKeybindings();
				if (bindings.matches(key, "app.sidebar.toggle")) {
					model.source.peek()?.toggleSidebar();
					return true;
				}
				// Only a focused sidebar sees this key: it returns like Escape (the composer's handler focuses).
				if (bindings.matches(key, "app.sidebar.focus")) {
					props.onEscape();
					return true;
				}
				// The Subagents section advertises the hub key; it must work while the sidebar holds focus.
				if (bindings.matches(key, "app.agents.hub")) {
					model.source.peek()?.openAgents();
					return true;
				}
				if (matchesSelectCancel(key)) {
					props.onEscape();
					return true;
				}
				const id = selectKeyId(key);
				if (nativeRendering() && NATIVE_SCROLL_KEYS[id])
					scrollRequest.set({ by: NATIVE_SCROLL_KEYS[id]!, n: (scrollRequest.peek()?.n ?? 0) + 1 });
				if (id === "up" || id === "down") model.scroll(id === "up" ? -1 : 1);
				else if (id === "pageUp" || id === "pageDown")
					model.scroll((id === "pageUp" ? -1 : 1) * Math.max(1, model.geometry.rows - 1));
				else if (id === "home") model.offset.set(0);
				else if (id === "end") model.offset.set(model.geometry.maxOffset);
				else if (id === "tab") {
					const sections = props.todo.window()
						? SIDEBAR_SECTIONS
						: SIDEBAR_SECTIONS.filter(section => section !== "todo");
					const at = sections.indexOf(selectedSection());
					model.selectedSection.set(sections[(at + 1) % sections.length]!);
				} else if (id === "enter" || id === "left" || id === "right") toggleSection(selectedSection());
				else return false;
				return true;
			}}
			onAction={act => {
				const source = model.source.peek();
				if (act === "scroll-up") model.scroll(-3);
				else if (act === "scroll-down") model.scroll(3);
				else if (act.startsWith("section:")) {
					const section = act.slice(8) as SidebarSection;
					model.selectedSection.set(section);
					toggleSection(section);
				} else if (act === "agents") source?.openAgents();
				else if (act.startsWith("job:")) source?.openJobs(act.slice(4));
				else if (act.startsWith("agent:")) source?.focusAgent(act.slice(6));
				else if (act === "session") source?.openSession();
				else if (act === "close") props.onEscape();
				else if (act === "toggle-sidebar") source?.toggleSidebar();
				else if (act === "focus-sidebar") source?.focusSidebar();
				else if (act === "subagents.toggle") props.subagents.onToggle?.();
				else if (act.startsWith("subagents.focus="))
					props.subagents.onFocus?.(act.slice("subagents.focus=".length));
			}}
		>
			<Body key="body" grow={1} basis={0} min={{ h: 0 }} scroll={scrollRequest}>
				<col gap="sm">
					{() =>
						props.todo.window() &&
						section(
							"todo",
							"TODO",
							() => {
								const view = props.todo.window();
								return view && `${view.closed}/${view.total}`;
							},
							() => <TodoHud model={props.todo} presentation="sidebar" />,
						)
					}
					{section(
						"agents",
						"Subagents",
						() => {
							const total = agents().length;
							const running = agents().filter(agent => agent.status === "running").length;
							if (!total) return undefined;
							const sep = currentTheme().symbols.symbol("sep.dot");
							return running
								? `${running} running${total > running ? `${sep}${total} total` : ""}`
								: `${total} total`;
						},
						() => (
							<col>
								{() => {
									model.revision();
									const symbols = currentTheme().symbols;
									// Viewing a subagent turns the main row into the way back, through the HUD's own route.
									const viewing = props.subagents.viewing();
									return line(
										[
											{
												t: viewing ? `${symbols.symbol("nav.back")} Main` : "Main",
												s: viewing ? "accent" : undefined,
											},
											{
												t: `${symbols.symbol("sep.dot")}${sidebarText(model.source()?.activity() ?? "unavailable")}`,
												s: "dim",
											},
										],
										viewing ? `subagents.focus=${MAIN_AGENT_ID}` : `agent:${MAIN_AGENT_ID}`,
									);
								}}
								{() =>
									!nativeRendering() && (
										<SubagentHud model={props.subagents} entries={liveAgents} presentation="sidebar" />
									)
								}
								{() => {
									const sep = currentTheme().symbols.symbol("sep.dot");
									const viewed = model.source()?.viewedAgent();
									return listed()
										.shown.filter(
											agent => nativeRendering() || !liveAgents().some(entry => entry.id === agent.id),
										)
										.map(agent =>
											line(
												[
													{
														t: sidebarText(agent.displayName),
														s:
															agent.id === viewed
																? "accent strong"
																: agent.status === "running"
																	? undefined
																	: "muted",
													},
													{ t: `${sep}${sidebarText(agent.activity ?? agent.status)}`, s: "dim" },
												],
												`agent:${agent.id}`,
											),
										);
								}}
								{() => {
									// Finished agents past the recent few stay in the hub; the hub row counts them.
									const hidden = listed().hidden;
									const earlier = hidden
										? [{ t: `${currentTheme().symbols.symbol("sep.dot")}${hidden} earlier`, s: "dim" }]
										: [];
									return line(
										[
											...(actionKey("app.agents.hub")
												? actionHintSpans("app.agents.hub", "open agent hub")
												: [{ t: "Open agent hub", s: "muted" }]),
											...earlier,
										],
										"agents",
									);
								}}
							</col>
						),
					)}
					{section(
						"jobs",
						"Jobs",
						() => {
							const snapshot = jobs();
							if (!snapshot) return undefined;
							if (snapshot.running.length) return `${snapshot.running.length} running`;
							return snapshot.recent.length ? undefined : "none";
						},
						() => {
							const snapshot = jobs();
							if (!snapshot) return line([{ t: "Jobs unavailable", s: "muted" }]);
							const all = [...snapshot.running, ...snapshot.recent];
							if (!all.length) return undefined;
							const symbols = currentTheme().symbols;
							const sep = symbols.symbol("sep.dot");
							return (
								<col>
									{buildJobTree(all, snapshot.agents ?? [], snapshot.rootId).map(row => {
										const guide = { t: jobTreeGuide(row, symbols), s: "dim" };
										if (row.kind === "agent")
											return line([guide, { t: sidebarText(row.agent.id) }], `agent:${row.agent.id}`, {
												lead: 1,
											});
										const job = row.job;
										const [glyph, tone] = JOB_STATUS[job.status];
										const elapsed = formatDuration(Math.max(0, (job.endTime ?? Date.now()) - job.startTime));
										return line(
											[
												guide,
												{ t: `${symbols.symbol(glyph)} `, s: tone },
												{
													t: sidebarText(job.caption ?? job.intent ?? job.label),
													s: job.status === "running" ? undefined : "muted",
												},
												{ t: `${sep}${elapsed}`, s: "dim" },
											],
											`job:${job.id}`,
											{ lead: 2 },
										);
									})}
								</col>
							);
						},
					)}
					{section(
						"ports",
						"Ports",
						() => {
							const ports = model.ports();
							if (!ports || ports.status === "unsupported" || ports.status === "unavailable") return undefined;
							const count = ports.listeners.length;
							return count ? `${count} ${count === 1 ? "listener" : "listeners"}` : "none";
						},
						() => {
							const ports = model.ports();
							if (!ports)
								return line([
									{
										t: model.portsPending() ? "Scanning project listeners…" : "No scan available",
										s: "muted",
									},
								]);
							const sep = currentTheme().symbols.symbol("sep.dot");
							if (ports.status === "unsupported" || ports.status === "unavailable")
								return (
									<col>
										{line([
											{
												t: sidebarText(
													`${ports.status === "unsupported" ? "Unsupported" : "Unavailable"}: ${ports.reason}`,
												),
												s: "muted",
											},
										])}
										{line([{ t: "/ports for details", s: "dim" }])}
									</col>
								);
							return (
								<col>
									{ports.listeners.map(port => (
										<col>
											{line([
												{
													t: `${port.family === "ipv6" ? `[${port.address}]` : port.address}:${port.port}`,
												},
												{ t: `${sep}${port.exposure}`, s: "dim" },
											])}
											{line([{ t: sidebarText(`${port.command}${sep}PID ${port.pid}`), s: "dim" }])}
										</col>
									))}
									{line(
										ports.status === "partial"
											? [
													{ t: "Partial scan", s: "warning" },
													{ t: `${sep}/ports for limits`, s: "dim" },
												]
											: [{ t: "/ports for scope and limits", s: "dim" }],
									)}
								</col>
							);
						},
					)}
					{section(
						"session",
						"Session",
						() => undefined,
						() => {
							const source = model.source();
							if (!source) return line([{ t: "Session is starting", s: "muted" }]);
							return line([{ t: "Preset: ", s: "muted" }, { t: sidebarText(source.preset()) }], "session");
						},
					)}
				</col>
			</Body>
			<col key="footer" shrink={0}>
				{() => {
					if (!nativeRendering())
						return [
							<col key="focused">{FOCUSED_FOOTERS.map(footer)}</col>,
							<col key="unfocused">{UNFOCUSED_FOOTERS.map(footer)}</col>,
						];
					// Native layout has no painter, so it picks one candidate by row budget; its sheet is modal.
					const rows = props.rows();
					if (rows < 2) return undefined;
					return footer(rows >= 8 ? "full" : rows >= 4 ? "focused" : "close-key");
				}}
			</col>
		</col>
	);
}

/** Footer candidates, largest first; the painter picks the group by focus, then the first that fits. */
type SidebarFooter = "full" | "focused" | "close-key" | "unfocused" | "toggle-key";
const FOCUSED_FOOTERS: readonly SidebarFooter[] = ["full", "focused", "close-key"];
const UNFOCUSED_FOOTERS: readonly SidebarFooter[] = ["unfocused", "toggle-key"];

/** A job's state as a status glyph in its tone, the symbols and tones session and agent lists use. */
const JOB_STATUS: Readonly<Record<"running" | "completed" | "failed" | "cancelled", readonly [string, string]>> = {
	running: ["status.running", "accent"],
	completed: ["status.success", "success"],
	failed: ["status.error", "error"],
	cancelled: ["status.aborted", "muted"],
};

const NATIVE_SCROLL_KEYS: Readonly<Record<string, ScrollRequest["by"]>> = {
	up: "line-up",
	down: "line-down",
	pageUp: "page-up",
	pageDown: "page-down",
	home: "start",
	end: "end",
};
