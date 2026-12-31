const ESLINT_DIRECTIVE = /(?:^|[\s*])eslint-(?:disable(?:-next-line|-line)?|enable)(?=$|[\s:,*])/i;
const ESLINT_PREFIX = /^\p{White_Space}*eslint-/u;
const OXLINT_DIRECTIVE = /oxlint-(?:disable|enable)/i;
const OXLINT_NEXT_LINE = /^\s*oxlint-disable-next-line\s+(.+?)\s+--\s+\S.*$/u;
const RULE_NAME = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)?$/i;
const LINE_TS_DIRECTIVE = /^([\s/]*)@ts-(ignore|nocheck|check|expect-error)/iu;
const BLOCK_TS_DIRECTIVE = /^([\s/*]*)@ts-(ignore|nocheck|check|expect-error)/iu;
const NEGATIVE_TYPE_TEST = /\.(?:test-d|spec-d)\.(?:[cm]?ts|tsx)$/u;
const FEFF_MESSAGE =
	"TypeScript @ts-ignore and @ts-expect-error comments preceded by U+FEFF are prohibited.";

/** @typedef {Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]} Rule */
/** @typedef {Parameters<NonNullable<Rule["create"]>>[0]} Context */
/** @typedef {ReturnType<Context["sourceCode"]["getAllComments"]>[number]} Comment */
/** @typedef {ReturnType<Context["sourceCode"]["getDisableDirectives"]>["directives"][number]} DisableDirective */

/**
 * @param {string} rule
 */
function isProtectedRule(rule) {
	const normalized = rule.toLowerCase();
	return (
		normalized === "ban-directives" ||
		normalized.startsWith("directives/") ||
		normalized.endsWith("/ban-directives") ||
		normalized === "ban-ts-comment" ||
		normalized.endsWith("/ban-ts-comment")
	);
}

/**
 * Reject blanket and self-disabling oxlint directives with an unsuppressible error
 * so mutual disable directives cannot silence directive enforcement.
 * @param {Context} context
 * @param {readonly DisableDirective[]} directives
 */
function checkSelfDisable(context, directives) {
	for (const directive of directives) {
		if (directive.type === "enable" || ESLINT_PREFIX.test(directive.node.value)) {
			continue;
		}
		const rules = directive.value.split(/[,\s]+/u).filter((rule) => rule.length > 0);
		if (rules.length === 0 || rules.some(isProtectedRule)) {
			throw new Error(`Disabling ${context.id} is prohibited in ${context.filename}.`);
		}
	}
}

/**
 * @param {Comment} comment
 * @param {readonly string[]} lines
 */
function checkOxlintDirective(comment, lines) {
	const { line, column } = comment.loc.start;
	const prefix = lines[line - 1]?.slice(0, column);
	const ruleList = OXLINT_NEXT_LINE.exec(comment.value.trimEnd())?.[1];
	if (comment.type !== "Line" || prefix?.trim() !== "" || ruleList === undefined) {
		return 'Use a standalone "// oxlint-disable-next-line <rules> -- <reason>" comment.';
	}

	const rules = ruleList.trim().split(/[\s,]+/u);
	if (rules.some((rule) => !RULE_NAME.test(rule))) {
		return "Name valid rules in oxlint-disable-next-line.";
	}
	if (rules.some(isProtectedRule)) {
		return "The directives plugin and ban-ts-comment cannot be disabled.";
	}
	return null;
}

/**
 * @param {Comment} comment
 * @param {boolean} negativeTypeTest
 */
function checkTypeScriptDirective(comment, negativeTypeTest) {
	const pattern = comment.type === "Block" ? BLOCK_TS_DIRECTIVE : LINE_TS_DIRECTIVE;
	for (const line of comment.value.split(/\r\n|\r|\n|\u2028|\u2029/u)) {
		const match = pattern.exec(line);
		if (match === null) {
			continue;
		}
		const prefix = match[1] ?? "";
		const lowerKind = (match[2] ?? "").toLowerCase();
		if ((lowerKind === "ignore" || lowerKind === "expect-error") && prefix.includes("\ufeff")) {
			return FEFF_MESSAGE;
		}
		if (lowerKind !== "expect-error") {
			return `Banned @ts-${lowerKind} directive.`;
		}
		if (!negativeTypeTest) {
			return "Banned @ts-expect-error outside dedicated negative TypeScript tests.";
		}
		// Match the native ban-ts-comment rule's trimmed UTF-8 length check.
		const description = line
			.slice(match[0].length)
			.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
		if (Buffer.byteLength(description) < 3) {
			return "@ts-expect-error requires a description of at least three bytes.";
		}
	}
	return null;
}

/**
 * Keep a rejected directive's diagnostic out of the byte range that directive disables.
 * @param {Comment} comment
 * @param {DisableDirective["type"] | undefined} type
 */
function diagnosticLocation(comment, type) {
	const { start, end } = comment.loc;
	if (type === "disable-line") {
		// The same-line disable ends where the comment body starts.
		return { start: { line: start.line, column: start.column + 2 }, end };
	}
	if (type === "disable" && comment.type === "Block") {
		// A range disable starts before the closing delimiter, so report the opening delimiter.
		return { start, end: { line: start.line, column: start.column + 2 } };
	}
	return comment.loc;
}

/** @param {Context} context */
function create(context) {
	const { filename, sourceCode } = context;
	const negativeTypeTest = NEGATIVE_TYPE_TEST.test(filename);
	return {
		Program() {
			const { directives } = sourceCode.getDisableDirectives();
			checkSelfDisable(context, directives);
			const parsedDirectives = new Map(directives.map(({ node, type }) => [node, type]));

			for (const comment of sourceCode.getAllComments()) {
				if (comment.type === "Shebang") {
					continue;
				}
				const type = parsedDirectives.get(comment);
				if (
					ESLINT_DIRECTIVE.test(comment.value) ||
					(type !== undefined && ESLINT_PREFIX.test(comment.value))
				) {
					context.report({ loc: comment.loc, message: "Banned ESLint directive." });
					continue;
				}
				const oxlintMessage = OXLINT_DIRECTIVE.test(comment.value)
					? checkOxlintDirective(comment, sourceCode.lines)
					: null;
				const message = oxlintMessage ?? checkTypeScriptDirective(comment, negativeTypeTest);
				if (message !== null) {
					context.report({ loc: diagnosticLocation(comment, type), message });
				}
			}
		},
	};
}

export default {
	meta: { name: "directives" },
	rules: {
		"ban-directives": {
			meta: {
				type: "problem",
				docs: {
					description:
						"Enforce documented oxlint-disable-next-line directives and reject banned ESLint, TypeScript, and self-disabling comments.",
				},
			},
			create,
		},
	},
};
