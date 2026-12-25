import {
	classifyCanonicalTool,
	extractBuildTestErrorFingerprint,
	hasHeavyShellCommand,
	isWrapupInspectionCommand,
	normalizeFilePath,
} from './classifier.js'
import { hasTimeBudget, parseTaskBudgetPrompt } from './parser.js'
import { pathBasename } from './path.js'
import { evaluateFileRead, invalidateFileReadsOnWrite } from './spans.js'
import {
	type AlertCheckpoint,
	BUDGET_TAG,
	type BudgetConfig,
	type BudgetDiagnosis,
	type CanonicalEvent,
	EARLY_FINISH_MIN_THRESHOLD_MS,
	EARLY_FINISH_RATIO,
	type EnforcementMode,
	type EngineEffect,
	type ErrorProgressState,
	type LiveCardPhase,
	MAX_EFFECT_BASENAME_LENGTH,
	MAX_RECENT_FAILURE_FINGERPRINTS,
	MAX_TOOL_LIFECYCLE_ENTRIES,
	type ParsedBudget,
	type ReduceResult,
	type ToolLifecycleRecord,
	type TurnStateSnapshot,
	createDefaultBudgetConfig,
} from './types.js'

function sanitizeEffectBasename(rawPath: string | null | undefined): string | null {
	if (!rawPath) return null
	const base = pathBasename(rawPath.trim())
	// Strict whitelist for zero free-text leakage in EngineEffect.
	const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '')
	if (!cleaned) return null
	return cleaned.length <= MAX_EFFECT_BASENAME_LENGTH
		? cleaned
		: cleaned.slice(0, MAX_EFFECT_BASENAME_LENGTH)
}

function sanitizeEffectToolName(rawToolName: string): string {
	const cleaned = rawToolName.trim().replace(/[^A-Za-z0-9._:-]/g, '')
	return (cleaned || 'tool').slice(0, 64)
}

function resolveEnforcementMode(budget: ParsedBudget, config: BudgetConfig): EnforcementMode {
	if (config.disabledSource !== null) return 'disabled'
	if (config.profile === 'observe') return 'warn-only'
	if (config.profile === 'strict-if-explicit') {
		return budget.hasExplicitBudget ? 'enforce' : 'warn-only'
	}
	return 'enforce'
}

export function isCircuitBroken(state: Pick<TurnStateSnapshot, 'timeLocked' | 'readonlyLock'>): boolean {
	return state.timeLocked || state.readonlyLock !== null
}

/**
 * Computes the single authoritative diagnosis across rejection messages,
 * live status cards, turn end summaries/notices, JSONL ledger, and Show Status.
 */
export function getEffectiveDiagnosis(
	snapshot: Pick<TurnStateSnapshot, 'timeLocked' | 'timeDiagnosis' | 'readonlyLock' | 'diagnosis'>,
): BudgetDiagnosis | null {
	if (snapshot.timeLocked || snapshot.timeDiagnosis !== null) {
		return snapshot.timeDiagnosis ?? snapshot.diagnosis
	}
	return snapshot.readonlyLock?.diagnosis ?? snapshot.diagnosis
}

export function isEarlyFinishWarning(params: {
	status: 'done' | 'error' | 'cancelled'
	minMs: number | null
	actualMs: number
}): boolean {
	if (params.status !== 'done') return false
	if (params.minMs === null || params.minMs < EARLY_FINISH_MIN_THRESHOLD_MS) return false
	return params.actualMs < params.minMs * EARLY_FINISH_RATIO
}

export function isReadonlySpinTrend(params: {
	writeCalls: number
	readonlyStreak: number
	sameFileRedundantMax: number
	maxReadonly: number
	maxSameFileReads: number
	readOnlyTask?: boolean
}): boolean {
	if (params.writeCalls > 0) return false
	const ratio = params.readOnlyTask ? 0.75 : 0.5
	const readonlyThreshold = Math.min(
		params.maxReadonly,
		Math.max(3, Math.floor(params.maxReadonly * ratio)),
	)
	const sameFileThreshold = Math.min(
		params.maxSameFileReads,
		Math.max(3, Math.floor(params.maxSameFileReads * ratio)),
	)
	return (
		params.readonlyStreak >= readonlyThreshold ||
		params.sameFileRedundantMax >= sameFileThreshold
	)
}

export interface DiagnosisInput {
	trigger: 'max_time' | 'readonly_limit' | 'same_file_limit'
	actualMs: number
	budget: Pick<ParsedBudget, 'maxReadonly' | 'maxSameFileReads'>
	toolCalls: number
	writeCalls: number
	readonlyCalls: number
	readonlyStreak: number
	readonlyStreakMax: number
	sameFileRedundantMax: number
	errors: ErrorProgressState
	heavyCommandCount: number
	heavyCommandMs: number
}

function hasRepeatedToolErrors(errors: ErrorProgressState): boolean {
	const sigCounts = Object.values(errors.signaturesSinceLastWrite)
	const maxSigSinceWrite = sigCounts.length > 0 ? Math.max(...sigCounts) : 0
	const hasKnownSignature = sigCounts.length > 0 || errors.recentFailureFingerprints.length > 0

	if (!hasKnownSignature) {
		return false
	}

	// 1. Same failure fingerprint repeated >= 2 times without code edits.
	if (maxSigSinceWrite >= 2) {
		return true
	}

	// 2. >= 3 build/test failures since last write (with at least one known signature).
	if (errors.errorsSinceLastWrite >= 3 && sigCounts.length > 0) {
		return true
	}

	// 3. Sliding window of last 6 cross-write failures contains any fingerprint >= 3 times (catches A/B/A/B oscillation).
	const windowCounts = new Map<string, number>()
	for (const fp of errors.recentFailureFingerprints) {
		const next = (windowCounts.get(fp) ?? 0) + 1
		if (next >= 3) return true
		windowCounts.set(fp, next)
	}

	return false
}

