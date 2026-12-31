#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

const WORKFLOW_FILE_RE = /\.ya?ml$/u;
const SHARED_AUTOMATION_RE = /^fitchmultz\/\.github(?:\/|@)/iu;
const FLOATING_BASELINE_RE = /^fitchmultz\/\.github\/\.github\/workflows\/baseline\.yml@main$/u;
const SHA_PINNED_USES_RE =
	/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/u;
const DOCKER_DIGEST_RE = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/u;
const IMAGE_DIGEST_RE = /^[^\s@]+@sha256:[0-9a-f]{64}$/u;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const OS_PATTERNS = /** @type {const} */ ([
	["linux", /(?:^|[-_])(?:ubuntu|linux)(?:$|[-_])|^ubuntu-/u],
	["macos", /(?:^|[-_])(?:macos|darwin)(?:$|[-_])|^macos-/u],
	["windows", /(?:^|[-_])windows(?:$|[-_])|^windows-/u],
]);
const wordSet = (/** @type {string} */ s) => new Set(s.split(" "));
const INLINE_SHELLS = wordSet("sh bash dash zsh ash ksh");
const WORKFLOW_EXPRESSION_RE = /\$\{\{[\s\S]*?\}\}/gu;
const EXPRESSION_PLACEHOLDER = "__gha_expr__";
const NPM_INSTALL_SUBCOMMANDS = wordSet(
	"ci clean-install ic install-clean cit clean-install-test install-ci-test install i in ins inst insta instal isnt isnta isntal isntall add",
);
const NPM_VALUE_FLAGS = wordSet(
	"--omit --include --prefix -C --workspace -w --cache --registry --userconfig --globalconfig --loglevel --logdir --location -L --cpu --os --libc --tag --otp --scope --before --install-strategy --audit-level --script-shell --shell --node-options --proxy --https-proxy --noproxy --ca --cafile --cert --key --fetch-retries --fetch-retry-factor --fetch-retry-mintimeout --fetch-retry-maxtimeout --fetch-timeout --maxsockets",
);

/**
 * @typedef {{ valueFlags: ReadonlySet<string>; takesPositional: boolean; splitString?: boolean; abortFlags?: ReadonlySet<string> }} WrapperSpec
 * @typedef {{ filePath: string; line: number }} WorkflowLocation
 * @typedef {WorkflowLocation & { message: string }} WorkflowFinding
 * @typedef {{ pin?: WorkflowLocation & { sha: string } }} SharedAutomation
 * @typedef {{ filePath: string; doc: import("yaml").Document; lineCounter: LineCounter; findings: WorkflowFinding[]; workflowPermissions: unknown; workflowShell: string | undefined; sharedAutomation: SharedAutomation }} CheckContext
 * @typedef {{ rawValue: unknown; lineNode: unknown }} MapEntry
 * @typedef {{ rootDir: string | undefined; targets: string[]; help: boolean }} CliOptions
 * @import { Command, SyntaxNode, Word, WordPart } from "unbash"
 */

/** @type {ReadonlyMap<string, WrapperSpec>} */
const WRAPPER_SPECS = new Map([
	[
		"env",
		{
			valueFlags: wordSet("-u --unset -C --chdir -a --argv0"),
			takesPositional: false,
			splitString: true,
		},
	],
	[
		"sudo",
		{
			valueFlags: wordSet(
				"-u --user -g --group -h --host -p --prompt -r --role -t --type -C --close-from -D --chdir -R --chroot -T --command-timeout -U --other-user",
			),
			takesPositional: false,
		},
	],
	["timeout", { valueFlags: wordSet("-k --kill-after -s --signal"), takesPositional: true }],
	["nice", { valueFlags: wordSet("-n --adjustment"), takesPositional: false }],
	["exec", { valueFlags: wordSet("-a"), takesPositional: false }],
	["command", { valueFlags: new Set(), takesPositional: false, abortFlags: wordSet("-v -V") }],
	["nohup", { valueFlags: new Set(), takesPositional: false }],
]);

