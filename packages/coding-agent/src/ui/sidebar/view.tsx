/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, computed, type JSXNode, nativeRendering, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import { matchesSelectCancel, selectKeyId } from "../../config/keybindings/matchers";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { collapseCommand, TERMINAL_STATES } from "../../cli/ps-model";
import { projectListenerAddress } from "../../exec/project-ports";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import {
	buildAgentTree,
	jobTreeGuide,
	jobTreeRails,
	type JobTreePlace,
} from "../../modes/view-model/overlays/job-tree";
import { type AgentRecordLike, MAIN_AGENT_ID } from "../../registry/agent-hub-types";
import { formatTaskId } from "../../task/task-details";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";
import type { SubagentHudModel } from "../dock/subagents";
import { TodoHud, type TodoHudModel } from "../dock/todo";
import { actionHintSpans, actionKey, keyHintSpans } from "../keys/hints";
import { STATUS_COLOR, STATUS_SYMBOL } from "../overlays/pickers/agent-hub-model";
import { effectiveStatusSettings, quotaRows, segmentView } from "../status/segments";
import { SIDEBAR_SECTIONS, type SidebarModel, type SidebarSection, sidebarAgents, sidebarJobs } from "./model";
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
	/** Running agents the HUD sees waiting only on their own agents or jobs. */
	const waiting = computed(
		() => new Set(props.subagents.entries().flatMap(entry => (entry.waiting ? [entry.id] : []))),
	);
	const jobs = computed(() => {
		model.revision();
		const snapshot = model.source()?.jobs();
		return model.source() ? sidebarJobs(snapshot ?? { running: [], recent: [] }) : undefined;
	});
	const stash = computed(() => {
		model.revision();
		// Identity and focus can change independently of the sidebar clock.
		model.source()?.session();
		props.subagents.viewing();
		return model.source()?.stash();
	});
	const openStash = (): void => {
		const current = stash();
		if (current) model.source.peek()?.openStash(current.sessionId);
	};
	const openJobs = (): void => {
		model.source.peek()?.openJobs();
	};
	const openPort = (index: number): void => {
		const ports = model.ports.peek();
		if (ports?.status !== "ok" && ports?.status !== "partial") return;
		const listener = ports.listeners[index];
		if (listener) model.source.peek()?.openPort(listener);
	};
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
	/**
	 * `look.lead` leading spans hang beside the wrapped rest; `look.hang` spans start each wrapped row
	 * (a tree's continuing rails); `look.title` is a native tooltip.
	 */
	const line = (
		spans: readonly TspSpan[],
		action?: string,
		look?: { title?: string; accent?: string; lead?: number; hang?: readonly TspSpan[]; singleLine?: boolean },
	): JSXNode => (
		<text
			role="omp.sidebar.line"
			spans={spans}
			wrap={look?.singleLine ? "none" : "word"}
			truncate={look?.singleLine ? "end" : undefined}
			actions={action ? { click: action } : undefined}
			title={look?.title}
			term={
				look?.lead || look?.hang || look?.accent
					? { lead: look.lead, hang: look.hang, accent: look.accent }
					: undefined
			}
		/>
	);
	/** A tree row's continuation prefix: its rails, then a rail into its children (if any) across `under`'s cells. */
	const treeHang = (row: JobTreePlace, under: string): string => {
		const symbols = currentTheme().symbols;
		const width = visibleWidth(under);
		const into = row.parent
			? `${symbols.symbol("tree.vertical")}${" ".repeat(Math.max(1, width - 1))}`
			: " ".repeat(width);
		return `${jobTreeRails(row, symbols)}${into}`;
	};
	/**
	 * One subagent's branch: its lifecycle mark (the hub's status glyphs and tones; a failed run says so),
	 * its name and type, a status word unless it simply runs, then its current work as its first child.
	 * Every row opens the agent.
	 */
	const agentRows = (
		agent: AgentRecordLike,
		row: JobTreePlace,
		facts: { readonly viewed: boolean; readonly waiting: boolean; readonly failed: boolean },
	): JSXNode[] => {
		const symbols = currentTheme().symbols;
		const running = agent.status === "running";
		const [glyph, tone, word]: readonly [string, string, string?] = running
			? facts.waiting
				? [STATUS_SYMBOL.running, "muted", "waiting"]
				: [STATUS_SYMBOL.running, STATUS_COLOR.running, undefined]
			: facts.failed
				? ["status.error", "error", "failed"]
				: [
						STATUS_SYMBOL[agent.status],
						STATUS_COLOR[agent.status],
						agent.status === "parked" ? undefined : agent.status,
					];
		const mark = `${symbols.symbol(glyph)} `;
		// A task subagent's display name is its agent type; a restored one's is its id.
		const type =
			agent.kind === "advisor"
				? undefined
				: agent.displayName !== agent.id
					? agent.displayName
					: agent.history?.agent;
		const activity = running ? agent.activity : undefined;
		const action = `agent:${agent.id}`;
		const header = line(
			[
				{ t: jobTreeGuide(row, symbols), s: "dim" },
				{ t: mark, s: tone },
				{
					t: sidebarText(agent.kind === "advisor" ? agent.displayName : formatTaskId(agent.id)),
					s: facts.viewed ? "accent strong" : running ? "strong" : undefined,
				},
				...(type && type !== "task"
					? [
							{
								t: ` ${symbols.symbol("format.bracketLeft")}${sidebarText(type)}${symbols.symbol("format.bracketRight")}`,
								s: "dim",
							},
						]
					: []),
				...(word ? [{ t: `${symbols.symbol("sep.dot")}${word}`, s: tone }] : []),
				...(running && agent.lifecycle?.startedAt !== undefined
					? [
							{
								t: `${symbols.symbol("sep.dot")}${formatDuration(Math.max(0, Date.now() - agent.lifecycle.startedAt))}`,
								s: "dim",
							},
						]
					: []),
			],
			action,
			{
				lead: 2,
				hang: [{ t: treeHang(activity ? { ...row, parent: true } : row, mark), s: "dim" }],
				title: `Last activity: ${new Date(agent.lastActivity).toLocaleString()}`,
			},
		);
		if (!activity) return [header];
		// Current work is the agent's first child: its last one unless agents nest under it too.
		const work: JobTreePlace = {
			depth: row.depth + 1,
			rails: [...row.rails, !row.last],
			last: !row.parent,
			parent: false,
		};
		return [
			header,
			line(
				[
					{ t: jobTreeGuide(work, symbols), s: "dim" },
					{ t: sidebarText(activity), s: "muted" },
				],
				action,
				{
					lead: 1,
					hang: [{ t: jobTreeRails(work, symbols), s: "dim" }],
				},
			),
		];
	};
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
		const spans =
			selectKeyId("tab", bindings) === "tab" && selectKeyId("shift+tab", bindings) === "shift+tab"
				? keyHintSpans(["tab", "shift+tab"], "section")
				: [];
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
				if (selectedSection() === "todo" && id === "x") {
					props.todo.expanded.set(!props.todo.expanded.peek());
					return true;
				}
				if (selectedSection() === "stash" && id === "v") {
					openStash();
					return true;
				}
				if (selectedSection() === "jobs" && id === "v") {
					openJobs();
					return true;
				}
				if (selectedSection() === "ports" && (id === "1" || id === "2" || id === "3")) {
					openPort(Number(id) - 1);
					return true;
				}
				if (selectedSection() === "ports" && id === "v") {
					model.source.peek()?.openPorts();
					return true;
				}
				if (selectedSection() === "provider-usage" && id === "v") {
					model.source.peek()?.openUsage();
					return true;
				}
				if (nativeRendering() && NATIVE_SCROLL_KEYS[id])
					scrollRequest.set({ by: NATIVE_SCROLL_KEYS[id]!, n: (scrollRequest.peek()?.n ?? 0) + 1 });
				if (id === "up" || id === "down") model.scroll(id === "up" ? -1 : 1);
				else if (id === "pageUp" || id === "pageDown")
					model.scroll((id === "pageUp" ? -1 : 1) * Math.max(1, model.geometry.rows - 1));
				else if (id === "home") model.offset.set(0);
				else if (id === "end") model.offset.set(model.geometry.maxOffset);
				else if (id === "tab" || id === "shift+tab") {
					const sections = props.todo.window()
						? SIDEBAR_SECTIONS
						: SIDEBAR_SECTIONS.filter(section => section !== "todo");
					const at = sections.indexOf(selectedSection());
					model.selectedSection.set(sections[(at + (id === "tab" ? 1 : -1) + sections.length) % sections.length]!);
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
				} else if (act === "todo-window") {
					model.selectedSection.set("todo");
					props.todo.expanded.set(!props.todo.expanded.peek());
				} else if (act === "agents") source?.openAgents();
				else if (act === "jobs") openJobs();
				else if (act.startsWith("job:")) source?.openJobs(act.slice(4));
				else if (act.startsWith("agent:")) source?.focusAgent(act.slice(6));
				else if (act.startsWith("service:")) {
					const unit = model.services.peek().find(service => service.id === act.slice(8));
					if (unit) source?.openService(unit);
				} else if (act === "session") source?.openSession();
				else if (act === "usage") {
					model.selectedSection.set("provider-usage");
					source?.openUsage();
				} else if (act === "ports") source?.openPorts();
				else if (act.startsWith("port:")) openPort(Number(act.slice(5)));
				else if (act.startsWith("stash:")) {
					const [owner, id] = act.slice(6).split("/");
					if (owner) source?.openStash(owner, id || undefined);
				} else if (act === "close") props.onEscape();
				else if (act === "toggle-sidebar") source?.toggleSidebar();
				else if (act === "focus-sidebar") source?.focusSidebar();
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
							() => (
								<col>
									{line(
										keyHintSpans("x", props.todo.expanded() ? "collapse all" : "expand all"),
										"todo-window",
										{
											singleLine: true,
										},
									)}
									<TodoHud model={props.todo} presentation="sidebar" />
								</col>
							),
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
									const sep = symbols.symbol("sep.dot");
									const viewed = model.source()?.viewedAgent();
									// Viewing a subagent turns the main row into the way back, through the HUD's own route.
									const viewing = props.subagents.viewing();
									const shown = new Map(listed().shown.map(agent => [agent.id, agent]));
									return buildAgentTree({ id: MAIN_AGENT_ID }, [...shown.values()]).flatMap(row => {
										const agent = shown.get(row.agent.id);
										// The root is the main session, which has no listed record.
										if (!agent)
											return line(
												[
													{
														t: viewing ? `${symbols.symbol("nav.back")} Main` : "Main",
														s: viewing ? "accent" : undefined,
													},
													{
														t: `${sep}${sidebarText(model.source()?.activity() ?? "unavailable")}`,
														s: "dim",
													},
												],
												viewing ? `subagents.focus=${MAIN_AGENT_ID}` : `agent:${MAIN_AGENT_ID}`,
												{ hang: [{ t: treeHang(row, ""), s: "dim" }] },
											);
										return agentRows(agent, row, {
											viewed: agent.id === viewed,
											waiting: waiting().has(agent.id),
											failed: model.source()?.agentFailed(agent.id) ?? false,
										});
									});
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
												? actionHintSpans("app.agents.hub", "hub")
												: [{ t: "Agent hub", s: "muted" }]),
											...earlier,
										],
										"agents",
										{ singleLine: true },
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
							const running =
								snapshot.running.reduce((count, job) => count + Number(job.status === "running"), 0) +
								snapshot.recent.reduce((count, job) => count + Number(job.status === "running"), 0) +
								model.services().filter(unit => !TERMINAL_STATES[unit.state]).length;
							if (running) return `${running} running`;
							return snapshot.recent.length || model.services().length ? undefined : "none";
						},
						() => {
							const snapshot = jobs();
							if (!snapshot) return line([{ t: "Jobs unavailable", s: "muted" }]);
							const all = [...snapshot.running, ...snapshot.recent];
							const active = all.filter(job => job.status === "running");
							const services = model.services().filter(unit => !TERMINAL_STATES[unit.state]);
							let finished = 0;
							let failed = 0;
							for (const job of all) {
								if (job.status === "failed") failed++;
								else if (job.status !== "running") finished++;
							}
							for (const unit of model.services()) {
								if (unit.state === "failed") failed++;
								else if (TERMINAL_STATES[unit.state]) finished++;
							}
							const symbols = currentTheme().symbols;
							const sep = symbols.symbol("sep.dot");
							return (
								<col>
									{active.map((job, index) => {
										const row: JobTreePlace = {
											depth: 1,
											rails: [],
											last:
												index === active.length - 1 &&
												services.length === 0 &&
												finished === 0 &&
												failed === 0,
											parent: false,
										};
										const guide = { t: jobTreeGuide(row, symbols), s: "dim" };
										const glyph = "status.running";
										const elapsed = formatDuration(Math.max(0, (job.endTime ?? Date.now()) - job.startTime));
										return line(
											[
												guide,
												{ t: `${symbols.symbol(glyph)} `, s: "accent" },
												{ t: sidebarText(job.caption ?? job.intent ?? job.label) },
												{ t: `${sep}${elapsed}`, s: "dim" },
												...(job.ownerId && job.ownerId !== snapshot.rootId
													? [{ t: `${sep}${sidebarText(formatTaskId(job.ownerId))}`, s: "dim" }]
													: []),
											],
											`job:${job.id}`,
											{ lead: 2, hang: [{ t: treeHang(row, `${symbols.symbol(glyph)} `), s: "dim" }] },
										);
									})}
									{services.map((unit, index) => {
										const row: JobTreePlace = {
											depth: 1,
											rails: [],
											last: index === services.length - 1 && finished === 0 && failed === 0,
											parent: false,
										};
										const [glyph, tone] = SERVICE_STATUS[unit.state];
										return line(
											[
												{ t: jobTreeGuide(row, symbols), s: "dim" },
												{ t: `${symbols.symbol(glyph)} `, s: tone },
												{ t: sidebarText(unit.key) },
												{ t: `${sep}${unit.state}`, s: tone },
												{
													t: `${sep}${formatDuration(Math.max(0, (unit.exitedAt ?? Date.now()) - unit.startedAt))}`,
													s: "dim",
												},
											],
											`service:${unit.id}`,
											{ lead: 2, hang: [{ t: treeHang(row, `${symbols.symbol(glyph)} `), s: "dim" }] },
										);
									})}
									{finished > 0 &&
										line(
											[
												{
													t: jobTreeGuide(
														{ depth: 1, rails: [], last: failed === 0, parent: false },
														symbols,
													),
													s: "dim",
												},
												{ t: `${finished} finished`, s: "muted" },
											],
											"jobs",
										)}
									{failed > 0 &&
										line(
											[
												{
													t: jobTreeGuide({ depth: 1, rails: [], last: true, parent: false }, symbols),
													s: "dim",
												},
												{ t: `${symbols.symbol("status.error")} ${failed} failed`, s: "error" },
											],
											"jobs",
										)}
									{model.servicesError() &&
										line([{ t: `Services unavailable: ${sidebarText(model.servicesError()!)}`, s: "muted" }])}
									{line(keyHintSpans("v", "details"), "jobs", { singleLine: true })}
								</col>
							);
						},
					)}
					{section(
						"stash",
						"Stash",
						() => {
							const current = stash();
							return current ? String(current.total) : "unavailable";
						},
						() => {
							const current = stash();
							if (!current) return line([{ t: "Local main session only", s: "muted" }]);
							return (
								<col>
									{current.previews.map((draft, index) => {
										const symbols = currentTheme().symbols;
										const row: JobTreePlace = {
											depth: 1,
											rails: [],
											last: index === current.previews.length - 1,
											parent: false,
										};
										return line(
											[
												{ t: jobTreeGuide(row, symbols), s: "dim" },
												{ t: truncateToWidth(sidebarText(draft.text), 64), s: "muted" },
											],
											`stash:${current.sessionId}/${draft.id}`,
											{
												title: "Saved draft: Restore, Remove, or Back. Never sends.",
												lead: 1,
												hang: [{ t: jobTreeRails(row, symbols), s: "dim" }],
											},
										);
									})}
									{!current.total && line([{ t: "No saved drafts.", s: "muted" }])}
									{line(
										[
											...keyHintSpans("v", "view all"),
											{ t: currentTheme().symbols.symbol("sep.dot"), s: "dim" },
											...actionHintSpans("app.message.stash", "save input"),
										],
										`stash:${current.sessionId}/`,
										{ singleLine: true },
									)}
								</col>
							);
						},
					)}
					{section(
						"ports",
						"Ports",
						() => {
							const ports = model.ports();
							if (!ports) return model.portsPending() ? "scanning" : undefined;
							if (ports.status === "unsupported") return "unsupported";
							if (ports.status === "unavailable") return "unavailable";
							const count = ports.listeners.length;
							return `${count ? `${count} ${count === 1 ? "listener" : "listeners"}` : "none"}${ports.status === "partial" ? " · partial" : ""}`;
						},
						() => {
							const ports = model.ports();
							return (
								<col>
									{ports &&
										(ports.status === "ok" || ports.status === "partial") &&
										ports.listeners.slice(0, 3).map((port, index) =>
											line(
												[
													...keyHintSpans(String(index + 1), ""),
													{ t: projectListenerAddress(port) },
													{
														t: `${currentTheme().symbols.symbol("sep.dot")}${truncateToWidth(sidebarText(port.serviceName ?? collapseCommand(port.command)), 64)}`,
														s: "muted",
													},
												],
												`port:${index}`,
												{
													title: "Copy address or choose HTTP/HTTPS. TCP discovery does not identify the protocol.",
												},
											),
										)}
									{line(keyHintSpans("v", "details"), "ports", {
										title: "Project TCP listeners and scan limits. Read-only; never sends.",
										singleLine: true,
									})}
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
							const facts = source.facts();
							const settings = effectiveStatusSettings(source.statusSettings());
							const title = facts.sessionName;
							const accent = settings.sessionAccent !== false ? title : undefined;
							// Reuse status path preferences; identity and usage have independent disclosures.
							const path = segmentView("path", facts, settings);
							const activeModel = segmentView("model", facts, settings);
							return (
								<col>
									{title &&
										line([{ t: sidebarText(title), s: accent ? "accent" : "strong" }], "session", {
											accent,
										})}
									{line(
										[
											{ t: "Preset: ", s: "dim" },
											{ t: sidebarText(source.preset()), s: "strong" },
										],
										"session",
									)}
									{activeModel && line([{ t: "Model: ", s: "dim" }, ...activeModel.spans], "session")}
									{path && line([{ t: "Cwd: ", s: "dim" }, ...path.spans], "session")}
								</col>
							);
						},
					)}
					{section(
						"usage",
						"Session Usage",
						() => undefined,
						() => {
							const source = model.source();
							if (!source) return line([{ t: "Usage is starting", s: "muted" }]);
							const facts = source.facts();
							const settings = effectiveStatusSettings(source.statusSettings());
							const cost = segmentView("cost", facts, settings);
							const context = segmentView("context_pct", facts, settings);
							const { usage } = facts;
							const contextKnown =
								facts.context.window > 0 || facts.context.tokens > 0 || facts.context.percent !== null;
							const sep = currentTheme().symbols.symbol("sep.dot");
							return (
								<col>
									{line([
										{ t: "Cost: ", s: "dim" },
										...(cost?.spans ?? [{ t: "No billed usage", s: "muted" }]),
									])}
									{line([
										{ t: "Context: ", s: "dim" },
										...(contextKnown && context ? context.spans : [{ t: "unavailable", s: "muted" }]),
									])}
									{line([
										{ t: "In: ", s: "dim" },
										{ t: formatNumber(usage.input), s: "statusLineSpend" },
										{ t: `${sep}Out: `, s: "dim" },
										{ t: formatNumber(usage.output), s: "statusLineOutput" },
									])}
									{line([
										{ t: "Cache read: ", s: "dim" },
										{ t: formatNumber(usage.cacheRead), s: "statusLineSpend" },
										{ t: `${sep}write: `, s: "dim" },
										{ t: formatNumber(usage.cacheWrite), s: "statusLineOutput" },
									])}
								</col>
							);
						},
					)}
					{section(
						"provider-usage",
						"Provider Usage",
						() => undefined,
						() => {
							const source = model.source();
							const facts = source?.facts();
							const settings = source ? effectiveStatusSettings(source.statusSettings()) : undefined;
							const rows = quotaRows(
								facts?.quota,
								settings?.segmentOptions?.usage?.showResetCredits !== false,
								facts?.model?.provider,
							);
							const account = facts?.activeAccount;
							return (
								<col>
									{line([
										{ t: "Provider: ", s: "dim" },
										{ t: sidebarText(facts?.model?.provider ?? "unavailable"), s: "strong" },
									])}
									{line([
										{ t: "Account: ", s: "dim" },
										{
											t: sidebarText(
												account?.label ??
													(account?.apiKey ? "API key (identity unavailable)" : "unavailable"),
											),
											s: "muted",
										},
									])}
									{rows.map(row =>
										line([
											...(row.id === "tier"
												? [{ t: "Tier: ", s: "dim" }]
												: row.id === "resets"
													? [{ t: "Resets: ", s: "dim" }]
													: []),
											...row.spans,
										]),
									)}
									{!rows.some(row => row.id !== "tier") && line([{ t: "Usage unavailable", s: "muted" }])}
									{line(keyHintSpans("v", "details"), "usage", { singleLine: true })}
								</col>
							);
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

const SERVICE_STATUS: Readonly<
	Record<"starting" | "running" | "ready" | "restarting" | "stopping" | "exited" | "failed", readonly [string, string]>
> = {
	starting: ["status.running", "muted"],
	running: ["status.running", "accent"],
	ready: ["status.success", "success"],
	restarting: ["status.running", "muted"],
	stopping: ["status.running", "muted"],
	exited: ["status.success", "dim"],
	failed: ["status.error", "error"],
};

const NATIVE_SCROLL_KEYS: Readonly<Record<string, ScrollRequest["by"]>> = {
	up: "line-up",
	down: "line-down",
	pageUp: "page-up",
	pageDown: "page-down",
	home: "start",
	end: "end",
};
