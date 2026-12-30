#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

const WORKFLOW_FILE_RE = /\.ya?ml$/u;
const SHA_PINNED_USES_RE =
	/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/u;
const DOCKER_DIGEST_RE = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/u;
const FIRST_PARTY_WORKFLOW_RE =
	/^fitchmultz\/\.github\/\.github\/workflows\/[A-Za-z0-9._-]+\.yml@main$/u;
const IMAGE_DIGEST_RE = /^[^\s@]+@sha256:[0-9a-f]{64}$/u;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const OS_PATTERNS = /** @type {const} */ ([
	["linux", /(?:^|[-_])(?:ubuntu|linux)(?:$|[-_])|^ubuntu-/u],
	["macos", /(?:^|[-_])(?:macos|darwin)(?:$|[-_])|^macos-/u],
	["windows", /(?:^|[-_])windows(?:$|[-_])|^windows-/u],
]);
const DOUBLE_SHELL_OPS = new Set(["&&", "||", "|&"]);
const SHELL_REDIRECT_RE = /^(?:<<<|<<-?|<>|<&|>>|>\||>&|[<>]|&>>?)/u;
const AGENT_BROWSER_SPEC_RE = /^agent-browser@.+$/u;

const wordSet = (/** @type {string} */ s) => new Set(s.split(" "));
const SHELL_KEYWORDS = wordSet("if then else elif do while until ! { } time");
const INLINE_SHELLS = wordSet("sh bash dash zsh ash ksh");
const NPM_INSTALL_SUBCOMMANDS = wordSet(
	"ci clean-install ic install-clean cit clean-install-test install-ci-test install i in ins inst insta instal isnt isnta isntal isntall add",
);
const NPM_VALUE_FLAGS = wordSet(
	"--omit --include --prefix -C --workspace -w --cache --registry --userconfig --globalconfig --loglevel --logdir --location -L --cpu --os --libc --tag --otp --scope --before --install-strategy --audit-level --script-shell --shell --node-options --proxy --https-proxy --noproxy --ca --cafile --cert --key --fetch-retries --fetch-retry-factor --fetch-retry-mintimeout --fetch-retry-maxtimeout --fetch-timeout --maxsockets",
);
const ALLOWLISTED_AGENT_BROWSER_FLAGS = wordSet(
	"--global -g --no-audit --no-fund --silent --quiet",
);

