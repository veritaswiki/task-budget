export const BUDGET_TAG = '[task-budget]'
export const DEFAULT_MAX_READONLY = 40
export const DEFAULT_MAX_SAME_FILE_READS = 6
export const DEFAULT_READONLY_TASK_MAX_READONLY = 80
export const DEFAULT_READONLY_TASK_MAX_SAME_FILE_READS = 12
export const DEFAULT_MAX_READONLY_RECOVERIES = 3
export const DEFAULT_MAX_WRAPUP_CHECKS_AFTER_BREAK = 2
export const DEFAULT_MIN_EFFECTIVE_NEW_LINES = 10
export const DEFAULT_SAME_FILE_TOTAL_READS_MULTIPLIER = 2.5
export const DEFAULT_SAME_FILE_OPAQUE_READS_MULTIPLIER = 1.5
export const EARLY_FINISH_MIN_THRESHOLD_MS = 4 * 60 * 1000
export const EARLY_FINISH_RATIO = 0.5
export const MAX_COVERED_SPANS = 64
export const MAX_TOOL_LIFECYCLE_ENTRIES = 256
export const MAX_RECENT_FAILURE_FINGERPRINTS = 6
export const MAX_EFFECT_BASENAME_LENGTH = 48

export type HarnessId = 'amp' | 'claude-code' | 'codex' | 'opencode' | 'other'

export type GuardProfile =
	| 'observe'
	| 'strict-if-explicit'
	| 'strict'

export type StorageFailurePolicy = 'warn-allow' | 'deny-readonly'

export type LocaleSetting = 'en' | 'zh' | 'auto'
export type ResolvedLocale = 'en' | 'zh'

export type DisabledSource = 'env' | 'user-config' | 'manual-command'
export type EnforcementMode = 'enforce' | 'warn-only' | 'disabled'

export type BudgetDiagnosis =
	| 'readonly_loop'
	| 'repeated_file_reads'
	| 'repeated_tool_errors'
	| 'heavy_build_or_test'
	| 'over_budget'

export type AlertCheckpoint = 'max_exceeded' | 'circuit_break' | 'early_finish'
export type ToolCategory = 'write' | 'reporting' | 'readonly' | 'heavy_build_or_test' | 'other'

export type LiveCardPhase =
	| 'running'
	| 'spin_warning'
	| 'circuit_break'
	| 'over_budget'
	| 'done'
	| 'early_finish'
	| 'error'
	| 'cancelled'

export interface BudgetConfig {
	profile: GuardProfile
	storageFailurePolicy: StorageFailurePolicy
	defaultMaxReadonly: number
	defaultMaxSameFileReads: number
	readonlyTaskMaxReadonly: number
	readonlyTaskMaxSameFileReads: number
	maxReadonlyRecoveries: number
	maxWrapupChecksAfterBreak: number
	minEffectiveNewLines: number
	sameFileTotalReadsMultiplier: number
	sameFileOpaqueReadsMultiplier: number
	disabledSource: DisabledSource | null
}

export function createDefaultBudgetConfig(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
	const profile: GuardProfile = overrides.profile ?? 'strict-if-explicit'
	const defaultStoragePolicy: StorageFailurePolicy =
		profile === 'strict' ? 'deny-readonly' : 'warn-allow'
	return {
		profile,
		storageFailurePolicy: overrides.storageFailurePolicy ?? defaultStoragePolicy,
		defaultMaxReadonly: overrides.defaultMaxReadonly ?? DEFAULT_MAX_READONLY,
		defaultMaxSameFileReads: overrides.defaultMaxSameFileReads ?? DEFAULT_MAX_SAME_FILE_READS,
		readonlyTaskMaxReadonly: overrides.readonlyTaskMaxReadonly ?? DEFAULT_READONLY_TASK_MAX_READONLY,
		readonlyTaskMaxSameFileReads:
			overrides.readonlyTaskMaxSameFileReads ?? DEFAULT_READONLY_TASK_MAX_SAME_FILE_READS,
		maxReadonlyRecoveries: overrides.maxReadonlyRecoveries ?? DEFAULT_MAX_READONLY_RECOVERIES,
		maxWrapupChecksAfterBreak:
			overrides.maxWrapupChecksAfterBreak ?? DEFAULT_MAX_WRAPUP_CHECKS_AFTER_BREAK,
		minEffectiveNewLines: overrides.minEffectiveNewLines ?? DEFAULT_MIN_EFFECTIVE_NEW_LINES,
		sameFileTotalReadsMultiplier:
			overrides.sameFileTotalReadsMultiplier ?? DEFAULT_SAME_FILE_TOTAL_READS_MULTIPLIER,
		sameFileOpaqueReadsMultiplier:
			overrides.sameFileOpaqueReadsMultiplier ?? DEFAULT_SAME_FILE_OPAQUE_READS_MULTIPLIER,
		disabledSource: overrides.disabledSource ?? null,
	}
}

