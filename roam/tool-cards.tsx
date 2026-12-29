import { Chip, CodeSnippet, Link, Notice, Stack, Text } from "@earendil-works/elanor-react";
import { PublicIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	ItemCall,
	Label,
	NestedCall,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { BOOLEAN_OPTIONS, VALUE_TAKING_OPTIONS } from "../src/portable/argv-tables.ts";
import { messages } from "./messages.ts";
import styles from "./tool-cards.module.css";

type Call = ItemCall | NestedCall | ToolCall;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function stringList(value: unknown): readonly string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const out: string[] = [];
	for (const item of value) {
		const text = nonEmptyString(item);
		if (text !== undefined) {
			out.push(text);
		}
	}
	return out;
}

function argument(raw: unknown, key: string): unknown {
	return record(raw) && raw.kind === "object" && record(raw.value) ? raw.value[key] : undefined;
}

function safeUrl(value: unknown): URL | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const url = URL.parse(value);
	if (!url || url.username !== "" || url.password !== "") {
		return undefined;
	}
	return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
}

function commandIndex(args: readonly string[]) {
	let index = 0;
	for (;;) {
		const token = args[index];
		if (token === undefined || !token.startsWith("-")) {
			return index;
		}
		if (token === "--") {
			return index + 1;
		}
		index++;
		if (token.includes("=")) {
			continue;
		}
		if (VALUE_TAKING_OPTIONS.has(token)) {
			index++;
			continue;
		}
		if (BOOLEAN_OPTIONS.has(token) && (args[index] === "true" || args[index] === "false")) {
			index++;
		}
	}
}

const URL_COMMANDS = new Set(["open", "goto", "navigate", "read"]);

function parseBrowserArgs(raw: unknown) {
	const args = argument(raw, "args");
	if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string")) {
		return {};
	}
	const index = commandIndex(args);
	const command = args[index];
	const candidate = args[index + 1];
	const operand =
		typeof candidate === "string" && !candidate.startsWith("-") ? candidate : undefined;
	return {
		command,
		subcommand: command === "cookies" || command === "network" ? operand : undefined,
		url: typeof command === "string" && URL_COMMANDS.has(command) ? safeUrl(operand) : undefined,
	};
}

function browserArgs(call: CardCall) {
	return parseBrowserArgs(call.args);
}

const verbs = {
	open: ["openingPage", "openedPage"],
	goto: ["openingPage", "openedPage"],
	navigate: ["openingPage", "openedPage"],
	read: ["readingPage", "readPage"],
	click: ["clicking", "clicked"],
	hover: ["hovering", "hovered"],
	select: ["selecting", "selected"],
	check: ["checking", "checked"],
	uncheck: ["unchecking", "unchecked"],
	find: ["finding", "found"],
	back: ["goingBack", "wentBack"],
	forward: ["goingForward", "wentForward"],
	reload: ["reloading", "reloaded"],
	snapshot: ["inspecting", "inspected"],
	screenshot: ["capturing", "captured"],
	pdf: ["savingPdf", "savedPdf"],
	console: ["readingConsole", "readConsole"],
	drag: ["dragging", "dragged"],
	upload: ["uploading", "uploaded"],
	download: ["downloading", "downloaded"],
	frame: ["switchingFrames", "switchedFrames"],
	dialog: ["handlingDialog", "handledDialog"],
	close: ["closing", "closed"],
	confirm: ["confirming", "confirmed"],
	deny: ["denying", "denied"],
	fill: ["filling", "filled"],
	type: ["typing", "typed"],
	press: ["pressing", "pressed"],
	scroll: ["scrolling", "scrolled"],
	wait: ["waiting", "waited"],
	get: ["getting", "got"],
	eval: ["evaluating", "evaluated"],
	batch: ["batching", "batched"],
	tab: ["tabs", "tabsDone"],
} as const;

