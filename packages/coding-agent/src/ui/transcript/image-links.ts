/**
 * Link targets of transcript images: the file an image opens when its
 * placeholder or inline picture is opened. An image read from a file opens
 * that file through its text link; other targets use a blob copy written once
 * by the host's store, which also backs composer chips. Painting a picture
 * never writes a blob copy.
 */
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { logger } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { blobExtensionForImageMimeType } from "../../utils/image-format";
import { openPath } from "../../utils/open";

/**
 * Terminal role (`term.role`) of the result images a tool block appends under its view's body
 * (while images are on); the tool block draws them under the card.
 */
export const RESULT_IMAGE_ROLE = "omp.tool.image";

/** Wire role of the fallback image in a file read's body. */
export const READ_IMAGE_ROLE = "omp.tool.read.image";

/** Resolve attachment links for this view without writing relocated artifact paths into copied prompts. */
export function attachmentLinks(
	richText: readonly RichTextPart[],
	links: readonly (string | undefined)[] | undefined,
): readonly RichTextPart[] {
	if (!links?.some(link => link !== undefined)) return richText;
	return richText.map(part => {
		if (typeof part === "string" || (part.type !== "image" && part.type !== "video")) return part;
		const link = links[part.n - 1];
		return link && link !== part.link ? { ...part, link } : part;
	});
}

/** Internal select items carry a registered blob id, never a file path or an external URL. */
const IMAGE_SELECT_PREFIX = "omp:transcript-image:";

export function imageSelectItem(blob: string): string {
	return `${IMAGE_SELECT_PREFIX}${blob}`;
}

/** Consume image selections before extension links; only known image blobs can reach the system opener. */
export function activateImageSelect(item: string): boolean {
	if (!item.startsWith(IMAGE_SELECT_PREFIX)) return false;
	const blob = item.slice(IMAGE_SELECT_PREFIX.length);
	if (!getBlob(blob)?.mime.startsWith("image/")) return true;
	const target = imageLinkTarget(blob);
	if (target) openPath(target);
	return true;
}

/** Writes `data` to the host's blob store; `hash` is its SHA-256 hex when known. */
export type ImageBlobWriter = (
	data: Buffer,
	options: { readonly extension?: string; readonly hash?: string },
) => { readonly displayPath: string };

let writer: ImageBlobWriter | undefined;
/** Blob copies already written, by blob id (the bytes' SHA-256). */
const written = new Map<string, string>();
const WRITTEN_LIMIT = 256;

/** Register the host's blob writer; the returned disposer unregisters it unless another replaced it since. */
export function setImageBlobWriter(next: ImageBlobWriter): () => void {
	writer = next;
	written.clear();
	return () => {
		if (writer !== next) return;
		writer = undefined;
		written.clear();
	};
}

/**
 * The file the image registered as `blob` opens: `source` when it was read
 * from one, else a blob copy written through the host. Undefined when neither
 * exists (no writer, unknown blob, a failed write).
 */
export function imageLinkTarget(blob: string | undefined, source?: string): string | undefined {
	if (source) return source;
	if (!blob || !writer) return undefined;
	const cached = written.get(blob);
	if (cached) return cached;
	const entry = getBlob(blob);
	if (!entry) return undefined;
	try {
		const extension = blobExtensionForImageMimeType(entry.mime);
		const { displayPath } = writer(Buffer.from(entry.bytes), { ...(extension ? { extension } : {}), hash: blob });
		if (written.size >= WRITTEN_LIMIT) {
			const oldest = written.keys().next();
			if (!oldest.done) written.delete(oldest.value);
		}
		written.set(blob, displayPath);
		return displayPath;
	} catch (error) {
		logger.warn("Failed to write a transcript image blob", {
			mime: entry.mime,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}
