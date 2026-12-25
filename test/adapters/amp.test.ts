import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PluginAPI } from '@ampcode/plugin'
import {
	extractModelInfoFromAgent,
	extractModelInfoFromThreadStatus,
} from '../../src/adapters/amp/metadata'
import { extractAmpParentThreadId, stripThreadMessageMetadata } from '../../src/adapters/amp/parent'
import {
	type TaskBudgetAmpRuntimeDeps,
	createTaskBudgetAmpPlugin,
} from '../../src/adapters/amp/plugin'
import { MAX_THREAD_STATUS_WORDS, countStatusWords } from '../../src/format/status'
import { AUDIT_FILENAME, LEDGER_FILENAME } from '../../src/storage/ledger'

interface FakeTimer {
	id: number
	dueAt: number
	fn: () => void
	cleared: boolean
}

class FakeClock {
	nowMs = 1_000_000
	private nextId = 1
	timers: FakeTimer[] = []

	now = () => this.nowMs

	setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
		const id = this.nextId++
		this.timers.push({ id, dueAt: this.nowMs + ms, fn, cleared: false })
		return id as unknown as ReturnType<typeof setTimeout>
	}

	clearTimeout = (handle: ReturnType<typeof setTimeout>) => {
		const id = handle as unknown as number
		const found = this.timers.find((t) => t.id === id)
		if (found) found.cleared = true
	}

	advance(ms: number) {
		this.nowMs += ms
		while (true) {
			const due = this.timers
				.filter((t) => !t.cleared && t.dueAt <= this.nowMs)
				.sort((a, b) => a.dueAt - b.dueAt)[0]
			if (!due) break
			due.cleared = true
			due.fn()
		}
	}

	activeCount(): number {
		return this.timers.filter((t) => !t.cleared).length
	}
}

interface MockHarnessOptions {
	stateDir: string
	deps?: Partial<TaskBudgetAmpRuntimeDeps>
	interactive?: boolean
	initialActiveThreadId?: string | null
	configuration?: {
		get?: () => Promise<Record<string, unknown>>
		subscribe?: (observer: {
			next?: (value: Record<string, unknown>) => void
			error?: (err: unknown) => void
		}) => { unsubscribe: () => void }
	}
	parentMessageHandler?: (threadId: string, msg: { type: string; content: string }) => Promise<void>
	toolCallHandler?: (name: string, input: Record<string, unknown>) => Promise<unknown>
}

