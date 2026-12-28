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
	useWatch,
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
type Settings = ThingSettingsProps<typeof AgentBrowserKind>;
type Change = SettingsChange | Static<typeof SwitchChange>;
type Actions = Record<BrowserSwitch | keyof SettingsChange, Action>;
type Update = (change: Change) => void;
type ProfileEditor = {
	value: string | undefined;
	edit: (value: string) => void;
	started: () => void;
	settled: (saved: boolean) => void;
};

type ProfileDraft =
	| { readonly held: object; readonly value: string; readonly base: string }
	| undefined;

export function visibleProfileValue(
	draft: ProfileDraft,
	held: object,
	sharedProfile: string,
): string {
	return draft?.held === held ? draft.value : sharedProfile;
}

export function editProfileDraft(
	held: object,
	next: string,
	sharedProfile: string,
	pending: boolean,
): ProfileDraft {
	return !pending && next === sharedProfile
		? undefined
		: { held, value: next, base: sharedProfile };
}

export function settleProfileDraft(
	current: ProfileDraft,
	held: object,
	saved: boolean,
	submitted: string | undefined,
	live: string | undefined,
): ProfileDraft {
	const match = saved ? submitted : live;
	return current?.held === held && current.value === match ? undefined : current;
}

function staleProfileDraft(
	draft: ProfileDraft,
	held: object,
	sharedProfile: string | undefined,
	pending: boolean,
): boolean {
	return (
		draft !== undefined &&
		draft.held === held &&
		!pending &&
		sharedProfile !== undefined &&
		draft.base !== sharedProfile &&
		profileName(draft.value) === sharedProfile
	);
}

export function BrowserMake({ overrides, ...props }: Make): ReactNode {
	return overrides === undefined ? (
		<MakeForm {...props} start={DEFAULTS} />
	) : (
		<FromThing {...props} thing={overrides} />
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

function MakeForm({ blocked, onState, prefill, start }: Make & { start: BrowserInput }) {
	const { t } = useMessages(messages);
	const [input, set] = useState({ ...start, ...prefill });
	const [lastProfile, remember] = useState(() =>
		profileProblem(start.sharedProfile) === undefined
			? profileName(start.sharedProfile)
			: DEFAULTS.sharedProfile,
	);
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
				: { kind: "missing", line: t(issue) },
		[input, profile, issue, t],
	);
	return <BrowserRows input={input} busy={blocked} update={blocked ? undefined : update} />;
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
	const read = held.can.read;
	const disabled = useWatch(read?.disabled);
	const defaultMode = useWatch(read?.defaultMode);
	const sharedProfile = useWatch(read?.sharedProfile);
	const latestProfile = useRef(sharedProfile);
	useLayoutEffect(() => {
		latestProfile.current = sharedProfile;
	}, [sharedProfile]);
	const searchProvider = useWatch(read?.searchProvider);
	const edit = readOnly ? undefined : held.can.edit;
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
	if (staleProfileDraft(draft, held, sharedProfile, profileAction.pending)) {
		setDraft(undefined);
	}
	if (
		!disabled ||
		defaultMode === undefined ||
		sharedProfile === undefined ||
		searchProvider === undefined
	) {
		return null;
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
				value: visibleProfileValue(draft, held, sharedProfile),
				edit: (next) => {
					if (profileAction.error !== undefined) {
						setDismissedProfileError(profileAction.error);
					}
					setDraft(editProfileDraft(held, next, sharedProfile, profileAction.pending));
				},
				started: () => setDismissedProfileError(undefined),
				settled: (saved) => {
					const live = latestProfile.current;
					setDraft((current) => settleProfileDraft(current, held, saved, draft?.value, live));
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
				if (key === "sharedProfile") {
					draft.started();
				}
				const result = await actions[key].run((ctx) => edit.setSettings(change, ctx));
				if (key === "sharedProfile" && result.kind !== "busy") {
					draft.settled(result.kind === "done");
				}
			}
		});
	}
	return (
		<BrowserRows
			input={shown}
			busy={Object.values(actions).some((action) => action.pending)}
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
						{tool === "web_search" && webSearchEnabled(input) ? (
							<Fragment>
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
					{...(pick ? { onChoose: () => pick(option.value) } : {})}
				/>
			))}
		</RowList>
	);
}

function BrowserRows(props: Rows): ReactNode {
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
				{input.defaultMode === "shared" ? <Profile {...props} /> : null}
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
		if (
			update &&
			typed !== input.sharedProfile &&
			action?.pending !== true &&
			issue === undefined
		) {
			update({ sharedProfile: typed });
		}
	};
	if (!update) {
		return (
			<RowList>
				<ValueRow
					label={t("profile")}
					value={input.sharedProfile === "" ? t("defaultValue") : input.sharedProfile}
				/>
			</RowList>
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
			{actions === undefined ? null : (
				<Problem text={issue === undefined ? action?.error : t(issue)} />
			)}
		</>
	);
}
