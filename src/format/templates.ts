import {
	BUDGET_TAG,
	type BudgetDiagnosis,
	type DisabledSource,
	type EnforcementMode,
	type EngineEffect,
	type GuardProfile,
	type LocaleSetting,
	type MinCheckpointSnapshot,
	type ParsedBudget,
	type ReadonlyLockState,
	type ResolvedLocale,
} from '../core/types.js'
import { sanitizeFileBasename } from './sanitize.js'
import { formatBudgetWindow, formatDuration, formatModelBadge } from './status.js'

export function resolveLocale(
	setting: LocaleSetting = 'en',
	detectedLocale: ResolvedLocale = 'en',
): ResolvedLocale {
	if (setting === 'en' || setting === 'zh') return setting
	return detectedLocale
}

export function renderReminderMessage(
	effect: Extract<EngineEffect, { type: 'reminder.inject' }>,
	locale: ResolvedLocale = 'en',
): string {
	const elapsed = formatDuration(effect.elapsedMs)
	if (effect.kind === 'unbudgeted_readonly_warning') {
		if (locale === 'zh') {
			return `${BUDGET_TAG} 只读预警（已用 ${elapsed}）：连续只读 ${effect.readonlyStreak} 次、单文件重复读 ${effect.sameFileRedundantMax} 次、写入 ${effect.writeCalls} 次。当前为仅警告模式（warn-only），请收敛检索并开始写入实施或汇报结论。`
		}
		return `${BUDGET_TAG} Read-only spin warning (${elapsed} elapsed): readonlyStreak=${effect.readonlyStreak}, sameFileRedundant=${effect.sameFileRedundantMax}, writes=${effect.writeCalls}. Running in warn-only mode; narrow exploration and move to edits or report findings.`
	}

	const minText = effect.minMs !== null ? formatDuration(effect.minMs) : 'n/a'
	if (locale === 'zh') {
		return `${BUDGET_TAG} 已到达最低预期节点（已用 ${elapsed} / min=${minText}）：累计 ${effect.toolCalls} 次工具调用、${effect.writeCalls} 次文件写入、连续只读 ${effect.readonlyStreak} 次、单文件重复读 ${effect.sameFileRedundantMax} 次、构建测试失败 ${effect.buildTestFailures} 次。当前已出现只读空转趋势，请尽快停止扩散检索，进入写入实施或明确汇报遇阻。`
	}
	return `${BUDGET_TAG} Reached min checkpoint (${elapsed} / min=${minText}): tools=${effect.toolCalls}, writes=${effect.writeCalls}, readonlyStreak=${effect.readonlyStreak}, sameFileRedundant=${effect.sameFileRedundantMax}, buildTestFailures=${effect.buildTestFailures}. Read-only spin trend detected; stop broadening searches and move to edits or report blockers.`
}

