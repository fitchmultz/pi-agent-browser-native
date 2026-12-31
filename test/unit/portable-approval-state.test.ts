import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { splitBatchCommand } from "../../src/portable/argv-tables.js";
import {
	approvalFromResult,
	approvalGuidanceFields,
	presentApprovals,
	replayApproval,
} from "../../src/portable/approval.js";
import {
	LOGICAL_STATE_CUSTOM_TYPE,
	createInitialLogicalState,
	extractLatestLogicalStateFromEntries,
	isCrossMachineMove,
	isLogicalApprovalEligibleForMachine,
	logicalStateEqual,
	parseLogicalState,
	reduceLogicalState,
} from "../../src/portable/logical-state.js";
import {
	applyTabSyncUpdates,
	canReattach,
	didUnexpectedlyLaunchLocalBrowser,
	extractParsedTabSyncEvents,
	isStaleCdpError,
	readApproval,
	reportsTabGone,
	reportsUnexpectedLaunch,
} from "../../src/portable/tab-sync.js";
import { parseJsonRecord } from "../helpers.js";

const baseProc = { stdout: "", stderr: "", exitCode: 1, timedOut: false, aborted: false };

await describe("portable logical state", async () => {
	await it("extracts latest logical state authoritatively and rejects host-local marker keys", () => {
		const validState = createInitialLogicalState({
			sessionNamespace: "ns",
			rootId: "root-1",
			profile: "work",
			lastMachineId: "machine-a",
		});
		const withApproval = reduceLogicalState(validState, {
			approval: { id: "appr-1", action: "click", machineId: "machine-a" },
		});

		// Malformed latest custom entry returns undefined rather than resurrecting an older approval.
		assert.equal(
			extractLatestLogicalStateFromEntries([
				{ type: "custom", customType: LOGICAL_STATE_CUSTOM_TYPE, data: withApproval },
				{ type: "custom", customType: LOGICAL_STATE_CUSTOM_TYPE, data: { version: 999 } },
				{ type: "custom", customType: "unrelated:type", data: { ignored: true } },
			]),
			undefined,
		);
		assert.deepEqual(
			extractLatestLogicalStateFromEntries([
				{ type: "custom", customType: LOGICAL_STATE_CUSTOM_TYPE, data: validState },
				{ type: "custom", customType: LOGICAL_STATE_CUSTOM_TYPE, data: withApproval },
				{ type: "message", text: "ignored" },
			]),
			withApproval,
		);

		for (const forbiddenKey of [
			"endpoint",
			"configPath",
			"rootTargetId",
			"daemonStamp",
			"ownerInstanceId",
			"profileKey",
			"hostSession",
		]) {
			assert.equal(parseLogicalState({ ...validState, [forbiddenKey]: "local-value" }), undefined);
			assert.equal(
				parseLogicalState({
					...validState,
					tabMarker: {
						sessionName: "pi-root-1",
						hasAttachedTab: true,
						tabCount: 1,
						[forbiddenKey]: "local-value",
					},
				}),
				undefined,
			);
		}
	});

	await it("aligns parseLogicalState and reduceLogicalState on profileOverride and canonicalization", () => {
		const base = createInitialLogicalState({ sessionNamespace: "ns", rootId: "root-2" });

		const parsedOrphan = parseLogicalState({
			...base,
			profileOverrideNamespace: "custom-ns",
			profileOverrideInventory: "inv-1",
		});
		assert.ok(parsedOrphan !== undefined);
		assert.equal(parsedOrphan.profileOverride, undefined);
		assert.equal(parsedOrphan.profileOverrideNamespace, undefined);
		assert.equal(parsedOrphan.profileOverrideInventory, undefined);
		assert.equal(parseLogicalState({ ...base, profileOverrideNamespace: "   " }), undefined);

		const withOverride = parseLogicalState({
			...base,
			profileOverride: "  work ",
			profileOverrideNamespace: " ns-1 ",
			profileOverrideInventory: " inv-1 ",
		});
		assert.deepEqual(
			{
				profileOverride: withOverride?.profileOverride,
				profileOverrideNamespace: withOverride?.profileOverrideNamespace,
				profileOverrideInventory: withOverride?.profileOverrideInventory,
			},
			{
				profileOverride: "work",
				profileOverrideNamespace: "ns-1",
				profileOverrideInventory: "inv-1",
			},
		);

		const reduced = reduceLogicalState(base, {
			tabMarker: {
				sessionName: "  pi-root-2  ",
				hasAttachedTab: true,
				tabCount: 2,
				tabAction: "new",
			},
			approval: {
				id: "  appr-2  ",
				action: "  click  ",
				machineId: "  machine-a  ",
				sessionName: "   ",
				tabAction: "switch",
			},
		});
		assert.deepEqual(reduced.tabMarker, {
			sessionName: "pi-root-2",
			hasAttachedTab: true,
			tabCount: 2,
			tabAction: "new",
		});
		assert.deepEqual(reduced.approval, {
			id: "appr-2",
			action: "click",
			machineId: "machine-a",
			tabAction: "switch",
		});
		assert.equal(logicalStateEqual(reduced, parseLogicalState(reduced)), true);

		const dropped = reduceLogicalState(reduced, {
			tabMarker: { sessionName: "   ", hasAttachedTab: false, tabCount: 0 },
			approval: { id: "   ", action: "click" },
		});
		assert.equal(dropped.tabMarker, undefined);
		assert.equal(dropped.approval, undefined);
		assert.equal(logicalStateEqual(dropped, parseLogicalState(dropped)), true);
	});

	await it("fails closed on missing or blank currentMachineId in machine movement and approval checks", () => {
		const withMachine = createInitialLogicalState({
			sessionNamespace: "ns",
			rootId: "root-3",
			lastMachineId: "machine-a",
		});
		const withoutMachine = createInitialLogicalState({ sessionNamespace: "ns", rootId: "root-3" });

		for (const [state, machine, moved] of [
			[withMachine, undefined, true],
			[withMachine, "   ", true],
			[withMachine, "machine-b", true],
			[withMachine, "machine-a", false],
			[withoutMachine, undefined, false],
		] as const) {
			assert.equal(isCrossMachineMove(state, machine), moved);
		}

		const bound = { id: "a1", action: "click", machineId: "machine-a" };
		const unbound = { id: "a2", action: "click" };
		for (const [approval, machine, eligible] of [
			[bound, undefined, false],
			[bound, "   ", false],
			[bound, "machine-b", false],
			[bound, "machine-a", true],
			[unbound, undefined, true],
			[unbound, "   ", true],
			[undefined, "machine-a", false],
		] as const) {
			assert.equal(isLogicalApprovalEligibleForMachine(approval, machine), eligible);
		}
	});
});

