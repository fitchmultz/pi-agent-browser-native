import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WebSearchResponse } from "../../../src/portable/exa.js";
import { buildStructured } from "../../../src/portable/web-search-format.js";

function writeSearchSpillFile(fullText: string): string {
	const dir = mkdtempSync(join(tmpdir(), "piab-search-"));
	const filePath = join(dir, "output.txt");
	writeFileSync(filePath, fullText, { encoding: "utf8", mode: 0o600 });
	return filePath;
}

export function buildStructuredWithSpill(
	response: WebSearchResponse,
	fullText: string,
	textTruncated: boolean,
): ReturnType<typeof buildStructured> {
	if (!textTruncated) {
		const inline = buildStructured(response, undefined);
		if (!inline.truncated) {
			return inline;
		}
	}
	return buildStructured(response, writeSearchSpillFile(fullText));
}