function known(command: unknown): command is keyof typeof verbs {
	return typeof command === "string" && Object.hasOwn(verbs, command);
}

function cookiesLabel(subcommand: string | undefined, running: boolean): Label {
	if (subcommand === "set") {
		return {
			kind: "tool",
			verb: messages.message(running ? "updatingCookies" : "updatedCookies"),
		};
	}
	if (subcommand === "clear") {
		return {
			kind: "tool",
			verb: messages.message(running ? "clearingCookies" : "clearedCookies"),
		};
	}
	if (subcommand === undefined || subcommand === "get") {
		return {
			kind: "tool",
			verb: messages.message(running ? "readingCookies" : "readCookies"),
		};
	}
	return {
		kind: "tool",
		verb: messages.message(running ? "managingCookies" : "managedCookies"),
	};
}

function networkLabel(subcommand: string | undefined, running: boolean): Label {
	if (subcommand === "route" || subcommand === "unroute") {
		return {
			kind: "tool",
			verb: messages.message(running ? "updatingNetworkRoutes" : "updatedNetworkRoutes"),
		};
	}
	return {
		kind: "tool",
		verb: messages.message(running ? "inspectingNetwork" : "inspectedNetwork"),
	};
}

function browserLabel(call: CardCall, running: boolean): Label {
	const { command, subcommand, url } = browserArgs(call);
	if (url) {
		const verb =
			command === "read" ? (["reading", "read"] as const) : (["opening", "opened"] as const);
		return {
			kind: "tool",
			verb: messages.message(verb[running ? 0 : 1], url.host),
			object: url.host,
		};
	}
	if (command === "cookies") {
		return cookiesLabel(subcommand, running);
	}
	if (command === "network") {
		return networkLabel(subcommand, running);
	}
	const keys = known(command) ? verbs[command] : (["browsing", "browsed"] as const);
	return { kind: "tool", verb: messages.message(keys[running ? 0 : 1]) };
}

function searchQuery(call: CardCall): string {
	const query =
		nonEmptyString(argument(call.args, "query")) ??
		nonEmptyString(detailRecord(call.subject)?.query);
	return query?.replace(/\s+/gu, " ") ?? "";
}

function searchLabel(call: CardCall, running: boolean): Label {
	const query = searchQuery(call);
	if (query === "") {
		return { kind: "search", verb: messages.message(running ? "searching" : "searched") };
	}
	return {
		kind: "search",
		verb: messages.message(running ? "searchingFor" : "searchedFor", query),
		object: query,
	};
}

type CardWithDetails = CardCall & { readonly details?: unknown };

function detailRecord(details: unknown): Record<string, unknown> | undefined {
	return record(details) ? details : undefined;
}

function detailsOf(call: CardWithDetails): unknown {
	return "details" in call ? call.details : undefined;
}

function confirmationOf(call: CardWithDetails): { action?: string; prompt?: string } | undefined {
	const records = [detailRecord(detailsOf(call)), detailRecord(call.subject)];
	const requested = records.some(
		(entry) =>
			entry !== undefined &&
			(entry.confirmationRequired === true ||
				nonEmptyString(entry.confirmationAction) !== undefined ||
				nonEmptyString(entry.confirmationId) !== undefined),
	);
	if (!requested) {
		return undefined;
	}
	const action = records
		.map((entry) => nonEmptyString(entry?.confirmationAction))
		.find((value): value is string => value !== undefined);
	const prompt = records
		.map((entry) => nonEmptyString(entry?.confirmationMessage))
		.find((value): value is string => value !== undefined);
	return {
		...(action !== undefined ? { action } : {}),
		...(prompt !== undefined ? { prompt } : {}),
	};
}

function pending(call: CardWithDetails): boolean {
	return confirmationOf(call) !== undefined;
}

