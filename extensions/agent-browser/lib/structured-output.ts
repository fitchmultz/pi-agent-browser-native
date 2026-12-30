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

function jsonScalar(value: unknown): JsonValue {
	if (typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface JsonConversionFrame {
	readonly source: object;
	readonly entries: Iterator<readonly [string | number, unknown]>;
	readonly assign: (key: string | number, value: JsonValue) => void;
}

function* arrayEntries(values: readonly unknown[]): Generator<readonly [number, unknown]> {
	for (const key of values.keys()) {
		if (key in values) {
			yield [key, values[key]];
		}
	}
}

function* recordEntries(
	values: Readonly<Record<string, unknown>>,
): Generator<readonly [string, unknown]> {
	for (const key in values) {
		if (Object.hasOwn(values, key)) {
			const value = values[key];
			if (value !== undefined) {
				yield [key, value];
			}
		}
	}
}

function toJsonRecord(
	source: Record<string, unknown>,
	stack: JsonConversionFrame[],
): Record<string, JsonValue> {
	const result: Record<string, JsonValue> = {};
	stack.push({
		source,
		entries: recordEntries(source),
		assign: (key, value) => {
			Object.defineProperty(result, key, {
				value,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		},
	});
	return result;
}

function beginJsonValue(
	value: unknown,
	stack: JsonConversionFrame[],
	parents: WeakSet<object>,
): JsonValue {
	if (Array.isArray(value) && !parents.has(value)) {
		const result: JsonValue[] = [];
		result.length = value.length;
		parents.add(value);
		stack.push({
			source: value,
			entries: arrayEntries(value),
			assign: (key, child) => {
				if (typeof key === "number") {
					result[key] = child;
				}
			},
		});
		return result;
	}
	if (isRecord(value) && !parents.has(value)) {
		parents.add(value);
		return toJsonRecord(value, stack);
	}
	return jsonScalar(value);
}

function toJsonValue(value: unknown): JsonValue {
	const stack: JsonConversionFrame[] = [];
	const parents = new WeakSet<object>();
	const result = beginJsonValue(value, stack, parents);
	for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
		const entry = frame.entries.next();
		if (entry.done === true) {
			stack.pop();
			parents.delete(frame.source);
		} else {
			const [key, child] = entry.value;
			frame.assign(key, beginJsonValue(child, stack, parents));
		}
	}
	return result;
}

function jsonCharBytes(char: string): number {
	const unit = char.charCodeAt(0);
	if (unit < 32) {
		return /[\b\t\n\f\r]/u.test(char) ? 2 : 6;
	}
	if (unit < 128) {
		return char === '"' || char === "\\" ? 2 : 1;
	}
	if (char.length === 2) {
		return 4;
	}
	if (unit >= 0xd800 && unit <= 0xdfff) {
		return 6;
	}
	return unit < 0x800 ? 2 : 3;
}

function jsonStringBytes(text: string, budget: number): number {
	if (text.length + 2 > budget) {
		return budget + 1;
	}
	let bytes = 2;
	for (const char of text) {
		bytes += jsonCharBytes(char);
		if (bytes > budget) {
			break;
		}
	}
	return bytes;
}

function* jsonBudgetEntries(value: object): Generator<readonly [string | undefined, unknown]> {
	if (Array.isArray(value)) {
		for (const item of value) {
			yield [undefined, item];
		}
	} else if (isRecord(value)) {
		yield* recordEntries(value);
	}
}

interface JsonBudgetFrame {
	readonly entries: ReturnType<typeof jsonBudgetEntries>;
	first: boolean;
}

function measureJsonValue(value: unknown, budget: number, stack: JsonBudgetFrame[]): number {
	if (typeof value === "string") {
		return jsonStringBytes(value, budget);
	}
	if (typeof value === "object" && value !== null) {
		stack.push({ entries: jsonBudgetEntries(value), first: true });
		return 2;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value).length;
	}
	return value === false ? 5 : 4;
}

function fitsStructuredBudget(value: JsonValue): boolean {
	const stack: JsonBudgetFrame[] = [];
	let budget = DEFAULT_MAX_BYTES - measureJsonValue(value, DEFAULT_MAX_BYTES, stack);
	for (let frame = stack.at(-1); budget >= 0 && frame !== undefined; frame = stack.at(-1)) {
		const entry = frame.entries.next();
		if (entry.done === true) {
			stack.pop();
			continue;
		}
		const [key, child] = entry.value;
		if (!frame.first) {
			budget -= 1;
		}
		frame.first = false;
		if (key !== undefined) {
			budget -= jsonStringBytes(key, budget) + 1;
		}
		budget -= measureJsonValue(child, budget, stack);
	}
	return budget >= 0;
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
	spillApproval?: JsonValue,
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
				structured: {
					...base,
					outputPath: spillPath,
					...(spillApproval === undefined ? {} : { approval: spillApproval }),
				},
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
	if (redactedData !== undefined) {
		return { data: toJsonValue(redactedData) };
	}
	return fullText.length > DEFAULT_MAX_BYTES ? undefined : { text: fullText };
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
