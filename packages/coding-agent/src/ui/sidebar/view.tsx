/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, computed, type JSXNode, nativeRendering, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { matchesSelectCancel, selectKeyId } from "../../config/keybindings/matchers";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { buildJobTree, jobTreeGuide } from "../../modes/view-model/overlays/job-tree";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import { SubagentHud, type SubagentHudModel } from "../dock/subagents";
import { TodoHud, type TodoHudModel } from "../dock/todo";
import { actionHintSpans, actionKey, keyHintSpans } from "../keys/hints";
import { SIDEBAR_SECTIONS, type SidebarModel, type SidebarSection } from "./model";
import "./painter";

export function sidebarText(text: string): string {
	return shortenEmbeddedPaths(sanitizeDisplaySingleLine(text));
}

export interface SidebarProps {
	readonly model: SidebarModel;
	readonly todo: TodoHudModel;
	readonly subagents: SubagentHudModel;
	readonly rows: Accessor<number>;
	readonly focused?: Accessor<boolean>;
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
	const liveAgents = computed(() => {
		const ids = new Set(agents().map(agent => agent.id));
		return props.subagents.entries().filter(entry => ids.has(entry.id));
	});
	const agentSummary = (): string =>
		`${agents().filter(agent => agent.status === "running").length} active / ${agents().length} total`;
	const selectedSection = computed(() =>
		model.selectedSection() === "todo" && !props.todo.window() ? "session" : model.selectedSection(),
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
	const line = (text: string, action?: string, style?: string): JSXNode => (
		<text
			role="omp.sidebar.line"
			spans={[{ t: sidebarText(text), ...(style ? { s: style } : {}) }]}
			wrap="word"
			actions={action ? { click: action } : undefined}
		/>
	);
	const section = (id: SidebarSection, title: string | Accessor<string>, content: () => JSXNode): JSXNode => (
		<col key={id}>
			<text
				role="omp.sidebar.line"
				spans={() => [
					{
						t: `${currentTheme().symbols.symbol(collapsed(id) ? "nav.expand" : "nav.collapse")} ${typeof title === "string" ? title : title()}`,
						s: props.focused?.() && selectedSection() === id ? "accent strong" : "strong",
					},
				]}
				wrap="word"
				actions={{ click: `section:${id}` }}
			/>
			{() => !collapsed(id) && <col role="omp.sidebar.content">{content()}</col>}
		</col>
	);
	const hint = (spans: readonly TspSpan[], action?: string, title?: string): JSXNode => (
		<text
			role="omp.sidebar.line"
			spans={spans}
			wrap="word"
			actions={action ? { click: action } : undefined}
			title={title}
		/>
	);
	const closeDescription = props.lane ? "return to input" : "close sidebar";
	const closeHint = (compact = false): JSXNode => {
		const description = compact ? (props.lane ? "return" : "close") : closeDescription;
		return hint(
			actionKey("tui.select.cancel")
				? actionHintSpans("tui.select.cancel", description)
				: [{ t: description, s: "muted" }],
			"close",
		);
	};
	const toggleHint = (): JSXNode =>
		hint(
			actionKey("app.sidebar.toggle")
				? actionHintSpans("app.sidebar.toggle", "toggle sidebar")
				: [
						{ t: "/sidebar", s: "dim" },
						{ t: " toggle sidebar", s: "muted" },
					],
			"toggle-sidebar",
		);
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
				{spans.length > 0 && hint(spans)}
				{pages.length > 0 && hint(keyHintSpans(pages, "scroll"))}
			</col>
		);
	};
	const footer = (mode: "full" | "compact" | "close" | "key"): JSXNode => (
		<col key={mode}>
			{mode === "full" && navigationHint()}
			{(mode === "full" || mode === "compact") && toggleHint()}
			{mode === "key"
				? hint([{ t: actionKey("tui.select.cancel") || "×", s: "dim" }], "close", closeDescription)
				: closeHint(mode === "close")}
		</col>
	);
	const Body = nativeRendering() ? "list" : "col";
	return (
		<col
			gap={() => (props.rows() >= 4 ? "sm" : "none")}
			role={() => (nativeRendering() ? undefined : "omp.sidebar")}
			term={() => ({ model, rows: props.rows(), lane: props.lane === true })}
			min={() => (nativeRendering() ? { h: `${Math.max(0, props.rows())}lines` } : undefined)}
			max={() => (nativeRendering() ? { h: `${Math.max(0, props.rows())}lines` } : undefined)}
			onKey={key => {
				if (key.kind === "release") return false;
				if (getKeybindings().matches(key, "app.sidebar.toggle")) {
					model.source.peek()?.toggleSidebar();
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
				else if (act === "jobs") source?.openJobs();
				else if (act.startsWith("job:")) source?.openJobs(act.slice(4));
				else if (act.startsWith("agent:")) source?.focusAgent(act.slice(6));
				else if (act === "session") source?.openSession();
				else if (act === "close") props.onEscape();
				else if (act === "toggle-sidebar") source?.toggleSidebar();
				else if (act === "subagents.toggle") props.subagents.onToggle?.();
				else if (act.startsWith("subagents.focus="))
					props.subagents.onFocus?.(act.slice("subagents.focus=".length));
			}}
		>
			<Body key="body" grow={1} basis={0} min={{ h: 0 }} scroll={scrollRequest}>
				<col gap="sm">
					{section("session", "Session", () => {
						const source = model.source();
						if (!source) return line("Session is starting");
						return line(`Preset: ${source.preset()}`, "session");
					})}
					{() =>
						props.todo.window() &&
						section(
							"todo",
							() => {
								const view = props.todo.window()!;
								return `TODO ${view.closed}/${view.total}`;
							},
							() => <TodoHud model={props.todo} presentation="sidebar" />,
						)
					}
					{section(
						"agents",
						() => `Subagents · ${agentSummary()}`,
						() => (
							<col>
								{line("Open agent hub", "agents")}
								{() => {
									model.revision();
									return line(`Main: ${model.source()?.activity() ?? "unavailable"}`, "agent:Main");
								}}
								{() =>
									!nativeRendering() && (
										<SubagentHud model={props.subagents} entries={liveAgents} presentation="sidebar" />
									)
								}
								{() =>
									agents()
										.filter(agent => nativeRendering() || !liveAgents().some(entry => entry.id === agent.id))
										.map(agent =>
											line(`${agent.displayName}: ${agent.activity ?? agent.status}`, `agent:${agent.id}`),
										)
								}
							</col>
						),
					)}
					{section("jobs", "Jobs", () => {
						model.revision();
						const snapshot = model.source()?.jobs();
						if (!snapshot) return line("Jobs unavailable");
						const jobs = [...snapshot.running, ...snapshot.recent];
						if (!jobs.length) return line("No background jobs", "jobs");
						return (
							<col>
								{buildJobTree(jobs, snapshot.agents ?? [], snapshot.rootId).map(row => {
									const guide = jobTreeGuide(row, currentTheme().symbols);
									if (row.kind === "agent") return line(`${guide}${row.agent.id}`, `agent:${row.agent.id}`);
									const job = row.job;
									const elapsed = formatDuration(Math.max(0, (job.endTime ?? Date.now()) - job.startTime));
									return line(
										`${guide}${job.status} ${elapsed} · ${job.caption ?? job.intent ?? job.label}`,
										`job:${job.id}`,
									);
								})}
							</col>
						);
					})}
					{section("ports", "Project TCP ports", () => {
						const ports = model.ports();
						if (!ports) return line(model.portsPending() ? "Scanning project listeners…" : "No scan available");
						if (ports.status === "unsupported" || ports.status === "unavailable")
							return (
								<col>
									{line(`${ports.status === "unsupported" ? "Unsupported" : "Unavailable"}: ${ports.reason}`)}
									{line("/ports for details", undefined, "dim")}
								</col>
							);
						return (
							<col>
								{ports.listeners.length
									? ports.listeners.map(port => (
											<col>
												{line(
													`${port.family === "ipv6" ? `[${port.address}]` : port.address}:${port.port} · ${port.exposure}`,
												)}
												{line(`${port.command} · PID ${port.pid}`)}
											</col>
										))
									: line("No attributed TCP listeners")}
								{ports.status === "partial" && line("Partial scan", undefined, "warning")}
								{line("/ports for scope and limits", undefined, "dim")}
							</col>
						);
					})}
				</col>
			</Body>
			<col key="footer" shrink={0}>
				{() =>
					nativeRendering() ? (
						props.rows() >= 2 &&
						footer(
							props.rows() >= 12 ? "full" : props.rows() >= 6 ? "compact" : props.rows() >= 4 ? "close" : "key",
						)
					) : (
						<>
							{footer("full")}
							{footer("compact")}
							{footer("close")}
							{footer("key")}
						</>
					)
				}
			</col>
		</col>
	);
}

const NATIVE_SCROLL_KEYS: Readonly<Record<string, ScrollRequest["by"]>> = {
	up: "line-up",
	down: "line-down",
	pageUp: "page-up",
	pageDown: "page-down",
	home: "start",
	end: "end",
};
