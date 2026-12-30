import type { ParsedArgv } from "./argv.js";
import type { BrowserProcessResult } from "./env-types.js";
import { redactText } from "./redact.js";
import { isRecord } from "./schemas.js";
import { sliceUtf8Head } from "./text.js";
import {
	batchResults,
	batchTabAction,
	classifyTabAction,
	readApproval,
	readResponseData,
	resolveBatchCommand,
	type Approval,
	type TabSyncAction,
} from "./tab-sync.js";

export function compactCommandSummary(args: readonly string[], maxBytes = 120): string | undefined {
	const joined = args.join(" ").replace(/\s+/gu, " ").trim();
	if (joined.length === 0) {
		return undefined;
	}
	const redacted = redactText(joined);
	const head = sliceUtf8Head(redacted, maxBytes);
	return head === redacted ? redacted : `${head}…`;
}

export interface ApprovalGuidanceOptions {
	/** Non-default inventory/config selectors when the follow-up must target that daemon. */
	readonly configArg?: string;
	readonly namespaceArg?: string;
	/** Bare daemon name, only when the follow-up must explicitly select a session. */
	readonly sessionArg?: string;
	readonly previousCommandSummary?: string;
}

interface Guidance {
	readonly message: string;
	readonly confirm: string;
	readonly deny: string;
}

export type PresentedApproval = Approval & Guidance;

