/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the event controller mounts for keyed session notices. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { ReplayTarget } from "../utils/ui-helpers";
import { Recap } from "../../ui/transcript/messages/notices";

/** Present a row fully described by a scalar key, keeping an identical parked row during repair. */
export function presentKeyedRow(host: Pick<ReplayTarget, "present" | "shell">, key: string, draw: () => JSXNode): void {
	const transcript = host.shell.transcript;
	if (transcript.reuse(key, () => true)) return;
	const block = host.present(draw);
	transcript.remember(block, () => key);
}

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}
