import { Button, Stack } from "@earendil-works/elanor-react";
import type { Static, ThingId } from "@earendil-works/pi-roam/v1";
import { MANAGE } from "@earendil-works/pi-roam/v1/harness";
import {
	type Action,
	CheckIcon,
	CheckRow,
	ChoiceRow,
	ErrorLine,
	InputRow,
	type MakeProps,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ManageRow } from "@earendil-works/pi-roam/v1/web/harness";
import {
	Fragment,
	startTransition,
	useLayoutEffect,
	useOptimistic,
	useRef,
	useState,
	type ReactNode,
} from "react";
import {
	AgentBrowserKind,
	BROWSER_TOOLS,
	type BrowserInput,
	type BrowserSwitch,
	DEFAULTS,
	FIELDS,
	PROFILE_LIMIT,
	PROFILE_PATTERN,
	profileName,
	type SettingsChange,
	type SwitchChange,
	switched,
	webSearchEnabled,
} from "./contract.ts";
import { messages } from "./messages.ts";

type Make = MakeProps<BrowserInput>;
type Settings = ThingSettingsProps<typeof AgentBrowserKind, typeof FIELDS>;
type Change = SettingsChange | Static<typeof SwitchChange>;
type Actions = Record<BrowserSwitch | keyof SettingsChange, Action>;
type Update = (change: Change) => void;
type ProfileEditor = {
	value: string | undefined;
	edit: (value: string) => void;
	started: () => void;
	settled: (saved: boolean, submitted: string | undefined) => void;
};

type ProfileDraft =
	| {
			readonly owner: object;
			readonly value: string;
			readonly base: string;
			readonly fromPending?: true;
	  }
	| undefined;

export function visibleProfileValue(
	draft: ProfileDraft,
	owner: object,
	sharedProfile: string,
): string {
	return draft?.owner === owner ? draft.value : sharedProfile;
}

export function editProfileDraft(
	owner: object,
	next: string,
	sharedProfile: string,
	pending: boolean,
): ProfileDraft {
	if (!pending && next === sharedProfile) {
		return undefined;
	}
	return {
		owner,
		value: next,
		base: sharedProfile,
		...(pending ? { fromPending: true } : {}),
	};
}

export function settleProfileDraft(
	current: ProfileDraft,
	owner: object,
	saved: boolean,
	submitted: string | undefined,
	live: string | undefined,
): ProfileDraft {
	if (current?.owner !== owner) {
		return current;
	}
	if (saved) {
		return submitted !== undefined && profileName(current.value) === profileName(submitted)
			? undefined
			: current;
	}
	return current.value === live ? undefined : current;
}

export function staleProfileDraft(
	draft: ProfileDraft,
	owner: object,
	sharedProfile: string,
	pending: boolean,
): boolean {
	if (draft === undefined) {
		return false;
	}
	if (draft.owner !== owner) {
		return true;
	}
	if (pending || draft.base === sharedProfile) {
		return false;
	}
	const trimmed = profileName(draft.value);
	return trimmed === sharedProfile || (draft.fromPending !== true && trimmed === draft.base);
}

export function BrowserMake({ overrides, ...props }: Make): ReactNode {
	return overrides === undefined ? (
		<MakeForm {...props} start={DEFAULTS} />
	) : (
		<FromThing key={overrides} {...props} thing={overrides} />
	);
}

function FromThing({ thing, ...props }: Make & { thing: ThingId }) {
	const { start } = useOverriddenStart(
		AgentBrowserKind,
		props.workspace,
		thing,
		FIELDS,
		(data) => data,
		DEFAULTS,
	);
	return start === undefined ? null : <MakeForm {...props} start={start} />;
}

export function applyChange(input: BrowserInput, change: Change): BrowserInput {
	if ("tool" in change) {
		const disabled = switched(input.disabled, change.tool, change.on);
		const searchProvider =
			change.tool === "web_search" && change.on && input.searchProvider === "off"
				? "auto"
				: input.searchProvider;
		return { ...input, disabled, searchProvider };
	}
	return { ...input, ...change };
}

function profileProblem(name: string): "profileLength" | "profileCharacters" | undefined {
	if (Array.from(name).length > PROFILE_LIMIT) {
		return "profileLength";
	}
	if (!PROFILE_PATTERN.test(name)) {
		return "profileCharacters";
	}
	return undefined;
}

function profileIssueMessage(issue: "profileLength" | "profileCharacters") {
	return issue === "profileLength"
		? messages.message("profileLength", PROFILE_LIMIT)
		: messages.message("profileCharacters");
}

