import { describe, expect, test } from 'bun:test'
import {
	evaluateWallClockCheckpoints,
	getEffectiveDiagnosis,
	reduceEvent,
} from '../../src/core/engine'
import { computeOverlapLines, evaluateFileRead, mergeCoveredSpan } from '../../src/core/spans'
import {
	type CanonicalEvent,
	MAX_TOOL_LIFECYCLE_ENTRIES,
	type TurnStateSnapshot,
	createDefaultBudgetConfig,
} from '../../src/core/types'

function startTurn(
	prompt: string,
	configOverrides: Parameters<typeof createDefaultBudgetConfig>[0] = {},
	nowMs = 1_000,
	turnId = 'turn-1',
): { state: TurnStateSnapshot; config: ReturnType<typeof createDefaultBudgetConfig> } {
	const config = createDefaultBudgetConfig(configOverrides)
	const { nextState } = reduceEvent(
		null,
		{
			type: 'turn.start',
			nowMs,
			harness: 'amp',
			sessionId: 'sess-1',
			turnId,
			prompt,
		},
		config,
	)
	return { state: nextState, config }
}

describe('Interval-aware coveredSpans & writeEpoch invalidation', () => {
	const cfg = createDefaultBudgetConfig()

	test('enforces exact 49% vs 50% overlap ratio and minEffectiveNewLines boundaries', () => {
		// Base read [1, 100]
		const r1 = evaluateFileRead(
			undefined,
			{ filePath: 'src/big.ts', range: { start: 1, end: 100 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(r1.isRedundant).toBe(false)
		expect(r1.nextTracker.coveredSpans).toEqual([[1, 100]])

		// [52, 151]: reqLen=100, overlap=[52..100]=49 lines (49% < 50%), newLines=51 >= 10 -> NOT redundant
		const r49 = evaluateFileRead(
			r1.nextTracker,
			{ filePath: 'src/big.ts', range: { start: 52, end: 151 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(r49.isRedundant).toBe(false)
		expect(r49.nextTracker.redundantReads).toBe(0)
		expect(r49.nextTracker.coveredSpans).toEqual([[1, 151]])

		// [102, 201]: reqLen=100, overlap=[102..151]=50 lines (50% >= 50%) -> REDUNDANT
		const r50 = evaluateFileRead(
			r49.nextTracker,
			{ filePath: 'src/big.ts', range: { start: 102, end: 201 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(r50.isRedundant).toBe(true)
		expect(r50.nextTracker.redundantReads).toBe(1)

		// [146, 159]: reqLen=14, overlap=[146..151]=6 lines (42.8% < 50%), newLines=8 < minEffectiveNewLines(10) -> REDUNDANT
		const rLowNew = evaluateFileRead(
			r50.nextTracker,
			{ filePath: 'src/big.ts', range: { start: 146, end: 159 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(rLowNew.isRedundant).toBe(true)
		expect(rLowNew.nextTracker.redundantReads).toBe(2)

		// Disjoint small read [200, 205]: overlap=0 -> NOT redundant even though length < 10
		const rDisjoint = evaluateFileRead(
			rLowNew.nextTracker,
			{ filePath: 'src/big.ts', range: { start: 200, end: 205 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(rDisjoint.isRedundant).toBe(false)
		expect(rDisjoint.nextTracker.redundantReads).toBe(2)
	})

	test('handles open-ended reads, anti-micro-pagination 2.5x cap, and separate opaqueReads 1.5x cap', () => {
		// Open-ended read [50, null] followed by overlapping [60, 120]
		const open1 = evaluateFileRead(
			undefined,
			{ filePath: 'src/open.ts', range: { start: 50, end: null }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(open1.isRedundant).toBe(false)
		expect(open1.nextTracker.openEndedFrom).toBe(50)

		const afterOpen = evaluateFileRead(
			open1.nextTracker,
			{ filePath: 'src/open.ts', range: { start: 60, end: 120 }, confidence: 'structured' },
			6,
			cfg,
		)
		expect(afterOpen.isRedundant).toBe(true)
		expect(afterOpen.nextTracker.redundantReads).toBe(1)

		// 2.5x cap on micro-paginated disjoint reads: maxSameFileReads=4 -> cap=Math.ceil(4*2.5)=10
		let tracker = undefined
		for (let i = 0; i < 10; i++) {
			const res = evaluateFileRead(
				tracker,
				{
					filePath: 'src/paged.ts',
					range: { start: i * 20 + 1, end: i * 20 + 15 },
					confidence: 'structured',
				},
				4,
				cfg,
			)
			expect(res.exceedsAnyLimit).toBe(false)
			tracker = res.nextTracker
		}
		// 11th structured read exceeds 2.5x cap (10)
		const eleventh = evaluateFileRead(
			tracker,
			{ filePath: 'src/paged.ts', range: { start: 500, end: 520 }, confidence: 'structured' },
			4,
			cfg,
		)
		expect(eleventh.exceedsStructuredTotalLimit).toBe(true)
		expect(eleventh.exceedsAnyLimit).toBe(true)

		// Opaque single-target shell reads: maxSameFileReads=4 -> cap=Math.ceil(4*1.5)=6
		let opaqueTracker = undefined
		for (let i = 0; i < 6; i++) {
			const res = evaluateFileRead(
				opaqueTracker,
				{ filePath: 'src/shell.ts', range: null, confidence: 'opaque' },
				4,
				cfg,
			)
			expect(res.exceedsOpaqueLimit).toBe(false)
			opaqueTracker = res.nextTracker
		}
		const seventhOpaque = evaluateFileRead(
			opaqueTracker,
			{ filePath: 'src/shell.ts', range: null, confidence: 'opaque' },
			4,
			cfg,
		)
		expect(seventhOpaque.exceedsOpaqueLimit).toBe(true)
		expect(seventhOpaque.exceedsAnyLimit).toBe(true)
		expect(seventhOpaque.effectiveCount).toBe(7)
	})

	test('caps coveredSpans at 64 without fabricating gaps across unread lines', () => {
		let spans: Array<[number, number]> = []
		for (let i = 0; i < 80; i++) {
			spans = mergeCoveredSpan(spans, [i * 100 + 1, i * 100 + 10])
		}
		expect(spans.length).toBe(64)
		// Gap lines between spans must never be falsely marked covered.
		expect(computeOverlapLines([50, 80], spans)).toBe(0)
	})

	test('per-file write invalidates only the edited file writeEpoch while keeping other files covered', () => {
		let { state, config } = startTurn('[budget: max_same_file_reads=2]', { profile: 'strict' })

		// Read A twice (whole file -> 1st base, 2nd redundant=1) and B twice (redundant=1)
		for (const [id, file] of [
			['t1', 'src/a.ts'],
			['t2', 'src/a.ts'],
			['t3', 'src/b.ts'],
			['t4', 'src/b.ts'],
		] as const) {
			state = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 2_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: {
						toolUseId: id,
						rawToolName: 'read_file',
						readTarget: { filePath: file, range: null, confidence: 'structured' },
					},
				},
				config,
			).nextState
		}

		expect(state.fileReads['src/a.ts']?.redundantReads).toBe(1)
		expect(state.fileReads['src/b.ts']?.redundantReads).toBe(1)

		// Edit ONLY src/a.ts -> src/a.ts epoch increments & resets, src/b.ts remains intact!
		state = reduceEvent(
			state,
			{
				type: 'tool.before',
				nowMs: 3_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: {
					toolUseId: 'w1',
					rawToolName: 'edit_file',
					modifiedFilePaths: ['src/a.ts'],
					modifiesUnknownFiles: false,
				},
			},
			config,
		).nextState

		expect(state.fileReads['src/a.ts']?.writeEpoch).toBe(1)
		expect(state.fileReads['src/a.ts']?.redundantReads).toBe(0)
		expect(state.fileReads['src/b.ts']?.writeEpoch).toBe(0)
		expect(state.fileReads['src/b.ts']?.redundantReads).toBe(1)

		// Write tool without modifiedFilePaths (e.g. apply_patch) falls back to invalidating all tracked files.
		state = reduceEvent(
			state,
			{
				type: 'tool.before',
				nowMs: 4_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: {
					toolUseId: 'w-patch',
					rawToolName: 'apply_patch',
					modifiedFilePaths: [],
				},
			},
			config,
		).nextState
		expect(state.fileReads['src/a.ts']?.writeEpoch).toBe(2)
		expect(state.fileReads['src/b.ts']?.writeEpoch).toBe(1)
		expect(state.fileReads['src/b.ts']?.redundantReads).toBe(0)
		})
		})

describe('Pure reducer: error oscillation, idempotency, profiles, dual locks & zero free-text leakage', () => {
	test('detects A/B/A/B cross-write test error oscillation and ignores non-test command failures', () => {
		let { state, config } = startTurn('[budget: max=5m]', { profile: 'strict' }, 0)

		// Ordinary non-test shell error (curl / ls) must NOT populate build/test error tracking.
		state = reduceEvent(
			state,
			{
				type: 'tool.before',
				nowMs: 1_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: { toolUseId: 'non-test-1', rawToolName: 'Bash', shellCommand: 'ls /nonexistent' },
			},
			config,
		).nextState
		state = reduceEvent(
			state,
			{
				type: 'tool.after',
				nowMs: 1_200,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: { toolUseId: 'non-test-1', rawToolName: 'Bash', shellCommand: 'ls /nonexistent' },
				status: 'done',
				exitCode: 2,
				outputText: 'ls: cannot access /nonexistent',
			},
			config,
		).nextState
		expect(state.errors.buildTestFailures).toBe(0)

		// Simulate A -> write -> B -> write -> A -> write -> B -> write -> A (A appears 3x in recent 6)
		const errA = 'bun test v1.4.4\nAssertionError: Expected auth status 200 to equal 401'
		const errB = 'bun test v1.4.4\nTypeError: Cannot read properties of null (reading "session")'
		const sequence = [errA, errB, errA, errB, errA]

		for (let i = 0; i < sequence.length; i++) {
			const tId = `test-${i}`
			state = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 10_000 + i * 20_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: tId, rawToolName: 'Bash', shellCommand: 'bun test' },
				},
				config,
			).nextState
			state = reduceEvent(
				state,
				{
					type: 'tool.after',
					nowMs: 12_000 + i * 20_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: tId, rawToolName: 'Bash', shellCommand: 'bun test' },
					status: 'done',
					exitCode: 1,
					outputText: sequence[i]!,
				},
				config,
			).nextState

			if (i < sequence.length - 1) {
				state = reduceEvent(
					state,
					{
						type: 'tool.before',
						nowMs: 15_000 + i * 20_000,
						harness: 'amp',
						sessionId: 'sess-1',
						turnId: 'turn-1',
						tool: {
							toolUseId: `edit-${i}`,
							rawToolName: 'edit_file',
							modifiedFilePaths: ['src/auth.ts'],
							modifiesUnknownFiles: false,
						},
					},
					config,
				).nextState
			}
		}

		// Exceed max=5m: cross-write oscillation window detects repeated_tool_errors!
		const cp = evaluateWallClockCheckpoints(state, 301_000)
		expect(cp.nextState.timeLocked).toBe(true)
		expect(cp.nextState.timeDiagnosis).toBe('repeated_tool_errors')
		// Snapshot never stores raw error text.
		expect(JSON.stringify(cp.nextState)).not.toContain('Expected auth status 200')
	})

	test('enforces idempotency, out-of-order after-before, stale turnId drop, and 256-entry FIFO bound', () => {
		let { state, config } = startTurn('[budget: max_readonly=5]', { profile: 'strict' }, 1_000, 't-cur')

		const evBefore: CanonicalEvent = {
			type: 'tool.before',
			nowMs: 2_000,
			harness: 'amp',
			sessionId: 'sess-1',
			turnId: 't-cur',
			tool: { toolUseId: 'u1', rawToolName: 'read_file' },
		}
		const r1 = reduceEvent(state, evBefore, config)
		const r2 = reduceEvent(r1.nextState, evBefore, config) // duplicate before
		expect(r2.nextState.readonlyStreak).toBe(1)
		expect(r2.nextState.toolCalls).toBe(1)

		// Stale turnId event is dropped and counted without mutating readonlyStreak.
		const stale = reduceEvent(
			r2.nextState,
			{
				type: 'tool.before',
				nowMs: 3_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 't-old',
				tool: { toolUseId: 'old-1', rawToolName: 'read_file' },
			},
			config,
		)
		expect(stale.nextState.droppedStaleEvents).toBe(1)
		expect(stale.nextState.readonlyStreak).toBe(1)

		// Out-of-order after arrives before before: safe non-negative duration & idempotent second after.
		const afterFirst = reduceEvent(
			stale.nextState,
			{
				type: 'tool.after',
				nowMs: 4_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 't-cur',
				tool: { toolUseId: 'ooo-1', rawToolName: 'Bash', shellCommand: 'bun test' },
				status: 'done',
				exitCode: 0,
			},
			config,
		)
		expect(afterFirst.nextState.heavyCommandMs).toBe(0)
		expect(afterFirst.nextState.toolLifecycle['ooo-1']?.afterSeen).toBe(true)

		// Bound toolLifecycle at MAX_TOOL_LIFECYCLE_ENTRIES (256)
		let bounded = afterFirst.nextState
		for (let i = 0; i < MAX_TOOL_LIFECYCLE_ENTRIES + 25; i++) {
			bounded = reduceEvent(
				bounded,
				{
					type: 'tool.before',
					nowMs: 5_000 + i,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 't-cur',
					tool: { toolUseId: `bulk-${i}`, rawToolName: 'send_thread_message' },
				},
				config,
			).nextState
		}
		expect(Object.keys(bounded.toolLifecycle).length).toBeLessThanOrEqual(
			MAX_TOOL_LIFECYCLE_ENTRIES,
		)
	})

	test('profiles: strict-if-explicit warns without explicit budget, enforces with explicit budget; observe never blocks', () => {
		// strict-if-explicit + no explicit budget => warn-only (never rejects, emits reminder on tool.after)
		let { state, config } = startTurn('Explore codebase', {
			profile: 'strict-if-explicit',
			defaultMaxReadonly: 2,
		})
		expect(state.enforcementMode).toBe('warn-only')

		for (let i = 1; i <= 3; i++) {
			const res = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 1_000 + i * 100,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: `ro-${i}`, rawToolName: 'grep' },
				},
				config,
			)
			state = res.nextState
			const decision = res.effects.find((e) => e.type === 'tool.decision')
			expect(decision).toEqual({ type: 'tool.decision', action: 'allow' })
		}
		const after3 = reduceEvent(
			state,
			{
				type: 'tool.after',
				nowMs: 1_500,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: { toolUseId: 'ro-3', rawToolName: 'grep' },
				status: 'done',
			},
			config,
		)
		expect(after3.effects.some((e) => e.type === 'reminder.inject' && e.kind === 'unbudgeted_readonly_warning')).toBe(true)

		// observe + explicit budget => still warn-only
		const obs = startTurn('[budget: max_readonly=1]', { profile: 'observe' })
		expect(obs.state.enforcementMode).toBe('warn-only')
		})

		test('warn-only emits urgent status only on phase transition, not on repeated post-threshold reads', () => {
		let { state, config } = startTurn('Explore codebase', {
			profile: 'strict-if-explicit',
			defaultMaxReadonly: 2,
		})
		expect(state.enforcementMode).toBe('warn-only')

		const urgents: boolean[] = []
		for (let i = 1; i <= 7; i++) {
			const res = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 1_000 + i * 1_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: `wo-${i}`, rawToolName: 'grep' },
				},
				config,
			)
			state = res.nextState
			const statusEff = res.effects.find((e) => e.type === 'status.changed')
			urgents.push(Boolean(statusEff && statusEff.type === 'status.changed' && statusEff.urgent))
		}

		// Calls 1-2: running (false); Call 3: running -> spin_warning (true); Calls 4-7: stay spin_warning (false)
		expect(urgents).toEqual([false, false, true, false, false, false, false])
		})

		test('getEffectiveDiagnosis stays consistent across readonly_loop -> write -> same_file_limit and max_exceeded', () => {
		// Scenario A: readonly_loop -> write recovery -> same_file_limit
		let { state, config } = startTurn('[budget: max_readonly=2, max_same_file_reads=1]', {
			profile: 'strict',
		})
		for (let i = 1; i <= 3; i++) {
			state = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 1_000 + i * 100,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: `ro-${i}`, rawToolName: 'grep' },
				},
				config,
			).nextState
		}
		expect(state.diagnosis).toBe('readonly_loop')
		expect(getEffectiveDiagnosis(state)).toBe('readonly_loop')

		// Write lifts readonly_loop lock
		state = reduceEvent(
			state,
			{
				type: 'tool.before',
				nowMs: 2_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: {
					toolUseId: 'w-1',
					rawToolName: 'edit_file',
					modifiedFilePaths: ['src/app.ts'],
					modifiesUnknownFiles: false,
				},
			},
			config,
		).nextState
		expect(state.readonlyLock).toBeNull()

		// Now trip same_file_limit (3 whole-file reads -> base + 2 redundant > 1)
		let sameFileRejectDiag: string | null = null
		let sameFileStatusDiag: string | null = null
		for (let i = 1; i <= 3; i++) {
			const res = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 3_000 + i * 100,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: {
						toolUseId: `sf-${i}`,
						rawToolName: 'read_file',
						readTarget: { filePath: 'src/hot.ts', range: null, confidence: 'structured' },
					},
				},
				config,
			)
			state = res.nextState
			const rej = res.effects.find((e) => e.type === 'tool.decision' && e.action === 'reject')
			const st = res.effects.find((e) => e.type === 'status.changed')
			if (rej && rej.type === 'tool.decision' && rej.action === 'reject') {
				sameFileRejectDiag = rej.diagnosis
			}
			if (st && st.type === 'status.changed') {
				sameFileStatusDiag = st.diagnosis
			}
		}
		expect(state.diagnosis).toBe('readonly_loop')
		expect(getEffectiveDiagnosis(state)).toBe('repeated_file_reads')
		expect(sameFileRejectDiag).toBe('repeated_file_reads')
		expect(sameFileStatusDiag).toBe('repeated_file_reads')

		const endSameFile = reduceEvent(
			state,
			{
				type: 'turn.end',
				nowMs: 4_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				status: 'done',
			},
			config,
		)
		const summaryA = endSameFile.effects.find((e) => e.type === 'turn.summary')
		expect(summaryA && summaryA.type === 'turn.summary' ? summaryA.diagnosis : null).toBe(
			'repeated_file_reads',
		)

		// Scenario B: readonly_loop -> write recovery -> max_exceeded
		let b = startTurn('[budget: max=5m, max_readonly=2]', { profile: 'strict' }, 0)
		for (let i = 1; i <= 3; i++) {
			b.state = reduceEvent(
				b.state,
				{
					type: 'tool.before',
					nowMs: i * 1_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: { toolUseId: `b-ro-${i}`, rawToolName: 'grep' },
				},
				b.config,
			).nextState
		}
		b.state = reduceEvent(
			b.state,
			{
				type: 'tool.before',
				nowMs: 10_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				tool: {
					toolUseId: 'b-w1',
					rawToolName: 'edit_file',
					modifiedFilePaths: ['src/app.ts'],
					modifiesUnknownFiles: false,
				},
			},
			b.config,
		).nextState
		const overCp = evaluateWallClockCheckpoints(b.state, 305_000)
		b.state = overCp.nextState
		expect(b.state.timeLocked).toBe(true)
		expect(b.state.diagnosis).toBe('readonly_loop')
		expect(b.state.timeDiagnosis).toBe('over_budget')
		expect(getEffectiveDiagnosis(b.state)).toBe('over_budget')

		const endOver = reduceEvent(
			b.state,
			{
				type: 'turn.end',
				nowMs: 310_000,
				harness: 'amp',
				sessionId: 'sess-1',
				turnId: 'turn-1',
				status: 'done',
			},
			b.config,
		)
		const summaryB = endOver.effects.find((e) => e.type === 'turn.summary')
		expect(summaryB && summaryB.type === 'turn.summary' ? summaryB.diagnosis : null).toBe(
			'over_budget',
		)
		})

		test('observe mode readonly_loop -> write -> max_exceeded keeps parent.alert, getEffectiveDiagnosis, and turn.summary consistent', () => {
			let { state, config } = startTurn(
				'[budget: max=5m, max_readonly=2]',
				{ profile: 'observe' },
				0,
			)
			expect(state.enforcementMode).toBe('warn-only')

			// Trigger readonly_loop in observe/warn-only mode (records state.diagnosis = 'readonly_loop')
			for (let i = 1; i <= 3; i++) {
				state = reduceEvent(
					state,
					{
						type: 'tool.before',
						nowMs: i * 1_000,
						harness: 'amp',
						sessionId: 'sess-1',
						turnId: 'turn-1',
						tool: { toolUseId: `obs-ro-${i}`, rawToolName: 'grep' },
					},
					config,
				).nextState
			}
			expect(state.diagnosis).toBe('readonly_loop')

			// Write occurs before max budget is exceeded
			state = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 10_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: {
						toolUseId: 'obs-w1',
						rawToolName: 'edit_file',
						modifiedFilePaths: ['src/app.ts'],
						modifiesUnknownFiles: false,
					},
				},
				config,
			).nextState

			// Exceed max=5m via wall clock: observe mode does not set timeLocked, but sets timeDiagnosis='over_budget'
			const cp = evaluateWallClockCheckpoints(state, 305_000)
			state = cp.nextState
			expect(state.timeLocked).toBe(false)
			expect(state.timeDiagnosis).toBe('over_budget')
			expect(getEffectiveDiagnosis(state)).toBe('over_budget')

			const parentAlert = cp.effects.find(
				(e) => e.type === 'parent.alert' && e.checkpoint === 'max_exceeded',
			)
			expect(parentAlert && parentAlert.type === 'parent.alert' ? parentAlert.diagnosis : null).toBe(
				'over_budget',
			)

			const endRes = reduceEvent(
				state,
				{
					type: 'turn.end',
					nowMs: 310_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					status: 'done',
				},
				config,
			)
			const summary = endRes.effects.find((e) => e.type === 'turn.summary')
			expect(summary && summary.type === 'turn.summary' ? summary.diagnosis : null).toBe(
				'over_budget',
			)
			expect(getEffectiveDiagnosis(endRes.nextState)).toBe('over_budget')

			// Also verify turn.end fallback when max checkpoint was not evaluated beforehand
			let fallback = startTurn('[budget: max=5m, max_readonly=2]', { profile: 'observe' }, 0)
			for (let i = 1; i <= 3; i++) {
				fallback.state = reduceEvent(
					fallback.state,
					{
						type: 'tool.before',
						nowMs: i * 1_000,
						harness: 'amp',
						sessionId: 'sess-1',
						turnId: 'turn-1',
						tool: { toolUseId: `fb-ro-${i}`, rawToolName: 'grep' },
					},
					fallback.config,
				).nextState
			}
			fallback.state = reduceEvent(
				fallback.state,
				{
					type: 'tool.before',
					nowMs: 10_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: {
						toolUseId: 'fb-w1',
						rawToolName: 'edit_file',
						modifiedFilePaths: ['src/app.ts'],
						modifiesUnknownFiles: false,
					},
				},
				fallback.config,
			).nextState
			const fbEnd = reduceEvent(
				fallback.state,
				{
					type: 'turn.end',
					nowMs: 310_000,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					status: 'done',
				},
				fallback.config,
			)
			expect(fbEnd.nextState.timeDiagnosis).toBe('over_budget')
			expect(getEffectiveDiagnosis(fbEnd.nextState)).toBe('over_budget')
			const fbSummary = fbEnd.effects.find((e) => e.type === 'turn.summary')
			expect(fbSummary && fbSummary.type === 'turn.summary' ? fbSummary.diagnosis : null).toBe(
				'over_budget',
			)
		})

	test('EngineEffect contains zero free-text paths, shell commands, or secret fixtures', () => {
		let { state, config } = startTurn('[budget: max_same_file_reads=1]', { profile: 'strict' })
		const secretPath = '/secret/tenant/ghp_FAKE12345678901234567890/auth-config.ts'
		const secretCmd = 'cat /secret/tenant/ghp_FAKE12345678901234567890/auth-config.ts'

		for (let i = 1; i <= 3; i++) {
			const res = reduceEvent(
				state,
				{
					type: 'tool.before',
					nowMs: 1_000 + i * 100,
					harness: 'amp',
					sessionId: 'sess-1',
					turnId: 'turn-1',
					tool: {
						toolUseId: `sec-${i}`,
						rawToolName: 'read_file',
						shellCommand: i === 3 ? secretCmd : undefined,
						readTarget: { filePath: secretPath, range: null, confidence: 'structured' },
					},
				},
				config,
			)
			state = res.nextState
			if (i === 3) {
				const serialized = JSON.stringify(res.effects)
				expect(serialized).not.toContain('/secret/tenant')
				expect(serialized).not.toContain('ghp_FAKE12345678901234567890')
				expect(serialized).not.toContain('cat ')
				const reject = res.effects.find((e) => e.type === 'tool.decision' && e.action === 'reject')
				expect(reject && reject.type === 'tool.decision' && reject.action === 'reject' ? reject.fileBasename : null).toBe(
					'auth-config.ts',
				)
			}
		}
	})
})