/** @param {unknown} node @param {LineCounter} lineCounter @param {number} fallback */
function nodeLine(node, lineCounter, fallback) {
	return isNode(node) && node.range !== undefined && node.range !== null
		? lineCounter.linePos(node.range[0]).line
		: fallback;
}

/** @param {import("yaml").Document} doc @param {unknown} node */
function resolveNode(doc, node) {
	/** @type {Set<unknown>} */
	const seen = new Set();
	let current = node;
	while (isAlias(current)) {
		if (seen.has(current)) {
			return;
		}
		seen.add(current);
		current = current.resolve(doc);
	}
	return isNode(current) ? current : undefined;
}

/** @param {import("yaml").Document} doc @param {unknown} node */
function readScalarString(doc, node) {
	const resolved = resolveNode(doc, node);
	return isScalar(resolved) && typeof resolved.value === "string" ? resolved.value : undefined;
}

/** @param {import("yaml").Document} doc @param {unknown} rawValue @param {import("yaml").YAMLMap[]} out */
function pushMergeTargets(doc, rawValue, out) {
	const target = resolveNode(doc, rawValue);
	if (isMap(target)) {
		out.push(target);
	} else if (isSeq(target)) {
		for (const item of target.items) {
			const resolved = resolveNode(doc, item);
			if (isMap(resolved)) {
				out.push(resolved);
			}
		}
	}
}

/** @param {import("yaml").Document} doc @param {import("yaml").YAMLMap} map @param {Set<import("yaml").YAMLMap>} [visited] */
function collectMapEntries(doc, map, visited = new Set()) {
	/** @type {Map<string, MapEntry>} */
	const result = new Map();
	if (visited.has(map)) {
		return result;
	}
	visited.add(map);
	/** @type {import("yaml").YAMLMap[]} */
	const mergedMaps = [];
	for (const item of map.items) {
		if (!isPair(item)) {
			continue;
		}
		const keyNode = resolveNode(doc, item.key);
		if (
			isScalar(keyNode) &&
			(keyNode.value === "<<" || (typeof keyNode.value === "symbol" && keyNode.source === "<<"))
		) {
			pushMergeTargets(doc, item.value, mergedMaps);
		} else if (isScalar(keyNode) && typeof keyNode.value === "string") {
			result.set(keyNode.value, { rawValue: item.value, lineNode: item.value ?? item.key });
		}
	}
	for (const merged of mergedMaps) {
		for (const [key, entry] of collectMapEntries(doc, merged, visited)) {
			if (!result.has(key)) {
				result.set(key, entry);
			}
		}
	}
	return result;
}

/** @param {CheckContext} ctx @param {Map<string, MapEntry>} fields */
function isReadOnlyCaller(ctx, fields) {
	const secrets = resolveNode(ctx.doc, fields.get("secrets")?.rawValue);
	if (secrets !== undefined && (!isMap(secrets) || collectMapEntries(ctx.doc, secrets).size > 0)) {
		return false;
	}
	const override = fields.get("permissions");
	const permissions = resolveNode(
		ctx.doc,
		override === undefined ? ctx.workflowPermissions : override.rawValue,
	);
	if (readScalarString(ctx.doc, permissions) === "read-all") {
		return true;
	}
	// An unspecified token can inherit write permissions from the repository.
	return (
		isMap(permissions) &&
		collectMapEntries(ctx.doc, permissions)
			.entries()
			.every(([permission, { rawValue }]) => {
				const value = readScalarString(ctx.doc, rawValue);
				return value === "none" || (permission !== "id-token" && value === "read");
			})
	);
}