function MakeForm({ blocked, onState, prefill, start }: Make & { start: BrowserInput }) {
	const { t } = useMessages(messages);
	const [input, set] = useState({ ...start, ...prefill });
	const [lastProfile, remember] = useState(() => {
		const initial = profileName(input.sharedProfile);
		return profileProblem(initial) === undefined ? initial : DEFAULTS.sharedProfile;
	});
	const draft = profileName(input.sharedProfile);
	const problem = profileProblem(draft);
	const profile = problem === undefined ? draft : lastProfile;
	const issue = input.defaultMode === "shared" ? problem : undefined;
	function update(change: Change) {
		if (problem === undefined) {
			remember(draft);
		}
		set((before) => applyChange(before, change));
	}
	useMakeState(
		onState,
		() =>
			issue === undefined
				? { kind: "ready", input: { ...input, sharedProfile: profile } }
				: { kind: "missing", line: t.render(profileIssueMessage(issue)) },
		[input, profile, issue, t],
	);
	return (
		<BrowserRows
			input={blocked ? { ...input, sharedProfile: profile } : input}
			busy={blocked}
			update={blocked ? undefined : update}
		/>
	);
}

export function BrowserSettings({
	held,
	readOnly,
	thing,
}: Pick<Settings, "held" | "readOnly" | "thing">): ReactNode {
	return <CurrentSettings key={thing} held={held} readOnly={readOnly} />;
}

function CurrentSettings({ held, readOnly }: Pick<Settings, "held" | "readOnly">) {
	const [draft, setDraft] = useState<ProfileDraft>();
	const { disabled, defaultMode, sharedProfile, searchProvider } = held.data;
	const latestProfile = useRef(sharedProfile);
	useLayoutEffect(() => {
		latestProfile.current = sharedProfile;
	}, [sharedProfile]);
	const edit = readOnly ? undefined : held.can.edit;
	// The settings snapshot changes with every value; a draft belongs to the edit grant.
	const draftOwner = edit ?? held.plain;
	const actions: Actions = {
		browser: useAction(held),
		web_search: useAction(held),
		manage: useAction(held),
		defaultMode: useAction(held),
		sharedProfile: useAction(held),
		searchProvider: useAction(held),
	};
	const profileAction = actions.sharedProfile;
	const [dismissedProfileError, setDismissedProfileError] = useState<string>();
	if (staleProfileDraft(draft, draftOwner, sharedProfile, profileAction.pending)) {
		setDraft(undefined);
	}
	const profileError =
		profileAction.error !== undefined && profileAction.error === dismissedProfileError
			? undefined
			: profileAction.error;
	const shownActions: Actions =
		profileError === profileAction.error
			? actions
			: { ...actions, sharedProfile: { ...profileAction, error: profileError } };
	return (
		<LiveRows
			actions={shownActions}
			edit={edit}
			draft={{
				value: visibleProfileValue(draft, draftOwner, sharedProfile),
				edit: (next) => {
					if (profileAction.error !== undefined) {
						setDismissedProfileError(profileAction.error);
					}
					setDraft(editProfileDraft(draftOwner, next, sharedProfile, profileAction.pending));
				},
				started: () => setDismissedProfileError(undefined),
				settled: (saved, submitted) => {
					const live = latestProfile.current;
					setDraft((current) => settleProfileDraft(current, draftOwner, saved, submitted, live));
				},
			}}
			input={{ disabled, defaultMode, sharedProfile, searchProvider }}
		/>
	);
}

function LiveRows({
	input,
	actions,
	edit,
	draft,
}: {
	input: BrowserInput;
	actions: Actions;
	edit: Settings["held"]["can"]["edit"];
	draft: ProfileEditor;
}) {
	const [shown, guess] = useOptimistic(input, applyChange);
	function update(change: Change) {
		if (!edit) {
			return;
		}
		startTransition(async () => {
			// The editable draft already shows a profile change until its write settles.
			if (!("sharedProfile" in change)) {
				guess(change);
			}
			if ("tool" in change) {
				await actions[change.tool].run((ctx) => edit.switchTool(change, ctx));
			} else {
				const key = setting(change);
				const result = await actions[key].run((ctx) => {
					if (key === "sharedProfile") {
						draft.started();
					}
					return edit.setSettings(change, ctx);
				});
				if (key === "sharedProfile" && result.kind !== "busy") {
					draft.settled(result.kind === "done", change.sharedProfile);
				}
			}
		});
	}
	return (
		<BrowserRows
			input={shown}
			busy={false}
			actions={actions}
			draft={draft}
			update={edit ? update : undefined}
		/>
	);
}

function setting(change: SettingsChange): keyof SettingsChange {
	if (change.defaultMode !== undefined) {
		return "defaultMode";
	}
	if (change.searchProvider !== undefined) {
		return "searchProvider";
	}
	return "sharedProfile";
}

