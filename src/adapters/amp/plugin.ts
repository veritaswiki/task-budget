import path from 'node:path'
import type { PluginAPI, ThreadID, URI } from '@ampcode/plugin'
import {
	classifyToolCall,
	extractModifiedPathsFromInput,
	extractReadTarget,
	normalizeFilePath,
} from '../../core/classifier.js'
import {
	computeLivePhase,
	evaluateWallClockCheckpoints,
	getEffectiveDiagnosis,
	isCircuitBroken,
	reduceEvent,
} from '../../core/engine.js'
import { hasTimeBudget } from '../../core/parser.js'
import { invalidateFileReadsOnWrite } from '../../core/spans.js'
import type {
	AlertCheckpoint,
	BudgetConfig,
	CanonicalEvent,
	EngineEffect,
	LiveCardPhase,
	LocaleSetting,
	ResolvedLocale,
	TurnStateSnapshot,
} from '../../core/types.js'
import { sanitizeLogText } from '../../format/sanitize.js'
import {
	formatLiveCardStatus,
	formatModelBadge,
	formatStatusItemText,
	isGenericAgentMode,
	normalizeModelShortName,
} from '../../format/status.js'
import {
	renderParentAlertMessage,
	renderRejectionMessage,
	renderReminderMessage,
	renderStatusReport,
	renderTurnEndNotice,
	renderTurnStartNotice,
	resolveLocale,
} from '../../format/templates.js'
import {
	type UserConfig,
	loadTrustedUserConfigSync,
	parseUserConfigObject,
	resolveRuntimeSettings,
} from '../../storage/config.js'
import { resolveStateDir } from '../../storage/fs-safety.js'
import {
	LEDGER_FILENAME,
	type LedgerEntryV2,
	appendAuditRecord,
	appendLedgerEntry,
	getOrCreateInstallSalt,
	hashWithInstallSalt,
} from '../../storage/ledger.js'
import { MemoryStateStore } from '../../storage/store.js'
import {
	type ThreadModelInfo,
	appendReminderToToolResult,
	extractModelInfoFromAgent,
	extractModelInfoFromThreadStatus,
	extractTextFromToolOutput,
	getShellExitCode,
} from './metadata.js'
import { extractAmpParentThreadId } from './parent.js'

export const DEFAULT_STATUS_REFRESH_INTERVAL_MS = 20_000
export const DEFAULT_STATUS_PUBLISH_TIMEOUT_MS = 1_500
const MAX_TRACKED_THREADS = 200
const DEFAULT_PARENT_LOOKUP_TIMEOUT_MS = 500
const DEFAULT_ALERT_FLUSH_TIMEOUT_MS = 2_500

type TimerHandle = ReturnType<typeof setTimeout>

interface HookContextLike {
	thread?: {
		id?: string
		parentThreadID?: () => Promise<ThreadID | null>
		agent?: () => Promise<unknown>
	}
	tools?: {
		call?: (name: string, input: Record<string, unknown>) => Promise<unknown>
	}
	ui?: {
		notify?: (message: string) => Promise<void>
	}
}

export interface TaskBudgetAmpRuntimeDeps {
	now?: () => number
	setTimeout?: (fn: () => void, ms: number) => TimerHandle
	clearTimeout?: (handle: TimerHandle) => void
	env?: Record<string, string | undefined>
	stateDir?: string
	userConfig?: UserConfig
	parentLookupTimeoutMs?: number
	alertFlushTimeoutMs?: number
	statusRefreshIntervalMs?: number
	statusPublishTimeoutMs?: number
}

interface ThreadRuntime {
	threadId: string
	turnSeq: number
	snapshot: TurnStateSnapshot
	budgetConfig: BudgetConfig
	localeSetting: LocaleSetting
	resolvedLocale: ResolvedLocale
	modelAliases: Record<string, string>

	attemptedAlerts: Set<AlertCheckpoint>
	parentAlertErrors: string[]
	pendingAlerts: Set<Promise<void>>
	parentLookupPromise: Promise<void> | null
	disableAuditLogged: boolean

	modelDiscoveryStartedInTurn: boolean
	modelLookupInFlight: boolean
	modelLookupRefreshedInTurn: boolean

	lastStatusAttemptAt: number | null
	lastAttemptedPhase: LiveCardPhase | null
	lastAttemptedBadge: string | null
	lastPublishedStatus: string | null
	lastPublishedPhase: LiveCardPhase | null
	lastPublishedBadge: string | null
	pendingStatusText: string | null
	pendingUrgentStatusPublish: boolean
	statusPublishSeq: number
	statusPublishCount: number

	minTimer?: TimerHandle
	maxTimer?: TimerHandle
}

function hasExplicitDisplayTrigger(snapshot: TurnStateSnapshot): boolean {
	return (
		snapshot.budget.hasExplicitBudget ||
		hasTimeBudget(snapshot.budget) ||
		Boolean(snapshot.budget.model) ||
		Boolean(snapshot.budget.effort)
	)
}

