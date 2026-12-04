import { isRecord } from "@oh-my-pi/pi-utils";
import { extractUriScheme, parseInternalUrl } from "../../internal-urls/parse";
import { splitUrlScheme } from "../../internal-urls/url-scheme";

interface ActivityResult {
	readonly details?: unknown;
	readonly isError?: boolean;
}

/** One label per call, never per selected range, file result or broadcast recipient. */
export function toolActivityLabel(name: string, args: unknown, result?: ActivityResult, partial = false): string {
	if (name !== "read" && name !== "write" && name !== "edit") return name;
	if (name === "edit") return "Edits/writes";
	const target = isRecord(args)
		? typeof args.file_path === "string"
			? args.file_path.trim()
			: typeof args.path === "string"
				? args.path.trim()
				: ""
		: "";
	if (!target) return name;
	const scheme = extractUriScheme(target);
	if (name === "read") {
		switch (scheme) {
			case undefined:
			case "file":
				return "Files";
			case "skill":
				return "Skills";
			case "memory":
				return "Memory";
			case "agent":
				return "Agent reads";
			case "http":
			case "https":
				return "URL reads";
			default:
				return `${scheme} reads`;
		}
	}
	if (scheme !== "agent") return "Edits/writes";
	if (splitUrlScheme(target)) {
		const url = parseInternalUrl(target);
		const segments = url.pathname.split("/").filter(Boolean);
		let field = segments.at(-1);
		try {
			field = field === undefined ? undefined : decodeURIComponent(field);
		} catch {
			// A streamed escape may not have its final digits yet.
		}
		// PID-qualified addresses have one agent-id segment before the control field.
		if (
			(segments.length === 1 || (/^\d+$/.test(url.rawHost) && segments.length === 2)) &&
			(field === "model" || field === "effort")
		)
			return "Agent controls";
	}
	// A final result alone is not delivery proof: queued/revived sends and empty broadcasts succeed too.
	const details = result?.details;
	const message = isRecord(details) ? details.message : undefined;
	const receipts = isRecord(message) ? message.receipts : undefined;
	if (
		!partial &&
		result?.isError !== true &&
		Array.isArray(receipts) &&
		receipts.some(
			receipt =>
				isRecord(receipt) &&
				(receipt.outcome === "injected" || receipt.outcome === "woken" || receipt.outcome === "delivered"),
		)
	)
		return "Messages sent";
	return "Message sends";
}
