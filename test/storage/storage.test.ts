import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
	loadTrustedUserConfig,
	loadTrustedUserConfigSync,
	resolveRuntimeSettings,
} from '../../src/storage/config'
import {
	ensurePrivateDirectory,
	readSafeFileUtf8,
	readSafeFileUtf8Sync,
} from '../../src/storage/fs-safety'
import {
	AUDIT_FILENAME,
	LEDGER_FILENAME,
	SALT_FILENAME,
	appendAuditRecord,
	appendLedgerEntry,
	getOrCreateInstallSalt,
	hashWithInstallSalt,
} from '../../src/storage/ledger'
import { MemoryStateStore } from '../../src/storage/store'

describe('Storage security boundaries, salted ledger & trusted user config', () => {
	let tmpDir: string

	beforeEach(async () => {
		tmpDir = await mkdtemp(path.join(os.tmpdir(), 'task-budget-storage-test-'))
	})

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true })
	})

	test('enforces 0700 state dir, 0600 salt/ledger/audit files, and salted HMAC-SHA256 hashing', async () => {
		const stateDir = path.join(tmpDir, 'state')
		const salt1 = await getOrCreateInstallSalt(stateDir)
		const salt2 = await getOrCreateInstallSalt(stateDir)
		expect(salt1.length).toBe(32)
		expect(salt1.equals(salt2)).toBe(true)

		const dirStat = await lstat(stateDir)
		const saltStat = await lstat(path.join(stateDir, SALT_FILENAME))
		expect(dirStat.mode & 0o777).toBe(0o700)
		expect(saltStat.mode & 0o777).toBe(0o600)

		const h1 = hashWithInstallSalt(salt1, 'amp:T-sample-session')
		const h2 = hashWithInstallSalt(salt1, 'amp:T-sample-session')
		expect(h1).toMatch(/^[0-9a-f]{16}$/)
		expect(h1).toBe(h2)

		await appendLedgerEntry(
			{
				schemaVersion: 2,
				ts: new Date(1_700_000_000_000).toISOString(),
				harness: 'amp',
				workspaceHash: hashWithInstallSalt(salt1, '/workspace/demo'),
				sessionHash: h1,
				agentId: 'main',
				taskKind: 'standard',
				profile: 'strict-if-explicit',
				enforcementMode: 'enforce',
				modelFamily: 'GPT5',
				reasoningEffort: 'high',
				minMs: 360_000,
				maxMs: 900_000,
				actualMs: 420_000,
				toolCalls: 12,
				writeCalls: 3,
				readonlyCalls: 8,
				readonlyStreakMax: 5,
				sameFileRedundantMax: 1,
				buildTestFailures: 0,
				diagnosis: null,
				earlyFinishWarning: false,
				status: 'done',
				timeLocked: false,
				readonlyBreakCount: 0,
				readonlyRecoveryCount: 0,
				droppedStaleEvents: 0,
				droppedLockTimeouts: 0,
				parentAlertsSent: [],
			},
			stateDir,
		)

		const ledgerPath = path.join(stateDir, LEDGER_FILENAME)
		const ledgerStat = await lstat(ledgerPath)
		expect(ledgerStat.mode & 0o777).toBe(0o600)
		const ledgerRaw = await readFile(ledgerPath, 'utf8')
		expect(ledgerRaw).not.toContain('T-sample-session')
		expect(ledgerRaw).not.toContain('/workspace/demo')

		await appendAuditRecord(
			{
				harness: 'amp',
				action: 'disable',
				source: 'manual-command',
				sessionId: 'T-sample-session',
				nowMs: 1_700_000_000_000,
			},
			stateDir,
		)
		const auditPath = path.join(stateDir, AUDIT_FILENAME)
		const auditStat = await lstat(auditPath)
		expect(auditStat.mode & 0o777).toBe(0o600)
		const auditRaw = await readFile(auditPath, 'utf8')
		expect(auditRaw).toContain('"source":"manual-command"')
		expect(auditRaw).not.toContain('T-sample-session')
	})

	test('rejects symlink state directories, symlink ancestors, and symlink config files', async () => {
		const realDir = path.join(tmpDir, 'real-dir')
		const linkDir = path.join(tmpDir, 'link-dir')
		await mkdir(realDir, { mode: 0o700 })
		await symlink(realDir, linkDir)

		await expect(getOrCreateInstallSalt(linkDir)).rejects.toThrow(/symlink/i)

		// Ancestor symlink: link-parent/nested-state must be rejected without creating nested-state.
		const nestedUnderLink = path.join(linkDir, 'nested-state')
		await expect(ensurePrivateDirectory(nestedUnderLink)).rejects.toThrow(/symlink/i)
		await expect(getOrCreateInstallSalt(nestedUnderLink)).rejects.toThrow(/symlink/i)
		await expect(lstat(path.join(realDir, 'nested-state'))).rejects.toThrow()

		const cfgDir = path.join(tmpDir, 'cfg')
		await mkdir(cfgDir, { mode: 0o700 })
		const targetFile = path.join(tmpDir, 'target.json')
		await writeFile(targetFile, JSON.stringify({ profile: 'strict' }), { mode: 0o600 })
		const linkCfg = path.join(cfgDir, 'config.json')
		await symlink(targetFile, linkCfg)

		const res = await loadTrustedUserConfig({ TASK_BUDGET_CONFIG_PATH: linkCfg })
		expect(res.sourcePath).toBeNull()
		expect(res.warning).toMatch(/symlink/i)
		expect(res.config).toEqual({})

		// Config inside symlink ancestor directory is also rejected.
		const nestedCfgViaLink = path.join(linkDir, 'config.json')
		await writeFile(path.join(realDir, 'config.json'), JSON.stringify({ profile: 'strict' }), {
			mode: 0o600,
		})
		const resSync = loadTrustedUserConfigSync({ TASK_BUDGET_CONFIG_PATH: nestedCfgViaLink })
		expect(resSync.sourcePath).toBeNull()
		expect(resSync.warning).toMatch(/symlink/i)
	})

	test('rejects group/other-readable 0o077 files (.salt & config) and loads private 0600 files', async () => {
		const cfgDir = path.join(tmpDir, 'cfg2')
		await mkdir(cfgDir, { mode: 0o700 })
		const cfgFile = path.join(cfgDir, 'config.json')
		await writeFile(
			cfgFile,
			JSON.stringify({
				profile: 'strict',
				locale: 'auto',
				modelAliases: { 'openai/gpt-5': 'GPT5' },
			}),
			'utf8',
		)

		for (const badMode of [0o644, 0o640, 0o604, 0o620]) {
			await chmod(cfgFile, badMode)
			const insecureSync = loadTrustedUserConfigSync({ TASK_BUDGET_CONFIG_PATH: cfgFile })
			expect(insecureSync.sourcePath).toBeNull()
			expect(insecureSync.warning).toMatch(/0600/i)
			expect(() => readSafeFileUtf8Sync(cfgFile, { requirePrivateMode: true })).toThrow(/0600/i)
			await expect(readSafeFileUtf8(cfgFile, { requirePrivateMode: true })).rejects.toThrow(
				/0600/i,
			)
		}

		await chmod(cfgFile, 0o600)
		const secure = loadTrustedUserConfigSync({ TASK_BUDGET_CONFIG_PATH: cfgFile })
		expect(secure.warning).toBeNull()
		expect(secure.sourcePath).toBe(cfgFile)
		expect(secure.config.profile).toBe('strict')
		expect(secure.config.locale).toBe('auto')

		// .salt with permissive 0644/0640 permissions must be rejected by getOrCreateInstallSalt.
		const saltStateDir = path.join(tmpDir, 'salt-perm-state')
		await getOrCreateInstallSalt(saltStateDir)
		const saltPath = path.join(saltStateDir, SALT_FILENAME)
		await chmod(saltPath, 0o640)
		await expect(getOrCreateInstallSalt(saltStateDir)).rejects.toThrow(/0600/i)
		await chmod(saltPath, 0o600)
		const okSalt = await getOrCreateInstallSalt(saltStateDir)
		expect(okSalt.length).toBe(32)

		const settings = resolveRuntimeSettings({ env: {}, userConfig: secure.config })
		expect(settings.budgetConfig.profile).toBe('strict')
		expect(settings.budgetConfig.storageFailurePolicy).toBe('deny-readonly')
		expect(settings.locale).toBe('auto')
		expect(settings.modelAliases).toEqual({ 'openai/gpt-5': 'GPT5' })
	})

	test('MemoryStateStore bounds capacity using FIFO/LRU eviction', () => {
		const store = new MemoryStateStore(2)
		const stub = (id: string) => ({ sessionId: id }) as never
		store.setSync('a', stub('a'))
		store.setSync('b', stub('b'))
		store.setSync('c', stub('c'))
		expect(store.size).toBe(2)
		expect(store.getSync('a')).toBeNull()
		expect(store.getSync('b')).not.toBeNull()
		expect(store.getSync('c')).not.toBeNull()
	})
})
