/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, computed, type JSXNode, nativeRendering, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { matchesSelectCancel, selectKeyId } from "../../config/keybindings/matchers";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { buildJobTree, jobTreeGuide } from "../../modes/view-model/overlays/job-tree";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import { SubagentHud, type SubagentHudModel } from "../dock/subagents";
import { TodoHud, type TodoHudModel } from "../dock/todo";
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
	const toggleSection = (section: SidebarSection): void => {
		if (section === "todo") props.todo.collapsed.set(!props.todo.collapsed.peek());
		else if (section === "agents") props.subagents.collapsed.set(!props.subagents.collapsed.peek());
		else model.toggle(section);
	};
	const line = (text: string, action?: string): JSXNode => (
		<text
			role="omp.sidebar.line"
			text={sidebarText(text)}
			wrap="none"
			truncate="end"
			actions={action ? { click: action } : undefined}
		/>
	);
	const section = (id: SidebarSection, title: string, content: () => JSXNode): JSXNode => (
		<col key={id}>
			<text
				role="omp.sidebar.line"
				spans={() => [
					{
						t: `${model.collapsed().has(id) ? "▸" : "▾"} ${title}`,
						s: model.selectedSection() === id ? "accent strong" : "strong",
					},
				]}
				wrap="none"
				actions={{ click: `section:${id}` }}
			/>
			{() => !model.collapsed().has(id) && content()}
		</col>
	);
	return (
		<col
			role={() => (nativeRendering() ? undefined : "omp.sidebar")}
			term={() => ({ model, rows: props.rows(), lane: props.lane === true })}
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
					const at = SIDEBAR_SECTIONS.indexOf(model.selectedSection.peek());
					model.selectedSection.set(SIDEBAR_SECTIONS[(at + 1) % SIDEBAR_SECTIONS.length]!);
				} else if (id === "enter" || id === "left" || id === "right") toggleSection(model.selectedSection.peek());
				else return false;
				return true;
			}}
			onAction={act => {
				const source = model.source.peek();
				if (act === "scroll-up") model.scroll(-3);
				else if (act === "scroll-down") model.scroll(3);
				else if (act.startsWith("section:")) toggleSection(act.slice(8) as SidebarSection);
				else if (act === "agents") source?.openAgents();
				else if (act === "jobs") source?.openJobs();
				else if (act.startsWith("job:")) source?.openJobs(act.slice(4));
				else if (act.startsWith("agent:")) source?.focusAgent(act.slice(6));
				else if (act === "session") source?.openSession();
				else if (act === "close") props.onEscape();
				else if (act === "todo.collapse") props.todo.collapsed.set(!props.todo.collapsed.peek());
				else if (act === "subagents.collapse") props.subagents.collapsed.set(!props.subagents.collapsed.peek());
				else if (act === "subagents.toggle") props.subagents.onToggle?.();
				else if (act.startsWith("subagents.focus="))
					props.subagents.onFocus?.(act.slice("subagents.focus=".length));
			}}
		>
			<col key="body" gap="sm" scroll={scrollRequest}>
				{section("session", "Session", () => {
					const source = model.source();
					if (!source) return line("Session is starting");
					const facts = source.facts();
					return (
						<col>
							{line(facts.sessionName ?? facts.sessionId ?? "Session", "session")}
							{line(facts.model?.name ?? facts.model?.id ?? "No model selected", "session")}
							{line(`Preset: ${source.preset()}`, "session")}
							{line(
								`Context: ${facts.context.percent === null ? "unknown" : `${facts.context.percent.toFixed(1)}%`} · ${facts.context.tokens.toLocaleString()} tokens`,
								"session",
							)}
							{line(`Session cost: $${facts.usage.cost.toFixed(3)}`, "session")}
							{line(facts.cwd, "session")}
						</col>
					);
				})}
				<TodoHud model={props.todo} compact={false} foldable />
				<col key="agents">
					{() =>
						nativeRendering() ? (
							line(`Subagents · ${agentSummary()}`, "subagents.collapse")
						) : (
							<SubagentHud model={props.subagents} summary={agentSummary} entries={liveAgents} />
						)
					}
					{() =>
						!props.subagents.collapsed() && (
							<col>
								{line("Open agent hub", "agents")}
								{() => {
									model.revision();
									return line(`Main: ${model.source()?.activity() ?? "unavailable"}`, "agent:Main");
								}}
								{() =>
									agents()
										.filter(agent => nativeRendering() || !liveAgents().some(entry => entry.id === agent.id))
										.map(agent =>
											line(`${agent.displayName}: ${agent.activity ?? agent.status}`, `agent:${agent.id}`),
										)
								}
							</col>
						)
					}
				</col>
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
					if (ports.status === "unsupported" || ports.status === "unavailable") return line(ports.reason);
					return (
						<col>
							{ports.listeners.length
								? ports.listeners.map(port =>
										line(
											`${port.family === "ipv6" ? `[${port.address}]` : port.address}:${port.port} · ${port.exposure} · ${port.command} (${port.pid})`,
										),
									)
								: line("No attributed TCP listeners")}
							{ports.limitations.map(limit => line(limit))}
							{line(`Observed ${new Date(ports.observedAt).toLocaleTimeString()}`)}
						</col>
					);
				})}
				{line("PgUp/PgDn scroll · Tab section")}
				{line("Enter folds section · Esc returns")}
				{line(props.lane ? "Return to input" : "Close sidebar", "close")}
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