type Rows = {
	input: BrowserInput;
	update: Update | undefined;
	busy: boolean;
	actions?: Actions;
	draft?: ProfileEditor;
};
const labels = {
	browser: ["browser", "browserNote"],
	web_search: ["webSearch", "searchNote"],
} as const;
function Tools(props: Rows) {
	const { input, actions, update } = props;
	const { t } = useMessages(messages);
	const Row = actions ? SwitchRow : CheckRow;
	return (
		<>
			<RowHeading>{t("tools")}</RowHeading>
			<RowList>
				{BROWSER_TOOLS.map((tool) => (
					<Fragment key={tool}>
						<Row
							label={t(labels[tool][0])}
							description={t(labels[tool][1])}
							checked={
								tool === "web_search" ? webSearchEnabled(input) : !input.disabled.includes(tool)
							}
							data={{ "data-switch": tool }}
							disabled={actions?.[tool].pending === true}
							{...(update ? { onChange: (on: boolean) => update({ tool, on }) } : {})}
						/>
						<RowError action={actions?.[tool]} />
						{tool === "web_search" ? (
							<Fragment>
								{webSearchEnabled(input) ? (
									<PickRow<BrowserInput["searchProvider"]>
										presentation="dropdown"
										label={t("provider")}
										description={t("providerNote")}
										pending={actions?.searchProvider.pending === true}
										value={input.searchProvider}
										options={PROVIDERS.map((value) => ({ value, label: t(value) }))}
										{...(update
											? {
													onPick: (searchProvider: BrowserInput["searchProvider"]) =>
														update({ searchProvider }),
												}
											: {})}
									/>
								) : null}
								<RowError action={actions?.searchProvider} />
							</Fragment>
						) : null}
					</Fragment>
				))}
				<ManageRow
					row={Row}
					off={input.disabled}
					onSwitch={
						update && actions?.manage.pending !== true
							? (on) => update({ tool: MANAGE, on })
							: undefined
					}
				/>
				<RowError action={actions?.manage} />
			</RowList>
		</>
	);
}

function RowError({ action }: { action: Action | undefined }) {
	return action?.error === undefined ? null : (
		<li>
			<ErrorLine text={action.error} />
		</li>
	);
}

function Choices<V extends string>({
	options,
	value,
	pick,
	pending,
}: {
	options: readonly { value: V; name: string; note?: string }[];
	value: V;
	pick: ((next: V) => void) | undefined;
	pending: boolean;
}) {
	return (
		<RowList>
			{options.map((option) => (
				<ChoiceRow
					key={option.value}
					Icon={undefined}
					name={option.name}
					description={option.note}
					current={option.value === value}
					end={option.value === value ? <CheckIcon /> : null}
					disabled={pending || pick === undefined}
					{...(pick
						? {
								onChoose: () => {
									if (option.value !== value) {
										pick(option.value);
									}
								},
							}
						: {})}
				/>
			))}
		</RowList>
	);
}

export function BrowserRows(props: Rows): ReactNode {
	const { input, actions, busy, update } = props;
	const { t } = useMessages(messages);
	return (
		<Stack align="stretch" gap="xxSmall" aria-busy={busy}>
			<RowNote>{t("toolsNote")}</RowNote>
			<Tools {...props} />
			<RowHeading>{t("mode")}</RowHeading>
			<div>
				<Choices<BrowserInput["defaultMode"]>
					value={input.defaultMode}
					pending={actions?.defaultMode.pending === true}
					options={[
						{ value: "shared", name: t("shared"), note: t("sharedNote") },
						{ value: "ephemeral", name: t("ephemeral"), note: t("ephemeralNote") },
					]}
					pick={update ? (defaultMode) => update({ defaultMode }) : undefined}
				/>
				<Problem text={actions?.defaultMode.error} />
				{input.defaultMode === "shared" ? (
					<Profile {...props} />
				) : (
					<Problem text={actions?.sharedProfile.error} />
				)}
			</div>
		</Stack>
	);
}
const PROVIDERS = ["auto", "exa", "brave"] as const;

function Problem({ text }: { text: string | undefined }) {
	return text === undefined ? null : <ErrorLine text={text} />;
}

export function Profile({
	input,
	update,
	actions,
	draft,
}: {
	input: Pick<BrowserInput, "sharedProfile">;
	update: Update | undefined;
	actions?: { sharedProfile: Pick<Action, "pending" | "error"> };
	draft?: Pick<ProfileEditor, "value" | "edit">;
}): ReactNode {
	const { t } = useMessages(messages);
	const value = draft?.value ?? input.sharedProfile;
	const typed = profileName(value);
	const issue = profileProblem(typed);
	const action = actions?.sharedProfile;
	const save = () => {
		if (action?.pending === true || issue !== undefined) {
			return;
		}
		if (typed === input.sharedProfile) {
			if (value !== input.sharedProfile) {
				draft?.edit(input.sharedProfile);
			}
			return;
		}
		if (update) {
			update({ sharedProfile: typed });
		}
	};
	if (!update) {
		const saved = profileName(input.sharedProfile);
		return (
			<>
				<RowList>
					<ValueRow label={t("profile")} value={saved === "" ? t("defaultValue") : saved} />
				</RowList>
				<Problem text={action?.error} />
			</>
		);
	}
	return (
		<>
			<RowList>
				<InputRow
					label={t("profile")}
					value={value}
					placeholder={t("defaultProfile")}
					onChange={draft?.edit ?? ((sharedProfile) => update({ sharedProfile }))}
					{...(actions ? { onSubmit: save } : {})}
					end={
						action && (action.pending || typed !== input.sharedProfile) ? (
							<Button
								density="compact"
								hierarchy="secondary"
								pending={action.pending}
								disabled={issue !== undefined}
								onClick={save}
							>
								{t("save")}
							</Button>
						) : null
					}
				/>
			</RowList>
			<Problem text={issue === undefined ? action?.error : t.render(profileIssueMessage(issue))} />
		</>
	);
}