export function renderRejectionMessage(
	effect: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }>,
	locale: ResolvedLocale = 'en',
): string {
	const safeFile = sanitizeFileBasename(effect.fileBasename)
	const elapsed = formatDuration(effect.elapsedMs)

	if (locale === 'zh') {
		const detailParts: string[] = [`已用时长 ${elapsed}`, `根因分类: ${effect.diagnosis}`]
		if (effect.maxMs !== null && effect.lockKind === 'max_time') {
			detailParts.push(`max=${formatDuration(effect.maxMs)}`)
		}
		if (effect.diagnosis === 'readonly_loop') {
			const effectiveStreak =
				effect.readonlyStreak > 0 ? effect.readonlyStreak : effect.readonlyStreakMax
			if (effectiveStreak > 0) {
				const label = effect.readonlyStreak > 0 ? '连续只读' : '峰值连续只读'
				detailParts.push(`${label} ${effectiveStreak} 次（上限 ${effect.maxReadonly}）`)
			}
		} else if (effect.diagnosis === 'repeated_file_reads') {
			const filePart = safeFile ? ` ${safeFile}` : ''
			detailParts.push(
				`同一文件${filePart}重复读取 ${effect.sameFileRedundantMax} 次（上限 ${effect.maxSameFileReads}）`,
			)
		}
		if (effect.permanent && effect.lockKind !== 'max_time') {
			detailParts.push('本回合已多次触发防空转，不再自动解除')
		}

		let actionHint: string
		if (effect.readOnlyTask) {
			actionHint =
				'请立刻停止继续查源码或探索，直接整理当前已核实结论并向父线程/用户汇报（允许有限次 git status / git diff --stat 收尾核对）。'
		} else if (effect.lockKind === 'readonly_limit' || effect.lockKind === 'same_file_limit') {
			actionHint = effect.permanent
				? '请立刻停止继续查源码或探索，直接使用文件写入/编辑工具落盘产物，或向父线程/用户汇报当前进展与遇阻原因。'
				: '请立刻停止继续查源码或探索，先使用文件写入/编辑工具落盘实质改动（写盘后将自动解除只读锁），或向父线程/用户汇报当前进展与遇阻原因。'
		} else {
			actionHint =
				'请立刻停止继续查源码或探索，直接使用文件写入/编辑工具落盘产物，或向父线程/用户汇报当前进展与遇阻原因。'
		}

		return `${BUDGET_TAG} 熔断拦截只读/探索工具 ${effect.toolName}（${detailParts.join('，')}）。${actionHint}`
	}

	const detailParts: string[] = [`elapsed ${elapsed}`, `diagnosis: ${effect.diagnosis}`]
	if (effect.maxMs !== null && effect.lockKind === 'max_time') {
		detailParts.push(`max=${formatDuration(effect.maxMs)}`)
	}
	if (effect.diagnosis === 'readonly_loop') {
		const effectiveStreak =
			effect.readonlyStreak > 0 ? effect.readonlyStreak : effect.readonlyStreakMax
		if (effectiveStreak > 0) {
			const label = effect.readonlyStreak > 0 ? 'readonlyStreak' : 'peakReadonlyStreak'
			detailParts.push(`${label}=${effectiveStreak}/${effect.maxReadonly}`)
		}
	} else if (effect.diagnosis === 'repeated_file_reads') {
		const filePart = safeFile ? ` (${safeFile})` : ''
		detailParts.push(
			`repeated reads${filePart}=${effect.sameFileRedundantMax}/${effect.maxSameFileReads}`,
		)
	}
	if (effect.permanent && effect.lockKind !== 'max_time') {
		detailParts.push('permanent lock for this turn after max recoveries')
	}

	let actionHint: string
	if (effect.readOnlyTask) {
		actionHint =
			'Stop exploring and summarize verified findings to the user or parent thread (limited git status / git diff --stat wrap-up checks remain allowed).'
	} else if (effect.lockKind === 'readonly_limit' || effect.lockKind === 'same_file_limit') {
		actionHint = effect.permanent
			? 'Stop exploring and apply file edits directly or report progress and blockers.'
			: 'Stop exploring and make concrete file edits first (writing automatically lifts the read-only lock), or report progress and blockers.'
	} else {
		actionHint =
			'Stop exploring and finish with concrete file edits or report current progress and blockers.'
	}

	return `${BUDGET_TAG} Circuit breaker blocked read-only tool ${effect.toolName} (${detailParts.join(', ')}). ${actionHint}`
}

export function renderParentAlertMessage(
	effect: Extract<EngineEffect, { type: 'parent.alert' }>,
	threadId: string,
	locale: ResolvedLocale = 'en',
): string {
	const stats = `elapsed=${formatDuration(effect.elapsedMs)}, toolCalls=${effect.toolCalls}, writeCalls=${effect.writeCalls}, readonlyStreakMax=${effect.readonlyStreakMax}, sameFileRedundantMax=${effect.sameFileRedundantMax}, buildTestFailures=${effect.buildTestFailures}`

	if (effect.checkpoint === 'early_finish') {
		const minText = effect.minMs !== null ? formatDuration(effect.minMs) : 'n/a'
		if (locale === 'zh') {
			return `${BUDGET_TAG} 子线程 ${threadId} 早于最低预期完成（actual=${formatDuration(effect.elapsedMs)} < 50% of min=${minText}；${stats}）。请核对原始实证，防范假完成。`
		}
		return `${BUDGET_TAG} Child thread ${threadId} finished earlier than expected (actual=${formatDuration(effect.elapsedMs)} < 50% of min=${minText}; ${stats}). Verify concrete evidence to avoid incomplete delivery.`
	}

	if (effect.checkpoint === 'max_exceeded') {
		const maxText = effect.maxMs !== null ? formatDuration(effect.maxMs) : 'n/a'
		if (locale === 'zh') {
			return `${BUDGET_TAG} 子线程 ${threadId} 触发超预期检查点（max=${maxText}，diagnosis=${effect.diagnosis ?? 'over_budget'}；${stats}），已启动只读熔断收口（放行写入与回传）。`
		}
		return `${BUDGET_TAG} Child thread ${threadId} exceeded max time budget (max=${maxText}, diagnosis=${effect.diagnosis ?? 'over_budget'}; ${stats}). Read-only exploration is now locked; writes and reporting remain allowed.`
	}

	if (locale === 'zh') {
		return `${BUDGET_TAG} 子线程 ${threadId} 触发防空转熔断（diagnosis=${effect.diagnosis ?? 'readonly_loop'}；${stats}），已拦截后续只读探索并要求落盘或汇报遇阻。`
	}
	return `${BUDGET_TAG} Child thread ${threadId} triggered anti-spin circuit breaker (diagnosis=${effect.diagnosis ?? 'readonly_loop'}; ${stats}). Further read-only exploration is blocked until edits are written or blockers are reported.`
}