function callErrorText(call: Call): string {
	const direct = "error" in call && typeof call.error === "string" ? call.error.trim() : "";
	if (direct !== "") {
		return direct;
	}
	if (!("diagnostics" in call)) {
		return "";
	}
	return call.diagnostics
		.filter((each) => each.severity === "error")
		.map((each) => each.message.trim())
		.filter((message) => message !== "")
		.join("\n");
}

function failed(call: Pick<Call, "status">): boolean {
	return call.status === "error" || call.status === "interrupted";
}

function Approval({ call }: { call: CardWithDetails }) {
	const { t } = useMessages(messages);
	const { action, prompt } = confirmationOf(call) ?? {};
	const hasDetail = action !== undefined || prompt !== undefined;
	return (
		<Notice.Root semantic="warning" live={false} {...(hasDetail ? { defaultOpen: true } : {})}>
			<Notice.Icon />
			<Notice.Title>{t("approval")}</Notice.Title>
			{hasDetail ? (
				<Notice.Detail>
					{action === undefined ? null : <span>{t("approvalAction", action)}</span>}
					{prompt === undefined ? null : <span className={styles.prompt}>{prompt}</span>}
				</Notice.Detail>
			) : null}
		</Notice.Root>
	);
}

function BrowserResult({ call }: { call: Call }) {
	const isPending = pending(call);
	const url = isPending ? undefined : browserArgs(call).url;
	if (!url && !isPending) {
		return null;
	}
	return (
		<Stack className={styles.detail} gap="xxSmall" align="start">
			{url ? (
				<Chip.Root
					variant="soft"
					className={styles.chip}
					render={
						<a aria-label={url.host} href={url.href} rel="noopener noreferrer" target="_blank" />
					}
				>
					<Chip.Icon>
						<PublicIcon />
					</Chip.Icon>
					<Chip.Label>{url.host}</Chip.Label>
					{url.pathname === "/" ? null : (
						<>
							<Chip.Separator />
							<Chip.Label>{url.pathname}</Chip.Label>
						</>
					)}
				</Chip.Root>
			) : null}
			{isPending ? <Approval call={call} /> : null}
		</Stack>
	);
}

function Output({ call }: { call: Call }) {
	const { t } = useMessages(messages);
	const output =
		call.output !== undefined && call.output !== "" ? (
			<CodeSnippet className={styles.output}>{call.output}</CodeSnippet>
		) : null;
	const error = callErrorText(call);
	if (error !== "" || failed(call)) {
		return (
			<>
				<Notice.Root semantic="negative" live={false}>
					<Notice.Icon />
					<Notice.Title>
						{error !== "" ? error : t(call.status === "interrupted" ? "interrupted" : "failed")}
					</Notice.Title>
				</Notice.Root>
				{output}
			</>
		);
	}
	if (pending(call)) {
		return null;
	}
	return output;
}

function BrowserDetail({ call }: { call: Call }) {
	return (
		<>
			<BrowserResult call={call} />
			<Output call={call} />
		</>
	);
}

function result(item: unknown) {
	if (!record(item)) {
		return;
	}
	const url = safeUrl(item.url);
	if (!url) {
		return;
	}
	const title = typeof item.title === "string" ? item.title.trim() : "";
	const snippet = typeof item.snippet === "string" ? item.snippet.trim() : "";
	return { url, title: title === "" ? url.host : title, snippet };
}

function ranked(raw: unknown) {
	const results = new Map<string, NonNullable<ReturnType<typeof result>>>();
	for (const item of Array.isArray(raw) ? raw : []) {
		const row = result(item);
		if (row && !results.has(row.url.href)) {
			results.set(row.url.href, row);
		}
	}
	return results;
}

function SettledSearch({ call }: { call: Call }) {
	const { t } = useMessages(messages);
	const query = searchQuery(call);
	return (
		<Stack align="stretch" gap="xxSmall">
			{query === "" ? null : <Text className={styles.notice}>{t("searchQuery", query)}</Text>}
			<Text className={styles.notice}>{t("searchResultsNotKept")}</Text>
			<SearchNotes call={call} />
		</Stack>
	);
}