/** @param {CheckContext} ctx @param {number} line @param {string} rawValue @param {Map<string, MapEntry>} [jobFields] */
function validateUses(ctx, line, rawValue, jobFields) {
	const value = rawValue.trim();
	const local =
		value.length > 2 && !value.includes("@") && (value.startsWith("./") || value.startsWith("$/"));
	if (
		local ||
		(jobFields !== undefined &&
			FLOATING_BASELINE_RE.test(value) &&
			isReadOnlyCaller(ctx, jobFields))
	) {
		return;
	}
	if (value.startsWith("docker://")) {
		if (!DOCKER_DIGEST_RE.test(value)) {
			ctx.findings.push({
				filePath: ctx.filePath,
				line,
				message: `Unpinned Docker action "uses: ${value}"; pin to a "@sha256:<64-hex>" digest.`,
			});
		}
		return;
	}
	if (!SHA_PINNED_USES_RE.test(value)) {
		ctx.findings.push({
			filePath: ctx.filePath,
			line,
			message: `Unpinned "uses: ${value}"; pin external actions and reusable workflows to a full 40-char lowercase hex commit SHA.`,
		});
		return;
	}
	if (SHARED_AUTOMATION_RE.test(value)) {
		checkSharedPin(ctx, line, value.slice(value.lastIndexOf("@") + 1));
	}
}

/** @param {CheckContext} ctx @param {number} line @param {string} sha */
function checkSharedPin(ctx, line, sha) {
	ctx.sharedAutomation.pin ??= { filePath: ctx.filePath, line, sha };
	const expected = ctx.sharedAutomation.pin;
	if (sha !== expected.sha) {
		ctx.findings.push({
			filePath: ctx.filePath,
			line,
			message: `Shared automation pin ${sha} must match ${expected.sha} at ${expected.filePath}:${String(expected.line)}.`,
		});
	}
}

/** @param {import("yaml").Document} doc @param {string} ref */
function isResolvedAutomationRef(doc, ref) {
	if (/^\$\{\{\s*inputs\.automation-ref\s*\}\}$/u.test(ref)) {
		const input = ["on", "workflow_call", "inputs", "automation-ref"];
		return doc.getIn([...input, "required"]) === true && !doc.hasIn([...input, "default"]);
	}
	const job = /^\$\{\{\s*needs\.([\w-]+)\.outputs\.automation-ref\s*\}\}$/u.exec(ref)?.[1];
	if (job === undefined) {
		return false;
	}
	const producer = doc.getIn(["jobs", job, "uses"]);
	return (
		typeof producer === "string" &&
		/^fitchmultz\/\.github\/\.github\/workflows\/(?:resolve-hosts|npm-release-plan)\.yml@/iu.test(
			producer,
		)
	);
}

/** @param {string} uses */
function isSharedWorkflow(uses) {
	return (
		SHARED_AUTOMATION_RE.test(uses) ||
		/^[.$]\/\.github\/workflows\/release-qualification\.yml$/u.test(uses)
	);
}

/** @param {CheckContext} ctx @param {Map<string, MapEntry>} fields @param {number} line @param {"ref" | "automation-ref"} key */
function checkAutomationInputs(ctx, fields, line, key) {
	const mapping = resolveNode(ctx.doc, fields.get("with")?.rawValue);
	if (!isMap(mapping)) {
		return;
	}
	// Actions input names are case-insensitive for both checkout and reusable calls.
	const inputs = new Map(
		collectMapEntries(ctx.doc, mapping)
			.entries()
			.map(([name, entry]) => [name.toLowerCase(), entry]),
	);
	if (key === "ref") {
		const repository = readScalarString(ctx.doc, inputs.get("repository")?.rawValue);
		if (repository?.trim().toLowerCase() !== "fitchmultz/.github") {
			return;
		}
	} else if (!inputs.has(key)) {
		return;
	}
	const entry = inputs.get(key);
	const ref = readScalarString(ctx.doc, entry?.rawValue) ?? "";
	const refLine = nodeLine(entry?.lineNode, ctx.lineCounter, line);
	if (/^[a-f0-9]{40}$/u.test(ref)) {
		checkSharedPin(ctx, refLine, ref);
	} else if (!isResolvedAutomationRef(ctx.doc, ref.trim())) {
		ctx.findings.push({
			filePath: ctx.filePath,
			line: refLine,
			message: `Shared automation with.${key} must use the reviewed SHA or a resolved automation-ref.`,
		});
	}
}

