import { isRecord } from "@oh-my-pi/pi-utils";
import { extractUriScheme, parseInternalUrl } from "../../internal-urls/parse";
import { splitUrlScheme } from "../../internal-urls/url-scheme";

interface ActivityResult {
	readonly details?: unknown;
	readonly isError?: boolean;
}

/** One stable identity per call, independent of execution or delivery status. */
export function toolActivityLabel(name: string, args: unknown): string {
	if (name !== "read" && name !== "write") return name;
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
				return "read";
			case "http":
			case "https":
				return "url";
			default:
				return scheme;
		}
	}
	if (scheme === undefined || scheme === "file") return "write";
	if (scheme !== "agent") return `${scheme} update`;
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
			return "agent control";
	}
	return "send";
}

/** Message cards and grouped counts share their directional identity. */
export function messageActivityLabel(kind: "incoming" | "autoreply" | "relay" | "workpool"): string {
	return kind === "incoming" || kind === "relay" ? "receive" : "send";
}

/** Receipt state is separate from the call's stable identity. */
export function messageActivityStatus(
	result?: ActivityResult,
	partial = false,
): readonly { status: string; count: number }[] {
	if (!result || partial) return [{ status: "pending", count: 1 }];
	const details = result.details;
	const message = isRecord(details) ? details.message : undefined;
	const receipts = isRecord(message) ? message.receipts : undefined;
	const counts = new Map<string, number>();
	if (Array.isArray(receipts)) {
		for (const receipt of receipts) {
			if (!isRecord(receipt) || typeof receipt.outcome !== "string") continue;
			const status = receipt.outcome === "injected" || receipt.outcome === "woken" ? "delivered" : receipt.outcome;
			counts.set(status, (counts.get(status) ?? 0) + 1);
		}
	}
	if (counts.size === 0 && result.isError) counts.set("failed", 1);
	return [...counts].map(([status, count]) => ({ status, count }));
}

/** Compact labels count calls, not paths, ranges or message recipients. */
export function activityLabelSummary(counts: ReadonlyMap<string, number>): string {
	return [...counts]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([label, count]) => (count === 1 ? label : `${label} ×${count}`))
		.join(", ");
}