export function createTaskBudgetAmpPlugin(deps: TaskBudgetAmpRuntimeDeps = {}) {
	return function registerTaskBudgetAmpPlugin(amp: PluginAPI) {
		const now = deps.now ?? (() => Date.now())
		const scheduleTimer =
			deps.setTimeout ??
			((fn: () => void, ms: number) => {
				const handle = setTimeout(fn, ms)
				if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
					;(handle as { unref?: () => void }).unref?.()
				}
				return handle
			})
		const cancelTimer = deps.clearTimeout ?? ((handle: TimerHandle) => clearTimeout(handle))
		const env = deps.env ?? process.env
		const parentLookupTimeoutMs = deps.parentLookupTimeoutMs ?? DEFAULT_PARENT_LOOKUP_TIMEOUT_MS
		const alertFlushTimeoutMs = deps.alertFlushTimeoutMs ?? DEFAULT_ALERT_FLUSH_TIMEOUT_MS
		const statusRefreshIntervalMs =
			deps.statusRefreshIntervalMs ?? DEFAULT_STATUS_REFRESH_INTERVAL_MS
		const statusPublishTimeoutMs =
			deps.statusPublishTimeoutMs ?? DEFAULT_STATUS_PUBLISH_TIMEOUT_MS

		const store = new MemoryStateStore(MAX_TRACKED_THREADS)
		const runtimes = new Map<string, ThreadRuntime>()
		const manuallyDisabledThreads = new Set<string>()
		let hostConfig: UserConfig = {}
		let statusItem: ReturnType<NonNullable<PluginAPI['experimental']>['createStatusItem']> | undefined
		let activeThreadSub: { unsubscribe?: () => void } | undefined
		let configSub: { unsubscribe?: () => void } | undefined
		let disposed = false

		const logSafe = (message: string) => {
			try {
				amp.logger.log(`[task-budget] ${sanitizeLogText(message, 260)}`)
			} catch {
				// Ignore logger failures in constrained hosts.
			}
		}

		const resolveEffectiveStateDir = (): string => {
			if (deps.stateDir) return path.resolve(deps.stateDir)
			if (deps.env && (deps.env.TASK_BUDGET_STATE_DIR || deps.env.XDG_STATE_HOME || deps.env.HOME)) {
				return resolveStateDir(deps.env)
			}
			if (deps.env && amp.system?.cacheDirectory) {
				return path.join(amp.system.cacheDirectory, 'task-budget-state')
			}
			return resolveStateDir(env)
		}

		const ledgerPath = (): string => path.join(resolveEffectiveStateDir(), LEDGER_FILENAME)

		const shouldReadDiskConfig = (): boolean => {
			if (deps.userConfig !== undefined) return false
			if (deps.env === undefined) return true
			return Boolean(
				deps.env.TASK_BUDGET_CONFIG_PATH || deps.env.XDG_CONFIG_HOME || deps.env.HOME,
			)
		}

		const loadCurrentSettings = (threadId: string) => {
			let diskConfig: UserConfig | undefined = deps.userConfig
			if (shouldReadDiskConfig()) {
				const loaded = loadTrustedUserConfigSync(env)
				if (loaded.warning) {
					logSafe(`ignored user config: ${loaded.warning}`)
				}
				diskConfig = loaded.config
			}
			return resolveRuntimeSettings({
				env,
				userConfig: diskConfig,
				hostConfig,
				manualDisable: manuallyDisabledThreads.has(threadId),
			})
		}

		// Probe Amp host configuration at plugin init without gating on activeThread,
		// so background/Orb/headless threads still honor host settings while degrading
		// silently in single-event runners (e.g. `amp plugins exec`) without configuration.get.
		const applyHostConfig = (raw: unknown) => {
			if (disposed) return
			hostConfig = parseUserConfigObject(raw)
		}

		const subscribeHostConfig = () => {
			if (disposed || configSub) return
			const cfgApi = amp.configuration
			if (typeof cfgApi?.subscribe !== 'function') return
			try {
				configSub = cfgApi.subscribe({
					next: (raw) => {
						applyHostConfig(raw)
					},
					error: () => {
						// Host does not support configuration stream in this runtime.
					},
				})
			} catch {
				// Best-effort host config binding only.
			}
		}

		try {
			const configPromise = amp.configuration?.get?.()
			if (configPromise && typeof configPromise.then === 'function') {
				void configPromise.then(
					(raw) => {
						if (disposed) return
						applyHostConfig(raw)
						subscribeHostConfig()
					},
					() => {
						// Headless host without configuration.get handler; degrade silently.
					},
				)
			}
		} catch {
			// Best-effort host config probe only.
		}

		const isForegroundThread = (threadId: string): boolean => {
			const activeId = amp.activeThread?.current?.id
			return !activeId || activeId === threadId
		}

		const isInteractiveFocusedThread = (threadId: string): boolean =>
			amp.activeThread?.current?.id === threadId

		const shouldShowStatusItem = (rt: ThreadRuntime): boolean => {
			const snap = rt.snapshot
			if (snap.enforcementMode === 'disabled') {
				return snap.disabledSource === 'manual-command' || hasTimeBudget(snap.budget)
			}
			return (
				hasTimeBudget(snap.budget) ||
				snap.timeLocked ||
				snap.readonlyLock !== null ||
				snap.readonlyBreakCount > 0
			)
		}

		const hideStatusItem = () => {
			const current = statusItem
			statusItem = undefined
			if (!current) return
			try {
				current.unsubscribe?.()
			} catch (err) {
				logSafe(
					`statusItem.unsubscribe failed: ${err instanceof Error ? err.message : String(err)}`,
				)
			}
		}

		const syncStatusItem = (
			rt: ThreadRuntime,
			options: {
				ended?: boolean
				status?: 'done' | 'error' | 'cancelled'
				assumeFocused?: boolean
			} = {},
		) => {
			if (disposed) return
			// Only touch experimental status items when an interactive client reports this thread as focused.
			if (!options.assumeFocused && !isInteractiveFocusedThread(rt.threadId)) return
			if (!shouldShowStatusItem(rt)) {
				hideStatusItem()
				return
			}
			try {
				if (!statusItem) {
					statusItem = amp.experimental?.createStatusItem?.()
				}
				if (!statusItem) return
				const snap = rt.snapshot
				const ended = options.ended ?? (!snap.activeTurn && snap.endedAtMs !== null)
				const status = options.status ?? snap.endStatus ?? undefined
				const endMs = ended ? (snap.endedAtMs ?? now()) : now()
				statusItem.update({
					text: formatStatusItemText({
						budget: snap.budget,
						elapsedMs: Math.max(0, endMs - snap.startedAtMs),
						ended,
						status,
						timeLocked: snap.timeLocked,
						readonlyLocked: snap.readonlyLock !== null,
						readonlyBreakCount: snap.readonlyBreakCount,
						earlyFinishWarning: snap.earlyFinishWarning,
						enforcementMode: snap.enforcementMode,
						disabledSource: snap.disabledSource,
						locale: rt.resolvedLocale,
					}),
					url: 'command:task-budget.status',
				})
			} catch (err) {
				logSafe(`statusItem.update failed: ${err instanceof Error ? err.message : String(err)}`)
			}
		}

		const syncStatusForActiveThread = (active: { id: string } | null | undefined) => {
			if (disposed) return
			const activeId = active?.id ?? null
			if (!activeId) {
				hideStatusItem()
				return
			}
			const rt = runtimes.get(activeId)
			if (!rt || !shouldShowStatusItem(rt)) {
				hideStatusItem()
				return
			}
			syncStatusItem(rt, { assumeFocused: true })
		}

		try {
			activeThreadSub = amp.activeThread?.subscribe?.((active) => {
				syncStatusForActiveThread(active)
			})
		} catch (err) {
			logSafe(`activeThread.subscribe failed: ${err instanceof Error ? err.message : String(err)}`)
		}

		const notifySafely = async (
			ctx: { ui?: { notify?: (message: string) => Promise<void> } } | undefined,
			message: string,
		): Promise<void> => {
			const notify = ctx?.ui?.notify
			if (!notify) return
			try {
				await notify(message)
			} catch (err) {
				if (err instanceof Error && amp.helpers?.isPluginUINotAvailableError?.(err)) {
					return
				}
				logSafe(`ui.notify failed: ${err instanceof Error ? err.message : String(err)}`)
			}
		}

		const clearThreadTimers = (rt: ThreadRuntime) => {
			if (rt.minTimer !== undefined) {
				cancelTimer(rt.minTimer)
				rt.minTimer = undefined
			}
			if (rt.maxTimer !== undefined) {
				cancelTimer(rt.maxTimer)
				rt.maxTimer = undefined
			}
		}

		const setRuntime = (threadId: string, nextRt: ThreadRuntime) => {
			const existing = runtimes.get(threadId)
			if (existing) {
				clearThreadTimers(existing)
				runtimes.delete(threadId)
			} else if (runtimes.size >= MAX_TRACKED_THREADS) {
				const oldestKey = runtimes.keys().next().value
				if (oldestKey) {
					const oldest = runtimes.get(oldestKey)
					if (oldest) clearThreadTimers(oldest)
					runtimes.delete(oldestKey)
					store.deleteSync(`amp:${oldestKey}:main`)
				}
			}
			runtimes.set(threadId, nextRt)
			store.setSync(`amp:${threadId}:main`, nextRt.snapshot)
		}

		const persistSnapshot = (rt: ThreadRuntime) => {
			store.setSync(`amp:${rt.threadId}:main`, rt.snapshot)
		}

		const awaitWithTimeout = async (promise: Promise<void>, timeoutMs: number): Promise<void> => {
			let timeoutHandle: TimerHandle | undefined
			try {
				await Promise.race([
					promise,
					new Promise<void>((resolve) => {
						timeoutHandle = scheduleTimer(() => {
							timeoutHandle = undefined
							resolve()
						}, timeoutMs)
					}),
				])
			} finally {
				if (timeoutHandle !== undefined) {
					cancelTimer(timeoutHandle)
				}
			}
		}

		const writeAuditSafely = (
			threadId: string,
			action: 'disable' | 'reset_readonly_lock',
			source: 'env' | 'user-config' | 'manual-command',
		) => {
			void appendAuditRecord(
				{
					harness: 'amp',
					action,
					source,
					sessionId: threadId,
					nowMs: now(),
				},
				resolveEffectiveStateDir(),
			).catch((err) => {
				logSafe(`audit write failed: ${err instanceof Error ? err.message : String(err)}`)
			})
		}

		const shouldPublishStatus = (
			rt: ThreadRuntime,
			phase: LiveCardPhase,
			endStatus?: 'done' | 'error' | 'cancelled',
		): boolean => {
			const snap = rt.snapshot
			if (snap.enforcementMode === 'disabled') {
				if (snap.disabledSource === 'manual-command') return true
				if (hasExplicitDisplayTrigger(snap) || rt.statusPublishCount > 0) return true
				return false
			}
			if (hasExplicitDisplayTrigger(snap)) return true
			if (isCircuitBroken(snap) || snap.readonlyBreakCount > 0 || phase === 'spin_warning') {
				return true
			}
			if (endStatus !== undefined) {
				return rt.statusPublishCount > 0 || snap.toolCalls > 0
			}
			return snap.toolCalls > 0
		}

		const applyModelInfo = (
			rt: ThreadRuntime,
			info: ThreadModelInfo,
			source: 'agent' | 'status',
		) => {
			let nextModel = rt.snapshot.model
			let nextEffort = rt.snapshot.reasoningEffort

			if (info.model) {
				const incomingGeneric = isGenericAgentMode(info.model)
				const currentSpecific = Boolean(nextModel) && !isGenericAgentMode(nextModel)
				if (source === 'status') {
					if (!incomingGeneric || !currentSpecific) {
						nextModel = info.model
					}
				} else if (!nextModel || (!incomingGeneric && !currentSpecific)) {
					nextModel = info.model
				}
			}
			if (info.reasoningEffort) {
				if (source === 'status' || !nextEffort) {
					nextEffort = info.reasoningEffort
				}
			}

			if (nextModel !== rt.snapshot.model || nextEffort !== rt.snapshot.reasoningEffort) {
				const res = reduceEvent(
					rt.snapshot,
					{
						type: 'metadata.updated',
						nowMs: now(),
						harness: 'amp',
						sessionId: rt.threadId,
						turnId: rt.snapshot.turnId,
						model: nextModel,
						reasoningEffort: nextEffort,
					},
					rt.budgetConfig,
				)
				rt.snapshot = res.nextState
				persistSnapshot(rt)
			}
		}

		const triggerModelDiscovery = (
			rt: ThreadRuntime,
			ctx: HookContextLike | undefined,
			stage: 'start' | 'tool',
		) => {
			if (disposed || rt.snapshot.enforcementMode === 'disabled') return
			if (
				stage === 'tool' &&
				rt.snapshot.model &&
				!isGenericAgentMode(rt.snapshot.model) &&
				rt.snapshot.reasoningEffort
			) {
				return
			}

			const { threadId, turnSeq } = rt
			const isStillCurrent = () =>
				!disposed && runtimes.get(threadId) === rt && rt.turnSeq === turnSeq

			if (stage === 'start') {
				rt.modelDiscoveryStartedInTurn = true
				try {
					const agentPromise = ctx?.thread?.agent?.()
					if (agentPromise && typeof agentPromise.then === 'function') {
						void agentPromise
							.then((agent) => {
								if (!isStillCurrent()) return
								applyModelInfo(rt, extractModelInfoFromAgent(agent), 'agent')
							})
							.catch(() => {})
					}
				} catch {
					// Best-effort metadata discovery only.
				}
			}

			if (rt.modelLookupInFlight) return
			if (stage === 'tool' && rt.modelLookupRefreshedInTurn) return

			const callTool = ctx?.tools?.call
			if (typeof callTool !== 'function') return

			rt.modelLookupInFlight = true
			if (stage === 'tool') {
				rt.modelLookupRefreshedInTurn = true
			}

			try {
				const statusPromise = callTool('get_thread_status', { thread: threadId })
				if (statusPromise && typeof statusPromise.then === 'function') {
					const clearInFlight = () => {
						if (runtimes.get(threadId) === rt && rt.turnSeq === turnSeq) {
							rt.modelLookupInFlight = false
						}
					}
					void statusPromise.then(
						(result) => {
							clearInFlight()
							if (!isStillCurrent()) return
							applyModelInfo(rt, extractModelInfoFromThreadStatus(result), 'status')
						},
						() => {
							clearInFlight()
						},
					)
				} else {
					rt.modelLookupInFlight = false
				}
			} catch {
				rt.modelLookupInFlight = false
			}
		}

		const maybePublishLiveStatus = (
			rt: ThreadRuntime,
			ctx: HookContextLike | undefined,
			options: { force?: boolean; endStatus?: 'done' | 'error' | 'cancelled' } = {},
		): Promise<void> | undefined => {
			if (disposed) return undefined
			const callTool = ctx?.tools?.call
			if (typeof callTool !== 'function') return undefined

			const snap = rt.snapshot
			const currentNow =
				options.endStatus !== undefined && snap.endedAtMs !== null ? snap.endedAtMs : now()
			const phase = computeLivePhase(snap, currentNow)
			if (!shouldPublishStatus(rt, phase, options.endStatus)) return undefined

			const elapsedMs = Math.max(0, currentNow - snap.startedAtMs)
			const badge = formatModelBadge(snap.model, snap.reasoningEffort, rt.modelAliases)
			const statusDiagnosis = getEffectiveDiagnosis(snap)
			const effectiveReadonlyStreak =
				phase === 'circuit_break' && snap.readonlyLock
					? Math.max(snap.readonlyStreak, snap.readonlyLock.triggeredAtStreak)
					: snap.readonlyStreak
			const effectiveSameFile =
				phase === 'circuit_break' && snap.readonlyLock
					? Math.max(snap.sameFileRedundantMax, snap.readonlyLock.triggeredAtSameFileCount)
					: snap.sameFileRedundantMax

			const statusText = formatLiveCardStatus({
				model: snap.model,
				reasoningEffort: snap.reasoningEffort,
				modelAliases: rt.modelAliases,
				elapsedMs,
				minMs: snap.budget.minMs,
				maxMs: snap.budget.maxMs,
				readonlyStreak: effectiveReadonlyStreak,
				maxReadonly: snap.budget.maxReadonly,
				sameFileRedundantMax: effectiveSameFile,
				maxSameFileReads: snap.budget.maxSameFileReads,
				phase,
				diagnosis: statusDiagnosis,
				enforcementMode: snap.enforcementMode,
				disabledSource: snap.disabledSource,
			})

			if (!statusText) return undefined
			if (statusText === rt.lastPublishedStatus || statusText === rt.pendingStatusText) {
				rt.pendingUrgentStatusPublish = false
				return undefined
			}

			const isInitialAttempt = rt.lastStatusAttemptAt === null
			const phaseChanged =
				rt.lastAttemptedPhase !== null ? phase !== rt.lastAttemptedPhase : phase !== 'running'
			const badgeChanged = !isInitialAttempt && badge !== null && badge !== rt.lastAttemptedBadge
			const isUrgent =
				Boolean(options.force) ||
				rt.pendingUrgentStatusPublish ||
				options.endStatus !== undefined ||
				isInitialAttempt ||
				phaseChanged ||
				badgeChanged

			if (
				!isUrgent &&
				rt.lastStatusAttemptAt !== null &&
				currentNow - rt.lastStatusAttemptAt < statusRefreshIntervalMs
			) {
				return undefined
			}

			const { threadId, turnSeq } = rt
			const seq = ++rt.statusPublishSeq
			rt.pendingUrgentStatusPublish = false
			rt.lastStatusAttemptAt = currentNow
			rt.lastAttemptedPhase = phase
			rt.lastAttemptedBadge = badge
			rt.pendingStatusText = statusText

			try {
				const rawPromise = callTool('set_thread_status', { status: statusText })
				if (!rawPromise || typeof rawPromise.then !== 'function') {
					if (seq === rt.statusPublishSeq) {
						rt.lastPublishedStatus = statusText
						rt.lastPublishedPhase = phase
						rt.lastPublishedBadge = badge
						rt.statusPublishCount += 1
						if (rt.pendingStatusText === statusText) {
							rt.pendingStatusText = null
						}
					}
					return undefined
				}
				return rawPromise
					.then(() => {
						if (
							disposed ||
							runtimes.get(threadId) !== rt ||
							rt.turnSeq !== turnSeq ||
							seq !== rt.statusPublishSeq
						) {
							return
						}
						rt.lastPublishedStatus = statusText
						rt.lastPublishedPhase = phase
						rt.lastPublishedBadge = badge
						rt.statusPublishCount += 1
						if (rt.pendingStatusText === statusText) {
							rt.pendingStatusText = null
						}
					})
					.catch((err) => {
						if (
							disposed ||
							runtimes.get(threadId) !== rt ||
							rt.turnSeq !== turnSeq ||
							seq !== rt.statusPublishSeq
						) {
							return
						}
						if (rt.pendingStatusText === statusText) {
							rt.pendingStatusText = null
						}
						logSafe(
							`failed to update live thread status (${threadId}): ${err instanceof Error ? err.message : String(err)}`,
						)
					})
			} catch (err) {
				if (seq === rt.statusPublishSeq && rt.pendingStatusText === statusText) {
					rt.pendingStatusText = null
				}
				logSafe(
					`failed to update live thread status (${threadId}): ${err instanceof Error ? err.message : String(err)}`,
				)
				return undefined
			}
		}

		const awaitPendingParentLookup = async (rt: ThreadRuntime): Promise<void> => {
			const pending = rt.parentLookupPromise
			if (!pending || rt.snapshot.parentRef) return
			await awaitWithTimeout(pending, parentLookupTimeoutMs)
		}

		const trackPendingAlert = (rt: ThreadRuntime, promise: Promise<void>) => {
			rt.pendingAlerts.add(promise)
			void promise.finally(() => {
				rt.pendingAlerts.delete(promise)
			})
		}

		const awaitPendingAlerts = async (rt: ThreadRuntime): Promise<void> => {
			if (rt.pendingAlerts.size === 0) return
			let timeoutHandle: TimerHandle | undefined
			let timedOut = false
			try {
				await Promise.race([
					Promise.allSettled([...rt.pendingAlerts]),
					new Promise<void>((resolve) => {
						timeoutHandle = scheduleTimer(() => {
							timeoutHandle = undefined
							timedOut = true
							resolve()
						}, alertFlushTimeoutMs)
					}),
				])
			} finally {
				if (timeoutHandle !== undefined) {
					cancelTimer(timeoutHandle)
				}
			}
			if (timedOut && rt.pendingAlerts.size > 0) {
				const errMsg = `alert flush timed out after ${alertFlushTimeoutMs}ms (${rt.pendingAlerts.size} pending)`
				rt.parentAlertErrors.push(errMsg)
				logSafe(`${errMsg} for ${rt.threadId}`)
			}
		}

		const sendParentAlertOnce = async (
			rt: ThreadRuntime,
			effect: Extract<EngineEffect, { type: 'parent.alert' }>,
		): Promise<void> => {
			if (rt.snapshot.enforcementMode === 'disabled' || rt.attemptedAlerts.has(effect.checkpoint)) {
				return
			}
			rt.attemptedAlerts.add(effect.checkpoint)

			if (!rt.snapshot.parentRef && rt.parentLookupPromise) {
				await awaitPendingParentLookup(rt)
			}

			const parentId = rt.snapshot.parentRef
			if (!parentId || parentId === rt.threadId) {
				logSafe(
					`skipped parent alert (${effect.checkpoint}) for ${rt.threadId}: parentThreadId unresolved`,
				)
				return
			}

			const content = renderParentAlertMessage(effect, rt.threadId, rt.resolvedLocale)

			try {
				const parentThread = amp.threads?.get?.(parentId as ThreadID)
				if (!parentThread?.appendUserMessage) {
					const errMsg = `parent thread handle unavailable for ${parentId} (${effect.checkpoint})`
					rt.parentAlertErrors.push(errMsg)
					logSafe(`failed to notify parent ${parentId} (${effect.checkpoint}): ${errMsg}`)
					return
				}
				await parentThread.appendUserMessage({ type: 'user-message', content }, { steer: false })
				if (!rt.snapshot.sentAlerts.includes(effect.checkpoint)) {
					rt.snapshot.sentAlerts.push(effect.checkpoint)
					persistSnapshot(rt)
				}
			} catch (err) {
				const detail = sanitizeLogText(err instanceof Error ? err.message : String(err), 140)
				rt.parentAlertErrors.push(`${effect.checkpoint} -> ${parentId}: ${detail}`)
				logSafe(`failed to notify parent ${parentId} (${effect.checkpoint}): ${detail}`)
			}
		}

		const dispatchSideEffects = (
			rt: ThreadRuntime,
			effects: EngineEffect[],
			ctx: HookContextLike | undefined,
			options: { inTimer?: boolean; endStatus?: 'done' | 'error' | 'cancelled' } = {},
		): {
			finalStatusPromise?: Promise<void>
			rejectEffect?: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }>
			reminderEffect?: Extract<EngineEffect, { type: 'reminder.inject' }>
		} => {
			let rejectEffect: Extract<EngineEffect, { type: 'tool.decision'; action: 'reject' }> | undefined
			let reminderEffect: Extract<EngineEffect, { type: 'reminder.inject' }> | undefined
			let urgentStatus = false
			let hasStatusChange = false

			for (const eff of effects) {
				if (eff.type === 'tool.decision' && eff.action === 'reject') {
					rejectEffect = eff
				} else if (eff.type === 'reminder.inject') {
					reminderEffect = eff
				} else if (eff.type === 'parent.alert') {
					trackPendingAlert(rt, sendParentAlertOnce(rt, eff))
				} else if (eff.type === 'status.changed') {
					hasStatusChange = true
					if (eff.urgent) urgentStatus = true
				}
			}

			syncStatusItem(
				rt,
				options.endStatus !== undefined ? { ended: true, status: options.endStatus } : {},
			)

			let finalStatusPromise: Promise<void> | undefined
			if (options.inTimer) {
				// Never call set_thread_status from setTimeout; defer flush to the next active hook.
				if (urgentStatus) {
					rt.pendingUrgentStatusPublish = true
				}
			} else if (hasStatusChange || options.endStatus !== undefined || rt.pendingUrgentStatusPublish) {
				finalStatusPromise = maybePublishLiveStatus(rt, ctx, {
					force: urgentStatus || options.endStatus !== undefined,
					endStatus: options.endStatus,
				})
			}

			return { finalStatusPromise, rejectEffect, reminderEffect }
		}

		const createFreshRuntime = (
			threadId: string,
			prompt: string,
			turnSeq: number,
			turnId: string,
			prevRt?: ThreadRuntime,
		): { runtime: ThreadRuntime; effects: EngineEffect[] } => {
			const settings = loadCurrentSettings(threadId)
			const extractedParent = extractAmpParentThreadId(prompt, threadId)
			const event: CanonicalEvent = {
				type: 'turn.start',
				nowMs: now(),
				harness: 'amp',
				sessionId: threadId,
				turnId,
				prompt,
				parentRef: extractedParent,
			}
			const { nextState, effects } = reduceEvent(
				prevRt?.snapshot ?? null,
				event,
				settings.budgetConfig,
			)
			const resolvedLocale: ResolvedLocale = resolveLocale(
				settings.locale,
				nextState.budget.detectedLocale,
			)
			const runtime: ThreadRuntime = {
				threadId,
				turnSeq,
				snapshot: nextState,
				budgetConfig: settings.budgetConfig,
				localeSetting: settings.locale,
				resolvedLocale,
				modelAliases: settings.modelAliases,
				attemptedAlerts: new Set(),
				parentAlertErrors: [],
				pendingAlerts: new Set(),
				parentLookupPromise: null,
				disableAuditLogged: false,
				modelDiscoveryStartedInTurn: false,
				modelLookupInFlight: false,
				modelLookupRefreshedInTurn: false,
				lastStatusAttemptAt: null,
				lastAttemptedPhase: null,
				lastAttemptedBadge: null,
				lastPublishedStatus: null,
				lastPublishedPhase: null,
				lastPublishedBadge: null,
				pendingStatusText: null,
				pendingUrgentStatusPublish: false,
				statusPublishSeq: 0,
				statusPublishCount: 0,
			}
			return { runtime, effects }
		}

		const getOrInitRuntime = (threadId: string): ThreadRuntime => {
			const existing = runtimes.get(threadId)
			if (existing) return existing
			const { runtime } = createFreshRuntime(threadId, '', 1, '1')
			setRuntime(threadId, runtime)
			return runtime
		}

		amp.on('agent.start', (event, ctx) => {
			const threadId = event.thread.id
			const prev = runtimes.get(threadId)
			const turnSeq = (prev?.turnSeq ?? 0) + 1
			const turnId = typeof event.id === 'string' && event.id.trim() ? event.id : String(turnSeq)

			const { runtime: rt, effects } = createFreshRuntime(
				threadId,
				event.message,
				turnSeq,
				turnId,
				prev,
			)
			setRuntime(threadId, rt)

			const hookCtx = ctx as HookContextLike | undefined

			if (rt.snapshot.enforcementMode === 'disabled') {
				if (rt.snapshot.disabledSource && !rt.disableAuditLogged) {
					rt.disableAuditLogged = true
					writeAuditSafely(threadId, 'disable', rt.snapshot.disabledSource)
				}
				syncStatusItem(rt)
				if (shouldPublishStatus(rt, computeLivePhase(rt.snapshot, now()))) {
					void maybePublishLiveStatus(rt, hookCtx, { force: true })
				}
				return {}
			}

			// Optional best-effort parentThreadID discovery via current thread context if prompt omitted parent.
			if (!rt.snapshot.parentRef) {
				try {
					const rawParentPromise = ctx?.thread?.parentThreadID?.()
					if (rawParentPromise && typeof rawParentPromise.then === 'function') {
						const lookup = rawParentPromise
							.then((parentId) => {
								if (
									!disposed &&
									runtimes.get(threadId) === rt &&
									rt.turnSeq === turnSeq &&
									parentId &&
									parentId !== threadId &&
									!rt.snapshot.parentRef
								) {
									const updated = reduceEvent(
										rt.snapshot,
										{
											type: 'metadata.updated',
											nowMs: now(),
											harness: 'amp',
											sessionId: threadId,
											turnId: rt.snapshot.turnId,
											parentRef: parentId,
										},
										rt.budgetConfig,
									)
									rt.snapshot = updated.nextState
									persistSnapshot(rt)
								}
							})
							.catch((err) => {
								logSafe(
									`parentThreadID() lookup failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
								)
							})
							.finally(() => {
								if (rt.parentLookupPromise === lookup) {
									rt.parentLookupPromise = null
								}
							})
						rt.parentLookupPromise = lookup
					}
				} catch (err) {
					logSafe(
						`parentThreadID() threw synchronously for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
					)
				}
			}

			syncStatusItem(rt)
			if (hasTimeBudget(rt.snapshot.budget) && isForegroundThread(threadId)) {
				void notifySafely(
					ctx,
					renderTurnStartNotice(rt.snapshot.budget, rt.snapshot.enforcementMode, rt.resolvedLocale),
				)
			}

			if (hasExplicitDisplayTrigger(rt.snapshot)) {
				triggerModelDiscovery(rt, hookCtx, 'start')
				dispatchSideEffects(rt, effects, hookCtx)
			}

			if (rt.snapshot.budget.minMs !== null && rt.snapshot.budget.minMs > 0) {
				rt.minTimer = scheduleTimer(() => {
					rt.minTimer = undefined
					if (disposed || !rt.snapshot.activeTurn || rt.turnSeq !== turnSeq) return
					const res = evaluateWallClockCheckpoints(rt.snapshot, now())
					rt.snapshot = res.nextState
					persistSnapshot(rt)
					dispatchSideEffects(rt, res.effects, undefined, { inTimer: true })
				}, rt.snapshot.budget.minMs)
			}

			if (rt.snapshot.budget.maxMs !== null && rt.snapshot.budget.maxMs > 0) {
				rt.maxTimer = scheduleTimer(() => {
					rt.maxTimer = undefined
					if (disposed || !rt.snapshot.activeTurn || rt.turnSeq !== turnSeq) return
					const res = evaluateWallClockCheckpoints(rt.snapshot, now())
					rt.snapshot = res.nextState
					persistSnapshot(rt)
					dispatchSideEffects(rt, res.effects, undefined, { inTimer: true })
				}, rt.snapshot.budget.maxMs)
			}

			return {}
		})

		const flushPendingDisabledStatus = (
			rt: ThreadRuntime,
			hookCtx: HookContextLike | undefined,
			endStatus?: 'done' | 'error' | 'cancelled',
		): Promise<void> | undefined => {
			if (!rt.pendingUrgentStatusPublish) return undefined
			if (typeof hookCtx?.tools?.call !== 'function') return undefined
			const publishPromise = maybePublishLiveStatus(rt, hookCtx, {
				force: true,
				endStatus,
			})
			rt.pendingUrgentStatusPublish = false
			return publishPromise
		}

		amp.on('tool.call', (event, ctx) => {
			if (event.calledByPlugin) {
				return { action: 'allow' }
			}

			const rt = getOrInitRuntime(event.thread.id)
			const hookCtx = ctx as HookContextLike | undefined
			if (rt.snapshot.enforcementMode === 'disabled') {
				void flushPendingDisabledStatus(rt, hookCtx)
				return { action: 'allow' }
			}

			triggerModelDiscovery(rt, hookCtx, rt.modelDiscoveryStartedInTurn ? 'tool' : 'start')

			const toFilePath = (uri: URI): string => {
				try {
					return normalizeFilePath(amp.helpers.filePathFromURI(uri))
				} catch {
					return normalizeFilePath(uri.toString())
				}
			}
			const stringUriToPath = (rawUri: string): string => {
				try {
					return amp.helpers.filePathFromURI(rawUri as unknown as URI)
				} catch {
					return rawUri.replace(/^file:\/\//, '')
				}
			}

			const shell = amp.helpers.shellCommandFromToolCall(event)
			const modifiedURIs = amp.helpers.filesModifiedByToolCall(event) ?? []
			const modifiedFromURIs = modifiedURIs
				.map((uri) => toFilePath(uri))
				.filter((p) => p.length > 0)
			const modifiedFromInput = extractModifiedPathsFromInput(
				event.tool,
				event.input,
				stringUriToPath,
			)
			const modifiedFilePaths = [...new Set([...modifiedFromURIs, ...modifiedFromInput])]
			const toolCategory = classifyToolCall({
				tool: event.tool,
				shellCommand: shell?.command ?? null,
				modifiedFilesCount: modifiedFilePaths.length,
			})
			const readTarget = extractReadTarget({
				tool: event.tool,
				input: event.input,
				shellCommand: shell?.command,
				filePathFromURI: stringUriToPath,
			})

			const res = reduceEvent(
				rt.snapshot,
				{
					type: 'tool.before',
					nowMs: now(),
					harness: 'amp',
					sessionId: rt.threadId,
					turnId: rt.snapshot.turnId,
					tool: {
						toolUseId: event.toolUseID,
						rawToolName: event.tool,
						shellCommand: shell?.command ?? null,
						modifiedFilePaths,
						modifiesUnknownFiles: toolCategory === 'write' && modifiedFilePaths.length === 0,
						readTarget,
					},
				},
				rt.budgetConfig,
			)

			rt.snapshot = res.nextState
			persistSnapshot(rt)

			const { rejectEffect } = dispatchSideEffects(rt, res.effects, hookCtx)

			if (rejectEffect) {
				return {
					action: 'reject-and-continue',
					message: renderRejectionMessage(rejectEffect, rt.resolvedLocale),
				}
			}
			return { action: 'allow' }
		})

		amp.on('tool.result', (event, ctx) => {
			if (event.calledByPlugin) return

			const rt = runtimes.get(event.thread.id)
			if (!rt) return
			const hookCtx = ctx as HookContextLike | undefined
			if (rt.snapshot.enforcementMode === 'disabled') {
				void flushPendingDisabledStatus(rt, hookCtx)
				return
			}

			triggerModelDiscovery(rt, hookCtx, 'tool')

			const shell = amp.helpers.shellCommandFromToolCall(event)
			const modifiedURIs = amp.helpers.filesModifiedByToolCall(event) ?? []
			const modifiedFilePaths = modifiedURIs
				.map((uri) => {
					try {
						return normalizeFilePath(amp.helpers.filePathFromURI(uri))
					} catch {
						return normalizeFilePath(uri.toString())
					}
				})
				.filter((p) => p.length > 0)

			const res = reduceEvent(
				rt.snapshot,
				{
					type: 'tool.after',
					nowMs: now(),
					harness: 'amp',
					sessionId: rt.threadId,
					turnId: rt.snapshot.turnId,
					tool: {
						toolUseId: event.toolUseID,
						rawToolName: event.tool,
						shellCommand: shell?.command ?? null,
						modifiedFilePaths,
					},
					status: event.status,
					exitCode: shell?.command ? getShellExitCode(event.output) : null,
					errorText: typeof event.error === 'string' ? event.error : null,
					outputText: extractTextFromToolOutput(event.output),
				},
				rt.budgetConfig,
			)

			rt.snapshot = res.nextState
			persistSnapshot(rt)

			const { reminderEffect } = dispatchSideEffects(rt, res.effects, hookCtx)

			if (reminderEffect) {
				const reminderText = renderReminderMessage(reminderEffect, rt.resolvedLocale)
				const modified = appendReminderToToolResult(event, reminderText)
				if (modified) {
					return modified
				}
			}
		})

		amp.on('agent.end', async (event, ctx) => {
			const rt = runtimes.get(event.thread.id)
			if (!rt) return

			clearThreadTimers(rt)
			const finishedAt = now()

			const res = reduceEvent(
				rt.snapshot,
				{
					type: 'turn.end',
					nowMs: finishedAt,
					harness: 'amp',
					sessionId: rt.threadId,
					turnId: rt.snapshot.turnId,
					status: event.status,
				},
				rt.budgetConfig,
			)
			rt.snapshot = res.nextState
			persistSnapshot(rt)

			const snap = rt.snapshot
			const actualMs = Math.max(0, finishedAt - snap.startedAtMs)
			const hookCtx = ctx as HookContextLike | undefined

			if (snap.enforcementMode === 'disabled') {
				const finalDisabledPromise = flushPendingDisabledStatus(rt, hookCtx, event.status)
				if (finalDisabledPromise) {
					await awaitWithTimeout(finalDisabledPromise, statusPublishTimeoutMs)
				}
				syncStatusItem(rt, { ended: true, status: event.status })
				return
			}

			const effectiveDiagnosis = getEffectiveDiagnosis(snap)
			const { finalStatusPromise } = dispatchSideEffects(rt, res.effects, hookCtx, {
				endStatus: event.status,
			})

			await Promise.all([
				awaitPendingAlerts(rt),
				finalStatusPromise
					? awaitWithTimeout(finalStatusPromise, statusPublishTimeoutMs)
					: Promise.resolve(),
			])

			syncStatusItem(rt, { ended: true, status: event.status })
			const shouldSurfaceUi =
				isForegroundThread(rt.threadId) &&
				(hasTimeBudget(snap.budget) || snap.timeLocked || snap.readonlyBreakCount > 0)
			if (shouldSurfaceUi) {
				await notifySafely(
					ctx,
					renderTurnEndNotice(
						{
							budget: snap.budget,
							actualMs,
							status: event.status,
							toolCalls: snap.toolCalls,
							writeCalls: snap.writeCalls,
							diagnosis: effectiveDiagnosis,
							earlyFinishWarning: snap.earlyFinishWarning,
							timeLocked: snap.timeLocked,
							readonlyBreakCount: snap.readonlyBreakCount,
						},
						rt.resolvedLocale,
					),
				)
			}

			try {
				const stateDir = resolveEffectiveStateDir()
				const salt = await getOrCreateInstallSalt(stateDir)
				const workspaceRaw = amp.system?.workspaceRoot?.toString() ?? 'unknown'
				const entry: LedgerEntryV2 = {
					schemaVersion: 2,
					ts: new Date(finishedAt).toISOString(),
					harness: 'amp',
					workspaceHash: hashWithInstallSalt(salt, workspaceRaw),
					sessionHash: hashWithInstallSalt(salt, `amp:${rt.threadId}`),
					agentId: snap.agentId,
					taskKind: snap.budget.readOnlyTask ? 'readonly' : 'standard',
					profile: rt.budgetConfig.profile,
					enforcementMode: snap.enforcementMode,
					modelFamily: normalizeModelShortName(snap.model, rt.modelAliases),
					reasoningEffort: snap.reasoningEffort,
					minMs: snap.budget.minMs,
					maxMs: snap.budget.maxMs,
					actualMs,
					toolCalls: snap.toolCalls,
					writeCalls: snap.writeCalls,
					readonlyCalls: snap.readonlyCalls,
					readonlyStreakMax: snap.readonlyStreakMax,
					sameFileRedundantMax: snap.sameFileRedundantMax,
					buildTestFailures: snap.errors.buildTestFailures,
					diagnosis: effectiveDiagnosis,
					earlyFinishWarning: snap.earlyFinishWarning,
					status: event.status,
					timeLocked: snap.timeLocked,
					readonlyBreakCount: snap.readonlyBreakCount,
					readonlyRecoveryCount: snap.readonlyRecoveryCount,
					droppedStaleEvents: snap.droppedStaleEvents,
					droppedLockTimeouts: snap.droppedLockTimeouts,
					parentAlertsSent: [...snap.sentAlerts],
				}
				await appendLedgerEntry(entry, stateDir)
			} catch (err) {
				logSafe(
					`failed to append ledger JSONL: ${err instanceof Error ? err.message : String(err)}`,
				)
			}
		})

		amp.onDispose(() => {
			disposed = true
			try {
				activeThreadSub?.unsubscribe?.()
			} catch {
				// Ignore cleanup errors.
			}
			activeThreadSub = undefined
			try {
				configSub?.unsubscribe?.()
			} catch {
				// Ignore cleanup errors.
			}
			configSub = undefined
			hideStatusItem()
			for (const rt of runtimes.values()) {
				clearThreadTimers(rt)
				rt.snapshot.activeTurn = false
			}
			runtimes.clear()
			store.clear()
		})

		amp.registerCommand(
			'task-budget.status',
			{
				title: 'Show Status',
				category: 'Task Budget',
				description:
					'Show current thread task budget, profile, dual-lock counters, live card status, and local ledger path',
			},
			async (ctx) => {
				const threadId = ctx.thread?.id ?? amp.activeThread?.current?.id ?? null
				const rt = threadId ? runtimes.get(threadId) : undefined
				const settings = threadId ? loadCurrentSettings(threadId) : loadCurrentSettings('default')
				const message = renderStatusReport({
					threadId,
					ledgerPath: ledgerPath(),
					profile: rt?.budgetConfig.profile ?? settings.budgetConfig.profile,
					localeSetting: rt?.localeSetting ?? settings.locale,
					modelAliases: rt?.modelAliases ?? settings.modelAliases,
					state: rt
						? {
								budget: rt.snapshot.budget,
								enforcementMode: rt.snapshot.enforcementMode,
								disabledSource: rt.snapshot.disabledSource,
								parentRef: rt.snapshot.parentRef,
								startedAtMs: rt.snapshot.startedAtMs,
								endedAtMs: rt.snapshot.endedAtMs,
								toolCalls: rt.snapshot.toolCalls,
								writeCalls: rt.snapshot.writeCalls,
								readonlyStreak: rt.snapshot.readonlyStreak,
								readonlyStreakMax: rt.snapshot.readonlyStreakMax,
								sameFileRedundantMax: rt.snapshot.sameFileRedundantMax,
								buildTestFailures: rt.snapshot.errors.buildTestFailures,
								timeLocked: rt.snapshot.timeLocked,
								readonlyLock: rt.snapshot.readonlyLock,
								readonlyBreakCount: rt.snapshot.readonlyBreakCount,
								readonlyRecoveryCount: rt.snapshot.readonlyRecoveryCount,
								diagnosis: getEffectiveDiagnosis(rt.snapshot),
								earlyFinishWarning: rt.snapshot.earlyFinishWarning,
								minSnapshot: rt.snapshot.minSnapshot,
								sentAlerts: rt.snapshot.sentAlerts,
								parentAlertErrors: rt.parentAlertErrors,
								model: rt.snapshot.model,
								reasoningEffort: rt.snapshot.reasoningEffort,
								lastPublishedStatus: rt.lastPublishedStatus,
							}
						: undefined,
					nowMs: now(),
				})
				try {
					await ctx.ui.confirm({
						title: 'Task Budget Status',
						message,
						confirmButtonText: 'OK',
					})
				} catch {
					await notifySafely(ctx, message)
				}
			},
		)

		// Trusted human-only escape hatch: disable task-budget for current thread.
		amp.registerCommand(
			'task-budget:disable-thread',
			{
				title: 'Disable For Current Thread',
				category: 'Task Budget',
				description:
					'Disable task-budget guardrails for the active thread and record a local audit entry',
			},
			async (ctx) => {
				const threadId = ctx.thread?.id ?? amp.activeThread?.current?.id ?? null
				if (!threadId) {
					await notifySafely(ctx, '[task-budget] No active thread to disable.')
					return
				}
				manuallyDisabledThreads.add(threadId)
				const rt = runtimes.get(threadId)
				if (rt) {
					clearThreadTimers(rt)
					rt.budgetConfig = { ...rt.budgetConfig, disabledSource: 'manual-command' }
					rt.snapshot = {
						...rt.snapshot,
						enforcementMode: 'disabled',
						disabledSource: 'manual-command',
						timeLocked: false,
						readonlyLock: null,
						rev: rt.snapshot.rev + 1,
					}
					persistSnapshot(rt)
					rt.pendingUrgentStatusPublish = true
					syncStatusItem(rt, { assumeFocused: true })
				}
				try {
					await appendAuditRecord(
						{
							harness: 'amp',
							action: 'disable',
							source: 'manual-command',
							sessionId: threadId,
							nowMs: now(),
						},
						resolveEffectiveStateDir(),
					)
				} catch (err) {
					logSafe(`audit write failed: ${err instanceof Error ? err.message : String(err)}`)
				}
				await notifySafely(
					ctx,
					`[task-budget] Disabled guardrails for thread ${threadId} (disabled:manual-command).`,
				)
			},
		)

		// Trusted human-only escape hatch: reset read-only circuit lock for current thread.
		amp.registerCommand(
			'task-budget:reset-readonly-lock',
			{
				title: 'Reset Read-Only Lock',
				category: 'Task Budget',
				description:
					'Lift an active read-only circuit lock (including permanent locks) for the active thread and record a local audit entry',
			},
			async (ctx) => {
				const threadId = ctx.thread?.id ?? amp.activeThread?.current?.id ?? null
				if (!threadId) {
					await notifySafely(ctx, '[task-budget] No active thread to reset.')
					return
				}
				const rt = runtimes.get(threadId)
				if (!rt) {
					await notifySafely(ctx, '[task-budget] No active turn state for this thread.')
					return
				}
				rt.snapshot = {
					...rt.snapshot,
					readonlyLock: null,
					readonlyStreak: 0,
					readonlyRecoveryCount: 0,
					wrapupChecksUsedAfterBreak: 0,
					fileReads: invalidateFileReadsOnWrite(rt.snapshot.fileReads, undefined, true),
					rev: rt.snapshot.rev + 1,
				}
				persistSnapshot(rt)
				rt.pendingUrgentStatusPublish = true
				syncStatusItem(rt, { assumeFocused: true })
				try {
					await appendAuditRecord(
						{
							harness: 'amp',
							action: 'reset_readonly_lock',
							source: 'manual-command',
							sessionId: threadId,
							nowMs: now(),
						},
						resolveEffectiveStateDir(),
					)
				} catch (err) {
					logSafe(`audit write failed: ${err instanceof Error ? err.message : String(err)}`)
				}
				await notifySafely(
					ctx,
					`[task-budget] Reset read-only lock for thread ${threadId}.`,
				)
			},
		)
	}
}
