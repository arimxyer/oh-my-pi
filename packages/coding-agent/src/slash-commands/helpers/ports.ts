import { formatAge, sanitizeText } from "@oh-my-pi/pi-utils";
import { collapseCommand } from "../../cli/ps-model";
import type { ProjectPortsResult } from "../../exec/project-ports";
import { shortenEmbeddedPaths, shortenPath } from "../../utils/render-utils";

/** Plain report; `/ports` keeps exact timestamps, while sidebar details use a coarse relative age. */
export function formatProjectPortsReport(projectDir: string, result: ProjectPortsResult, relativeTo?: number): string {
	const lines = [
		`Project: ${shortenEmbeddedPaths(sanitizeText(shortenPath(projectDir)))}`,
		"Scope: Project TCP listeners, not all host ports. Scan limits follow when available.",
		"",
	];
	if (result.status === "unsupported" || result.status === "unavailable") {
		lines.push(
			`${result.status === "unsupported" ? "Not supported" : "Unavailable"}: ${shortenEmbeddedPaths(sanitizeText(result.reason))}`,
		);
		return lines.join("\n");
	}
	lines.push(
		`Snapshot: ${
			relativeTo === undefined
				? new Date(result.observedAt).toISOString()
				: formatAge(Math.max(1, (relativeTo - result.observedAt) / 1000))
		}`,
		"Listening TCP ports attributed to this project:",
	);
	if (result.listeners.length === 0) lines.push("No matching listeners found.");
	for (const listener of result.listeners) {
		const address = listener.family === "ipv6" ? `[${listener.address}]` : listener.address;
		lines.push(`${address}:${listener.port} · PID ${listener.pid} · ${listener.exposure}`);
		lines.push(`  ${shortenEmbeddedPaths(collapseCommand(sanitizeText(listener.command)))}`);
	}
	if (result.status === "partial") lines.push("", "Partial scan; some listeners may be unavailable.");
	if (result.limitations.length > 0) {
		lines.push(
			"",
			...result.limitations.map(limitation => `Note: ${shortenEmbeddedPaths(sanitizeText(limitation))}`),
		);
	}
	return lines.join("\n");
}