export interface HarnessCapabilities {
	harness: HarnessId
	processModel: 'long-lived' | 'subprocess'
	canBlockLocalTools: boolean
	hasActiveTimers: boolean
	reminderChannel: 'additional-context' | 'tool-result-rewrite' | 'none'
	statusChannel: 'thread-card-7w' | 'statusline-poll' | 'system-message' | 'none'
	parentAlertChannel: 'direct-thread-message' | 'subagent-stop-context' | 'none'
	unobservableToolClasses: readonly string[]
}

export interface LineRange {
	/** 1-based inclusive start line */
	start: number
	/** 1-based inclusive end line, or null for open-ended to EOF */
	end: number | null
}

export interface ReadTarget {
	filePath: string
	range: LineRange | null
	confidence: 'structured' | 'opaque'
}

export interface CanonicalToolInput {
	toolUseId: string
	rawToolName: string
	isInternalSelfCall?: boolean
	shellCommand?: string | null
	modifiedFilePaths?: readonly string[]
	modifiesUnknownFiles?: boolean
	readTarget?: ReadTarget | null
	isReportingTool?: boolean
}

export type CanonicalEvent =
	| {
			type: 'turn.start'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId: string
			eventId?: string
			prompt: string
			model?: string | null
			reasoningEffort?: string | null
			parentRef?: string | null
	  }
	| {
			type: 'tool.before'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId?: string
			eventId?: string
			tool: CanonicalToolInput
	  }
	| {
			type: 'tool.after'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId?: string
			eventId?: string
			tool: CanonicalToolInput
			status: 'done' | 'error' | 'cancelled'
			exitCode?: number | null
			durationMs?: number | null
			errorText?: string | null
			outputText?: string | null
	  }
	| {
			type: 'clock.tick'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId?: string
	  }
	| {
			type: 'turn.end'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId?: string
			status: 'done' | 'error' | 'cancelled'
	  }
	| {
			type: 'metadata.updated'
			nowMs: number
			harness: HarnessId
			sessionId: string
			agentId?: string
			turnId?: string
			model?: string | null
			reasoningEffort?: string | null
			parentRef?: string | null
	  }

export interface ParsedBudget {
	minMs: number | null
	maxMs: number | null
	maxReadonly: number
	maxSameFileReads: number
	hasExplicitBudget: boolean
	readOnlyTask?: true
	model?: string
	effort?: string
	detectedLocale: ResolvedLocale
}

export interface FileReadTracker {
	writeEpoch: number
	coveredSpans: Array<[number, number]>
	openEndedFrom: number | null
	wholeFileReadCount: number
	redundantReads: number
	structuredTotalReads: number
	opaqueReads: number
}

export interface ErrorProgressState {
	buildTestFailures: number
	errorsSinceLastWrite: number
	signaturesSinceLastWrite: Record<string, number>
	recentFailureFingerprints: string[]
	sawSignatureShiftAfterWrite: boolean
	lastFailureFingerprint: string | null
}

export interface ToolLifecycleRecord {
	beforeSeen: boolean
	afterSeen: boolean
	category: ToolCategory
	isHeavy?: boolean
	startedAtMs?: number
	decision?: 'allow' | 'reject'
	rejectEffect?: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }>
}

export interface MinCheckpointSnapshot {
	elapsedMs: number
	toolCalls: number
	writeCalls: number
	readonlyStreak: number
	sameFileRedundantMax: number
	buildTestFailures: number
	readonlySpinTrend: boolean
}

