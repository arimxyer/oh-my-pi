import { computed, createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { type ProjectPortsResult, scanProjectPorts } from "../../exec/project-ports";
import type { SidebarModel } from "./model";

/** Owns only refresh lifetimes and a display snapshot; process discovery stays in the shared service. */
export function followSidebar(
	model: SidebarModel,
	scanPorts: (projectDir: string) => Promise<ProjectPortsResult> = scanProjectPorts,
): () => void {
	let generation = 0;
	let portTimer: NodeJS.Timeout | undefined;
	let tickTimer: NodeJS.Timeout | undefined;
	const clear = (): void => {
		generation++;
		clearInterval(portTimer);
		clearInterval(tickTimer);
		portTimer = tickTimer = undefined;
	};
	const dispose = createRoot(dispose => {
		const projectDir = computed(() => model.source()?.session().cwd);
		const sessionId = computed(() => model.source()?.session().sessionId);
		const portsExpanded = computed(() => !model.collapsed().has("ports"));
		effect(() => {
			projectDir();
			sessionId();
			untrack(() => model.ports.set(undefined));
		});
		effect(() => {
			const active = model.active();
			const source = model.source();
			const project = projectDir();
			sessionId();
			const expanded = portsExpanded();
			untrack(() => {
				clear();
				model.portsPending.set(false);
				if (!active || !source) return;
				tickTimer = setInterval(() => model.revision.set(model.revision.peek() + 1), 1000);
				tickTimer.unref?.();
				if (!expanded || !project) return;
				const own = generation;
				let scanning = false;
				const scan = async (): Promise<void> => {
					if (scanning) return;
					scanning = true;
					model.portsPending.set(true);
					try {
						const result = await scanPorts(project);
						if (own === generation) model.ports.set(result);
					} catch (error) {
						if (own === generation) model.ports.set({ status: "unavailable", reason: errorMessage(error) });
					} finally {
						scanning = false;
						if (own === generation) model.portsPending.set(false);
					}
				};
				void scan();
				portTimer = setInterval(() => void scan(), 15_000);
				portTimer.unref?.();
			});
		});
		return dispose;
	});
	return () => {
		clear();
		dispose();
	};
}