const UNSAFE_FLAG_VALUE = /[\s"'`\\$|&;<>()*?[\]{}~!#\u0000-\u001f\u007f]/u;

function formatFlagValue(value: string): string {
	return value.length === 0 || UNSAFE_FLAG_VALUE.test(value)
		? `'${value.replaceAll("'", "'\\''")}'`
		: value;
}

function pushFlagToken(tokens: string[], flag: string, value: string | undefined): void {
	if (value === undefined) {
		return;
	}
	const formatted = formatFlagValue(value);
	if (value.startsWith("-")) {
		tokens.push(`${flag}=${formatted}`);
	} else {
		tokens.push(flag, formatted);
	}
}

function approvalCommandPrefix(options?: ApprovalGuidanceOptions): string {
	const tokens: string[] = [];
	pushFlagToken(tokens, "--config", options?.configArg);
	pushFlagToken(tokens, "--namespace", options?.namespaceArg);
	pushFlagToken(tokens, "--session", options?.sessionArg);
	return tokens.length === 0 ? "" : `${tokens.join(" ")} `;
}

export function approvalGuidanceFields(
	approval: Approval,
	options?: ApprovalGuidanceOptions,
): Guidance {
	const prefix = approvalCommandPrefix(options);
	const confirm = `${prefix}confirm ${approval.id}`;
	const deny = `${prefix}deny ${approval.id}`;
	const message =
		options?.previousCommandSummary === undefined
			? `Confirmation required for "${approval.action}"; this command did not run. Run "${confirm}" to execute or "${deny}" to cancel.`
			: `Previous command pending (${options.previousCommandSummary}); this command did not run. Run "${confirm}" to execute it or "${deny}" to cancel.`;
	return { message, confirm, deny };
}

/** Replays go through the same renderer as fresh approvals, once the route is known. */
export function replayApproval(
	approval: Approval,
	pendingSummary: string | undefined,
	currentSummary: string | undefined,
): BrowserProcessResult & { readonly exitCode: 0 } {
	const previousCommandSummary = pendingSummary ?? "another browser command";
	const data = {
		confirmation_required: true,
		confirmation_id: approval.id,
		action: approval.action,
		...(previousCommandSummary !== currentSummary ? { previousCommandSummary } : {}),
	};
	return {
		stdout: JSON.stringify({ success: true, data, error: null }),
		stderr: "",
		exitCode: 0,
		timedOut: false,
		aborted: false,
	};
}

interface Slot {
	readonly record: Record<string, unknown>;
	readonly step?: Record<string, unknown>;
}

function confirmedApprovalRecord(value: unknown): Record<string, unknown> | undefined {
	const payload = readResponseData(value) ?? value;
	if (!isRecord(payload) || payload["confirmed"] !== true) {
		return undefined;
	}
	return readResponseData(payload["result"]);
}

/** Inspect only native response boundaries, never arbitrary eval or page data. */
function approvalSlots(
	data: unknown,
	command: string | undefined,
	batchCommands?: readonly ParsedArgv[],
): Slot[] {
	const slots: Slot[] = [];
	function add(record: unknown, step?: Record<string, unknown>): void {
		if (isRecord(record) && record["confirmation_required"] === true) {
			slots.push({ record, ...(step === undefined ? {} : { step }) });
		}
	}
	add(data);
	if (command === "confirm") {
		add(confirmedApprovalRecord(data));
	}
	if (command === "batch") {
		for (const step of batchResults(data) ?? []) {
			if (!isRecord(step) || step["success"] !== true) {
				continue;
			}
			const stepCommand = resolveBatchCommand(step, batchCommands)?.command;
			add(step, step);
			add(step["result"], step);
			add(step["data"], step);
			if (stepCommand !== "eval") {
				add(readResponseData(step["result"]), step);
				add(confirmedApprovalRecord(step["result"]), step);
			}
		}
	}
	return slots;
}

/** The daemon has one slot. Even when a different batch step failed, the last parked step owns it. */
export function approvalFromResult(
	response: unknown,
	parsed?: ParsedArgv,
	tabAction?: TabSyncAction,
): Approval | undefined {
	const command = parsed?.command ?? (Array.isArray(response) ? "batch" : undefined);
	const data =
		command === "batch" && isRecord(response) ? response["data"] : readResponseData(response);
	const slot = approvalSlots(
		Array.isArray(response) ? response : data,
		command,
		parsed?.batchCommands,
	).at(-1);
	if (slot === undefined) {
		return undefined;
	}
	const approval = readApproval(slot.record);
	const action =
		slot.step === undefined
			? (tabAction ?? classifyTabAction(command, parsed?.subcommand))
			: batchTabAction(slot.step, parsed?.batchCommands);
	return approval !== undefined && action !== undefined
		? { ...approval, tabAction: action }
		: approval;
}

function resolveGuidanceOptions(
	parsed: ParsedArgv,
	active: Record<string, unknown>,
	options?: ApprovalGuidanceOptions,
): ApprovalGuidanceOptions {
	const configArg = options?.configArg ?? parsed.configPath;
	const namespaceArg = options?.namespaceArg ?? parsed.namespace;
	const sessionArg = options?.sessionArg ?? parsed.explicitSession;
	const previousCommandSummary =
		options?.previousCommandSummary ?? active["previousCommandSummary"];
	delete active["previousCommandSummary"];
	return {
		...(configArg !== undefined ? { configArg } : {}),
		...(namespaceArg !== undefined ? { namespaceArg } : {}),
		...(sessionArg !== undefined ? { sessionArg } : {}),
		...(typeof previousCommandSummary === "string" ? { previousCommandSummary } : {}),
	};
}

/** Decorate the renderer's redacted copy in place, leaving cached process JSON untouched. */
export function presentApprovals(
	data: unknown,
	parsed: ParsedArgv,
	options?: ApprovalGuidanceOptions,
): PresentedApproval | undefined {
	const slots = approvalSlots(data, parsed.command, parsed.batchCommands);
	const active = slots.pop()?.record;
	const approval = readApproval(active);
	if (active === undefined || approval === undefined) {
		return undefined;
	}
	for (const { record } of slots) {
		delete record["confirm"];
		delete record["deny"];
		delete record["previousCommandSummary"];
		record["superseded"] = true;
		record["message"] = "Superseded by a later batch approval; this command did not run.";
	}
	const guidance = approvalGuidanceFields(
		approval,
		resolveGuidanceOptions(parsed, active, options),
	);
	Object.assign(active, guidance);
	return { ...approval, ...guidance };
}