export interface ReadonlyLockState {
	reason: 'readonly_limit' | 'same_file_limit'
	diagnosis: 'readonly_loop' | 'repeated_file_reads'
	triggeredAtStreak: number
	triggeredAtSameFileCount: number
	triggeredFileBasename: string | null
	permanent: boolean
}

export interface TurnStateSnapshot {
	schemaVersion: 1
	harness: HarnessId
	sessionId: string
	agentId: string
	turnId: string
	rev: number
	activeTurn: boolean
	startedAtMs: number
	lastEventAtMs: number
	endedAtMs: number | null
	endStatus: 'done' | 'error' | 'cancelled' | null

	budget: ParsedBudget
	enforcementMode: EnforcementMode
	disabledSource: DisabledSource | null
	model: string | null
	reasoningEffort: string | null
	parentRef: string | null

	toolCalls: number
	writeCalls: number
	readonlyCalls: number
	readonlyStreak: number
	readonlyStreakMax: number
	fileReads: Record<string, FileReadTracker>
	sameFileRedundantMax: number
	lastRepeatedFileBasename: string | null

	errors: ErrorProgressState
	heavyCommandCount: number
	heavyCommandMs: number

	toolLifecycle: Record<string, ToolLifecycleRecord>
	droppedStaleEvents: number
	droppedLockTimeouts: number

	minSnapshot: MinCheckpointSnapshot | null
	minWarningState: 'none' | 'pending' | 'delivered'
	unbudgetedWarningState: 'none' | 'pending' | 'delivered'
	timeLocked: boolean
	timeDiagnosis: BudgetDiagnosis | null
	readonlyLock: ReadonlyLockState | null
	readonlyBreakCount: number
	readonlyRecoveryCount: number
	wrapupChecksUsedAfterBreak: number
	diagnosis: BudgetDiagnosis | null
	earlyFinishWarning: boolean

	triggeredCheckpoints: AlertCheckpoint[]
	sentAlerts: AlertCheckpoint[]
}

export type EngineEffect =
	| { type: 'tool.decision'; action: 'allow' }
	| {
			type: 'tool.decision'
			action: 'reject'
			lockKind: 'max_time' | 'readonly_limit' | 'same_file_limit'
			diagnosis: BudgetDiagnosis
			toolName: string
			elapsedMs: number
			maxMs: number | null
			readonlyStreak: number
			readonlyStreakMax: number
			maxReadonly: number
			sameFileRedundantMax: number
			maxSameFileReads: number
			fileBasename: string | null
			readOnlyTask: boolean
			permanent: boolean
	  }
	| {
			type: 'reminder.inject'
			kind: 'min_spin_warning' | 'unbudgeted_readonly_warning'
			elapsedMs: number
			minMs: number | null
			toolCalls: number
			writeCalls: number
			readonlyStreak: number
			sameFileRedundantMax: number
			buildTestFailures: number
	  }
	| {
			type: 'status.changed'
			urgent: boolean
			phase: LiveCardPhase
			elapsedMs: number
			minMs: number | null
			maxMs: number | null
			readonlyStreak: number
			maxReadonly: number
			sameFileRedundantMax: number
			maxSameFileReads: number
			diagnosis: BudgetDiagnosis | null
			enforcementMode: EnforcementMode
			disabledSource: DisabledSource | null
	  }
	| {
			type: 'parent.alert'
			checkpoint: AlertCheckpoint
			parentRef: string | null
			elapsedMs: number
			minMs: number | null
			maxMs: number | null
			diagnosis: BudgetDiagnosis | null
			toolCalls: number
			writeCalls: number
			readonlyStreakMax: number
			sameFileRedundantMax: number
			buildTestFailures: number
	  }
	| {
			type: 'turn.summary'
			status: 'done' | 'error' | 'cancelled'
			actualMs: number
			diagnosis: BudgetDiagnosis | null
			earlyFinishWarning: boolean
			timeLocked: boolean
			readonlyBreakCount: number
			readonlyRecoveryCount: number
			droppedLockTimeouts: number
	  }

export interface ReduceResult {
	nextState: TurnStateSnapshot
	effects: EngineEffect[]
}