/**
 * @typedef {{ valueFlags: ReadonlySet<string>; takesPositional: boolean; splitString?: boolean; abortFlags?: ReadonlySet<string> }} WrapperSpec
 * @typedef {{ filePath: string; line: number; message: string }} WorkflowFinding
 * @typedef {{ filePath: string; doc: import("yaml").Document; lineCounter: LineCounter; findings: WorkflowFinding[] }} CheckContext
 * @typedef {{ rawValue: unknown; lineNode: unknown }} MapEntry
 * @typedef {{ rootDir: string | undefined; targets: string[]; help: boolean }} CliOptions
 * @typedef {{ script: string }} ShellInput
 * @typedef {{ args: string[]; stdin: ShellInput | undefined }} ShellCommand
 * @typedef {{ commands: ShellCommand[]; nestedScripts: string[] }} ShellScan
 * @typedef {{ delimiter: string; quoted: boolean; stripTabs: boolean; stdin: ShellInput | undefined }} HereDoc
 * @typedef {{ kind: "word"; text: string; quoted: boolean; end: number } | { kind: "redirect"; operator: string; end: number } | { kind: "separator"; ch: string; end: number } | { kind: "ignored"; end: number }} ShellToken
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

/** @param {CheckContext} ctx @param {number} line @param {string} rawValue */
function validateUses(ctx, line, rawValue) {
	const value = rawValue.trim();
	if (
		value.length === 0 ||
		(value.startsWith("./") && value.length > 2) ||
		FIRST_PARTY_WORKFLOW_RE.test(value)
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
			message: `Unpinned "uses: ${value}"; pin third-party actions to a full 40-char lowercase hex commit SHA, use a local "./..." workflow, or use an approved first-party "fitchmultz/.github/.github/workflows/<name>.yml@main" caller.`,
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

/** @param {string} script @param {number} openIndex */
function readBalancedParen(script, openIndex) {
	let depth = 1;
	let i = openIndex + 1;
	while (i < script.length && depth > 0) {
		const ch = script[i] ?? "";
		if (ch === "\\" && i + 1 < script.length) {
			i += 2;
		} else if (ch === "'") {
			const close = script.indexOf("'", i + 1);
			i = close === -1 ? script.length : close + 1;
		} else if (ch === '"') {
			i += 1;
			while (i < script.length && script[i] !== '"') {
				i += script[i] === "\\" ? 2 : 1;
			}
			i += 1;
		} else {
			if (ch === "(") {
				depth += 1;
			} else if (ch === ")") {
				depth -= 1;
			}
			i += 1;
		}
	}
	const end = depth === 0 ? i - 1 : script.length - 1;
	return { inner: script.slice(openIndex + 1, end), end };
}

/** @param {string} script @param {number} start @param {boolean} inDoubleQuote */
function readBacktick(script, start, inDoubleQuote) {
	let inner = "";
	for (let i = start + 1; i < script.length; i += 1) {
		const ch = script[i] ?? "";
		if (ch === "\\" && i + 1 < script.length) {
			const next = script[i + 1] ?? "";
			const unescape =
				next === "\\" || next === "$" || next === "`" || (inDoubleQuote && next === '"');
			inner += unescape ? next : `\\${next}`;
			i += 1;
		} else if (ch === "`") {
			return { inner, end: i };
		} else {
			inner += ch;
		}
	}
	return { inner, end: script.length - 1 };
}

/** @param {string} script @param {number} i */
function readDoubleQuoteEscape(script, i) {
	const next = script[i + 1] ?? "";
	if (next === "\n" || (next === "\r" && script[i + 2] === "\n")) {
		return { chunk: "", step: next === "\r" ? 3 : 2 };
	}
	return { chunk: '"\\$`'.includes(next) ? next : `\\${next}`, step: 2 };
}

/** @param {string} script @param {number} open @param {ShellScan | undefined} scan @param {HereDoc[]} [docs] @returns {number} */
function readShellGroup(script, open, scan, docs) {
	if (script[open + 1] === "(") {
		// Arithmetic shifts are not redirections.
		const group = readBalancedParen(script, open + 1);
		if (script[group.end + 1] === ")") {
			if (scan !== undefined) {
				scanExpansions(group.inner, scan);
			}
			return group.end + 2;
		}
	}
	const { end, docs: pendingDocs } = parseShellScript(script, open + 1, scan);
	// A subshell can close on the same line as a heredoc whose body follows it.
	docs?.push(...pendingDocs);
	return Math.min(end + 1, script.length);
}

/** @param {string} script @param {number} i @param {ShellScan | undefined} scan @param {boolean} [inDoubleQuote] */
function readShellExpansion(script, i, scan, inDoubleQuote = false) {
	if (script[i] === "$" && script[i + 1] === "(") {
		return readShellGroup(script, i + 1, scan);
	}
	if (script[i] === "`") {
		const bt = readBacktick(script, i, inDoubleQuote);
		scan?.nestedScripts.push(bt.inner);
		return bt.end + 1;
	}
	return;
}

/** @param {string} script @param {number} i @param {ShellScan | undefined} scan @param {boolean} maskExpansions @param {boolean} [inDoubleQuote] */
function readExpandedPiece(script, i, scan, maskExpansions, inDoubleQuote = false) {
	const expansionEnd = readShellExpansion(script, i, scan, inDoubleQuote);
	const end = expansionEnd ?? i + 1;
	return { text: maskExpansions && expansionEnd !== undefined ? "x" : script.slice(i, end), end };
}

/** @param {string} script @param {number} start @param {ShellScan | undefined} scan @param {boolean} maskExpansions */
function readDoubleQuoted(script, start, scan, maskExpansions) {
	let text = "";
	let i = start + 1;
	while (i < script.length) {
		const ch = script[i] ?? "";
		if (ch === '"') {
			return { text, end: i + 1 };
		}
		if (ch === "\\" && i + 1 < script.length) {
			const esc = readDoubleQuoteEscape(script, i);
			text += esc.chunk;
			i += esc.step;
		} else {
			const piece = readExpandedPiece(script, i, scan, maskExpansions, true);
			text += piece.text;
			i = piece.end;
		}
	}
	return { text, end: script.length };
}

/** @param {string} script @param {number} start @param {ShellScan | undefined} scan @param {boolean} maskExpansions */
function readShellWord(script, start, scan, maskExpansions) {
	let text = "";
	let quoted = false;
	let i = start;
	while (i < script.length) {
		const ch = script.charAt(i);
		if (" \t\r\n;|&<>()".includes(ch) || (ch === "#" && text === "" && !quoted)) {
			break;
		}
		if (ch === "\\" && i + 1 < script.length) {
			const esc = readDoubleQuoteEscape(script, i);
			if (esc.chunk !== "") {
				quoted = true;
				text += script.charAt(i + 1);
			}
			i += esc.step;
		} else if (ch === "'") {
			quoted = true;
			const close = script.indexOf("'", i + 1);
			const end = close === -1 ? script.length : close;
			text += script.slice(i + 1, end);
			i = end + 1;
		} else if (ch === '"') {
			quoted = true;
			const dq = readDoubleQuoted(script, i, scan, maskExpansions);
			text += dq.text;
			i = dq.end;
		} else {
			const piece = readExpandedPiece(script, i, scan, maskExpansions);
			text += piece.text;
			i = piece.end;
		}
	}
	return { text, quoted, end: i };
}

/** @param {string} script @param {number} i @param {ShellScan | undefined} scan @param {HereDoc[]} docs @param {boolean} maskExpansions @returns {ShellToken} */
function readShellToken(script, i, scan, docs, maskExpansions) {
	const ch = script.charAt(i);
	const operator = "<>&".includes(ch) ? SHELL_REDIRECT_RE.exec(script.slice(i))?.[0] : undefined;
	if (operator !== undefined) {
		return { kind: "redirect", operator, end: i + operator.length };
	}
	if (" \t\r".includes(ch)) {
		return { kind: "ignored", end: i + 1 };
	}
	if (ch === "#") {
		const nl = script.indexOf("\n", i);
		return { kind: "ignored", end: nl === -1 ? script.length : nl };
	}
	if (ch === "(") {
		return { kind: "separator", ch, end: readShellGroup(script, i, scan, docs) };
	}
	if ("\n;|&)".includes(ch)) {
		const step = DOUBLE_SHELL_OPS.has(script.slice(i, i + 2)) ? 2 : 1;
		return { kind: "separator", ch, end: i + step };
	}
	const word = readShellWord(script, i, scan, maskExpansions);
	return word.text === "" && !word.quoted
		? { kind: "ignored", end: word.end }
		: { kind: "word", ...word };
}

/** @param {string} script @param {ShellScan} scan */
function scanExpansions(script, scan) {
	let text = "";
	for (let i = 0; i < script.length;) {
		const next = script[i + 1];
		if (script[i] === "\\" && next !== undefined && "\\$`".includes(next)) {
			text += next;
			i += 2;
		} else {
			const piece = readExpandedPiece(script, i, scan, true);
			text += piece.text;
			i = piece.end;
		}
	}
	return text;
}

/** @param {string} script @param {number} start @param {HereDoc[]} docs @param {ShellScan | undefined} scan */
function skipHereDocs(script, start, docs, scan) {
	let i = start;
	for (const { delimiter, quoted, stripTabs, stdin } of docs) {
		const expandable = quoted ? undefined : scan;
		let body = "";
		let line = "";
		while (i < script.length) {
			const nl = script.indexOf("\n", i);
			const end = nl === -1 ? script.length : nl;
			line += script.slice(i, end);
			i = end + 1;
			// In an expanding body, an unescaped backslash joins physical lines before matching the delimiter.
			if (!quoted && nl !== -1 && /(?:^|[^\\])(?:\\\\)*\\$/u.test(line)) {
				line = line.slice(0, -1);
				continue;
			}
			if (stripTabs) {
				line = line.replace(/^\t+/u, "");
			}
			if (line === delimiter) {
				break;
			}
			if (stdin !== undefined || expandable !== undefined) {
				body += `${line}\n`;
			}
			line = "";
		}
		// The inner shell sees expansion results, not the outer substitution syntax.
		const expanded = expandable === undefined ? body : scanExpansions(body, expandable);
		if (stdin !== undefined) {
			stdin.script = expanded;
		}
	}
	return Math.min(i, script.length);
}

/** @param {string} text @param {boolean} quoted @param {string} next */
function isRedirectFd(text, quoted, next) {
	return !quoted && (next === "<" || next === ">") && /^[0-9]+$/u.test(text);
}

/** @param {ShellCommand} command @param {string} operator @param {number | undefined} fd @param {{ text: string; quoted: boolean }} word @param {HereDoc[]} docs */
function attachRedirection(command, operator, fd, word, docs) {
	const isStdin = fd === undefined ? operator.startsWith("<") : fd === 0;
	if (operator === "<<" || operator === "<<-") {
		const stdin = isStdin ? { script: "" } : undefined;
		docs.push({ delimiter: word.text, quoted: word.quoted, stripTabs: operator === "<<-", stdin });
		if (isStdin) {
			command.stdin = stdin;
		}
	} else if (isStdin) {
		command.stdin = operator === "<<<" ? { script: `${word.text}\n` } : undefined;
	}
}

/** @param {string} script @param {number} start @param {ShellScan | undefined} scan @returns {{ docs: HereDoc[]; end: number }} */
function parseShellScript(script, start, scan) {
	/** @type {HereDoc[]} */
	const docs = [];
	/** @type {ShellCommand} */
	let command = { args: [], stdin: undefined };
	/** @type {string | undefined} */
	let redirect;
	/** @type {number | undefined} */
	let fd;
	const flushCmd = () => {
		if (command.args.length > 0) {
			scan?.commands.push(command);
		}
		command = { args: [], stdin: undefined };
		redirect = undefined;
		fd = undefined;
	};

	let i = start;
	while (i < script.length) {
		const isHereDoc = redirect === "<<" || redirect === "<<-";
		const token = readShellToken(script, i, isHereDoc ? undefined : scan, docs, redirect === "<<<");
		i = token.end;
		switch (token.kind) {
			case "redirect":
				redirect = token.operator;
				break;
			case "separator":
				flushCmd();
				if (token.ch === ")" && start > 0) {
					return { docs, end: i - 1 };
				}
				if (token.ch === "\n") {
					i = skipHereDocs(script, i, docs, scan);
					docs.length = 0;
				}
				break;
			case "word":
				if (redirect !== undefined) {
					attachRedirection(command, redirect, fd, token, docs);
					redirect = undefined;
					fd = undefined;
				} else if (isRedirectFd(token.text, token.quoted, script.charAt(i))) {
					fd = Number(token.text);
				} else {
					command.args.push(token.text);
				}
				break;
			case "ignored":
				break;
		}
	}
	flushCmd();
	return { docs, end: i };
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
		if (SHELL_KEYWORDS.has(word) || ENV_ASSIGNMENT_RE.test(word)) {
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
	/** @type {string[]} */
	const flags = [];
	/** @type {string[]} */
	const positionals = [];
	for (let i = start + 1; i < args.length; i += 1) {
		const token = args[i] ?? "";
		if (token === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		const ig = classifyIgnoreScriptsFlag(token, args[i + 1]);
		if (ig !== undefined) {
			flags.push(token);
			enabled = enabled || ig.enable;
			disabled = disabled || !ig.enable;
			if (ig.consumeNext) {
				i += 1;
			}
		} else if (token.startsWith("-")) {
			flags.push(token);
			if (NPM_VALUE_FLAGS.has(token) && i + 1 < args.length) {
				i += 1;
			}
		} else if (subcommand === undefined) {
			subcommand = token;
		} else {
			positionals.push(token);
		}
	}
	return { subcommand, enabled, disabled, flags, positionals };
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
	const isAllowlisted =
		(parsed.subcommand === "install" || parsed.subcommand === "i") &&
		(parsed.flags.includes("--global") || parsed.flags.includes("-g")) &&
		parsed.flags.every((flag) => ALLOWLISTED_AGENT_BROWSER_FLAGS.has(flag)) &&
		parsed.positionals.length > 0 &&
		parsed.positionals.every((spec) => AGENT_BROWSER_SPEC_RE.test(spec));
	if (isAllowlisted) {
		return;
	}
	ctx.findings.push({
		filePath: ctx.filePath,
		line,
		message: `"npm ${parsed.subcommand}" in workflow run block must include "--ignore-scripts" (only global "agent-browser@..." install is allowlisted).`,
	});
}

/** @param {CheckContext} ctx @param {number} line @param {string} script @param {number} [depth] */
function scanShellScript(ctx, line, script, depth = 0) {
	if (depth > 16) {
		return;
	}
	/** @type {ShellScan} */
	const scan = { commands: [], nestedScripts: [] };
	parseShellScript(script, 0, scan);
	const { commands, nestedScripts } = scan;
	for (const { args, stdin } of commands) {
		const start = skipShellPrefixes(args, nestedScripts);
		if (start >= args.length) {
			continue;
		}
		const cmd = args[start] ?? "";
		const base = cmd.slice(cmd.lastIndexOf("/") + 1);
		if (INLINE_SHELLS.has(base)) {
			const inlineScript = extractInlineShellScript(args, start, stdin?.script);
			if (inlineScript !== undefined) {
				nestedScripts.push(inlineScript);
			}
		} else if (base === "npm") {
			checkNpmCommand(ctx, line, args, start);
		}
	}
	for (const nested of nestedScripts) {
		scanShellScript(ctx, line, nested, depth + 1);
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

/** @param {CheckContext} ctx @param {unknown} stepItem @param {number} fallbackLine */
function checkStep(ctx, stepItem, fallbackLine) {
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
	}
	const run = fields.get("run");
	const runVal = run === undefined ? undefined : readScalarString(ctx.doc, run.rawValue);
	if (run !== undefined && runVal !== undefined) {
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
	const usesVal = uses === undefined ? undefined : readScalarString(ctx.doc, uses.rawValue);
	if (uses !== undefined && usesVal !== undefined) {
		validateUses(ctx, nodeLine(uses.lineNode, ctx.lineCounter, jobLine), usesVal);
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
		for (const stepItem of stepsSeq.items) {
			checkStep(ctx, stepItem, jobLine);
		}
	}
}

/** @param {string} filePath @param {string} source @returns {WorkflowFinding[]} */
export function checkWorkflowSource(filePath, source) {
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
	const jobsEntry = isMap(root) ? collectMapEntries(doc, root).get("jobs") : undefined;
	const jobsNode = jobsEntry === undefined ? undefined : resolveNode(doc, jobsEntry.rawValue);
	if (!isMap(jobsNode)) {
		return findings;
	}
	/** @type {CheckContext} */
	const ctx = { filePath: normalizedPath, doc, lineCounter, findings };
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

/** @param {string | undefined} rootOverride */
function resolveRepoRoot(rootOverride) {
	if (rootOverride !== undefined) {
		return path.resolve(rootOverride);
	}
	const gitRoot = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
	return gitRoot.status === 0 && gitRoot.stdout.trim().length > 0
		? path.resolve(gitRoot.stdout.trim())
		: process.cwd();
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
	const repoRoot = resolveRepoRoot(options.rootDir);
	let files;
	try {
		files = resolveWorkflowTargets(repoRoot, options.targets);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
	/** @type {WorkflowFinding[]} */
	const findings = [];
	for (const file of files) {
		const rel = path.relative(repoRoot, file);
		findings.push(...checkWorkflowSource(rel.length > 0 ? rel : file, readFileSync(file, "utf8")));
	}
	for (const f of findings) {
		process.stderr.write(`${f.filePath}:${String(f.line)}: ${f.message}\n`);
	}
	return findings.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	process.exitCode = main(process.argv.slice(2));
}
