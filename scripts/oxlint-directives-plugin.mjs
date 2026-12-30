const ESLINT_DIRECTIVE = /(?:^|[\s*])eslint-(?:disable(?:-next-line|-line)?|enable)(?=$|[\s:,*])/i;
const OXLINT_DIRECTIVE = /oxlint-(?:disable|enable)/i;
const OXLINT_NEXT_LINE = /^\s*oxlint-disable-next-line\s+(.+?)\s+--\s+\S.*$/u;
const RULE_NAME = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)?$/i;
const TS_DIRECTIVE = /^\s*(?:\/+\s*)?@ts-(ignore|nocheck|check|expect-error)/i;
const NEGATIVE_TYPE_TEST = /\.(?:test-d|spec-d)\.(?:[cm]?ts|tsx)$/u;

/** @typedef {Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]} Rule */
/** @typedef {Parameters<NonNullable<Rule["create"]>>[0]} Context */
/** @typedef {ReturnType<Context["sourceCode"]["getAllComments"]>[number]} Comment */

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
	if (rules.some((rule) => rule.toLowerCase().startsWith("directives/"))) {
		return "The directives plugin cannot be disabled.";
	}
	return null;
}

/**
 * @param {Comment} comment
 * @param {boolean} negativeTypeTest
 */
function checkTypeScriptDirective(comment, negativeTypeTest) {
	for (const line of comment.value.split(/\r\n|\r|\n|\u2028|\u2029/u)) {
		const text = comment.type === "Block" ? line.replace(/^\s*\*+/u, "") : line;
		const match = TS_DIRECTIVE.exec(text);
		if (match === null) {
			continue;
		}
		if (match[1]?.toLowerCase() !== "expect-error") {
			return `Banned ${match[0]
				.trim()
				.replace(/^\/+\s*/u, "")
				.toLowerCase()} directive.`;
		}
		if (!negativeTypeTest) {
			return "Banned @ts-expect-error outside dedicated negative TypeScript tests.";
		}
		// Match the native ban-ts-comment rule's trimmed UTF-8 length check.
		const description = text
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
 * @param {ReturnType<Context["sourceCode"]["getDisableDirectives"]>["directives"][number]["type"] | undefined} type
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
			const parsedDirectives = new Map(
				sourceCode.getDisableDirectives().directives.map(({ node, type }) => [node, type]),
			);

			for (const comment of sourceCode.getAllComments()) {
				if (comment.type === "Shebang") {
					continue;
				}
				const type = parsedDirectives.get(comment);
				if (
					ESLINT_DIRECTIVE.test(comment.value) ||
					(type !== undefined && /^\p{White_Space}*eslint-/u.test(comment.value))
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
	rules: { "ban-directives": { create } },
};