export function diagnoseBudgetIssue(input: DiagnosisInput): BudgetDiagnosis {
	if (input.trigger === 'same_file_limit') {
		return 'repeated_file_reads'
	}
	if (input.trigger === 'readonly_limit') {
		return 'readonly_loop'
	}

	// Triggered by max time budget exceeded: determine primary root cause deterministically.
	if (input.sameFileRedundantMax >= Math.max(4, input.budget.maxSameFileReads)) {
		return 'repeated_file_reads'
	}
	if (hasRepeatedToolErrors(input.errors)) {
		return 'repeated_tool_errors'
	}
	const readonlyThreshold = Math.max(5, Math.ceil(input.budget.maxReadonly * 0.5))
	if (
		input.writeCalls === 0 &&
		(input.readonlyStreak >= readonlyThreshold ||
			input.readonlyStreakMax >= readonlyThreshold ||
			(input.readonlyCalls >= 6 && input.readonlyCalls >= Math.ceil(input.toolCalls * 0.7)))
	) {
		return 'readonly_loop'
	}
	const heavyAbsoluteFloorMs = 1_000
	const heavyDurationThresholdMs = 30_000
	const heavyDurationShareRatio = 0.3
	if (
		input.heavyCommandCount > 0 &&
		input.heavyCommandMs >= heavyAbsoluteFloorMs &&
		(input.heavyCommandMs >= heavyDurationThresholdMs ||
			(input.actualMs > 0 && input.heavyCommandMs >= input.actualMs * heavyDurationShareRatio))
	) {
		return 'heavy_build_or_test'
	}
	return 'over_budget'
}

export function computeLivePhase(state: TurnStateSnapshot, nowMs?: number): LiveCardPhase {
	if (state.timeLocked || state.triggeredCheckpoints.includes('max_exceeded')) {
		return 'over_budget'
	}
	if (state.readonlyLock !== null) {
		return 'circuit_break'
	}
	if (state.endStatus !== null) {
		if (state.earlyFinishWarning) return 'early_finish'
		if (state.endStatus === 'error') return 'error'
		if (state.endStatus === 'cancelled') return 'cancelled'
		const elapsedMs = Math.max(0, (state.endedAtMs ?? nowMs ?? state.lastEventAtMs) - state.startedAtMs)
		if (
			state.diagnosis === 'over_budget' ||
			(state.budget.maxMs !== null && state.budget.maxMs > 0 && elapsedMs >= state.budget.maxMs)
		) {
			return 'over_budget'
		}
		return 'done'
	}
	if (
		((state.minWarningState === 'pending' || state.minWarningState === 'delivered') ||
			(state.unbudgetedWarningState === 'pending' ||
				state.unbudgetedWarningState === 'delivered')) &&
		state.writeCalls === 0
	) {
		return 'spin_warning'
	}
	return 'running'
}

function buildStatusChangedEffect(
	state: TurnStateSnapshot,
	nowMs: number,
	urgent: boolean,
): Extract<EngineEffect, { type: 'status.changed' }> {
	const phase = computeLivePhase(state, nowMs)
	const effectiveEnd = state.endedAtMs ?? nowMs
	const elapsedMs = Math.max(0, effectiveEnd - state.startedAtMs)
	const statusDiagnosis = getEffectiveDiagnosis(state)
	const effectiveReadonlyStreak =
		phase === 'circuit_break' && state.readonlyLock
			? Math.max(state.readonlyStreak, state.readonlyLock.triggeredAtStreak)
			: state.readonlyStreak
	const effectiveSameFile =
		phase === 'circuit_break' && state.readonlyLock
			? Math.max(state.sameFileRedundantMax, state.readonlyLock.triggeredAtSameFileCount)
			: state.sameFileRedundantMax

	return {
		type: 'status.changed',
		urgent,
		phase,
		elapsedMs,
		minMs: state.budget.minMs,
		maxMs: state.budget.maxMs,
		readonlyStreak: effectiveReadonlyStreak,
		maxReadonly: state.budget.maxReadonly,
		sameFileRedundantMax: effectiveSameFile,
		maxSameFileReads: state.budget.maxSameFileReads,
		diagnosis: statusDiagnosis,
		enforcementMode: state.enforcementMode,
		disabledSource: state.disabledSource,
	}
}

function buildParentAlertEffect(
	state: TurnStateSnapshot,
	checkpoint: AlertCheckpoint,
	elapsedMs: number,
): Extract<EngineEffect, { type: 'parent.alert' }> {
	const alertDiagnosis =
		checkpoint === 'max_exceeded' ? (state.timeDiagnosis ?? state.diagnosis) : state.diagnosis
	return {
		type: 'parent.alert',
		checkpoint,
		parentRef: state.parentRef,
		elapsedMs,
		minMs: state.budget.minMs,
		maxMs: state.budget.maxMs,
		diagnosis: alertDiagnosis,
		toolCalls: state.toolCalls,
		writeCalls: state.writeCalls,
		readonlyStreakMax: state.readonlyStreakMax,
		sameFileRedundantMax: state.sameFileRedundantMax,
		buildTestFailures: state.errors.buildTestFailures,
	}
}

