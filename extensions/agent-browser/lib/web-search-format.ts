import type { WebSearchResponse } from "../../../src/portable/exa.js";
import { buildStructured } from "../../../src/portable/web-search-format.js";
import { writeSpillFile } from "./output-save.js";

interface StructuredSearchResult {
	readonly structured: ReturnType<typeof buildStructured>;
	readonly spillFailed: boolean;
}

export function buildStructuredWithSpill(
	response: WebSearchResponse,
	fullText: string,
	textTruncated: boolean,
): StructuredSearchResult {
	const inline = buildStructured(response, undefined);
	if (!textTruncated && !inline.truncated) {
		return { structured: inline, spillFailed: false };
	}
	try {
		return { structured: buildStructured(response, writeSpillFile(fullText)), spillFailed: false };
	} catch {
		return { structured: inline, spillFailed: true };
	}
}