/** @param {CheckContext} ctx @param {number} line @param {string} key @param {string} rawValue */
function validateImageRef(ctx, line, key, rawValue) {
	const value = rawValue.trim();
	if (value.length > 0 && !IMAGE_DIGEST_RE.test(value)) {
		ctx.findings.push({
			filePath: ctx.filePath,
			line,
			message: `Unpinned "${key}: ${value}"; container and image references must be pinned to a "@sha256:<64-hex>" digest.`,
		});
	}
}

/** @param {string} label */
function classifyRunnerOs(label) {
	const norm = label.trim().toLowerCase();
	if (norm.length === 0 || norm.includes("${{")) {
		return;
	}
	for (const [family, pattern] of OS_PATTERNS) {
		if (pattern.test(norm)) {
			return family;
		}
	}
	return;
}

/** @param {CheckContext} ctx @param {number} line @param {import("yaml").YAMLSeq} seq */
function validateRunsOnSeq(ctx, line, seq) {
	/** @type {string[]} */
	const labels = [];
	/** @type {Set<string>} */
	const families = new Set();
	for (const item of seq.items) {
		const label = readScalarString(ctx.doc, item)?.trim();
		if (label === undefined || label.length === 0) {
			continue;
		}
		labels.push(label);
		const family = classifyRunnerOs(label);
		if (family !== undefined) {
			families.add(family);
		}
	}
	if (families.size > 1) {
		const sorted = [...families].sort((left, right) => left.localeCompare(right)).join(", ");
		ctx.findings.push({
			filePath: ctx.filePath,
			line,
			message: `Conflicting OS families (${sorted}) combined in runs-on array [${labels.join(", ")}].`,
		});
	}
}

/** @param {WordPart} part @returns {string} */
function staticShellPart(part) {
	if ("value" in part) {
		return part.value;
	}
	if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
		return part.parts.map(staticShellPart).join("");
	}
	// The walk checks substitutions where they run, before their values reach an inner shell.
	return "x";
}

/** @param {Word} word */
function staticShellWord(word) {
	return word.parts?.map(staticShellPart).join("") ?? word.value;
}

/** @param {Command} command */
function shellArgv(command) {
	return command.name === undefined
		? []
		: [
				staticShellWord(command.name),
				...command.args.map((arg) => (arg.type === "Word" ? staticShellWord(arg) : arg.text)),
			];
}