function computeEffectiveHeavyMs(state: TurnStateSnapshot, nowMs: number): number {
	let total = state.heavyCommandMs
	for (const rec of Object.values(state.toolLifecycle)) {
		if (rec.isHeavy && rec.beforeSeen && !rec.afterSeen && rec.startedAtMs !== undefined) {
			total += Math.max(0, nowMs - rec.startedAtMs)
		}
	}
	return total
}

function cloneSnapshot(state: TurnStateSnapshot): TurnStateSnapshot {
	const fileReads: TurnStateSnapshot['fileReads'] = {}
	for (const [k, v] of Object.entries(state.fileReads)) {
		fileReads[k] = {
			...v,
			coveredSpans: v.coveredSpans.map(([s, e]): [number, number] => [s, e]),
		}
	}
	const toolLifecycle: TurnStateSnapshot['toolLifecycle'] = {}
	for (const [k, v] of Object.entries(state.toolLifecycle)) {
		toolLifecycle[k] = { ...v }
	}
	return {
		...state,
		budget: { ...state.budget },
		fileReads,
		errors: {
			...state.errors,
			signaturesSinceLastWrite: { ...state.errors.signaturesSinceLastWrite },
			recentFailureFingerprints: [...state.errors.recentFailureFingerprints],
		},
		toolLifecycle,
		minSnapshot: state.minSnapshot ? { ...state.minSnapshot } : null,
		readonlyLock: state.readonlyLock ? { ...state.readonlyLock } : null,
		triggeredCheckpoints: [...state.triggeredCheckpoints],
		sentAlerts: [...state.sentAlerts],
	}
}

function setLifecycleBounded(
	lifecycle: Record<string, ToolLifecycleRecord>,
	toolUseId: string,
	record: ToolLifecycleRecord,
): void {
	if (toolUseId in lifecycle) {
		lifecycle[toolUseId] = record
		return
	}
	const keys = Object.keys(lifecycle)
	while (keys.length >= MAX_TOOL_LIFECYCLE_ENTRIES) {
		const oldest = keys.shift()
		if (oldest !== undefined) {
			delete lifecycle[oldest]
		}
	}
	lifecycle[toolUseId] = record
}

function createInitialSnapshot(params: {
	harness: TurnStateSnapshot['harness']
	sessionId: string
	agentId: string
	turnId: string
	nowMs: number
	prompt: string
	model: string | null
	reasoningEffort: string | null
	parentRef: string | null
	config: BudgetConfig
}): TurnStateSnapshot {
	const budget = parseTaskBudgetPrompt(params.prompt, params.config)
	const enforcementMode = resolveEnforcementMode(budget, params.config)
	return {
		schemaVersion: 1,
		harness: params.harness,
		sessionId: params.sessionId,
		agentId: params.agentId,
		turnId: params.turnId,
		rev: 1,
		activeTurn: true,
		startedAtMs: params.nowMs,
		lastEventAtMs: params.nowMs,
		endedAtMs: null,
		endStatus: null,

		budget,
		enforcementMode,
		disabledSource: params.config.disabledSource,
		model: budget.model ?? params.model ?? null,
		reasoningEffort: budget.effort ?? params.reasoningEffort ?? null,
		parentRef: params.parentRef ?? null,

		toolCalls: 0,
		writeCalls: 0,
		readonlyCalls: 0,
		readonlyStreak: 0,
		readonlyStreakMax: 0,
		fileReads: {},
		sameFileRedundantMax: 0,
		lastRepeatedFileBasename: null,

		errors: {
			buildTestFailures: 0,
			errorsSinceLastWrite: 0,
			signaturesSinceLastWrite: {},
			recentFailureFingerprints: [],
			sawSignatureShiftAfterWrite: false,
			lastFailureFingerprint: null,
		},
		heavyCommandCount: 0,
		heavyCommandMs: 0,

		toolLifecycle: {},
		droppedStaleEvents: 0,
		droppedLockTimeouts: 0,

		minSnapshot: null,
		minWarningState: 'none',
		unbudgetedWarningState: 'none',
		timeLocked: false,
		timeDiagnosis: null,
		readonlyLock: null,
		readonlyBreakCount: 0,
		readonlyRecoveryCount: 0,
		wrapupChecksUsedAfterBreak: 0,
		diagnosis: null,
		earlyFinishWarning: false,

		triggeredCheckpoints: [],
		sentAlerts: [],
	}
}

function applyMinCheckpointIfDue(
	state: TurnStateSnapshot,
	nowMs: number,
	effects: EngineEffect[],
): void {
	if (state.enforcementMode === 'disabled') return
	if (!state.activeTurn || state.minSnapshot !== null) return
	if (state.budget.minMs === null || state.budget.minMs <= 0) return

	const elapsedMs = Math.max(0, nowMs - state.startedAtMs)
	if (elapsedMs < state.budget.minMs) return

	const spinTrend = isReadonlySpinTrend({
		writeCalls: state.writeCalls,
		readonlyStreak: state.readonlyStreak,
		sameFileRedundantMax: state.sameFileRedundantMax,
		maxReadonly: state.budget.maxReadonly,
		maxSameFileReads: state.budget.maxSameFileReads,
		readOnlyTask: state.budget.readOnlyTask,
	})
	state.minSnapshot = {
		elapsedMs,
		toolCalls: state.toolCalls,
		writeCalls: state.writeCalls,
		readonlyStreak: state.readonlyStreak,
		sameFileRedundantMax: state.sameFileRedundantMax,
		buildTestFailures: state.errors.buildTestFailures,
		readonlySpinTrend: spinTrend,
	}
	if (spinTrend && !isCircuitBroken(state)) {
		state.minWarningState = 'pending'
		effects.push(buildStatusChangedEffect(state, nowMs, true))
	}
}

