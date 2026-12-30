import {
	type AgentBrowserLogicalState,
	extractLatestLogicalStateFromEntries,
	isCrossMachineMove,
	isLogicalApprovalEligibleForMachine,
	LOGICAL_STATE_CUSTOM_TYPE,
	logicalStateEqual,
	type LogicalApprovalState,
	type LogicalSurfaceGatingState,
	reduceLogicalState,
} from "../../../src/portable/logical-state.js";
import { getLocalMachineId } from "./machine-id.js";

interface Journal {
	readonly appendEntry?: (type: string, state: AgentBrowserLogicalState) => void;
}

/** Only logical data crosses a branch or working-session boundary. Live
 * attachments and approvals must be checked again under the root lock. */
export class LogicalLedger {
	private persisted: AgentBrowserLogicalState | undefined;
	current: AgentBrowserLogicalState | undefined;
	surface: LogicalSurfaceGatingState = { projectTrusted: false, searchVisible: false };
	private readonly journal: Journal;
	private readonly env: NodeJS.ProcessEnv;

	constructor(journal: Journal, env: NodeJS.ProcessEnv = process.env) {
		this.journal = journal;
		this.env = env;
	}

	restore(entries: readonly unknown[], surface: LogicalSurfaceGatingState): boolean {
		const state = extractLatestLogicalStateFromEntries(entries);
		this.persisted = state;
		this.surface = surface;
		const local = getLocalMachineId(this.env);
		const moved = isCrossMachineMove(state, local);
		const approval = state?.approval;
		const expired =
			approval !== undefined && (moved || !isLogicalApprovalEligibleForMachine(approval, local));
		this.current =
			state === undefined
				? undefined
				: reduceLogicalState(state, {
						surfaceGating: surface,
						...(expired ? { approval: null, expiredApprovalId: approval.id } : {}),
						...(moved
							? {
									tabMarker: null,
									activeFreshSession: null,
									profileOverrideInventory: null,
									lastMachineId: local,
									incrementGeneration: true,
									pendingCleanup: null,
								}
							: {}),
					});
		return state !== undefined;
	}

	// Check before exposing the parked command as well as before confirmation,
	// so redisplaying a reused ID cannot silently replace the approved intent.
	checkApprovalAction(pending: LogicalApprovalState | undefined): void {
		const state = this.current;
		if (
			pending !== undefined &&
			state?.approval?.id === pending.id &&
			state.approval.action !== pending.action
		) {
			this.current = reduceLogicalState(state, { approval: null, expiredApprovalId: pending.id });
			this.save(this.journal);
		}
	}

	publish(state: AgentBrowserLogicalState): void {
		this.current = state;
		this.save(this.journal);
	}

	save(journal: Journal): void {
		const state = this.current;
		if (
			state !== undefined &&
			!logicalStateEqual(this.persisted, state) &&
			typeof journal.appendEntry === "function"
		) {
			journal.appendEntry(LOGICAL_STATE_CUSTOM_TYPE, state);
			this.persisted = state;
		}
	}
}