/** @param {Command} command */
function shellStdin(command) {
	const input = command.redirects.findLast(({ descriptor, operator }) =>
		descriptor === undefined
			? operator.startsWith("<")
			: descriptor.type === "FileDescriptor" && descriptor.value === 0,
	);
	if (input?.type === "HereString") {
		return input.target === undefined ? undefined : `${staticShellWord(input.target)}\n`;
	}
	if (input?.type !== "HereDoc") {
		return;
	}
	const { body, delimiter, operator } = input;
	const source =
		delimiter?.quoted === true
			? body.text
			: (body.parts?.map(staticShellPart).join("") ??
				body.text.replaceAll(/\\[\\$`\n]/gu, (escape) =>
					escape === "\\\n" ? "" : escape.slice(1),
				));
	return operator === "<<-" ? source.replaceAll(/^\t+/gmu, "") : source;
}

/** @param {string} flag @param {string | undefined} nextArg */
function extractEnvSplitString(flag, nextArg) {
	if (flag === "-S" || flag === "--split-string") {
		return nextArg ?? "";
	}
	return flag.startsWith("--split-string=") ? flag.slice("--split-string=".length) : undefined;
}

/** @param {readonly string[]} args @param {number} start @param {WrapperSpec} spec @param {string[]} nested */
function skipWrapperArgs(args, start, spec, nested) {
	let idx = start;
	while (idx < args.length && (args[idx] ?? "").startsWith("-")) {
		const flag = args[idx] ?? "";
		idx += 1;
		if (flag === "--") {
			break;
		}
		if (spec.abortFlags?.has(flag) === true) {
			return -1;
		}
		const splitVal = spec.splitString === true ? extractEnvSplitString(flag, args[idx]) : undefined;
		if (splitVal !== undefined) {
			nested.push(splitVal);
			return -1;
		}
		if (spec.valueFlags.has(flag) && idx < args.length) {
			idx += 1;
		}
	}
	return spec.takesPositional && idx < args.length ? idx + 1 : idx;
}

/** @param {readonly string[]} args @param {string[]} nested */
function skipShellPrefixes(args, nested) {
	let idx = 0;
	while (idx < args.length) {
		const word = args[idx] ?? "";
		if (ENV_ASSIGNMENT_RE.test(word)) {
			idx += 1;
			continue;
		}
		const spec = WRAPPER_SPECS.get(word.slice(word.lastIndexOf("/") + 1));
		if (spec === undefined) {
			break;
		}
		idx = skipWrapperArgs(args, idx + 1, spec, nested);
		if (idx < 0) {
			return args.length;
		}
	}
	return idx;
}

/** @param {string | undefined} shell */
function isBashRun(shell) {
	if (shell === undefined) {
		return true; // Unspecified shells use Bash or sh on the supported CI hosts.
	}
	const templates = [shell.replaceAll(WORKFLOW_EXPRESSION_RE, EXPRESSION_PLACEHOLDER)];
	for (const template of templates) {
		const command = parseShell(template).commands[0]?.command;
		if (command?.type === "Command") {
			const args = shellArgv(command);
			const interpreter = path.posix.basename(args[skipShellPrefixes(args, templates)] ?? "");
			if (INLINE_SHELLS.has(interpreter) || interpreter.includes(EXPRESSION_PLACEHOLDER)) {
				return true;
			}
		}
	}
	return false;
}

/** @param {readonly string[]} args @param {number} start @param {string | undefined} stdin */
function extractInlineShellScript(args, start, stdin) {
	let sawC = false;
	let sawS = false;
	let i = start + 1;
	for (; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (arg === "--" || arg === "-") {
			i += 1;
			break;
		}
		if (!/^[-+][A-Za-z]+$|^--/u.test(arg)) {
			break;
		}
		sawC ||= /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg);
		sawS ||= /^-[A-Za-z]*s[A-Za-z]*$/u.test(arg);
		if (
			/^[-+][A-Za-z]*[oO]$/u.test(arg) ||
			arg === "--init-file" ||
			arg === "--rcfile" ||
			arg === "--emulate"
		) {
			i += 1;
		}
	}
	if (sawC) {
		return args[i];
	}
	return sawS || i >= args.length ? stdin : undefined;
}

/** @param {string} token @param {string | undefined} nextToken */
function classifyIgnoreScriptsFlag(token, nextToken) {
	const lower = token.toLowerCase();
	if (lower === "--ignore-scripts") {
		const next = (nextToken ?? "").toLowerCase();
		if (next === "false" || next === "0" || next === "no") {
			return { enable: false, consumeNext: true };
		}
		return { enable: true, consumeNext: next === "true" || next === "1" || next === "yes" };
	}
	if (lower === "--ignore-scripts=true" || lower === "--ignore-scripts=1") {
		return { enable: true, consumeNext: false };
	}
	if (
		lower.startsWith("--ignore-scripts=") ||
		lower === "--no-ignore-scripts" ||
		lower.startsWith("--no-ignore-scripts=")
	) {
		return { enable: false, consumeNext: false };
	}
	return;
}

/** @param {readonly string[]} args @param {number} start */
function parseNpmInvocation(args, start) {
	/** @type {string | undefined} */
	let subcommand;
	let enabled = false;
	let disabled = false;
	for (let i = start + 1; i < args.length; i += 1) {
		const token = args[i] ?? "";
		if (token === "--") {
			break;
		}
		const ig = classifyIgnoreScriptsFlag(token, args[i + 1]);
		if (ig !== undefined) {
			enabled = enabled || ig.enable;
			disabled = disabled || !ig.enable;
			if (ig.consumeNext) {
				i += 1;
			}
		} else if (token.startsWith("-")) {
			if (NPM_VALUE_FLAGS.has(token) && i + 1 < args.length) {
				i += 1;
			}
		} else if (subcommand === undefined) {
			subcommand = token;
		}
	}
	return { subcommand, enabled, disabled };
}

/** @param {CheckContext} ctx @param {number} line @param {readonly string[]} args @param {number} start */
function checkNpmCommand(ctx, line, args, start) {
	const parsed = parseNpmInvocation(args, start);
	if (parsed.subcommand === undefined || !NPM_INSTALL_SUBCOMMANDS.has(parsed.subcommand)) {
		return;
	}
	if (parsed.enabled && !parsed.disabled) {
		return;
	}
	ctx.findings.push({
		filePath: ctx.filePath,
		line,
		message: `"npm ${parsed.subcommand}" in workflow run block must include "--ignore-scripts".`,
	});
}

/** @param {CheckContext} ctx @param {number} line @param {string} script */
function scanShellScript(ctx, line, script) {
	const scripts = [script];
	/** @param {SyntaxNode} node */
	function visit(node) {
		if (node.type === "Command") {
			const args = shellArgv(node);
			const start = skipShellPrefixes(args, scripts);
			const cmd = args[start] ?? "";
			const base = cmd.slice(cmd.lastIndexOf("/") + 1);
			if (INLINE_SHELLS.has(base)) {
				const inline = extractInlineShellScript(args, start, shellStdin(node));
				if (inline !== undefined) {
					scripts.push(inline);
				}
			} else if (base === "npm") {
				checkNpmCommand(ctx, line, args, start);
			}
		}
		forEachChild(node, visit);
	}
	for (const source of scripts) {
		// GitHub substitutes expressions before the shell parses the script.
		visit(parseShell(source.replaceAll(WORKFLOW_EXPRESSION_RE, EXPRESSION_PLACEHOLDER)));
	}
}

/** @param {CheckContext} ctx @param {MapEntry} entry @param {string} scalarKey @param {number} fallbackLine */
function checkContainerLike(ctx, entry, scalarKey, fallbackLine) {
	const line = nodeLine(entry.lineNode, ctx.lineCounter, fallbackLine);
	const resolved = resolveNode(ctx.doc, entry.rawValue);
	if (isScalar(resolved) && typeof resolved.value === "string") {
		validateImageRef(ctx, line, scalarKey, resolved.value);
		return;
	}
	const imgEntry = isMap(resolved) ? collectMapEntries(ctx.doc, resolved).get("image") : undefined;
	const imgVal = imgEntry === undefined ? undefined : readScalarString(ctx.doc, imgEntry.rawValue);
	if (imgEntry !== undefined && imgVal !== undefined) {
		validateImageRef(ctx, nodeLine(imgEntry.lineNode, ctx.lineCounter, line), "image", imgVal);
	}
}

/** @param {CheckContext} ctx @param {MapEntry} runsOnEntry @param {number} fallbackLine */
function checkRunsOn(ctx, runsOnEntry, fallbackLine) {
	const line = nodeLine(runsOnEntry.lineNode, ctx.lineCounter, fallbackLine);
	const resolved = resolveNode(ctx.doc, runsOnEntry.rawValue);
	if (isSeq(resolved)) {
		validateRunsOnSeq(ctx, line, resolved);
		return;
	}
	const labelsEntry = isMap(resolved)
		? collectMapEntries(ctx.doc, resolved).get("labels")
		: undefined;
	const labelsNode =
		labelsEntry === undefined ? undefined : resolveNode(ctx.doc, labelsEntry.rawValue);
	if (labelsEntry !== undefined && isSeq(labelsNode)) {
		validateRunsOnSeq(ctx, nodeLine(labelsEntry.lineNode, ctx.lineCounter, line), labelsNode);
	}
}

/** @param {import("yaml").Document} doc @param {Map<string, MapEntry> | undefined} fields */
function defaultRunShell(doc, fields) {
	const defaults = resolveNode(doc, fields?.get("defaults")?.rawValue);
	const run = isMap(defaults)
		? resolveNode(doc, collectMapEntries(doc, defaults).get("run")?.rawValue)
		: undefined;
	return isMap(run)
		? readScalarString(doc, collectMapEntries(doc, run).get("shell")?.rawValue)
		: undefined;
}

/** @param {CheckContext} ctx @param {unknown} stepItem @param {number} fallbackLine @param {string | undefined} defaultShell */
function checkStep(ctx, stepItem, fallbackLine, defaultShell) {
	const stepLine = nodeLine(stepItem, ctx.lineCounter, fallbackLine);
	const stepMap = resolveNode(ctx.doc, stepItem);
	if (!isMap(stepMap)) {
		return;
	}
	const fields = collectMapEntries(ctx.doc, stepMap);
	const uses = fields.get("uses");
	const usesVal = uses === undefined ? undefined : readScalarString(ctx.doc, uses.rawValue);
	if (uses !== undefined && usesVal !== undefined) {
		validateUses(ctx, nodeLine(uses.lineNode, ctx.lineCounter, stepLine), usesVal);
		if (/^actions\/checkout@/iu.test(usesVal.trim())) {
			checkAutomationInputs(ctx, fields, stepLine, "ref");
		}
	}
	const run = fields.get("run");
	const runVal = run === undefined ? undefined : readScalarString(ctx.doc, run.rawValue);
	const shell = readScalarString(ctx.doc, fields.get("shell")?.rawValue) ?? defaultShell;
	if (run !== undefined && runVal !== undefined && isBashRun(shell)) {
		scanShellScript(ctx, nodeLine(run.lineNode, ctx.lineCounter, stepLine), runVal);
	}
}

/** @param {CheckContext} ctx @param {MapEntry} jobEntry */
function checkJob(ctx, jobEntry) {
	const jobLine = nodeLine(jobEntry.lineNode, ctx.lineCounter, 1);
	const jobMap = resolveNode(ctx.doc, jobEntry.rawValue);
	if (!isMap(jobMap)) {
		return;
	}
	const fields = collectMapEntries(ctx.doc, jobMap);
	const uses = fields.get("uses");
	const usesVal = readScalarString(ctx.doc, uses?.rawValue);
	if (uses !== undefined && usesVal !== undefined) {
		validateUses(ctx, nodeLine(uses.lineNode, ctx.lineCounter, jobLine), usesVal, fields);
		if (isSharedWorkflow(usesVal.trim())) {
			checkAutomationInputs(ctx, fields, jobLine, "automation-ref");
		}
	}
	const container = fields.get("container");
	if (container !== undefined) {
		checkContainerLike(ctx, container, "container", jobLine);
	}
	const services = fields.get("services");
	const servicesMap = services === undefined ? undefined : resolveNode(ctx.doc, services.rawValue);
	if (isMap(servicesMap)) {
		for (const svc of collectMapEntries(ctx.doc, servicesMap).values()) {
			checkContainerLike(ctx, svc, "service", jobLine);
		}
	}
	const runsOn = fields.get("runs-on");
	if (runsOn !== undefined) {
		checkRunsOn(ctx, runsOn, jobLine);
	}
	const steps = fields.get("steps");
	const stepsSeq = steps === undefined ? undefined : resolveNode(ctx.doc, steps.rawValue);
	if (isSeq(stepsSeq)) {
		const defaultShell = defaultRunShell(ctx.doc, fields) ?? ctx.workflowShell;
		for (const stepItem of stepsSeq.items) {
			checkStep(ctx, stepItem, jobLine, defaultShell);
		}
	}
}

/** @param {string} filePath @param {string} source @param {SharedAutomation} [sharedAutomation] @returns {WorkflowFinding[]} */
export function checkWorkflowSource(filePath, source, sharedAutomation = {}) {
	const normalizedPath = filePath.replaceAll("\\", "/");
	const lineCounter = new LineCounter();
	const doc = parseDocument(source, { lineCounter, merge: true });
	/** @type {WorkflowFinding[]} */
	const findings = [];
	if (doc.errors.length > 0) {
		for (const err of doc.errors) {
			const line = err.linePos?.[0]?.line ?? lineCounter.linePos(err.pos[0]).line;
			findings.push({
				filePath: normalizedPath,
				line,
				message: `YAML parse error: ${err.message.split("\n")[0] ?? err.message}`,
			});
		}
		return findings;
	}
	const root = resolveNode(doc, doc.contents);
	const fields = isMap(root) ? collectMapEntries(doc, root) : undefined;
	const jobsNode = resolveNode(doc, fields?.get("jobs")?.rawValue);
	if (!isMap(jobsNode)) {
		return findings;
	}
	/** @type {CheckContext} */
	const ctx = {
		filePath: normalizedPath,
		doc,
		lineCounter,
		findings,
		workflowPermissions: fields?.get("permissions")?.rawValue,
		workflowShell: defaultRunShell(doc, fields),
		sharedAutomation,
	};
	for (const jobEntry of collectMapEntries(doc, jobsNode).values()) {
		checkJob(ctx, jobEntry);
	}
	return findings;
}

/** @param {readonly string[]} argv */
function parseCliArgs(argv) {
	/** @type {CliOptions} */
	const options = { rootDir: undefined, targets: [], help: false };
	/** @type {string[]} */
	const errors = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (arg === "-h" || arg === "--help") {
			options.help = true;
		} else if (arg === "--root") {
			const next = argv[i + 1];
			if (next === undefined || next.length === 0) {
				errors.push("Option --root requires a directory path.");
			} else {
				options.rootDir = next;
				i += 1;
			}
		} else if (arg.startsWith("-")) {
			errors.push(`Unknown option: ${arg}`);
		} else {
			options.targets.push(arg);
		}
	}
	return { options, errors };
}

/** @param {string} directory */
function listWorkflowFilesInDir(directory) {
	if (!existsSync(directory)) {
		return [];
	}
	return readdirSync(directory)
		.filter((entry) => WORKFLOW_FILE_RE.test(entry))
		.sort((left, right) => left.localeCompare(right))
		.map((entry) => path.join(directory, entry));
}

/** @param {string} repoRoot @param {readonly string[]} targets */
function resolveWorkflowTargets(repoRoot, targets) {
	if (targets.length === 0) {
		return listWorkflowFilesInDir(path.join(repoRoot, ".github", "workflows"));
	}
	/** @type {string[]} */
	const files = [];
	for (const target of targets) {
		const resolved = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
		if (!existsSync(resolved)) {
			throw new Error(`Workflow path not found: ${target}`);
		}
		files.push(
			...(statSync(resolved).isDirectory() ? listWorkflowFilesInDir(resolved) : [resolved]),
		);
	}
	return files;
}

/** @param {readonly string[]} argv */
function main(argv) {
	const { options, errors } = parseCliArgs(argv);
	if (options.help) {
		process.stderr.write("Usage: check-workflows.mjs [--root <dir>] [workflow-file-or-dir ...]\n");
		return 0;
	}
	if (errors.length > 0) {
		process.stderr.write(`${errors.join("\n")}\n`);
		return 1;
	}
	const repoRoot = path.resolve(options.rootDir ?? path.join(import.meta.dirname, ".."));
	let files;
	try {
		files = resolveWorkflowTargets(repoRoot, options.targets);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
	/** @type {WorkflowFinding[]} */
	const findings = [];
	/** @type {SharedAutomation} */
	const sharedAutomation = {};
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		findings.push(...checkWorkflowSource(path.relative(repoRoot, file), source, sharedAutomation));
	}
	for (const f of findings) {
		process.stderr.write(`${f.filePath}:${String(f.line)}: ${f.message}\n`);
	}
	return findings.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	process.exitCode = main(process.argv.slice(2));
}