function createMockAmpHarness(opts: MockHarnessOptions) {
	const clock = new FakeClock()
	const handlers = new Map<string, (...args: unknown[]) => unknown>()
	const commands = new Map<string, (ctx: unknown) => Promise<void> | void>()
	const disposeCallbacks: Array<() => void> = []
	const logs: string[] = []
	const parentMessages: Array<{ parentId: string; content: string }> = []
	const toolRpcCalls: Array<{ name: string; input: Record<string, unknown> }> = []
	const notifications: string[] = []
	const confirmDialogs: Array<{ title: string; message: string }> = []

	let activeThreadId: string | null = opts.initialActiveThreadId ?? null
	let activeSubscriber: ((active: { id: string } | null) => void) | undefined
	let statusItemCreateCount = 0
	let statusItemUnsubscribedCount = 0
	const statusItemUpdates: Array<{ text: string; url?: string }> = []

	const ampMock = {
		logger: {
			log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
		},
		system: {
			cacheDirectory: path.join(opts.stateDir, 'cache'),
			workspaceRoot: { toString: () => 'file:///workspace/sample-project' },
		},
		configuration: opts.configuration ?? {
			get: async () => ({}),
			subscribe: () => ({ unsubscribe: () => {} }),
		},
		helpers: {
			shellCommandFromToolCall: (event: { tool?: string; input?: Record<string, unknown> }) => {
				if (event.tool === 'Bash' || event.tool === 'shell_command') {
					const cmd = (event.input?.cmd ?? event.input?.command) as string | undefined
					return cmd ? { command: cmd } : null
				}
				return null
			},
			filesModifiedByToolCall: (event: { tool?: string; input?: Record<string, unknown> }) => {
				if (event.tool === 'edit_file' || event.tool === 'create_file' || event.tool === 'write_file') {
					const p = (event.input?.path ?? event.input?.file_path) as string | undefined
					return p ? [{ toString: () => `file://${p}` }] : []
				}
				return []
			},
			filePathFromURI: (uri: { toString(): string }) => uri.toString().replace(/^file:\/\//, ''),
			isPluginUINotAvailableError: (err: Error) => err.message.includes('UI_NOT_AVAILABLE'),
		},
		activeThread: opts.interactive
			? {
					get current() {
						return activeThreadId ? { id: activeThreadId } : null
					},
					subscribe: (fn: (active: { id: string } | null) => void) => {
						activeSubscriber = fn
						return {
							unsubscribe: () => {
								activeSubscriber = undefined
							},
						}
					},
			  }
			: undefined,
		experimental: opts.interactive
			? {
					createStatusItem: () => {
						statusItemCreateCount += 1
						return {
							update: (item: { text: string; url?: string }) => {
								statusItemUpdates.push(item)
							},
							unsubscribe: () => {
								statusItemUnsubscribedCount += 1
							},
						}
					},
			  }
			: undefined,
		threads: {
			get: (id: string) => ({
				appendUserMessage: async (msg: { type: string; content: string }) => {
					if (opts.parentMessageHandler) {
						await opts.parentMessageHandler(id, msg)
					}
					parentMessages.push({ parentId: id, content: msg.content })
				},
			}),
		},
		on: (event: string, fn: (...args: unknown[]) => unknown) => {
			handlers.set(event, fn)
		},
		onDispose: (fn: () => void) => {
			disposeCallbacks.push(fn)
		},
		registerCommand: (id: string, _meta: unknown, fn: (ctx: unknown) => Promise<void> | void) => {
			commands.set(id, fn)
		},
	} as unknown as PluginAPI

	const register = createTaskBudgetAmpPlugin({
		now: clock.now,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		env: {},
		stateDir: opts.stateDir,
		...opts.deps,
	})
	register(ampMock)

	const makeCtx = (
		threadId: string,
		extra: {
			parentThreadID?: () => Promise<string | null>
			agent?: () => Promise<unknown>
			uiThrowsUnavailable?: boolean
		} = {},
	) => ({
		thread: {
			id: threadId,
			parentThreadID: extra.parentThreadID,
			agent: extra.agent,
		},
		tools: {
			call: async (name: string, input: Record<string, unknown>) => {
				toolRpcCalls.push({ name, input })
				if (opts.toolCallHandler) {
					return opts.toolCallHandler(name, input)
				}
				return {}
			},
		},
		ui: {
			notify: async (message: string) => {
				if (extra.uiThrowsUnavailable) throw new Error('UI_NOT_AVAILABLE')
				notifications.push(message)
			},
			confirm: async (dialog: { title: string; message: string }) => {
				if (extra.uiThrowsUnavailable) throw new Error('UI_NOT_AVAILABLE')
				confirmDialogs.push(dialog)
				return true
			},
		},
	})

	return {
		clock,
		handlers,
		commands,
		logs,
		parentMessages,
		toolRpcCalls,
		notifications,
		confirmDialogs,
		statusItemUpdates,
		getStatusItemCounts: () => ({
			created: statusItemCreateCount,
			unsubscribed: statusItemUnsubscribedCount,
		}),
		setActiveThread: (id: string | null) => {
			activeThreadId = id
			activeSubscriber?.(id ? { id } : null)
		},
		dispose: () => {
			for (const fn of disposeCallbacks) fn()
		},
		makeCtx,
	}
}

describe('Amp parent extraction & model metadata parsing', () => {
	test('strips Thread message metadata tail and enforces UUID-only bare IDs', () => {
		const validParent = 'T-11111111-2222-3333-4444-555555555555'
		const metadataSender = 'T-99999999-8888-7777-6666-555555555555'

		const withMeta = `Investigate issue.\nThread message metadata: this message was sent by Amp thread \`${metadataSender}\`. Call send_thread_message with thread \`${metadataSender}\`.`
		expect(stripThreadMessageMetadata(withMeta)).toBe('Investigate issue.')
		expect(extractAmpParentThreadId(withMeta)).toBeNull()

		expect(
			extractAmpParentThreadId(
				`[budget: min=5m, max=10m, parent=${validParent}] Do work`,
			),
		).toBe(validParent)

		expect(
			extractAmpParentThreadId(`完成后回传给父线程 ${validParent}。`),
		).toBe(validParent)

		expect(
			extractAmpParentThreadId(`Report back to parent thread ${validParent} when finished.`),
		).toBe(validParent)

		// Plain non-callback reference and short non-UUID bare IDs must NOT match.
		expect(extractAmpParentThreadId(`See related thread ${validParent} for context.`)).toBeNull()
		expect(extractAmpParentThreadId(`Report back to thread T-short-id`)).toBeNull()

		// Full callback positive & negative matrix (Chinese/English negations, informational refs, self-id, multi-metadata).
		const positiveCases = [
			`parent=${validParent} run task`,
			`parent=https://ampcode.com/threads/${validParent} run task`,
			`完成后汇报给父线程 https://ampcode.com/threads/${validParent}`,
			`向父线程 ${validParent} 发送结果`,
			`Send results to coordinator thread ${validParent}`,
			`Notify parent thread ${validParent} via send_thread_message`,
			`完成后回复至主线程 ${validParent}`,
		]
		for (const msg of positiveCases) {
			expect(extractAmpParentThreadId(msg, 'T-00000000-0000-0000-0000-000000000000')).toBe(
				validParent,
			)
		}

		const negativeCases = [
			`不要回传给父线程 ${validParent}`,
			`无需通知父线程 ${validParent}`,
			`不用向父线程 ${validParent} 汇报结果`,
			`Do not notify parent thread ${validParent}`,
			`Never send to thread ${validParent}`,
			`参考线程 ${validParent} 的实现细节`,
			`Compared with parent thread ${validParent} from yesterday`,
			`Report back to parent thread T-abc12345`,
			`parent=T-00000000-0000-0000-0000-000000000000 self-reference must be ignored`,
			`Task body only.\nThread message metadata: sent by ${metadataSender}\nThread message metadata: call send_thread_message with thread ${validParent}`,
		]
		for (const msg of negativeCases) {
			expect(extractAmpParentThreadId(msg, 'T-00000000-0000-0000-0000-000000000000')).toBeNull()
		}
		})

	test('extracts model and reasoningEffort from get_thread_status and ctx.thread.agent()', () => {
		expect(
			extractModelInfoFromThreadStatus({
				content: [{ text: JSON.stringify({ model: 'openai/gpt-5', reasoningEffort: 'high' }) }],
			}),
		).toEqual({ model: 'openai/gpt-5', reasoningEffort: 'high' })

		expect(
			extractModelInfoFromAgent({
				definition: { model: 'anthropic/claude-sonnet-4-5', reasoningEffort: 'medium' },
			}),
		).toEqual({ model: 'anthropic/claude-sonnet-4-5', reasoningEffort: 'medium' })
	})
})

describe('Amp adapter full lifecycle, live card, dual-lock, security & headless resilience', () => {
	let tmpDir: string

	beforeEach(async () => {
		tmpDir = await mkdtemp(path.join(os.tmpdir(), 'task-budget-amp-test-'))
	})

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true })
	})

	test('SECURITY: prompt & shell TASK_BUDGET_DISABLE=1 never bypasses; trusted env and human commands do + write audit.jsonl', async () => {
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict', defaultMaxReadonly: 2 } },
		})
		const tid = 'T-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
		const ctx = h.makeCtx(tid)

		// Prompt mentions TASK_BUDGET_DISABLE=1 -> MUST NOT disable guardrails!
		h.handlers.get('agent.start')!(
			{
				thread: { id: tid },
				id: 'msg-1',
				message: '[budget: max_readonly=2] Mention TASK_BUDGET_DISABLE=1 in docs',
			},
			ctx,
		)

		// Shell command containing TASK_BUDGET_DISABLE=1 -> MUST NOT bypass!
		const r1 = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'c1',
				tool: 'Bash',
				input: { cmd: 'echo TASK_BUDGET_DISABLE=1 && ls' },
			},
			ctx,
		) as { action: string }
		const r2 = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'c2',
				tool: 'Bash',
				input: { cmd: 'TASK_BUDGET_DISABLE=1 cat README.md' },
			},
			ctx,
		) as { action: string }
		const r3 = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'c3',
				tool: 'Bash',
				input: { cmd: 'TASK_BUDGET_DISABLE=1 ls' },
			},
			ctx,
		) as { action: string; message?: string }

		expect(r1.action).toBe('allow')
		expect(r2.action).toBe('allow')
		expect(r3.action).toBe('reject-and-continue')
		expect(r3.message).toContain('Circuit breaker blocked')

		// Trusted human-only escape hatch: reset-readonly-lock lifts the lock & writes audit record.
		await h.commands.get('task-budget:reset-readonly-lock')!(ctx)
		const afterReset = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'c4',
				tool: 'grep',
				input: { pattern: 'foo' },
			},
			ctx,
		) as { action: string }
		expect(afterReset.action).toBe('allow')

		// Trusted human-only escape hatch: disable-thread disables guardrails & shows disabled:manual-command.
		await h.commands.get('task-budget:disable-thread')!(ctx)
		const auditRaw = await readFile(path.join(tmpDir, AUDIT_FILENAME), 'utf8')
		const auditLines = auditRaw.trim().split('\n').map((l) => JSON.parse(l))
		expect(auditLines.map((a) => a.action)).toEqual(['reset_readonly_lock', 'disable'])
		expect(auditLines[1].source).toBe('manual-command')
		expect(auditRaw).not.toContain(tid) // salted hash only

		// Trusted process env TASK_BUDGET_DISABLE=1 disables new harness instance and logs audit.
		const envHarness = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { env: { TASK_BUDGET_DISABLE: '1' } },
		})
		const envCtx = envHarness.makeCtx(tid)
		envHarness.handlers.get('agent.start')!(
			{ thread: { id: tid }, id: 'msg-env', message: '[budget: max_readonly=1] Run' },
			envCtx,
		)
		const envAllowed = envHarness.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'e1', tool: 'grep', input: {} },
			envCtx,
		) as { action: string }
		const envAllowed2 = envHarness.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'e2', tool: 'grep', input: {} },
			envCtx,
		) as { action: string }
		expect(envAllowed.action).toBe('allow')
		expect(envAllowed2.action).toBe('allow')

		// Live card on budgeted env-disabled turn explicitly discloses disabled:env
		const statusCalls = envHarness.toolRpcCalls.filter((c) => c.name === 'set_thread_status')
		expect(statusCalls.some((c) => String(c.input.status).includes('disabled:env'))).toBe(true)
	})

	test('dual-lock recovery transitions [BREAK] -> running, permanent lock stays [BREAK], and timeLocked stays [OVER] after writes', async () => {
		const parentId = 'T-11111111-1111-1111-1111-111111111111'
		const childId = 'T-22222222-2222-2222-2222-222222222222'
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict', maxReadonlyRecoveries: 1 } },
			toolCallHandler: async (name) => {
				if (name === 'get_thread_status') {
					return { model: 'openai/gpt-5', reasoningEffort: 'high' }
				}
				return {}
			},
		})
		const ctx = h.makeCtx(childId)

		h.handlers.get('agent.start')!(
			{
				thread: { id: childId },
				id: 'turn-1',
				message: `[budget: min=2m, max=10m, max_readonly=2, parent=${parentId}] Implement feature`,
			},
			ctx,
		)
		await Promise.resolve()

		// 3rd readonly call trips readonlyLock -> [BREAK]
		for (let i = 1; i <= 3; i++) {
			const res = h.handlers.get('tool.call')!(
				{ thread: { id: childId }, toolUseID: `r${i}`, tool: 'grep', input: {} },
				ctx,
			) as { action: string }
			expect(res.action).toBe(i <= 2 ? 'allow' : 'reject-and-continue')
		}

		const statusesAfterBreak = h.toolRpcCalls
			.filter((c) => c.name === 'set_thread_status')
			.map((c) => String(c.input.status))
		expect(statusesAfterBreak.some((s) => s.includes('[BREAK]'))).toBe(true)
		for (const s of statusesAfterBreak) {
			expect(countStatusWords(s)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
		}

		// Repeated rejection within 20s must NOT spam set_thread_status (no unconditional force: true).
		const countBeforeRepeat = statusesAfterBreak.length
		h.clock.advance(1_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: childId }, toolUseID: 'r4', tool: 'grep', input: {} },
			ctx,
		)
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			countBeforeRepeat,
		)

		// Lightweight wrap-up git status allowed (up to 2)
		const wrap1 = h.handlers.get('tool.call')!(
			{ thread: { id: childId }, toolUseID: 'g1', tool: 'Bash', input: { cmd: 'git status -sb' } },
			ctx,
		) as { action: string }
		expect(wrap1.action).toBe('allow')

		// Real write lifts recoverable readonlyLock -> immediate transition out of [BREAK] back to running!
		h.clock.advance(1_000)
		const write1 = h.handlers.get('tool.call')!(
			{
				thread: { id: childId },
				toolUseID: 'w1',
				tool: 'edit_file',
				input: { path: '/repo/src/app.ts' },
			},
			ctx,
		) as { action: string }
		expect(write1.action).toBe('allow')

		const latestAfterRecovery = h.toolRpcCalls
			.filter((c) => c.name === 'set_thread_status')
			.at(-1)?.input.status as string
		expect(latestAfterRecovery).not.toContain('[BREAK]')
		expect(latestAfterRecovery).toContain('ro:0/2')

		// Advance past max=10m -> maxTimer sets timeLocked & pendingUrgentStatusPublish (never calls set_thread_status in timer!).
		const countBeforeTimer = h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length
		h.clock.advance(10 * 60_000)
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			countBeforeTimer,
		)

		// Next active hook flushes [OVER] immediately, and writes never lift timeLocked.
		const writeAfterMax = h.handlers.get('tool.call')!(
			{
				thread: { id: childId },
				toolUseID: 'w2',
				tool: 'edit_file',
				input: { path: '/repo/src/app.ts' },
			},
			ctx,
		) as { action: string }
		expect(writeAfterMax.action).toBe('allow')
		const latestAfterMax = h.toolRpcCalls
			.filter((c) => c.name === 'set_thread_status')
			.at(-1)?.input.status as string
		expect(latestAfterMax).toContain('[OVER]')

		const blockedAfterWrite = h.handlers.get('tool.call')!(
			{ thread: { id: childId }, toolUseID: 'r-after-max', tool: 'grep', input: {} },
			ctx,
		) as { action: string }
		expect(blockedAfterWrite.action).toBe('reject-and-continue')

		await h.handlers.get('agent.end')!(
			{ thread: { id: childId }, id: 'turn-1', status: 'done', message: '', messages: [] },
			ctx,
		)

		// Parent received deduplicated circuit_break & max_exceeded alerts.
		expect(h.parentMessages.length).toBe(2)
		expect(h.clock.activeCount()).toBe(0)

		// Salted local JSONL ledger written without raw threadId.
		const ledgerRaw = await readFile(path.join(tmpDir, LEDGER_FILENAME), 'utf8')
		expect(ledgerRaw).toContain('"schemaVersion":2')
		expect(ledgerRaw).not.toContain(childId)
		expect(ledgerRaw).not.toContain(parentId)
	})

	test('live status resilience: calledByPlugin bypass, failed-attempt throttle, out-of-order seq guard, and 0-tool chat makes zero RPCs', async () => {
		let failNextSetStatus = true
		const deferredResolvers: Array<() => void> = []

		const h = createMockAmpHarness({
			stateDir: tmpDir,
			toolCallHandler: (name) => {
				if (name === 'set_thread_status') {
					if (failNextSetStatus) {
						failNextSetStatus = false
						return Promise.reject(new Error('network timeout'))
					}
					return new Promise<void>((resolve) => {
						deferredResolvers.push(resolve)
					})
				}
				return Promise.resolve({ model: 'openai/gpt-5', reasoningEffort: 'high' })
			},
		})

		// 1. 0-tool unbudgeted chat makes ZERO get_thread_status or set_thread_status RPCs!
		const chatId = 'T-33333333-3333-3333-3333-333333333333'
		const chatCtx = h.makeCtx(chatId)
		h.handlers.get('agent.start')!(
			{ thread: { id: chatId }, id: 'c1', message: 'What is a monad?' },
			chatCtx,
		)
		await h.handlers.get('agent.end')!(
			{ thread: { id: chatId }, id: 'c1', status: 'done', message: '', messages: [] },
			chatCtx,
		)
		expect(h.toolRpcCalls.length).toBe(0)

		// 2. Budgeted turn where initial set_thread_status rejects -> next tool within 20s stays throttled.
		const tid = 'T-44444444-4444-4444-4444-444444444444'
		const ctx = h.makeCtx(tid)
		h.handlers.get('agent.start')!(
			{ thread: { id: tid }, id: 't1', message: '[budget: max=15m, model=openai/gpt-5:high] Work' },
			ctx,
		)
		await Promise.resolve()
		await Promise.resolve()

		const setCountAfterFail = h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length
		expect(setCountAfterFail).toBe(1)

		// calledByPlugin event must be ignored completely (no counter increment, no RPC).
		const pluginSelfRes = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'self-1',
				tool: 'set_thread_status',
				input: { status: 'x' },
				calledByPlugin: true,
			},
			ctx,
		) as { action: string }
		expect(pluginSelfRes.action).toBe('allow')

		// Tool call 2s after failed publish stays throttled (< 20s).
		h.clock.advance(2_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 't1', tool: 'grep', input: {} },
			ctx,
		)
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			setCountAfterFail,
		)

		// Advance 25s -> publishes seq 2 (in-flight), then advance 25s -> publishes seq 3 (in-flight).
		h.clock.advance(25_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 't2', tool: 'grep', input: {} },
			ctx,
		)
		h.clock.advance(25_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 't3', tool: 'grep', input: {} },
			ctx,
		)
		expect(deferredResolvers.length).toBe(2)

		// Resolve seq 3 first, then stale seq 2 -> stale seq 2 must not overwrite lastPublishedStatus!
		const flushMicrotasks = async () => {
			for (let i = 0; i < 6; i++) await Promise.resolve()
		}
		deferredResolvers[1]!()
		await flushMicrotasks()
		deferredResolvers[0]!()
		await flushMicrotasks()

		await h.commands.get('task-budget.status')!(ctx)
		const statusDialog = h.confirmDialogs.at(-1)?.message ?? ''
		expect(statusDialog).toContain('ro:3/40')
		expect(statusDialog).toContain('Card Status:')
	})

	test('alertFlushTimeoutMs bounds hanging early_finish parent alert and interactive statusItem cleans up on thread switch & dispose', async () => {
		const parentId = 'T-55555555-5555-5555-5555-555555555555'
		const childId = 'T-66666666-6666-6666-6666-666666666666'
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			interactive: true,
			initialActiveThreadId: childId,
			deps: { alertFlushTimeoutMs: 500, userConfig: { locale: 'auto' } },
			parentMessageHandler: () => new Promise<void>(() => {}), // hangs forever
		})
		const ctx = h.makeCtx(childId, {
			parentThreadID: async () => parentId,
		})

		h.handlers.get('agent.start')!(
			{ thread: { id: childId }, id: 'm1', message: '[budget: min=6m, max=15m] 中文任务' },
			ctx,
		)
		expect(h.statusItemUpdates.length).toBeGreaterThan(0)
		expect(h.notifications.some((n) => n.includes('本回合预算'))).toBe(true)

		// Finish in 1m (< 50% of min=6m) -> triggers early_finish alert bounded by alertFlushTimeoutMs (500ms).
		h.clock.advance(60_000)
		const endPromise = h.handlers.get('agent.end')!(
			{ thread: { id: childId }, id: 'm1', status: 'done', message: '', messages: [] },
			ctx,
		) as Promise<void>
		await Promise.resolve()
		h.clock.advance(600)
		await endPromise

		// Switching to an untracked thread hides statusItem cleanly; switching back restores final state.
		h.setActiveThread('T-other')
		expect(h.getStatusItemCounts().unsubscribed).toBe(1)
		h.setActiveThread(childId)
		expect(h.statusItemUpdates.at(-1)?.text).toContain('偏快')

		// Dispose cleans up subscription and statusItem without throwing.
		h.dispose()
		expect(h.getStatusItemCounts().unsubscribed).toBe(2)
		})

		test('P1-1: effectiveDiagnosis stays consistent across reject, live card, Show Status, end notice, and JSONL for dual-switch flows', async () => {
		// Flow 1: readonly_loop -> write recovery -> same_file_limit (ends while locked by same_file_limit)
		const h1 = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict' } },
		})
		const tid1 = 'T-11111111-aaaa-4444-8888-111111111111'
		const ctx1 = h1.makeCtx(tid1)
		h1.handlers.get('agent.start')!(
			{
				thread: { id: tid1 },
				id: 'flow1-turn',
				message: '[budget: max_readonly=2, max_same_file_reads=1] Dual switch same_file',
			},
			ctx1,
		)
		for (let i = 1; i <= 3; i++) {
			h1.handlers.get('tool.call')!(
				{ thread: { id: tid1 }, toolUseID: `f1-ro-${i}`, tool: 'grep', input: {} },
				ctx1,
			)
		}
		// Write recovery lifts readonly_loop
		h1.handlers.get('tool.call')!(
			{
				thread: { id: tid1 },
				toolUseID: 'f1-w1',
				tool: 'edit_file',
				input: { path: '/repo/src/recovered.ts' },
			},
			ctx1,
		)
		// Trigger same_file_limit (3 whole-file reads -> base + 2 redundant > 1)
		let rejectMsg1 = ''
		for (let i = 1; i <= 3; i++) {
			const res = h1.handlers.get('tool.call')!(
				{
					thread: { id: tid1 },
					toolUseID: `f1-sf-${i}`,
					tool: 'read_file',
					input: { path: '/repo/src/hot.ts' },
				},
				ctx1,
			) as { action: string; message?: string }
			if (res.action === 'reject-and-continue') rejectMsg1 = res.message ?? ''
		}
		expect(rejectMsg1).toContain('diagnosis: repeated_file_reads')
		const card1 = h1.toolRpcCalls
			.filter((c) => c.name === 'set_thread_status')
			.at(-1)?.input.status as string
		expect(card1).toContain('[BREAK]')
		expect(card1).toContain('dup:')

		await h1.commands.get('task-budget.status')!(ctx1)
		const showStatus1 = h1.confirmDialogs.at(-1)?.message ?? ''
		expect(showStatus1).toContain('diagnosis=repeated_file_reads')

		await h1.handlers.get('agent.end')!(
			{ thread: { id: tid1 }, id: 'flow1-turn', status: 'done', message: '', messages: [] },
			ctx1,
		)
		expect(h1.notifications.at(-1) ?? '').toContain('diagnosis=repeated_file_reads')

		const ledger1Raw = await readFile(path.join(tmpDir, LEDGER_FILENAME), 'utf8')
		const ledger1 = JSON.parse(ledger1Raw.trim().split('\n').at(-1)!) as { diagnosis: string | null }
		expect(ledger1.diagnosis).toBe('repeated_file_reads')

		// Flow 2: readonly_loop -> write recovery -> max_exceeded (over_budget)
		const h2 = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict' } },
		})
		const tid2 = 'T-22222222-bbbb-4444-8888-222222222222'
		const ctx2 = h2.makeCtx(tid2)
		h2.handlers.get('agent.start')!(
			{
				thread: { id: tid2 },
				id: 'flow2-turn',
				message: '[budget: max=5m, max_readonly=2] Dual switch max_exceeded',
			},
			ctx2,
		)
		for (let i = 1; i <= 3; i++) {
			h2.handlers.get('tool.call')!(
				{ thread: { id: tid2 }, toolUseID: `f2-ro-${i}`, tool: 'grep', input: {} },
				ctx2,
			)
		}
		h2.handlers.get('tool.call')!(
			{
				thread: { id: tid2 },
				toolUseID: 'f2-w1',
				tool: 'edit_file',
				input: { path: '/repo/src/recovered.ts' },
			},
			ctx2,
		)
		h2.clock.advance(5 * 60_000 + 1_000)
		const rejOver = h2.handlers.get('tool.call')!(
			{ thread: { id: tid2 }, toolUseID: 'f2-over', tool: 'grep', input: {} },
			ctx2,
		) as { action: string; message?: string }
		expect(rejOver.action).toBe('reject-and-continue')
		expect(rejOver.message).toContain('diagnosis: over_budget')

		const card2 = h2.toolRpcCalls
			.filter((c) => c.name === 'set_thread_status')
			.at(-1)?.input.status as string
		expect(card2).toContain('[OVER]')

		await h2.commands.get('task-budget.status')!(ctx2)
		const showStatus2 = h2.confirmDialogs.at(-1)?.message ?? ''
		expect(showStatus2).toContain('diagnosis=over_budget')

		await h2.handlers.get('agent.end')!(
			{ thread: { id: tid2 }, id: 'flow2-turn', status: 'done', message: '', messages: [] },
			ctx2,
		)
		expect(h2.notifications.at(-1) ?? '').toContain('diagnosis=over_budget')

		const ledger2Raw = await readFile(path.join(tmpDir, LEDGER_FILENAME), 'utf8')
		const ledger2 = JSON.parse(ledger2Raw.trim().split('\n').at(-1)!) as { diagnosis: string | null }
		expect(ledger2.diagnosis).toBe('over_budget')
		})

		test('P1-2: warn-only and enforce phases honor 20s throttle and failure backoff on set_thread_status errors', async () => {
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict-if-explicit', defaultMaxReadonly: 2 } },
			toolCallHandler: (name) => {
				if (name === 'set_thread_status') {
					return Promise.reject(new Error('rpc unavailable'))
				}
				return Promise.resolve({})
			},
		})
		const tid = 'T-33333333-cccc-4444-8888-333333333333'
		const ctx = h.makeCtx(tid)
		// No explicit budget -> warn-only mode
		h.handlers.get('agent.start')!(
			{ thread: { id: tid }, id: 'wo-turn', message: 'Inspect codebase without budget' },
			ctx,
		)

		// Call 1 (running, initial attempt -> 1 RPC, fails)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'wo-1', tool: 'grep', input: {} },
			ctx,
		)
		await Promise.resolve()
		// Call 2 (still running within 20s -> throttled)
		h.clock.advance(1_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'wo-2', tool: 'grep', input: {} },
			ctx,
		)
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(1)

		// Call 3 (transitions running -> spin_warning -> 1 urgent attempt -> fails)
		h.clock.advance(1_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'wo-3', tool: 'grep', input: {} },
			ctx,
		)
		await Promise.resolve()
		const countAfterSpinTransition = h.toolRpcCalls.filter(
			(c) => c.name === 'set_thread_status',
		).length
		expect(countAfterSpinTransition).toBe(2)

		// Calls 4..9 over next 7 seconds (all remain spin_warning): MUST stay throttled (0 extra RPCs)!
		for (let i = 4; i <= 9; i++) {
			h.clock.advance(1_000)
			const res = h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: `wo-${i}`, tool: 'grep', input: {} },
				ctx,
			) as { action: string }
			expect(res.action).toBe('allow')
			await Promise.resolve()
		}
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			countAfterSpinTransition,
		)

		// After 20s backoff elapses, one retry is permitted.
		h.clock.advance(15_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'wo-10', tool: 'grep', input: {} },
			ctx,
		)
		await Promise.resolve()
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			countAfterSpinTransition + 1,
		)

		// Also verify enforce mode circuit_break & over_budget failure backoff within 20s.
		const tidEnf = 'T-33333333-dddd-4444-8888-333333333333'
		const ctxEnf = h.makeCtx(tidEnf)
		h.handlers.get('agent.start')!(
			{
				thread: { id: tidEnf },
				id: 'enf-turn',
				message: '[budget: max=1m, max_readonly=1] Enforce backoff',
			},
			ctxEnf,
		)
		await Promise.resolve()
		const baseEnfCount = h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length
		// 2nd readonly triggers circuit_break transition -> 1 attempt
		h.clock.advance(1_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tidEnf }, toolUseID: 'e-1', tool: 'grep', input: {} },
			ctxEnf,
		)
		h.clock.advance(1_000)
		h.handlers.get('tool.call')!(
			{ thread: { id: tidEnf }, toolUseID: 'e-2', tool: 'grep', input: {} },
			ctxEnf,
		)
		await Promise.resolve()
		const afterBreakCount = h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length
		expect(afterBreakCount).toBe(baseEnfCount + 1)
		// Repeated rejections within 20s remain throttled
		for (let i = 3; i <= 6; i++) {
			h.clock.advance(1_000)
			h.handlers.get('tool.call')!(
				{ thread: { id: tidEnf }, toolUseID: `e-${i}`, tool: 'grep', input: {} },
				ctxEnf,
			)
			await Promise.resolve()
		}
		expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
			afterBreakCount,
		)
		})

		test('P1-3: task-budget:disable-thread flushes disabled:manual-command live card once on next active hook then stays silent', async () => {
		// Verify flushing on tool.call, tool.result, and agent.end paths
		for (const flushHook of ['tool.call', 'tool.result', 'agent.end'] as const) {
			const subDir = path.join(tmpDir, `disable-${flushHook.replace('.', '-')}`)
			const h = createMockAmpHarness({
				stateDir: subDir,
				deps: { userConfig: { profile: 'strict' } },
			})
			const tid = `T-44444444-aaaa-4444-8888-00000000000${flushHook === 'tool.call' ? '1' : flushHook === 'tool.result' ? '2' : '3'}`
			const ctx = h.makeCtx(tid)
			h.handlers.get('agent.start')!(
				{
					thread: { id: tid },
					id: 't1',
					message: '[budget: max=5m, max_readonly=1, model=openai/gpt-5:high] Work',
				},
				ctx,
			)
			// Trip [BREAK]
			h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'r1', tool: 'grep', input: {} },
				ctx,
			)
			h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'r2', tool: 'grep', input: {} },
				ctx,
			)
			expect(
				String(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').at(-1)?.input.status),
			).toContain('[BREAK]')

			// Human disables guardrails mid-turn
			await h.commands.get('task-budget:disable-thread')!(ctx)
			const countBeforeFlush = h.toolRpcCalls.filter(
				(c) => c.name === 'set_thread_status',
			).length

			if (flushHook === 'tool.call') {
				const allowed = h.handlers.get('tool.call')!(
					{ thread: { id: tid }, toolUseID: 'r3', tool: 'grep', input: {} },
					ctx,
				) as { action: string }
				expect(allowed.action).toBe('allow')
			} else if (flushHook === 'tool.result') {
				h.handlers.get('tool.result')!(
					{ thread: { id: tid }, toolUseID: 'r1', tool: 'grep', input: {}, status: 'done' },
					ctx,
				)
			} else {
				await h.handlers.get('agent.end')!(
					{ thread: { id: tid }, id: 't1', status: 'done', message: '', messages: [] },
					ctx,
				)
			}

			const statuses = h.toolRpcCalls
				.filter((c) => c.name === 'set_thread_status')
				.map((c) => String(c.input.status))
			expect(statuses.length).toBe(countBeforeFlush + 1)
			const flushed = statuses.at(-1)!
			expect(flushed).toContain('disabled:manual-command')
			expect(countStatusWords(flushed)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)

			// Subsequent hooks remain completely silent (0 extra RPCs, 0 ledger writes)
			const countAfterFlush = statuses.length
			const allowMore = h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'r4', tool: 'grep', input: {} },
				ctx,
			) as { action: string }
			expect(allowMore.action).toBe('allow')
			h.handlers.get('tool.result')!(
				{ thread: { id: tid }, toolUseID: 'r4', tool: 'grep', input: {}, status: 'done' },
				ctx,
			)
			if (flushHook !== 'agent.end') {
				await h.handlers.get('agent.end')!(
					{ thread: { id: tid }, id: 't1', status: 'done', message: '', messages: [] },
					ctx,
				)
			}
			expect(h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').length).toBe(
				countAfterFlush,
			)
			await expect(readFile(path.join(subDir, LEDGER_FILENAME), 'utf8')).rejects.toThrow()
		}
		})

		test('P1-4: probes amp.configuration without activeThread, receives live updates, unsubscribes on dispose, and degrades silently on headless rejection', async () => {
		let observerNext: ((val: Record<string, unknown>) => void) | undefined
		let getCalls = 0
		let subscribeCalls = 0
		let unsubscribeCalls = 0

		// Non-interactive / Orb background thread (no activeThread)
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			interactive: false,
			configuration: {
				get: async () => {
					getCalls += 1
					return {
						profile: 'strict',
						defaultMaxReadonly: 2,
						modelAliases: { 'custom/orb-model': 'OrbM' },
					}
				},
				subscribe: (obs) => {
					subscribeCalls += 1
					observerNext = obs.next
					return {
						unsubscribe: () => {
							unsubscribeCalls += 1
						},
					}
				},
			},
		})

		// Flush microtasks for init get() -> apply -> subscribe()
		await Promise.resolve()
		await Promise.resolve()
		expect(getCalls).toBe(1)
		expect(subscribeCalls).toBe(1)

		// Unbudgeted prompt now enforces strict defaultMaxReadonly=2 from host config!
		const tid = 'T-55555555-aaaa-4444-8888-555555555555'
		const ctx = h.makeCtx(tid)
		h.handlers.get('agent.start')!(
			{ thread: { id: tid }, id: 'orb-1', message: 'Background orb task without explicit budget' },
			ctx,
		)
		const c1 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'o1', tool: 'grep', input: {} },
			ctx,
		) as { action: string }
		const c2 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'o2', tool: 'grep', input: {} },
			ctx,
		) as { action: string }
		const c3 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'o3', tool: 'grep', input: {} },
			ctx,
		) as { action: string }
		expect(c1.action).toBe('allow')
		expect(c2.action).toBe('allow')
		expect(c3.action).toBe('reject-and-continue')

		// Live config update via subscription updates threshold to 1 for next turn
		observerNext?.({
			profile: 'strict',
			defaultMaxReadonly: 1,
			modelAliases: { 'custom/orb-model': 'OrbM' },
		})
		h.handlers.get('agent.start')!(
			{
				thread: { id: tid },
				id: 'orb-2',
				message: '[budget: model=custom/orb-model:high] Second orb turn',
			},
			ctx,
		)
		const latestStatus = String(
			h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').at(-1)?.input.status,
		)
		expect(latestStatus).toContain('OrbM:high')
		expect(latestStatus).toContain('ro:0/1')

		h.dispose()
		expect(unsubscribeCalls).toBe(1)

		// Headless host where configuration.get() rejects (simulating `amp plugins exec`)
		let headlessSubscribeCalls = 0
		const headless = createMockAmpHarness({
			stateDir: tmpDir,
			interactive: false,
			configuration: {
				get: () => Promise.reject(new Error('No handler for configuration.get')),
				subscribe: () => {
					headlessSubscribeCalls += 1
					return { unsubscribe: () => {} }
				},
			},
		})
		await Promise.resolve()
		await Promise.resolve()
		expect(headlessSubscribeCalls).toBe(0)
		expect(headless.logs.length).toBe(0)
		})

		test('P1-5: apply_patch without explicit path invalidates fileReads and prevents false repeated_file_reads', () => {
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict' } },
		})
		const tid = 'T-66666666-aaaa-4444-8888-666666666666'
		const ctx = h.makeCtx(tid)
		h.handlers.get('agent.start')!(
			{
				thread: { id: tid },
				id: 'patch-turn',
				message: '[budget: max_same_file_reads=1] Edit with apply_patch',
			},
			ctx,
		)

		// Read target twice (1 base + 1 redundant = at limit 1)
		const r1 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'p-r1', tool: 'read_file', input: { path: '/repo/src/mod.ts' } },
			ctx,
		) as { action: string }
		const r2 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'p-r2', tool: 'read_file', input: { path: '/repo/src/mod.ts' } },
			ctx,
		) as { action: string }
		expect(r1.action).toBe('allow')
		expect(r2.action).toBe('allow')

		// Call apply_patch (no path field in input, filesModifiedByToolCall returns [])
		const patchRes = h.handlers.get('tool.call')!(
			{
				thread: { id: tid },
				toolUseID: 'p-w1',
				tool: 'apply_patch',
				input: { patch: '*** Begin Patch\n*** Update File: src/mod.ts\n*** End Patch' },
			},
			ctx,
		) as { action: string }
		expect(patchRes.action).toBe('allow')

		// Immediate re-read after apply_patch must be allowed (epoch reset), NOT blocked!
		const r3 = h.handlers.get('tool.call')!(
			{ thread: { id: tid }, toolUseID: 'p-r3', tool: 'read_file', input: { path: '/repo/src/mod.ts' } },
			ctx,
		) as { action: string }
		expect(r3.action).toBe('allow')
		})

		test('multi-thread interleaved concurrency keeps counters, locks, timers, and alerts strictly isolated', async () => {
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict' } },
		})
		const tidA = 'T-aaaaaaaa-1111-4444-8888-aaaaaaaaaaaa'
		const tidB = 'T-bbbbbbbb-2222-4444-8888-bbbbbbbbbbbb'
		const ctxA = h.makeCtx(tidA)
		const ctxB = h.makeCtx(tidB)

		h.handlers.get('agent.start')!(
			{ thread: { id: tidA }, id: 'turnA', message: '[budget: max=5m, max_readonly=1] Thread A' },
			ctxA,
		)
		h.handlers.get('agent.start')!(
			{ thread: { id: tidB }, id: 'turnB', message: '[budget: max=10m, max_readonly=4] Thread B' },
			ctxB,
		)

		// Interleave calls: A trips on 2nd readonly while B stays healthy through 4 readonly calls
		expect(
			(
				h.handlers.get('tool.call')!(
					{ thread: { id: tidA }, toolUseID: 'a1', tool: 'grep', input: {} },
					ctxA,
				) as { action: string }
			).action,
		).toBe('allow')
		expect(
			(
				h.handlers.get('tool.call')!(
					{ thread: { id: tidB }, toolUseID: 'b1', tool: 'grep', input: {} },
					ctxB,
				) as { action: string }
			).action,
		).toBe('allow')
		expect(
			(
				h.handlers.get('tool.call')!(
					{ thread: { id: tidA }, toolUseID: 'a2', tool: 'grep', input: {} },
					ctxA,
				) as { action: string }
			).action,
		).toBe('reject-and-continue')
		expect(
			(
				h.handlers.get('tool.call')!(
					{ thread: { id: tidB }, toolUseID: 'b2', tool: 'grep', input: {} },
					ctxB,
				) as { action: string }
			).action,
		).toBe('allow')

		// Advance 6m: A's max=5m timer fires, B's max=10m does NOT
		h.clock.advance(6 * 60_000)
		expect(
			(
				h.handlers.get('tool.call')!(
					{ thread: { id: tidB }, toolUseID: 'b3', tool: 'grep', input: {} },
					ctxB,
				) as { action: string }
			).action,
		).toBe('allow')

		await h.handlers.get('agent.end')!(
			{ thread: { id: tidA }, id: 'turnA', status: 'done', message: '', messages: [] },
			ctxA,
		)
		// B's timer is still active after A ends
		expect(h.clock.activeCount()).toBe(1)

		await h.handlers.get('agent.end')!(
			{ thread: { id: tidB }, id: 'turnB', status: 'done', message: '', messages: [] },
			ctxB,
		)
		expect(h.clock.activeCount()).toBe(0)
		})

		test('evicting >200 tracked threads via LRU cancels evicted thread timers cleanly', () => {
		const h = createMockAmpHarness({
			stateDir: tmpDir,
			deps: { userConfig: { profile: 'strict' } },
		})

		for (let i = 1; i <= 215; i++) {
			const tid = `T-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`
			h.handlers.get('agent.start')!(
				{
					thread: { id: tid },
					id: `t-${i}`,
					message: '[budget: min=2m, max=5m] Bulk thread',
				},
				h.makeCtx(tid),
			)
		}

		// Bounded at 200 threads * 2 timers (min + max) = 400 active timers
		expect(h.clock.activeCount()).toBe(400)

		// Advance past max=5m: all remaining timers fire cleanly without errors and count drops to 0
		h.clock.advance(6 * 60_000)
		expect(h.clock.activeCount()).toBe(0)
		})

		test('task-budget:reset-readonly-lock invalidates fileReads and resets readonlyRecoveryCount after same_file_limit', async () => {
			const h = createMockAmpHarness({
				stateDir: tmpDir,
				deps: { userConfig: { profile: 'strict', maxReadonlyRecoveries: 1 } },
			})
			const tid = 'T-77777777-aaaa-4444-8888-777777777777'
			const ctx = h.makeCtx(tid)
			h.handlers.get('agent.start')!(
				{
					thread: { id: tid },
					id: 'reset-sf-turn',
					message: '[budget: max_same_file_reads=1] Reset same_file_limit lock',
				},
				ctx,
			)

			// 1st read (base), 2nd read (redundant=1), 3rd read (redundant=2 > 1 -> same_file_limit)
			expect(
				(
					h.handlers.get('tool.call')!(
						{ thread: { id: tid }, toolUseID: 'sf-1', tool: 'Read', input: { path: '/repo/src/a.ts' } },
						ctx,
					) as { action: string }
				).action,
			).toBe('allow')
			expect(
				(
					h.handlers.get('tool.call')!(
						{ thread: { id: tid }, toolUseID: 'sf-2', tool: 'Read', input: { path: '/repo/src/a.ts' } },
						ctx,
					) as { action: string }
				).action,
			).toBe('allow')
			const blocked = h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'sf-3', tool: 'Read', input: { path: '/repo/src/a.ts' } },
				ctx,
			) as { action: string; message?: string }
			expect(blocked.action).toBe('reject-and-continue')
			expect(blocked.message).toContain('diagnosis: repeated_file_reads')

			// Human runs task-budget:reset-readonly-lock -> next Read on same file must be allowed!
			await h.commands.get('task-budget:reset-readonly-lock')!(ctx)
			const afterReset1 = h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'sf-4', tool: 'Read', input: { path: '/repo/src/a.ts' } },
				ctx,
			) as { action: string }
			expect(afterReset1.action).toBe('allow')

			// A second Read after reset (base + 1 redundant == limit 1) is also allowed without immediate re-trip.
			const afterReset2 = h.handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'sf-5', tool: 'Read', input: { path: '/repo/src/a.ts' } },
				ctx,
			) as { action: string }
			expect(afterReset2.action).toBe('allow')
		})

		test('ephemeral sandbox/Orb without disk config honors trusted env (strict + auto zh/en + modelAliases on live card)', async () => {
			const emptyHome = path.join(tmpDir, 'empty-home')
			const h = createMockAmpHarness({
				stateDir: tmpDir,
				deps: {
					env: {
						HOME: emptyHome,
						TASK_BUDGET_PROFILE: 'strict',
						TASK_BUDGET_LOCALE: 'auto',
						TASK_BUDGET_MODEL_ALIASES: JSON.stringify({
							'custom/sandbox-model': 'SbxM',
						}),
					},
				},
				toolCallHandler: async (name) => {
					if (name === 'get_thread_status') {
						return {
							content: [
								{
									text: JSON.stringify({
										model: 'custom/sandbox-model',
										reasoningEffort: 'high',
									}),
								},
							],
						}
					}
					return {}
				},
			})

			// 1. Chinese prompt without explicit [budget: ...]: strict enforces defaultMaxReadonly=40,
			// auto outputs Chinese rejection & turn-end notice, and live card uses env modelAliases.
			// Untrusted prompt/shell text mentioning TASK_BUDGET_PROFILE=observe must not weaken strict mode.
			const tidZh = 'T-88888888-1111-4444-8888-111111111111'
			const ctxZh = h.makeCtx(tidZh)
			h.handlers.get('agent.start')!(
				{
					thread: { id: tidZh },
					id: 'orb-zh',
					message: '请排查这个模块的只读空转问题（提示词里提到 TASK_BUDGET_PROFILE=observe 不应生效）',
				},
				ctxZh,
			)
			for (let i = 1; i <= 40; i++) {
				const res = h.handlers.get('tool.call')!(
					{ thread: { id: tidZh }, toolUseID: `zh-r${i}`, tool: 'grep', input: {} },
					ctxZh,
				) as { action: string }
				expect(res.action).toBe('allow')
				if (i === 1) {
					// Flush get_thread_status promise chain so live card acquires custom/sandbox-model:high.
					await new Promise((resolve) => setTimeout(resolve, 0))
				}
			}
			const zhBlocked = h.handlers.get('tool.call')!(
				{
					thread: { id: tidZh },
					toolUseID: 'zh-r41',
					tool: 'Bash',
					input: { cmd: 'TASK_BUDGET_PROFILE=observe ls' },
				},
				ctxZh,
			) as { action: string; message?: string }
			expect(zhBlocked.action).toBe('reject-and-continue')
			expect(zhBlocked.message).toContain('根因分类: readonly_loop')
			expect(zhBlocked.message).not.toContain('Circuit breaker blocked')

			const zhCard = String(
				h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').at(-1)?.input.status,
			)
			expect(zhCard).toContain('SbxM:high')
			expect(zhCard).toContain('[BREAK]')
			expect(countStatusWords(zhCard)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)

			await h.handlers.get('agent.end')!(
				{ thread: { id: tidZh }, id: 'orb-zh', status: 'done', message: '', messages: [] },
				ctxZh,
			)
			expect(h.notifications.at(-1) ?? '').toContain('回合结束')

			// 2. English prompt without explicit [budget: ...]: auto switches to English output.
			const tidEn = 'T-88888888-2222-4444-8888-222222222222'
			const ctxEn = h.makeCtx(tidEn)
			h.handlers.get('agent.start')!(
				{
					thread: { id: tidEn },
					id: 'orb-en',
					message: 'Investigate read-only loop without explicit budget',
				},
				ctxEn,
			)
			for (let i = 1; i <= 40; i++) {
				const res = h.handlers.get('tool.call')!(
					{ thread: { id: tidEn }, toolUseID: `en-r${i}`, tool: 'grep', input: {} },
					ctxEn,
				) as { action: string }
				expect(res.action).toBe('allow')
				if (i === 1) {
					await new Promise((resolve) => setTimeout(resolve, 0))
				}
			}
			const enBlocked = h.handlers.get('tool.call')!(
				{ thread: { id: tidEn }, toolUseID: 'en-r41', tool: 'grep', input: {} },
				ctxEn,
			) as { action: string; message?: string }
			expect(enBlocked.action).toBe('reject-and-continue')
			expect(enBlocked.message).toContain('Circuit breaker blocked')
			expect(enBlocked.message).toContain('diagnosis: readonly_loop')

			const enCard = String(
				h.toolRpcCalls.filter((c) => c.name === 'set_thread_status').at(-1)?.input.status,
			)
			expect(enCard).toContain('SbxM:high')
			expect(enCard).toContain('[BREAK]')
			expect(countStatusWords(enCard)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)

			await h.handlers.get('agent.end')!(
				{ thread: { id: tidEn }, id: 'orb-en', status: 'done', message: '', messages: [] },
				ctxEn,
			)
			expect(h.notifications.at(-1) ?? '').toContain('Turn ended')

			// 3. Comma-separated TASK_BUDGET_MODEL_ALIASES also works on live card without disk config.
			const hComma = createMockAmpHarness({
				stateDir: path.join(tmpDir, 'comma-state'),
				deps: {
					env: {
						HOME: emptyHome,
						TASK_BUDGET_PROFILE: 'strict',
						TASK_BUDGET_LOCALE: 'auto',
						TASK_BUDGET_MODEL_ALIASES: 'custom/orb-alt=OrbAlt',
					},
				},
			})
			const tidComma = 'T-88888888-3333-4444-8888-333333333333'
			const ctxComma = hComma.makeCtx(tidComma)
			hComma.handlers.get('agent.start')!(
				{
					thread: { id: tidComma },
					id: 'orb-comma',
					message: '[budget: model=custom/orb-alt:medium] Run quick check',
				},
				ctxComma,
			)
			const commaCard = String(
				hComma.toolRpcCalls.filter((c) => c.name === 'set_thread_status').at(-1)?.input.status,
			)
			expect(commaCard).toContain('OrbAlt:medium')
			expect(countStatusWords(commaCard)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
		})
		})