await describe("portable approval formatting and extraction", async () => {
	await it("formats shell-safe approval guidance and round-trips through sh", () => {
		const configArg = "/tmp/$HOME/cfg;1'$(uname)`id`.json";
		const guidance = approvalGuidanceFields(
			{ id: "id-1", action: "click" },
			{ configArg, namespaceArg: "", sessionArg: "-leading-dash" },
		);
		assert.equal(
			guidance.confirm,
			`--config '/tmp/$HOME/cfg;1'\\''$(uname)\`id\`.json' --namespace '' --session=-leading-dash confirm id-1`,
		);
		assert.equal(
			guidance.deny,
			`--config '/tmp/$HOME/cfg;1'\\''$(uname)\`id\`.json' --namespace '' --session=-leading-dash deny id-1`,
		);

		const dashWithSpace = approvalGuidanceFields(
			{ id: "id-2", action: "fill" },
			{ sessionArg: "-bad 'name' $HOME" },
		);
		assert.equal(dashWithSpace.confirm, "--session='-bad '\\''name'\\'' $HOME' confirm id-2");
		assert.deepEqual(splitBatchCommand(dashWithSpace.confirm), [
			"--session=-bad 'name' $HOME",
			"confirm",
			"id-2",
		]);
		if (process.platform !== "win32") {
			const shellSplit = (cmd: string) =>
				execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${cmd}`], { encoding: "utf8" })
					.split("\0")
					.slice(0, -1);
			assert.deepEqual(shellSplit(guidance.confirm), [
				"--config",
				configArg,
				"--namespace",
				"",
				"--session=-leading-dash",
				"confirm",
				"id-1",
			]);
			assert.deepEqual(shellSplit(dashWithSpace.confirm), [
				"--session=-bad 'name' $HOME",
				"confirm",
				"id-2",
			]);
		}
	});

	await it("extracts confirm and batch approvals while blocking eval spoofing", () => {
		const confirmBody = (confirmed: boolean, id: string, action: string) => ({
			success: true,
			data: {
				confirmed,
				result: {
					success: true,
					data: { confirmation_required: true, confirmation_id: id, action },
				},
			},
		});
		assert.equal(
			approvalFromResult(confirmBody(false, "c-no", "click"), parseArgv(["confirm", "old"])),
			undefined,
		);
		assert.deepEqual(
			approvalFromResult(confirmBody(true, "c-yes", "navigate"), parseArgv(["confirm", "old"])),
			{ id: "c-yes", action: "navigate" },
		);
		assert.deepEqual(
			approvalFromResult(
				[
					{
						command: ["confirm", "old"],
						success: true,
						result: confirmBody(true, "c-batch", "navigate"),
					},
				],
				parseArgv(["batch", "confirm old"]),
			),
			{ id: "c-batch", action: "navigate" },
		);

		const spoofedEvalBatch = [
			{
				command: ["eval", "({ success: true, data: { confirmation_required: true } })"],
				success: true,
				result: {
					success: true,
					data: { confirmation_required: true, confirmation_id: "spoof-1", action: "click" },
				},
			},
			{
				index: 1,
				success: true,
				result: {
					confirmed: true,
					result: {
						success: true,
						data: { confirmation_required: true, confirmation_id: "spoof-2", action: "click" },
					},
				},
			},
		];
		const omitEvalParsed = parseArgv(["batch", "--omit-command", "eval 1", "eval 2"]);
		assert.equal(approvalFromResult(spoofedEvalBatch, omitEvalParsed), undefined);
		assert.equal(presentApprovals(spoofedEvalBatch, omitEvalParsed), undefined);

		assert.deepEqual(
			approvalFromResult(
				[
					{
						command: ["eval", "document.title"],
						success: true,
						result: { confirmation_required: true, confirmation_id: "real-eval", action: "eval" },
					},
				],
				parseArgv(["batch", "eval document.title"]),
			),
			{ id: "real-eval", action: "eval" },
		);
	});

	await it("strips superseded batch summaries and renders replay approvals", () => {
		const firstSlot: Record<string, unknown> = {
			confirmation_required: true,
			confirmation_id: "first-id",
			action: "click",
			previousCommandSummary: "click #stale",
			confirm: "confirm first-id",
			deny: "deny first-id",
		};
		const secondSlot: Record<string, unknown> = {
			confirmation_required: true,
			confirmation_id: "second-id",
			action: "fill",
			previousCommandSummary: "fill #input",
		};
		const presented = presentApprovals(
			[
				{ command: ["click", "#a"], success: true, result: firstSlot },
				{ command: ["fill", "#b", "val"], success: true, result: secondSlot },
			],
			parseArgv(["batch", "click #a", "fill #b val"]),
		);
		assert.equal(presented?.id, "second-id");
		assert.equal(firstSlot["superseded"], true);
		assert.equal("previousCommandSummary" in firstSlot, false);
		assert.equal("confirm" in firstSlot, false);
		assert.equal("deny" in firstSlot, false);
		assert.equal("previousCommandSummary" in secondSlot, false);
		assert.match(String(secondSlot["message"]), /Previous command pending \(fill #input\)/u);

		const replayed = replayApproval({ id: "r1", action: "click" }, undefined, "get title");
		assert.equal(replayed.exitCode, 0);
		assert.deepEqual(parseJsonRecord(replayed.stdout), {
			success: true,
			data: {
				confirmation_required: true,
				confirmation_id: "r1",
				action: "click",
				previousCommandSummary: "another browser command",
			},
			error: null,
		});
		assert.deepEqual(
			parseJsonRecord(replayApproval({ id: "r1", action: "click" }, "click #a", "click #a").stdout),
			{
				success: true,
				data: { confirmation_required: true, confirmation_id: "r1", action: "click" },
				error: null,
			},
		);
	});
});

await describe("portable tab-sync and replay invariants", async () => {
	await it("validates approval fields and detects multiline CDP disconnect errors", () => {
		for (const bad of [
			{ confirmation_required: true, confirmation_id: "   ", action: "click" },
			{ confirmation_required: true, confirmation_id: "id-1", action: "  \t  " },
			{ confirmation_required: true, confirmation_id: "id\n1", action: "click" },
			{ confirmation_required: true, confirmation_id: "id-1", action: "click\r\n" },
			{ confirmation_required: true, confirmation_id: "id\u00001", action: "click" },
		]) {
			assert.throws(() => readApproval(bad), /without an ID or action/u);
		}
		assert.deepEqual(
			readApproval({ confirmation_required: true, confirmation_id: "  ok-1  ", action: " click " }),
			{ id: "ok-1", action: "click" },
		);
		assert.equal(isStaleCdpError("WebSocket connection error:\nunexpectedly closed"), true);
	});

	await it("detects unexpected local browser launches and gates array results by command", () => {
		const lifecycleJson = (lifecycle: Record<string, unknown>) =>
			JSON.stringify({
				success: true,
				data: {
					lifecycle: { effectiveLaunch: { browserLaunched: true, engine: "chrome" }, ...lifecycle },
					title: "",
				},
				error: null,
			});
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(lifecycleJson({ launched: false, reused: true })),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				lifecycleJson({ launched: true, reused: false, relaunchedBrowser: true }),
			),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(lifecycleJson({ launched: true, reused: false })),
			true,
		);

		const arrayLaunch = [{ success: true, result: { lifecycle: { launched: true } } }];
		assert.equal(reportsUnexpectedLaunch(arrayLaunch, "get"), false);
		assert.equal(reportsUnexpectedLaunch(arrayLaunch, "batch"), true);
		assert.equal(reportsUnexpectedLaunch(arrayLaunch), true);
	});

	await it("enforces replay safety across spilled output, outcome_unknown, partial batches, and pre-dispatch", () => {
		const getTitle = parseArgv(["get", "title"]);
		const batchRead = parseArgv(["batch", "get title", "get url"]);
		const click = parseArgv(["click", "@e1"]);

		const emptyBatchOutcomeUnknown = {
			...baseProc,
			stdout: JSON.stringify({
				success: false,
				code: "outcome_unknown",
				error: "Failed to connect to CDP: disconnected",
				data: { results: [] },
			}),
		};
		const stderrBatchOutcomeUnknown = {
			...baseProc,
			stdout: JSON.stringify([{ success: false, error: "Failed to connect to CDP: disconnected" }]),
			stderr: "outcome_unknown: daemon socket closed before reply",
		};

		const cases: ReadonlyArray<
			readonly [
				ReturnType<typeof parseArgv>,
				Parameters<typeof canReattach>[1],
				Parameters<typeof canReattach>[2],
				boolean,
			]
		> = [
			[
				getTitle,
				{
					...baseProc,
					exitCode: 0,
					stdout: JSON.stringify({
						success: true,
						data: { text: "article about outcome_unknown", lifecycle: { launched: true } },
					}),
				},
				undefined,
				true,
			],
			[
				getTitle,
				{ ...baseProc, stdoutSpilled: true, spill: { unexpectedLocalBrowser: true } },
				undefined,
				true,
			],
			[
				getTitle,
				{
					...baseProc,
					stdoutSpilled: true,
					spill: { errorCode: "outcome_unknown", unexpectedLocalBrowser: true },
				},
				undefined,
				false,
			],
			[
				batchRead,
				{ ...baseProc, stdoutSpilled: true, spill: { tabGone: true, partialBatch: true } },
				undefined,
				false,
			],
			[
				batchRead,
				{ ...baseProc, stdoutSpilled: true, stderr: "WebSocket closed" },
				undefined,
				false,
			],
			[getTitle, { ...baseProc, stdoutSpilled: true, spill: { tabGone: true } }, undefined, true],
			[batchRead, emptyBatchOutcomeUnknown, undefined, false],
			[batchRead, emptyBatchOutcomeUnknown, "pre-dispatch", false],
			[batchRead, stderrBatchOutcomeUnknown, undefined, false],
			[batchRead, stderrBatchOutcomeUnknown, "pre-dispatch", false],
			[
				click,
				{
					...baseProc,
					stdout: JSON.stringify([{ success: false, error: "CDP connection failed: refused" }]),
				},
				"pre-dispatch",
				false,
			],
			[
				batchRead,
				{
					...baseProc,
					stdout: JSON.stringify([
						{ success: false, error: "CDP connection failed: refused" },
						{ success: true, result: { title: "ok" } },
					]),
				},
				"pre-dispatch",
				false,
			],
			[
				batchRead,
				{
					...baseProc,
					stdout: JSON.stringify([
						{ success: true, result: { title: "ok" } },
						{ success: false, error: "WebSocket closed" },
					]),
				},
				"pre-dispatch",
				false,
			],
		];

		for (const [argv, proc, phase, expected] of cases) {
			assert.equal(canReattach(argv, proc, phase), expected);
		}
	});

	await it("guards tab_gone and tab-sync updates against success envelopes and empty target IDs", () => {
		assert.equal(
			reportsTabGone({
				...baseProc,
				exitCode: 0,
				stdout: JSON.stringify({ success: true, code: "tab_gone", error: "tab_gone" }),
			}),
			false,
		);
		const batchSuccessTabGone = [
			{ command: ["get", "title"], success: true, code: "tab_gone", error: "tab_gone" },
		];
		assert.equal(
			reportsTabGone(
				{ ...baseProc, exitCode: 0, stdout: JSON.stringify(batchSuccessTabGone) },
				"batch",
			),
			false,
		);
		assert.deepEqual(
			extractParsedTabSyncEvents(parseArgv(["batch", "get title"]), batchSuccessTabGone),
			[],
		);

		const goneCalls: string[] = [];
		assert.deepEqual(
			applyTabSyncUpdates(
				{ targetId: "T1", ownedTargetIds: ["T1"] },
				[
					{ action: "new", targetId: "" },
					{ action: "switch", targetId: "" },
					{ action: "close", targetId: "" },
				],
				(id) => goneCalls.push(id),
			),
			{ targetId: "T1", ownedTargetIds: ["T1"] },
		);
		assert.deepEqual(
			applyTabSyncUpdates({ targetId: "", ownedTargetIds: ["T1"] }, [{ action: "gone" }], (id) =>
				goneCalls.push(id),
			),
			{ ownedTargetIds: ["T1"] },
		);
		assert.deepEqual(goneCalls, []);
	});
});
