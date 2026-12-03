import { sanitizeText } from "@oh-my-pi/pi-utils";
import { collapseCommand } from "../../cli/ps-model";
import type { ProjectPortsResult } from "../../exec/project-ports";
import { shortenEmbeddedPaths, shortenPath } from "../../utils/render-utils";

/** Plain report shared by text-mode and terminal `/ports` output. */
export function formatProjectPortsReport(projectDir: string, result: ProjectPortsResult): string {
	const lines = [`Project: ${shortenPath(projectDir)}`, ""];
	if (result.status === "unsupported" || result.status === "unavailable") {
		lines.push(
			`${result.status === "unsupported" ? "Not supported" : "Unavailable"}: ${shortenEmbeddedPaths(sanitizeText(result.reason))}`,
		);
		return lines.join("\n");
	}
	lines.push(
		`Snapshot: ${new Date(result.observedAt).toISOString()}`,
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