function applyMaxCheckpointIfDue(
	state: TurnStateSnapshot,
	nowMs: number,
	effects: EngineEffect[],
): void {
	if (state.enforcementMode === 'disabled') return
	if (!state.activeTurn) return
	if (state.budget.maxMs === null || state.budget.maxMs <= 0) return
	if (state.triggeredCheckpoints.includes('max_exceeded')) return

	const elapsedMs = Math.max(0, nowMs - state.startedAtMs)
	if (elapsedMs < state.budget.maxMs) return

	const diagnosis = diagnoseBudgetIssue({
		trigger: 'max_time',
		actualMs: elapsedMs,
		budget: state.budget,
		toolCalls: state.toolCalls,
		writeCalls: state.writeCalls,
		readonlyCalls: state.readonlyCalls,
		readonlyStreak: state.readonlyStreak,
		readonlyStreakMax: state.readonlyStreakMax,
		sameFileRedundantMax: state.sameFileRedundantMax,
		errors: state.errors,
		heavyCommandCount: state.heavyCommandCount,
		heavyCommandMs: computeEffectiveHeavyMs(state, nowMs),
	})

	state.triggeredCheckpoints.push('max_exceeded')
	state.timeDiagnosis = diagnosis
	if (state.diagnosis === null) {
		state.diagnosis = diagnosis
	}
	if (state.enforcementMode === 'enforce') {
		state.timeLocked = true
	}
	effects.push(buildParentAlertEffect(state, 'max_exceeded', elapsedMs))
	effects.push(buildStatusChangedEffect(state, nowMs, true))
}

export function evaluateWallClockCheckpoints(
	prevState: TurnStateSnapshot,
	nowMs: number,
): ReduceResult {
	const state = cloneSnapshot(prevState)
	const effects: EngineEffect[] = []
	const prevMin = state.minSnapshot
	const prevTimeLocked = state.timeLocked
	const prevTriggeredLen = state.triggeredCheckpoints.length

	applyMinCheckpointIfDue(state, nowMs, effects)
	applyMaxCheckpointIfDue(state, nowMs, effects)

	if (
		state.minSnapshot !== prevMin ||
		state.timeLocked !== prevTimeLocked ||
		state.triggeredCheckpoints.length !== prevTriggeredLen
	) {
		state.lastEventAtMs = nowMs
		state.rev += 1
	}

	return { nextState: state, effects }
}

/**
 * Pure deterministic reducer for task-budget state transitions.
 * Produces structured, zero-free-text EngineEffects.
 */
