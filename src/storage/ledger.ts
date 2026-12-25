import { createHmac, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import type {
	AlertCheckpoint,
	BudgetDiagnosis,
	DisabledSource,
	EnforcementMode,
	GuardProfile,
	HarnessId,
} from '../core/types.js'
import {
	appendPrivateJsonlLine,
	assertOwnedByCurrentUser,
	ensurePrivateDirectory,
	readSafeFileUtf8,
	resolveStateDir,
} from './fs-safety.js'

export const LEDGER_FILENAME = 'ledger.jsonl'
export const AUDIT_FILENAME = 'audit.jsonl'
export const SALT_FILENAME = '.salt'

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const SALT_BYTES = 32

export interface LedgerEntryV2 {
	schemaVersion: 2
	ts: string
	harness: HarnessId
	workspaceHash: string
	sessionHash: string
	agentId: string
	taskKind: 'standard' | 'readonly'
	profile: GuardProfile
	enforcementMode: EnforcementMode
	modelFamily: string | null
	reasoningEffort: string | null
	minMs: number | null
	maxMs: number | null
	actualMs: number
	toolCalls: number
	writeCalls: number
	readonlyCalls: number
	readonlyStreakMax: number
	sameFileRedundantMax: number
	buildTestFailures: number
	diagnosis: BudgetDiagnosis | null
	earlyFinishWarning: boolean
	status: 'done' | 'error' | 'cancelled'
	timeLocked: boolean
	readonlyBreakCount: number
	readonlyRecoveryCount: number
	droppedStaleEvents: number
	droppedLockTimeouts: number
	parentAlertsSent: AlertCheckpoint[]
}

export interface AuditRecord {
	schemaVersion: 1
	ts: string
	harness: HarnessId
	action: 'disable' | 'reset_readonly_lock'
	source: DisabledSource
	sessionHash: string
}

/**
 * Loads or atomically creates a per-installation 32-byte CSPRNG salt (0600).
 * The salt is never exported with the ledger.
 */
export async function getOrCreateInstallSalt(
	stateDir: string = resolveStateDir(),
): Promise<Buffer> {
	await ensurePrivateDirectory(stateDir)
	const saltPath = path.join(path.resolve(stateDir), SALT_FILENAME)

	const existing = await readSafeFileUtf8(saltPath, { requirePrivateMode: true, maxBytes: 512 })
	if (existing !== null) {
		const trimmed = existing.trim()
		if (/^[0-9a-f]{64}$/i.test(trimmed)) {
			return Buffer.from(trimmed, 'hex')
		}
		throw new Error(`Invalid salt format at ${saltPath}`)
	}

	const salt = randomBytes(SALT_BYTES)
	const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW
	try {
		const handle = await open(saltPath, flags, 0o600)
		try {
			const st = await handle.stat()
			assertOwnedByCurrentUser(st.uid, `Salt file ${saltPath}`)
			await handle.writeFile(`${salt.toString('hex')}\n`, { encoding: 'utf8' })
			try {
				await handle.chmod(0o600)
			} catch {
				// Ignore on non-POSIX filesystems.
			}
		} finally {
			await handle.close()
		}
		return salt
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
			const raced = await readSafeFileUtf8(saltPath, { requirePrivateMode: true, maxBytes: 512 })
			if (raced && /^[0-9a-f]{64}$/i.test(raced.trim())) {
				return Buffer.from(raced.trim(), 'hex')
			}
		}
		throw err
	}
}

/**
 * Computes a salted irreversible 16-hex HMAC-SHA256 hash for workspace/session identifiers.
 */
export function hashWithInstallSalt(salt: Buffer, value: string): string {
	return createHmac('sha256', salt).update(value, 'utf8').digest('hex').slice(0, 16)
}

export async function appendLedgerEntry(
	entry: LedgerEntryV2,
	stateDir: string = resolveStateDir(),
): Promise<string> {
	return appendPrivateJsonlLine(stateDir, LEDGER_FILENAME, JSON.stringify(entry))
}

export async function appendAuditRecord(
	params: {
		harness: HarnessId
		action: 'disable' | 'reset_readonly_lock'
		source: DisabledSource
		sessionId: string
		nowMs?: number
	},
	stateDir: string = resolveStateDir(),
): Promise<string> {
	const salt = await getOrCreateInstallSalt(stateDir)
	const record: AuditRecord = {
		schemaVersion: 1,
		ts: new Date(params.nowMs ?? Date.now()).toISOString(),
		harness: params.harness,
		action: params.action,
		source: params.source,
		sessionHash: hashWithInstallSalt(salt, `${params.harness}:${params.sessionId}`),
	}
	return appendPrivateJsonlLine(stateDir, AUDIT_FILENAME, JSON.stringify(record))
}
