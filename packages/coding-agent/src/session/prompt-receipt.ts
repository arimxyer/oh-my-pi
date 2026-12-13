import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { AgentSession } from "./agent-session";

/** Process-local provenance: never serialized with drafts, history, queues or messages. */
export interface PromptReceipt {
	/** Bind provenance to this detached draft snapshot, before the composer resets or changes. */
	matchesDraft?(
		richText: readonly RichTextPart[],
		images: readonly ImageContent[],
		imageLinks: readonly (string | undefined)[],
		audios: readonly AudioContent[],
		audioLinks: readonly (string | undefined)[],
	): boolean;
	accept(session: AgentSession): void | Promise<void>;
}

const receipts = new WeakMap<object, PromptReceipt>();
export function hasPromptReceipt(value: object | undefined): boolean {
	return value !== undefined && receipts.has(value);
}

export function setPromptReceipt(value: object, receipt: PromptReceipt | undefined): void {
	if (receipt) receipts.set(value, receipt);
	else receipts.delete(value);
}

/** Preserve provenance only across known transformations of the same submission. */
export function copyPromptReceipt(source: object | undefined, target: object | undefined): void {
	if (target) setPromptReceipt(target, source && receipts.get(source));
}

/** A split draft is accepted only after every part reaches the agent, not when queued. */
export function splitPromptReceipt(source: object | undefined, targets: readonly object[]): void {
	const receipt = source && receipts.get(source);
	if (!receipt || !targets.length) return;
	let remaining = targets.length;
	let owner: AgentSession | undefined;
	for (const target of targets) {
		let accepted = false;
		setPromptReceipt(target, {
			accept(session) {
				if (accepted || (owner && owner !== session)) return;
				accepted = true;
				owner = session;
				if (--remaining === 0) return receipt.accept(session);
			},
		});
	}
}

/** Only the exact live input message can acknowledge a receipt; identical text is unrelated. */
export function acceptPromptReceipt(message: object, session: AgentSession): void | Promise<void> {
	const receipt = receipts.get(message);
	if (!receipt) return;
	receipts.delete(message);
	return receipt.accept(session);
}
