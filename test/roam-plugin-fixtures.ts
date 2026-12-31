import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import {
	BACKGROUND_CONTEXT as context,
	collectedByKey,
	type PiRoamPrincipal,
	translationsFacet,
} from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import type {
	MachineFetcher,
	MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import * as web from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import type { CardCall, Label } from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentBrowserKind as Kind, messages } from "../roam/contract.ts";
import server, { AgentBrowserStore } from "../roam/server.ts";

// Node has no CSS loader. Keep the real card components and Elanor markup in these server renders.
const hooks = registerHooks({
	load(url, ctx, next) {
		if (url.endsWith("/tool-cards.module.css")) {
			return { format: "module", shortCircuit: true, source: "export default {};" };
		}
		return next(url, ctx);
	},
});
export const { browserCard, searchCard } = await import("../roam/tool-cards.tsx").finally(() =>
	hooks.deregister(),
);
export const { default: browserWeb } = await import("../roam/web.tsx");

export const root: string = fileURLToPath(new URL("../roam/", import.meta.url));
export const name = "fitchmultz.agent-browser";
export const session: ReturnType<typeof kit.ids.session> = kit.ids.session("browser-test");

export const loopback = "http://127.0.0.1:9888/json/";
export const endpoint = "ws://127.0.0.1:9888/devtools/browser/fixture";

type KindServerWorld = Awaited<ReturnType<typeof kit.kindServer<typeof Kind>>>;
type WorkspaceId = Awaited<ReturnType<KindServerWorld["workspace"]>>;

export async function world(t: TestContext): Promise<{
	n: KindServerWorld;
	workspace: WorkspaceId;
	store: Awaited<ReturnType<typeof openBrowserStore>>;
}> {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const n = await kit.kindServer({ name, root, server }, Kind, context);
	cleanup.defer(() => n.close());
	const workspace = await n.workspace(session);
	const store = await openBrowserStore(n);
	cleanup.defer(() => store.release());
	return { n, workspace, store };
}

function openBrowserStore(n: KindServerWorld) {
	return n.host.get(AgentBrowserStore, {}, context);
}

export type MachineFixture = {
	processes: MachineProcessStarter;
	fetches: MachineFetcher;
	calls: string[][];
	writes: string[];
	requests: string[];
	cleanup: string[];
};

export function machines(dir = ""): MachineFixture {
	const calls: string[][] = [];
	const requests: string[] = [];
	const writes: string[] = [];
	const tabs = new Set<string>();
	const cleanup: string[] = [];
	function browserReply(argv: readonly string[]) {
		if (argv.includes("batch")) {
			const steps: unknown = JSON.parse(argv.at(-1) ?? "null");
			if (Array.isArray(steps)) {
				return steps.map((command: unknown) => ({
					command,
					success: true,
					data: {
						path:
							Array.isArray(command) && typeof command.at(-1) === "string"
								? String(command.at(-1))
								: undefined,
					},
				}));
			}
		}
		if (argv.includes("click")) {
			return { confirmation_required: true, confirmation_id: "approval-3", action: "click" };
		}
		if (argv.includes("snapshot")) {
			return { snapshot: 'button "Next" [ref=e1]\n'.repeat(2500) };
		}
		if (argv.includes("get") && argv.includes("report")) {
			return { report: "x".repeat(30 * 1024) };
		}
		if (argv.includes("screenshot")) {
			return { path: argv.at(-1) };
		}
		if (argv.includes("--cdp")) {
			tabs.add("target");
			return { targetId: "target" };
		}
		if (argv.includes("cdp-url")) {
			return { cdpUrl: endpoint };
		}
		if (argv.includes("info")) {
			if (dir !== "") {
				const sessionName = argv[argv.indexOf("--session") + 1];
				if (sessionName !== undefined) {
					writeFileSync(join(dir, `${sessionName}.pid`), "4242");
					return { active: true, pid: 4242, socketDir: dir };
				}
			}
			return { active: true };
		}
		return argv.includes("close") ? { closed: true } : { title: "Browser fixture" };
	}
	const processes: MachineProcessStarter = {
		start: async (_env, { argv, onStdout }) => {
			calls.push([...argv]);
			const done = Promise.withResolvers<number>();
			return {
				exited: done.promise,
				write: (chunk) => {
					writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
				},
				closeStdin: () => {
					const data = browserReply(argv);
					onStdout(new TextEncoder().encode(JSON.stringify({ success: true, data })));
					done.resolve(0);
				},
				close: () => done.reject(new Error("closed")),
			};
		},
	};
	const fetches: MachineFetcher = {
		fetch: (_env, ctx) => async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push(url);
			if (ctx === context) {
				cleanup.push(url);
			}
			if (url === loopback + "version") {
				return Response.json({ webSocketDebuggerUrl: endpoint });
			}
			if (url === loopback + "list") {
				return Response.json([...tabs].map((id) => ({ id })));
			}
			if (url === loopback + "close/target") {
				tabs.delete("target");
				return new Response("closing");
			}
			return Response.json({
				results: [{ url: "https://example.org", title: "Search fixture", summary: "Summary" }],
			});
		},
	};
	return { processes, fetches, calls, writes, requests, cleanup };
}

export async function fixture(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-browser-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

export class Remote extends sdk.NodeExecutionEnv {
	override readonly id = "remote";
}

export function card(args: CardCall["args"]): CardCall {
	return { name: "agent_browser", session, status: "done", args };
}

export function words(label: Label): string {
	return messages.render(label.verb);
}

type ServerPrincipal = Extract<PiRoamPrincipal, { kind: "server" }>;

export async function page(t: TestContext): Promise<{
	host: ReturnType<typeof createHost<ServerPrincipal>>;
	render: (children: ReactNode) => string;
}> {
	const host = createHost<ServerPrincipal>({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	// Read what the settings form hands to Roam's row tokens, without a browser layout engine.
	const rows = hostFacet<ServerPrincipal>((target, self) => {
		target.serve(web.Components, {
			compose: (table, ctx) =>
				collectedByKey(table, (item) => item.token.name, ctx.report.bind(ctx)),
		});
		target.serve(ThingPages, {
			compose: (table, ctx) => collectedByKey(table, (item) => item.kind, ctx.report.bind(ctx)),
		});
		self.contribute(web.Components, [
			web.componentOf(web.RowHeading, ({ children }) => h("h3", null, children)),
			web.componentOf(web.RowList, ({ children }) => h("ul", null, children)),
			web.componentOf(web.CheckRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.SwitchRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.ChoiceRow, ({ name: label, current, onChoose }) =>
				h("li", { "data-current": current, "data-editable": onChoose !== undefined }, label),
			),
			web.componentOf(web.InputRow, ({ label, value, placeholder, end }) =>
				h("li", { "data-input": true }, label, ": ", value === "" ? placeholder : value, end),
			),
			web.componentOf(web.PickRow, ({ options, value, onPick }) =>
				h(
					"li",
					{ "data-editable": onPick !== undefined },
					options.find((item) => item.value === value)?.label,
				),
			),
			web.componentOf(web.ValueRow, ({ label, value }) =>
				h("li", { "data-value": true }, label, ": ", value),
			),
		]);
	});
	const { failed } = await host.load(
		[
			{ name: "test.rows", facet: rows },
			{ name: "chord.translations", facet: translationsFacet() },
			{ name, facet: hostFacet<ServerPrincipal>(browserWeb.setup) },
		],
		context,
	);
	assert.deepEqual(failed, []);
	return {
		host,
		render: (children: ReactNode) =>
			renderToStaticMarkup(h(HostProvider<ServerPrincipal>, { host }, children)),
	};
}