export function renderTurnStartNotice(
	budget: ParsedBudget,
	enforcementMode: EnforcementMode,
	locale: ResolvedLocale = 'en',
): string {
	const parts: string[] = []
	if (budget.minMs !== null) parts.push(`min=${formatDuration(budget.minMs)}`)
	if (budget.maxMs !== null) parts.push(`max=${formatDuration(budget.maxMs)}`)

	if (locale === 'zh') {
		const modePart = budget.readOnlyTask
			? `只读任务，只读上限 ${budget.maxReadonly}`
			: `只读上限 ${budget.maxReadonly}`
		const enforcePart = enforcementMode === 'warn-only' ? '，仅警告' : ''
		return `${BUDGET_TAG} 本回合预算 ${parts.join(' / ')}（${modePart}${enforcePart}）`
	}

	const modePart = budget.readOnlyTask
		? `read-only task, max_readonly=${budget.maxReadonly}`
		: `max_readonly=${budget.maxReadonly}`
	const enforcePart = enforcementMode === 'warn-only' ? ', warn-only' : ''
	return `${BUDGET_TAG} Turn budget ${parts.join(' / ')} (${modePart}${enforcePart})`
}

export function renderTurnEndNotice(
	params: {
		budget: ParsedBudget
		actualMs: number
		status: 'done' | 'error' | 'cancelled'
		toolCalls: number
		writeCalls: number
		diagnosis: BudgetDiagnosis | null
		earlyFinishWarning: boolean
		timeLocked: boolean
		readonlyBreakCount: number
	},
	locale: ResolvedLocale = 'en',
): string {
	const duration = formatDuration(params.actualMs)
	const hasBudget = params.budget.minMs !== null || params.budget.maxMs !== null

	if (locale === 'zh') {
		const budgetText = hasBudget ? `预算 ${formatBudgetWindow(params.budget)}，` : ''
		const stats = `${budgetText}工具 ${params.toolCalls} / 写入 ${params.writeCalls}`
		if (params.status !== 'done') {
			return `${BUDGET_TAG} 回合结束（${params.status}）· 耗时 ${duration}（${stats}）`
		}
		const exceededMax =
			params.timeLocked || (params.budget.maxMs !== null && params.actualMs >= params.budget.maxMs)
		if (exceededMax) {
			const maxPart = params.budget.maxMs !== null ? `max=${formatDuration(params.budget.maxMs)}，` : ''
			const diagPart = params.diagnosis ? `根因: ${params.diagnosis}，` : ''
			return `${BUDGET_TAG} 回合结束 · 耗时 ${duration} · 超限（${maxPart}${diagPart}${stats}）`
		}
		if (params.earlyFinishWarning) {
			const minPart =
				params.budget.minMs !== null ? `<50% min=${formatDuration(params.budget.minMs)}，` : ''
			return `${BUDGET_TAG} 回合结束 · 耗时 ${duration} · 偏快（${minPart}${stats}）`
		}
		if (params.readonlyBreakCount > 0) {
			const diagPart = params.diagnosis ? `根因: ${params.diagnosis}，` : ''
			return `${BUDGET_TAG} 回合结束 · 耗时 ${duration} · 触发防空转熔断 ${params.readonlyBreakCount} 次（${diagPart}${stats}）`
		}
		return `${BUDGET_TAG} 回合结束 · 耗时 ${duration} · 达标（${stats}）`
	}

	const budgetText = hasBudget ? `budget ${formatBudgetWindow(params.budget)}, ` : ''
	const stats = `${budgetText}tools=${params.toolCalls}, writes=${params.writeCalls}`
	if (params.status !== 'done') {
		return `${BUDGET_TAG} Turn ended (${params.status}) · ${duration} (${stats})`
	}
	const exceededMax =
		params.timeLocked || (params.budget.maxMs !== null && params.actualMs >= params.budget.maxMs)
	if (exceededMax) {
		const maxPart = params.budget.maxMs !== null ? `max=${formatDuration(params.budget.maxMs)}, ` : ''
		const diagPart = params.diagnosis ? `diagnosis=${params.diagnosis}, ` : ''
		return `${BUDGET_TAG} Turn ended · ${duration} · over budget (${maxPart}${diagPart}${stats})`
	}
	if (params.earlyFinishWarning) {
		const minPart =
			params.budget.minMs !== null ? `<50% min=${formatDuration(params.budget.minMs)}, ` : ''
		return `${BUDGET_TAG} Turn ended · ${duration} · early finish (${minPart}${stats})`
	}
	if (params.readonlyBreakCount > 0) {
		const diagPart = params.diagnosis ? `diagnosis=${params.diagnosis}, ` : ''
		return `${BUDGET_TAG} Turn ended · ${duration} · circuit broke ${params.readonlyBreakCount}x (${diagPart}${stats})`
	}
	return `${BUDGET_TAG} Turn ended · ${duration} · on target (${stats})`
}

