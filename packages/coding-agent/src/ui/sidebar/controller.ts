import { computed, createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { type ProjectPortsResult, scanProjectPorts, watchProjectServices } from "../../exec/project-ports";
import type { UnitSnapshot } from "../../daemon/protocol";
import { listProjectServices } from "../../launch/services";
import type { SidebarModel } from "./model";

/** Owns only refresh lifetimes and a display snapshot; process discovery stays in the shared service. */
export function followSidebar(
	model: SidebarModel,
	scanPorts: (projectDir: string) => Promise<ProjectPortsResult> = scanProjectPorts,
	watchServices: (projectDir: string, onChange: () => void) => Promise<() => void> = watchProjectServices,
	loadServices: (projectDir: string) => Promise<readonly UnitSnapshot[]> = listProjectServices,
): () => void {
	let generation = 0;
	let unwatchServices: (() => void) | undefined;
	let tickTimer: NodeJS.Timeout | undefined;
	const clear = (): void => {
		generation++;
		unwatchServices?.();
		unwatchServices = undefined;
		clearInterval(tickTimer);
		tickTimer = undefined;
	};
	const dispose = createRoot(dispose => {
		const projectDir = computed(() => model.source()?.session().cwd);
		const sessionId = computed(() => model.source()?.session().sessionId);
		const portsExpanded = computed(() => !model.collapsed().has("ports"));
		effect(() => {
			projectDir();
			sessionId();
			untrack(() => {
				model.ports.set(undefined);
				model.services.set([]);
				model.servicesError.set(undefined);
			});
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
				if (!project) return;
				const own = generation;
				let scanning = false;
				let refreshQueued = false;
				const scan = async (): Promise<void> => {
					if (!expanded) return;
					if (own !== generation) return;
					if (scanning) {
						refreshQueued = true;
						return;
					}
					scanning = true;
					model.portsPending.set(true);
					try {
						const result = await scanPorts(project);
						if (own === generation) model.ports.set(result);
					} catch (error) {
						if (own === generation) model.ports.set({ status: "unavailable", reason: errorMessage(error) });
					} finally {
						scanning = false;
						if (own === generation) {
							model.portsPending.set(false);
							if (refreshQueued) {
								refreshQueued = false;
								void scan();
							}
						}
					}
				};
				let loadingServices = false;
				let servicesQueued = false;
				const refreshServices = async (): Promise<void> => {
					if (own !== generation) return;
					if (loadingServices) {
						servicesQueued = true;
						return;
					}
					loadingServices = true;
					try {
						const services = await loadServices(project);
						if (own === generation) {
							model.services.set(services);
							model.servicesError.set(undefined);
						}
					} catch (error) {
						if (own === generation) model.servicesError.set(errorMessage(error));
					} finally {
						loadingServices = false;
						if (own === generation && servicesQueued) {
							servicesQueued = false;
							void refreshServices();
						}
					}
				};
				void refreshServices();
				void scan();
				void watchServices(project, () => {
					void scan();
					void refreshServices();
				}).then(
					unwatch => {
						if (own === generation) unwatchServices = unwatch;
						else unwatch();
					},
					error => logger.debug("Cannot watch project services for Ports", { error: errorMessage(error) }),
				);
			});
		});
		return dispose;
	});
	return () => {
		clear();
		dispose();
	};
}
