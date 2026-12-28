import type { JsonValue } from "@earendil-works/pi-ai";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import { formatSaveFailureWarning } from "./output-save.js";
import { DEFAULT_MAX_BYTES } from "./pi-host.js";
import type { RunProcessResult } from "./process.js";
import type { SessionRoute } from "./session.js";

export type InlineStructuredPayload =
	| { readonly data: JsonValue }
	| { readonly text: string }
	| undefined;

export interface StructuredResolution {
	readonly structured: JsonValue;
	readonly spillPath?: string;
	readonly spillWarning?: string;
}

export interface StructuredBaseContext {
	readonly parsed: ParsedArgv;
	readonly route: SessionRoute;
}

function toJsonRecord(value: Record<string, unknown>, depth: number): { [key: string]: JsonValue } {
	const out: { [key: string]: JsonValue } = {};
	for (const [k, v] of Object.entries(value)) {
		if (v !== undefined) {
			out[k] = toJsonValue(v, depth + 1);
		}
	}
	return out;
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
	if (depth > 20 || value === null) {
		return null;
	}
	switch (typeof value) {
		case "string":
		case "boolean":
			return value;
		case "number":
			return Number.isFinite(value) ? value : null;
		case "object":
			if (Array.isArray(value)) {
				return value.map((item) => toJsonValue(item, depth + 1));
			}
			return isRecord(value) ? toJsonRecord(value, depth) : null;
		case "undefined":
		case "bigint":
		case "function":
		case "symbol":
		default:
			return null;
	}
}

function fitsStructuredBudget(value: JsonValue): boolean {
	return Buffer.byteLength(JSON.stringify(value), "utf8") <= DEFAULT_MAX_BYTES;
}

export function appendStructuredSpillNotice(visibleText: string, spillPath: string): string {
	const base = visibleText.length > 0 ? visibleText : "(empty)";
	return `${base}\n\n[Structured output omitted to fit context budget; full output saved to ${spillPath}]`;
}

export function buildStructuredBase(
	ctx: StructuredBaseContext,
	exitCode: number,
	includeSession: boolean,
	firstScreenshot?: string,
): { readonly [key: string]: JsonValue } {
	return {
		ok: true,
		...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
		...(includeSession && hasText(ctx.route.sessionName) ? { session: ctx.route.sessionName } : {}),
		exitCode,
		...(hasText(firstScreenshot) ? { screenshotPath: firstScreenshot } : {}),
	};
}

export function withStructuredSpillNoticeIfAdded(
	visibleText: string,
	savedPath: string | undefined,
	effectivePath: string | undefined,
): string {
	if (!hasText(savedPath) && hasText(effectivePath)) {
		return appendStructuredSpillNotice(visibleText, effectivePath);
	}
	return visibleText;
}

export function finalizeBoundedStructured(
	base: { readonly [key: string]: JsonValue },
	inlinePayload: InlineStructuredPayload,
	existingPath: string | undefined,
	createSpillFile: (() => string) | undefined,
): StructuredResolution {
	if (inlinePayload !== undefined) {
		const candidate: JsonValue = {
			...base,
			...inlinePayload,
			...(hasText(existingPath) ? { outputPath: existingPath } : {}),
		};
		if (fitsStructuredBudget(candidate)) {
			return {
				structured: candidate,
				...(hasText(existingPath) ? { spillPath: existingPath } : {}),
			};
		}
	}
	if (hasText(existingPath)) {
		return {
			structured: { ...base, outputPath: existingPath },
			spillPath: existingPath,
		};
	}
	if (createSpillFile !== undefined) {
		try {
			const spillPath = createSpillFile();
			return {
				structured: { ...base, outputPath: spillPath },
				spillPath,
			};
		} catch (error) {
			return {
				structured: base,
				spillWarning: formatSaveFailureWarning(undefined, error),
			};
		}
	}
	return { structured: base };
}

export function buildInlineStructuredPayload(
	redactedData: unknown,
	fullText: string,
): InlineStructuredPayload {
	return redactedData !== undefined ? { data: toJsonValue(redactedData) } : { text: fullText };
}

export function extractSpillInlinePayload(
	spill: NonNullable<RunProcessResult["spill"]>,
): InlineStructuredPayload {
	if (spill.hasStructuredData === true) {
		return { data: toJsonValue(spill.structuredData) };
	}
	if (spill.structuredText !== undefined) {
		return { text: spill.structuredText };
	}
	return undefined;
}