export function renderStatusReport(params: {
	threadId: string | null
	ledgerPath: string
	profile: GuardProfile
	localeSetting: LocaleSetting
	modelAliases?: Readonly<Record<string, string>>
	state?: {
		budget: ParsedBudget
		enforcementMode: EnforcementMode
		disabledSource: DisabledSource | null
		parentRef: string | null
		startedAtMs: number
		endedAtMs: number | null
		toolCalls: number
		writeCalls: number
		readonlyStreak: number
		readonlyStreakMax: number
		sameFileRedundantMax: number
		buildTestFailures: number
		timeLocked: boolean
		readonlyLock: ReadonlyLockState | null
		readonlyBreakCount: number
		readonlyRecoveryCount: number
		diagnosis: BudgetDiagnosis | null
		earlyFinishWarning: boolean
		minSnapshot: MinCheckpointSnapshot | null
		sentAlerts: readonly string[]
		parentAlertErrors: readonly string[]
		model: string | null
		reasoningEffort: string | null
		lastPublishedStatus: string | null
	}
	nowMs: number
}): string {
	if (!params.state) {
		return [
			`Thread: ${params.threadId ?? '(none)'}`,
			`Profile: ${params.profile} (locale=${params.localeSetting})`,
			'Status: no turn recorded yet',
			`Ledger: ${params.ledgerPath}`,
		].join('\n')
	}

	const { state } = params
	const elapsedMs = Math.max(0, (state.endedAtMs ?? params.nowMs) - state.startedAtMs)
	const modeLabel = state.budget.readOnlyTask ? 'readonly-task' : 'standard'
	const budgetSummary =
		state.enforcementMode === 'disabled'
			? `disabled:${state.disabledSource ?? 'env'}`
			: `min=${state.budget.minMs !== null ? formatDuration(state.budget.minMs) : 'none'}, max=${state.budget.maxMs !== null ? formatDuration(state.budget.maxMs) : 'none'}, max_readonly=${state.budget.maxReadonly}, max_same_file_reads=${state.budget.maxSameFileReads}, mode=${modeLabel}`
	const circuitBroken = state.timeLocked || state.readonlyLock !== null
	const sentAlertsText = state.sentAlerts.length > 0 ? state.sentAlerts.join(',') : 'none'

	const lines = [
		`Thread: ${params.threadId ?? '(none)'}`,
		`Parent: ${state.parentRef ?? 'none'}`,
		`Profile: ${params.profile} (enforcement=${state.enforcementMode}, locale=${params.localeSetting})`,
		`Budget: ${budgetSummary}`,
		`Elapsed: ${formatDuration(elapsedMs)} (${state.endedAtMs === null ? 'running' : 'finished'})`,
		`Stats: tools=${state.toolCalls}, writes=${state.writeCalls}, readonlyStreak=${state.readonlyStreak} (max ${state.readonlyStreakMax}), sameFileRedundantMax=${state.sameFileRedundantMax}, buildTestFailures=${state.buildTestFailures}`,
		`Guard: circuitBroken=${circuitBroken} (timeLocked=${state.timeLocked}, readonlyLocked=${state.readonlyLock !== null}, breaks=${state.readonlyBreakCount}, recoveries=${state.readonlyRecoveryCount}), diagnosis=${state.diagnosis ?? 'none'}, earlyFinishWarning=${state.earlyFinishWarning}`,
		`Parent Alerts: sent=${sentAlertsText}${state.parentAlertErrors.length > 0 ? `, errors=${state.parentAlertErrors.join(' | ')}` : ''}`,
	]
	const badge = formatModelBadge(state.model, state.reasoningEffort, params.modelAliases)
	if (badge) {
		lines.push(`Model: ${badge}`)
	}
	if (state.lastPublishedStatus) {
		lines.push(`Card Status: ${state.lastPublishedStatus}`)
	}
	if (state.minSnapshot) {
		lines.push(
			`Min Checkpoint: elapsed=${formatDuration(state.minSnapshot.elapsedMs)}, tools=${state.minSnapshot.toolCalls}, writes=${state.minSnapshot.writeCalls}, readonlyStreak=${state.minSnapshot.readonlyStreak}, trend=${state.minSnapshot.readonlySpinTrend}`,
		)
	}
	lines.push(`Ledger: ${params.ledgerPath}`)
	return lines.join('\n')
}