function SearchNotes({ call }: { call: Call }) {
	const { t } = useMessages(messages);
	const details = detailRecord(call.details);
	const subject = detailRecord(call.subject);
	const notices = stringList(details?.notices);
	const outputPath = nonEmptyString(details?.outputPath) ?? nonEmptyString(subject?.outputPath);
	const lines = [
		...notices,
		...((details?.truncated ?? subject?.truncated) === true ? [t("searchTruncated")] : []),
		...(outputPath === undefined ? [] : [t("searchSaved", outputPath)]),
	];
	return lines.length === 0 ? null : <Text className={styles.notice}>{lines.join("\n")}</Text>;
}

function SearchResults({ results }: { results: ReturnType<typeof ranked> }) {
	return (
		<ol className={styles.results} role="list">
			{Array.from(results, ([href, { url, title, snippet }]) => (
				<li className={styles.result} key={href}>
					<Link className={styles.target} href={href} rel="noopener noreferrer" target="_blank">
						{title}
					</Link>
					<Chip.Root className={styles.host} variant="soft">
						<Chip.Icon>
							<PublicIcon />
						</Chip.Icon>
						<Chip.Label>{url.host}</Chip.Label>
					</Chip.Root>
					{snippet === "" ? null : <span className={styles.snippet}>{snippet}</span>}
				</li>
			))}
		</ol>
	);
}

function SearchDetail({ call }: { call: Call }) {
	const details = record(call.details) ? call.details : undefined;
	const results = ranked(details?.results);
	const synthesis = typeof details?.synthesis === "string" ? details.synthesis.trim() : "";
	const summary = synthesis === "" ? null : <Text className={styles.synthesis}>{synthesis}</Text>;
	const isFailed = failed(call) || callErrorText(call) !== "";
	if (results.size === 0 || isFailed) {
		if (
			!isFailed &&
			call.status === "done" &&
			"depth" in call &&
			call.details === undefined &&
			(call.output ?? "") === ""
		) {
			return <SettledSearch call={call} />;
		}
		return (
			<>
				{summary}
				<SearchNotes call={call} />
				<Output call={call} />
			</>
		);
	}
	return (
		<Stack align="stretch" gap="small">
			{summary}
			<SearchNotes call={call} />
			<SearchResults results={results} />
		</Stack>
	);
}

export const browserCard = {
	describe: (call) => {
		if (pending(call)) {
			const action = confirmationOf(call)?.action;
			return {
				kind: "tool",
				verb:
					action === undefined
						? messages.message("approval")
						: messages.message("approvalFor", action),
			};
		}
		return browserLabel(call, false);
	},
	running: (call) => browserLabel(call, true),
	summary: (count, place) => ({ message: messages.message("browserRuns", count, place), count }),
	description: (call) => {
		if (!pending(call)) {
			return;
		}
		const action = confirmationOf(call)?.action;
		return action === undefined
			? messages.message("approval")
			: messages.message("approvalAction", action);
	},
	input: () => null,
	// A custom detail would replace Roam's built-in screenshot gallery and diagnostics.
	hasResult: (call) => pending(call) || browserArgs(call).url !== undefined || failed(call),
	result: ({ call }: { call: Call }) =>
		failed(call) || callErrorText(call) !== "" ? (
			<BrowserDetail call={call} />
		) : (
			<BrowserResult call={call} />
		),
	callDetail: BrowserDetail,
} satisfies ToolCard;

export const searchCard = {
	describe: (call) => searchLabel(call, false),
	running: (call) => searchLabel(call, true),
	summary: (count, place) => ({ message: messages.message("searchRuns", count, place), count }),
	input: () => null,
	detail: ({ call }) => <SearchDetail call={call} />,
	callDetail: SearchDetail,
} satisfies ToolCard;
