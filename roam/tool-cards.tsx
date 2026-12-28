import { Chip, CodeSnippet, Link, Notice, Stack, Text } from "@earendil-works/elanor-react";
import { PublicIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	ItemCall,
	Label,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";
import styles from "./tool-cards.module.css";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

// Unknown options with a separate value yield a generic headline. Never search form data for verbs.
const optionsWithValue = new Set([
	"--session",
	"--profile",
	"--namespace",
	"--state",
	"--cdp",
	"--cdp-headers",
	"--timeout",
	"--idle-timeout",
	"--session-name",
	"--headers",
	"--user-agent",
	"--proxy",
	"--proxy-bypass",
	"--executable-path",
	"--config",
	"--provider",
	"-p",
	"--engine",
	"--device",
	"--args",
	"--extension",
	"--action-policy",
	"--confirm-actions",
	"--screenshot-dir",
	"--download-path",
	"--color-scheme",
]);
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
		if (optionsWithValue.has(token) || args[index] === "true" || args[index] === "false") {
			index++;
		}
	}
}

function browserArgs(call: CardCall) {
	const args = argument(call.args, "args");
	if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string")) {
		return {};
	}
	const index = commandIndex(args);
	const command = args[index];
	const target = args[index + 1];
	return { command, url: command === "open" || command === "read" ? safeUrl(target) : undefined };
}

const verbs = {
	open: ["openingPage", "openedPage"],
	read: ["readingPage", "readPage"],
	click: ["clicking", "clicked"],
	snapshot: ["inspecting", "inspected"],
	screenshot: ["capturing", "captured"],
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

function browserLabel(call: CardCall, running: boolean): Label {
	const { command, url } = browserArgs(call);
	if (url) {
		const verb =
			command === "read" ? (["reading", "read"] as const) : (["opening", "opened"] as const);
		return {
			kind: "tool",
			verb: messages.message(verb[running ? 0 : 1], url.host),
			object: url.host,
		};
	}
	const keys = known(command) ? verbs[command] : (["browsing", "browsed"] as const);
	return { kind: "tool", verb: messages.message(keys[running ? 0 : 1]) };
}

function searchLabel(call: CardCall, running: boolean): Label {
	const raw = argument(call.args, "query");
	const query = typeof raw === "string" ? raw.replace(/\s+/gu, " ").trim() : "";
	if (query === "") {
		return { kind: "search", verb: messages.message(running ? "searching" : "searched") };
	}
	return {
		kind: "search",
		verb: messages.message(running ? "searchingFor" : "searchedFor", query),
		object: query,
	};
}

function Approval() {
	const { t } = useMessages(messages);
	return (
		<Notice.Root semantic="warning">
			<Notice.Icon />
			<Notice.Title>{t("approval")}</Notice.Title>
		</Notice.Root>
	);
}

function pending(call: ItemCall) {
	return record(call.details) && call.details.confirmationRequired === true;
}

function BrowserResult({ call }: { call: ItemCall }) {
	const { url } = browserArgs(call);
	if (!url && !pending(call)) {
		return null;
	}
	return (
		<Stack className={styles.detail} gap="xxSmall" align="start">
			{url ? (
				<Chip.Root
					variant="soft"
					className={styles.chip}
					render={<a href={url.href} rel="noopener noreferrer" target="_blank" />}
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
			{pending(call) ? <Approval /> : null}
		</Stack>
	);
}

function Output({ call }: { call: ItemCall | ToolCall }) {
	const output =
		call.output !== undefined && call.output !== "" ? (
			<CodeSnippet className={styles.output}>{call.output}</CodeSnippet>
		) : null;
	if ("error" in call && call.error !== "") {
		return (
			<>
				<Notice.Root semantic="negative" role="alert">
					<Notice.Icon />
					<Notice.Title>{call.error}</Notice.Title>
				</Notice.Root>
				{output}
			</>
		);
	}
	if (output) {
		return output;
	}
	if ("diagnostics" in call && (call.status === "error" || call.status === "interrupted")) {
		const error = call.diagnostics
			.filter((each) => each.severity === "error")
			.map((each) => each.message)
			.join("\n");
		if (error !== "") {
			return (
				<Text role="alert" className={styles.error}>
					{error}
				</Text>
			);
		}
	}
	return null;
}

function BrowserDetail({ call }: { call: ItemCall }) {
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

function SearchDetail({ call }: { call: ItemCall | ToolCall }) {
	const details = record(call.details) ? call.details : undefined;
	const results = ranked(details?.results);
	const synthesis = typeof details?.synthesis === "string" ? details.synthesis.trim() : "";
	const summary = synthesis === "" ? null : <Text className={styles.synthesis}>{synthesis}</Text>;
	if (
		results.size === 0 ||
		call.status === "error" ||
		call.status === "interrupted" ||
		"error" in call
	) {
		return (
			<>
				{summary}
				<Output call={call} />
			</>
		);
	}
	return (
		<Stack align="stretch" gap="small">
			{summary}
			<ol className={styles.results}>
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
		</Stack>
	);
}

export const browserCard = {
	describe: (call) => browserLabel(call, false),
	running: (call) => browserLabel(call, true),
	summary: (count, place) => ({ message: messages.message("browserRuns", count, place), count }),
	input: () => null,
	// A custom detail would replace Roam's built-in screenshot gallery and diagnostics.
	hasResult: (call) =>
		pending(call) ||
		browserArgs(call).url !== undefined ||
		call.status === "error" ||
		call.status === "interrupted",
	result: ({ call }: { call: ItemCall | ToolCall }) =>
		call.status === "error" || call.status === "interrupted" || "error" in call ? (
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