export function reduceEvent(
	prevState: TurnStateSnapshot | null,
	event: CanonicalEvent,
	configInput?: Partial<BudgetConfig>,
): ReduceResult {
	const config = createDefaultBudgetConfig(configInput)

	if (event.type === 'turn.start') {
		const inheritedParent =
			event.parentRef ??
			(prevState?.parentRef && prevState.parentRef !== event.sessionId
				? prevState.parentRef
				: null)
		const state = createInitialSnapshot({
			harness: event.harness,
			sessionId: event.sessionId,
			agentId: event.agentId ?? 'main',
			turnId: event.turnId,
			nowMs: event.nowMs,
			prompt: event.prompt,
			model: event.model ?? prevState?.model ?? null,
			reasoningEffort: event.reasoningEffort ?? prevState?.reasoningEffort ?? null,
			parentRef: inheritedParent,
			config,
		})

		const effects: EngineEffect[] = []
		if (
			state.enforcementMode !== 'disabled' &&
			(state.budget.hasExplicitBudget ||
				hasTimeBudget(state.budget) ||
				Boolean(state.budget.model) ||
				Boolean(state.budget.effort))
		) {
			effects.push(buildStatusChangedEffect(state, event.nowMs, true))
		}
		return { nextState: state, effects }
	}

	// Internal self-calls (e.g., Amp calledByPlugin) never mutate counters or block.
	if (
		(event.type === 'tool.before' || event.type === 'tool.after') &&
		event.tool.isInternalSelfCall
	) {
		const fallback =
			prevState ??
			createInitialSnapshot({
				harness: event.harness,
				sessionId: event.sessionId,
				agentId: event.agentId ?? 'main',
				turnId: event.turnId ?? '1',
				nowMs: event.nowMs,
				prompt: '',
				model: null,
				reasoningEffort: null,
				parentRef: null,
				config,
			})
		return {
			nextState: fallback,
			effects: event.type === 'tool.before' ? [{ type: 'tool.decision', action: 'allow' }] : [],
		}
	}

	const state = prevState
		? cloneSnapshot(prevState)
		: createInitialSnapshot({
				harness: event.harness,
				sessionId: event.sessionId,
				agentId: event.agentId ?? 'main',
				turnId: event.turnId ?? '1',
				nowMs: event.nowMs,
				prompt: '',
				model: null,
				reasoningEffort: null,
				parentRef: null,
				config,
		  })

	// Drop stale events whose turnId does not match the current active turn.
	if (event.turnId && state.turnId && event.turnId !== state.turnId) {
		state.droppedStaleEvents += 1
		state.lastEventAtMs = event.nowMs
		state.rev += 1
		return {
			nextState: state,
			effects: event.type === 'tool.before' ? [{ type: 'tool.decision', action: 'allow' }] : [],
		}
	}

	if (event.type === 'clock.tick') {
		return evaluateWallClockCheckpoints(state, event.nowMs)
	}

	if (event.type === 'metadata.updated') {
		const effects: EngineEffect[] = []
		let changed = false
		if (event.model !== undefined && event.model !== state.model) {
			state.model = event.model
			changed = true
		}
		if (
			event.reasoningEffort !== undefined &&
			event.reasoningEffort !== state.reasoningEffort
		) {
			state.reasoningEffort = event.reasoningEffort
			changed = true
		}
		if (event.parentRef !== undefined && event.parentRef !== state.parentRef) {
			state.parentRef = event.parentRef
			changed = true
		}
		if (changed) {
			state.lastEventAtMs = event.nowMs
			state.rev += 1
			if (state.enforcementMode !== 'disabled') {
				effects.push(buildStatusChangedEffect(state, event.nowMs, true))
			}
		}
		return { nextState: state, effects }
	}

	if (event.type === 'tool.before') {
		const toolUseId = event.tool.toolUseId
		const existingRecord = state.toolLifecycle[toolUseId]

		// Idempotency: duplicate (turnId, toolUseId, 'before') returns prior decision without re-counting.
		if (existingRecord?.beforeSeen) {
			const decisionEffect: EngineEffect =
				existingRecord.decision === 'reject' && existingRecord.rejectEffect
					? existingRecord.rejectEffect
					: { type: 'tool.decision', action: 'allow' }
			return { nextState: state, effects: [decisionEffect] }
		}

		const effects: EngineEffect[] = []
		state.lastEventAtMs = event.nowMs
		state.rev += 1

		const category = classifyCanonicalTool(event.tool)
		const isHeavy =
			category === 'heavy_build_or_test' ||
			Boolean(event.tool.shellCommand && hasHeavyShellCommand(event.tool.shellCommand))

		if (state.enforcementMode === 'disabled') {
			setLifecycleBounded(state.toolLifecycle, toolUseId, {
				beforeSeen: true,
				afterSeen: existingRecord?.afterSeen ?? false,
				category,
				isHeavy,
				startedAtMs: event.nowMs,
				decision: 'allow',
			})
			effects.push({ type: 'tool.decision', action: 'allow' })
			return { nextState: state, effects }
		}

		// Evaluate wall-clock checkpoints on tool boundary as fallback when timers did not fire.
		applyMinCheckpointIfDue(state, event.nowMs, effects)
		applyMaxCheckpointIfDue(state, event.nowMs, effects)

		const elapsedMs = Math.max(0, event.nowMs - state.startedAtMs)
		const safeToolName = sanitizeEffectToolName(event.tool.rawToolName)

		if (category === 'write' || category === 'reporting') {
			state.toolCalls += 1
			let liftedReadonlyLock = false
			if (category === 'write') {
				state.writeCalls += 1
				state.readonlyStreak = 0
				state.unbudgetedWarningState = 'none'

				// Reset per-write error counters while preserving cross-write sliding window for A/B oscillation.
				state.errors.errorsSinceLastWrite = 0
				state.errors.signaturesSinceLastWrite = {}
				state.errors.sawSignatureShiftAfterWrite = false

				const normalizedModifiedPaths = (event.tool.modifiedFilePaths ?? [])
					.map((p) => normalizeFilePath(p))
					.filter((p) => p.length > 0)
				const modifiesUnknown =
					event.tool.modifiesUnknownFiles ?? normalizedModifiedPaths.length === 0
				state.fileReads = invalidateFileReadsOnWrite(
					state.fileReads,
					normalizedModifiedPaths,
					modifiesUnknown,
				)

				if (state.readonlyLock !== null && !state.readonlyLock.permanent) {
					state.readonlyLock = null
					state.readonlyRecoveryCount += 1
					liftedReadonlyLock = true
					if (!state.timeLocked) {
						state.wrapupChecksUsedAfterBreak = 0
					}
				}
				if (isHeavy) {
					state.heavyCommandCount += 1
				}
			}

			setLifecycleBounded(state.toolLifecycle, toolUseId, {
				beforeSeen: true,
				afterSeen: existingRecord?.afterSeen ?? false,
				category,
				isHeavy,
				startedAtMs: event.nowMs,
				decision: 'allow',
			})
			effects.push({ type: 'tool.decision', action: 'allow' })
			effects.push(buildStatusChangedEffect(state, event.nowMs, liftedReadonlyLock))
			return { nextState: state, effects }
		}

		if (category === 'heavy_build_or_test') {
			state.toolCalls += 1
			state.heavyCommandCount += 1
			setLifecycleBounded(state.toolLifecycle, toolUseId, {
				beforeSeen: true,
				afterSeen: existingRecord?.afterSeen ?? false,
				category,
				isHeavy: true,
				startedAtMs: event.nowMs,
				decision: 'allow',
			})
			effects.push({ type: 'tool.decision', action: 'allow' })
			effects.push(buildStatusChangedEffect(state, event.nowMs, false))
			return { nextState: state, effects }
		}

		if (category === 'readonly') {
			// If already circuit-broken in enforce mode, allow limited lightweight git wrap-up checks, otherwise reject.
			if (state.enforcementMode === 'enforce' && isCircuitBroken(state)) {
				if (
					event.tool.shellCommand &&
					isWrapupInspectionCommand(event.tool.shellCommand) &&
					state.wrapupChecksUsedAfterBreak < config.maxWrapupChecksAfterBreak
				) {
					state.wrapupChecksUsedAfterBreak += 1
					state.toolCalls += 1
					state.readonlyCalls += 1
					setLifecycleBounded(state.toolLifecycle, toolUseId, {
						beforeSeen: true,
						afterSeen: existingRecord?.afterSeen ?? false,
						category,
						startedAtMs: event.nowMs,
						decision: 'allow',
					})
					effects.push({ type: 'tool.decision', action: 'allow' })
					effects.push(buildStatusChangedEffect(state, event.nowMs, false))
					return { nextState: state, effects }
				}

				const rejectEffect: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }> =
					state.timeLocked
						? {
								type: 'tool.decision',
								action: 'reject',
								lockKind: 'max_time',
								diagnosis: getEffectiveDiagnosis(state) ?? 'over_budget',
								toolName: safeToolName,
								elapsedMs,
								maxMs: state.budget.maxMs,
								readonlyStreak: state.readonlyStreak,
								readonlyStreakMax: state.readonlyStreakMax,
								maxReadonly: state.budget.maxReadonly,
								sameFileRedundantMax: state.sameFileRedundantMax,
								maxSameFileReads: state.budget.maxSameFileReads,
								fileBasename: state.lastRepeatedFileBasename,
								readOnlyTask: Boolean(state.budget.readOnlyTask),
								permanent: true,
						  }
						: {
								type: 'tool.decision',
								action: 'reject',
								lockKind: state.readonlyLock!.reason,
								diagnosis: getEffectiveDiagnosis(state) ?? state.readonlyLock!.diagnosis,
								toolName: safeToolName,
								elapsedMs,
								maxMs: state.budget.maxMs,
								readonlyStreak: Math.max(
									state.readonlyStreak,
									state.readonlyLock!.triggeredAtStreak,
								),
								readonlyStreakMax: state.readonlyStreakMax,
								maxReadonly: state.budget.maxReadonly,
								sameFileRedundantMax: Math.max(
									state.sameFileRedundantMax,
									state.readonlyLock!.triggeredAtSameFileCount,
								),
								maxSameFileReads: state.budget.maxSameFileReads,
								fileBasename:
									state.readonlyLock!.triggeredFileBasename ??
									state.lastRepeatedFileBasename,
								readOnlyTask: Boolean(state.budget.readOnlyTask),
								permanent: state.readonlyLock!.permanent,
						  }

				setLifecycleBounded(state.toolLifecycle, toolUseId, {
					beforeSeen: true,
					afterSeen: existingRecord?.afterSeen ?? false,
					category,
					startedAtMs: event.nowMs,
					decision: 'reject',
					rejectEffect,
				})
				effects.push(rejectEffect)
				// Already broken: emit non-urgent status update so repeated rejections stay throttled.
				effects.push(buildStatusChangedEffect(state, event.nowMs, false))
				return { nextState: state, effects }
			}

			const nextReadonlyStreak = state.readonlyStreak + 1
			const readTarget = event.tool.readTarget ?? null
			const readPathKey = readTarget ? normalizeFilePath(readTarget.filePath) : null
			const readEval =
				readTarget && readPathKey
					? evaluateFileRead(
							state.fileReads[readPathKey],
							readTarget,
							state.budget.maxSameFileReads,
							config,
					  )
					: null

			const exceedsSameFile = Boolean(readEval?.exceedsAnyLimit)
			const exceedsReadonly = nextReadonlyStreak > state.budget.maxReadonly

			if (readPathKey && readEval) {
				state.fileReads[readPathKey] = readEval.nextTracker
				const metric = exceedsSameFile ? readEval.effectiveCount : readEval.nextTracker.redundantReads
				if (metric > state.sameFileRedundantMax) {
					state.sameFileRedundantMax = metric
					state.lastRepeatedFileBasename = sanitizeEffectBasename(readPathKey)
				}
			}

			if (exceedsSameFile || exceedsReadonly) {
				state.readonlyStreak = nextReadonlyStreak
				if (nextReadonlyStreak > state.readonlyStreakMax) {
					state.readonlyStreakMax = nextReadonlyStreak
				}

				const reason = exceedsSameFile ? 'same_file_limit' : 'readonly_limit'
				const lockDiagnosis = exceedsSameFile ? 'repeated_file_reads' : 'readonly_loop'
				const triggeredBasename = sanitizeEffectBasename(readPathKey) ?? state.lastRepeatedFileBasename
				const triggeredSameFileCount = readEval?.effectiveCount ?? state.sameFileRedundantMax

				if (state.enforcementMode === 'warn-only') {
					const prevPhase = computeLivePhase(state, event.nowMs)
					// Warn-only mode: count tool call, allow execution, queue reminder for tool.after, emit status update.
					state.toolCalls += 1
					state.readonlyCalls += 1
					if (state.diagnosis === null) {
						state.diagnosis = lockDiagnosis
					}
					if (state.unbudgetedWarningState === 'none') {
						state.unbudgetedWarningState = 'pending'
					}
					const enteredNewPhase = computeLivePhase(state, event.nowMs) !== prevPhase
					setLifecycleBounded(state.toolLifecycle, toolUseId, {
						beforeSeen: true,
						afterSeen: existingRecord?.afterSeen ?? false,
						category,
						startedAtMs: event.nowMs,
						decision: 'allow',
					})
					effects.push({ type: 'tool.decision', action: 'allow' })
					effects.push(buildStatusChangedEffect(state, event.nowMs, enteredNewPhase))
					return { nextState: state, effects }
				}

				// Enforce mode: trip readonlyLock circuit breaker.
				const permanent = state.readonlyRecoveryCount >= config.maxReadonlyRecoveries
				state.readonlyBreakCount += 1
				state.readonlyLock = {
					reason,
					diagnosis: lockDiagnosis,
					triggeredAtStreak: nextReadonlyStreak,
					triggeredAtSameFileCount: triggeredSameFileCount,
					triggeredFileBasename: triggeredBasename,
					permanent,
				}
				if (state.diagnosis === null) {
					state.diagnosis = lockDiagnosis
				}
				if (!state.triggeredCheckpoints.includes('circuit_break')) {
					state.triggeredCheckpoints.push('circuit_break')
					effects.push(buildParentAlertEffect(state, 'circuit_break', elapsedMs))
				}

				const rejectEffect: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }> = {
					type: 'tool.decision',
					action: 'reject',
					lockKind: reason,
					diagnosis: getEffectiveDiagnosis(state) ?? lockDiagnosis,
					toolName: safeToolName,
					elapsedMs,
					maxMs: state.budget.maxMs,
					readonlyStreak: nextReadonlyStreak,
					readonlyStreakMax: state.readonlyStreakMax,
					maxReadonly: state.budget.maxReadonly,
					sameFileRedundantMax: Math.max(state.sameFileRedundantMax, triggeredSameFileCount),
					maxSameFileReads: state.budget.maxSameFileReads,
					fileBasename: triggeredBasename,
					readOnlyTask: Boolean(state.budget.readOnlyTask),
					permanent,
				}

				setLifecycleBounded(state.toolLifecycle, toolUseId, {
					beforeSeen: true,
					afterSeen: existingRecord?.afterSeen ?? false,
					category,
					startedAtMs: event.nowMs,
					decision: 'reject',
					rejectEffect,
				})
				effects.push(rejectEffect)
				effects.push(buildStatusChangedEffect(state, event.nowMs, true))
				return { nextState: state, effects }
			}

			// Allowed read-only call: commit counters.
			state.toolCalls += 1
			state.readonlyCalls += 1
			state.readonlyStreak = nextReadonlyStreak
			if (nextReadonlyStreak > state.readonlyStreakMax) {
				state.readonlyStreakMax = nextReadonlyStreak
			}
			setLifecycleBounded(state.toolLifecycle, toolUseId, {
				beforeSeen: true,
				afterSeen: existingRecord?.afterSeen ?? false,
				category,
				startedAtMs: event.nowMs,
				decision: 'allow',
			})
			effects.push({ type: 'tool.decision', action: 'allow' })
			effects.push(buildStatusChangedEffect(state, event.nowMs, false))
			return { nextState: state, effects }
		}

		// Other tools (misc commands, MCP tools, etc.)
		state.toolCalls += 1
		setLifecycleBounded(state.toolLifecycle, toolUseId, {
			beforeSeen: true,
			afterSeen: existingRecord?.afterSeen ?? false,
			category,
			startedAtMs: event.nowMs,
			decision: 'allow',
		})
		effects.push({ type: 'tool.decision', action: 'allow' })
		effects.push(buildStatusChangedEffect(state, event.nowMs, false))
		return { nextState: state, effects }
	}

	if (event.type === 'tool.after') {
		const toolUseId = event.tool.toolUseId
		const existingRecord = state.toolLifecycle[toolUseId]

		// Idempotency: duplicate (turnId, toolUseId, 'after') is a no-op.
		if (existingRecord?.afterSeen) {
			return { nextState: state, effects: [] }
		}

		const effects: EngineEffect[] = []
		state.lastEventAtMs = event.nowMs
		state.rev += 1

		const category = existingRecord?.category ?? classifyCanonicalTool(event.tool)
		const isHeavy =
			existingRecord?.isHeavy ??
			(category === 'heavy_build_or_test' ||
				Boolean(event.tool.shellCommand && hasHeavyShellCommand(event.tool.shellCommand)))

		// Handle out-of-order after-before safely without negative durations.
		const computedDurationMs =
			event.durationMs !== undefined && event.durationMs !== null
				? Math.max(0, Math.round(event.durationMs))
				: existingRecord?.startedAtMs !== undefined
					? Math.max(0, event.nowMs - existingRecord.startedAtMs)
					: 0

		setLifecycleBounded(state.toolLifecycle, toolUseId, {
			beforeSeen: existingRecord?.beforeSeen ?? false,
			afterSeen: true,
			category,
			isHeavy,
			startedAtMs: existingRecord?.startedAtMs,
			decision: existingRecord?.decision,
			rejectEffect: existingRecord?.rejectEffect,
		})

		if (state.enforcementMode === 'disabled') {
			return { nextState: state, effects }
		}

		if (isHeavy) {
			state.heavyCommandMs += computedDurationMs

			// Progress-aware error tracking applies ONLY to build/test/lint/typecheck commands.
			const combinedText = `${event.errorText ?? ''}\n${event.outputText ?? ''}`
			const isOwnRejection = combinedText.includes(BUDGET_TAG)
			const isFailed =
				!isOwnRejection &&
				event.status !== 'cancelled' &&
				(event.status === 'error' ||
					(event.exitCode !== undefined && event.exitCode !== null && event.exitCode !== 0))

			if (isFailed) {
				state.errors.buildTestFailures += 1
				state.errors.errorsSinceLastWrite += 1
				const fp = extractBuildTestErrorFingerprint({
					toolName: event.tool.rawToolName,
					status: event.status,
					exitCode: event.exitCode,
					errorText: event.errorText,
					outputText: event.outputText,
				})
				if (fp) {
					if (state.errors.lastFailureFingerprint && state.errors.lastFailureFingerprint !== fp) {
						state.errors.sawSignatureShiftAfterWrite = true
					}
					state.errors.lastFailureFingerprint = fp
					state.errors.signaturesSinceLastWrite[fp] =
						(state.errors.signaturesSinceLastWrite[fp] ?? 0) + 1
					state.errors.recentFailureFingerprints.push(fp)
					while (state.errors.recentFailureFingerprints.length > MAX_RECENT_FAILURE_FINGERPRINTS) {
						state.errors.recentFailureFingerprints.shift()
					}
				}
			}
		}

		// Deliver deferred min-checkpoint or warn-only readonly spin reminder on next completed read-only tool result.
		if (
			state.minWarningState === 'pending' &&
			!isCircuitBroken(state) &&
			category === 'readonly' &&
			event.status === 'done'
		) {
			state.minWarningState = 'delivered'
			effects.push({
				type: 'reminder.inject',
				kind: 'min_spin_warning',
				elapsedMs: Math.max(0, event.nowMs - state.startedAtMs),
				minMs: state.budget.minMs,
				toolCalls: state.toolCalls,
				writeCalls: state.writeCalls,
				readonlyStreak: state.readonlyStreak,
				sameFileRedundantMax: state.sameFileRedundantMax,
				buildTestFailures: state.errors.buildTestFailures,
			})
		} else if (
			state.unbudgetedWarningState === 'pending' &&
			category === 'readonly' &&
			event.status === 'done'
		) {
			state.unbudgetedWarningState = 'delivered'
			effects.push({
				type: 'reminder.inject',
				kind: 'unbudgeted_readonly_warning',
				elapsedMs: Math.max(0, event.nowMs - state.startedAtMs),
				minMs: state.budget.minMs,
				toolCalls: state.toolCalls,
				writeCalls: state.writeCalls,
				readonlyStreak: state.readonlyStreak,
				sameFileRedundantMax: state.sameFileRedundantMax,
				buildTestFailures: state.errors.buildTestFailures,
			})
		}

		effects.push(buildStatusChangedEffect(state, event.nowMs, false))
		return { nextState: state, effects }
	}

	if (event.type === 'turn.end') {
		const effects: EngineEffect[] = []
		state.activeTurn = false
		state.endedAtMs = event.nowMs
		state.lastEventAtMs = event.nowMs
		state.endStatus = event.status
		state.rev += 1

		// Close any in-flight heavy timings.
		for (const rec of Object.values(state.toolLifecycle)) {
			if (rec.isHeavy && rec.beforeSeen && !rec.afterSeen && rec.startedAtMs !== undefined) {
				state.heavyCommandMs += Math.max(0, event.nowMs - rec.startedAtMs)
				rec.afterSeen = true
			}
		}

		const actualMs = Math.max(0, event.nowMs - state.startedAtMs)

		if (state.enforcementMode === 'disabled') {
			effects.push({
				type: 'turn.summary',
				status: event.status,
				actualMs,
				diagnosis: null,
				earlyFinishWarning: false,
				timeLocked: false,
				readonlyBreakCount: 0,
				readonlyRecoveryCount: 0,
				droppedLockTimeouts: state.droppedLockTimeouts,
			})
			return { nextState: state, effects }
		}

		if (
			state.budget.maxMs !== null &&
			state.budget.maxMs > 0 &&
			actualMs >= state.budget.maxMs &&
			state.timeDiagnosis === null
		) {
			state.timeDiagnosis = diagnoseBudgetIssue({
				trigger: 'max_time',
				actualMs,
				budget: state.budget,
				toolCalls: state.toolCalls,
				writeCalls: state.writeCalls,
				readonlyCalls: state.readonlyCalls,
				readonlyStreak: state.readonlyStreak,
				readonlyStreakMax: state.readonlyStreakMax,
				sameFileRedundantMax: state.sameFileRedundantMax,
				errors: state.errors,
				heavyCommandCount: state.heavyCommandCount,
				heavyCommandMs: state.heavyCommandMs,
			})
			if (state.diagnosis === null) {
				state.diagnosis = state.timeDiagnosis
			}
		}

		state.earlyFinishWarning = isEarlyFinishWarning({
			status: event.status,
			minMs: state.budget.minMs,
			actualMs,
		})

		if (state.earlyFinishWarning && !state.triggeredCheckpoints.includes('early_finish')) {
			state.triggeredCheckpoints.push('early_finish')
			effects.push(buildParentAlertEffect(state, 'early_finish', actualMs))
		}

		effects.push(buildStatusChangedEffect(state, event.nowMs, true))
		effects.push({
			type: 'turn.summary',
			status: event.status,
			actualMs,
			diagnosis: getEffectiveDiagnosis(state),
			earlyFinishWarning: state.earlyFinishWarning,
			timeLocked: state.timeLocked,
			readonlyBreakCount: state.readonlyBreakCount,
			readonlyRecoveryCount: state.readonlyRecoveryCount,
			droppedLockTimeouts: state.droppedLockTimeouts,
		})

		return { nextState: state, effects }
	}

	return { nextState: state, effects: [] }
}
