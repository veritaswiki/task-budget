import path from 'node:path'
import {
	type BudgetConfig,
	type DisabledSource,
	type GuardProfile,
	type LocaleSetting,
	type StorageFailurePolicy,
	createDefaultBudgetConfig,
} from '../core/types.js'
import {
	assertSafeExistingDirectory,
	readSafeFileUtf8,
	readSafeFileUtf8Sync,
	resolveConfigPath,
} from './fs-safety.js'

const MAX_CONFIG_BYTES = 64 * 1024

export interface UserConfig {
	profile?: GuardProfile
	storageFailurePolicy?: StorageFailurePolicy
	locale?: LocaleSetting
	disabled?: boolean
	modelAliases?: Record<string, string>
	defaultMaxReadonly?: number
	defaultMaxSameFileReads?: number
	readonlyTaskMaxReadonly?: number
	readonlyTaskMaxSameFileReads?: number
	maxReadonlyRecoveries?: number
	maxWrapupChecksAfterBreak?: number
	minEffectiveNewLines?: number
	sameFileTotalReadsMultiplier?: number
	sameFileOpaqueReadsMultiplier?: number
}

export interface LoadedUserConfigResult {
	config: UserConfig
	sourcePath: string | null
	warning: string | null
}

const VALID_PROFILES = new Set<GuardProfile>(['observe', 'strict-if-explicit', 'strict'])
const VALID_STORAGE_POLICIES = new Set<StorageFailurePolicy>(['warn-allow', 'deny-readonly'])
const VALID_LOCALES = new Set<LocaleSetting>(['en', 'zh', 'auto'])
const FORBIDDEN_ALIAS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isTaskBudgetDisabledByEnv(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const val = env.TASK_BUDGET_DISABLE?.trim().toLowerCase()
	return val === '1' || val === 'true'
}

function asPositiveInt(val: unknown): number | undefined {
	if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val
	return undefined
}

function asPositiveNumber(val: unknown): number | undefined {
	if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val
	return undefined
}

function normalizeModelAliasesObject(raw: unknown): Record<string, string> | undefined {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return undefined
	}
	const aliases: Record<string, string> = {}
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof k !== 'string' || typeof v !== 'string') continue
		const key = k.trim()
		const value = v.trim()
		if (!key || !value || FORBIDDEN_ALIAS_KEYS.has(key)) continue
		aliases[key] = value.slice(0, 16)
	}
	return Object.keys(aliases).length > 0 ? aliases : undefined
}

function parseModelAliasesEnv(raw: string | undefined): Record<string, string> | undefined {
	const trimmed = raw?.trim()
	if (!trimmed) return undefined

	try {
		const parsed: unknown = JSON.parse(trimmed)
		return normalizeModelAliasesObject(parsed)
	} catch {
		if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
			return undefined
		}
	}

	const entries = Object.create(null) as Record<string, string>
	for (const item of trimmed.split(',')) {
		const eqIndex = item.indexOf('=')
		if (eqIndex <= 0) continue
		const key = item.slice(0, eqIndex).trim()
		const value = item.slice(eqIndex + 1).trim()
		if (!key || !value || FORBIDDEN_ALIAS_KEYS.has(key)) continue
		entries[key] = value
	}
	return normalizeModelAliasesObject(entries)
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
	const trimmed = raw?.trim()
	if (!trimmed || !/^\d+$/.test(trimmed)) return undefined
	const parsed = Number(trimmed)
	if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
	return parsed
}

/**
 * Parses optional trusted host environment overrides (e.g. for ephemeral cloud sandboxes,
 * Amp Orbs, or CI runners without a persistent ~/.config/task-budget/config.json).
 * Never call this on untrusted prompt or shell text.
 */
export function parseEnvConfig(
	env: Record<string, string | undefined> = process.env,
): UserConfig {
	const out: UserConfig = {}

	const profile = env.TASK_BUDGET_PROFILE?.trim().toLowerCase()
	if (profile && VALID_PROFILES.has(profile as GuardProfile)) {
		out.profile = profile as GuardProfile
	}

	const locale = env.TASK_BUDGET_LOCALE?.trim().toLowerCase()
	if (locale && VALID_LOCALES.has(locale as LocaleSetting)) {
		out.locale = locale as LocaleSetting
	}

	const storageFailurePolicy = env.TASK_BUDGET_STORAGE_FAILURE_POLICY?.trim().toLowerCase()
	if (
		storageFailurePolicy &&
		VALID_STORAGE_POLICIES.has(storageFailurePolicy as StorageFailurePolicy)
	) {
		out.storageFailurePolicy = storageFailurePolicy as StorageFailurePolicy
	}

	const modelAliases = parseModelAliasesEnv(env.TASK_BUDGET_MODEL_ALIASES)
	if (modelAliases) {
		out.modelAliases = modelAliases
	}

	const defaultMaxReadonly = parsePositiveIntEnv(env.TASK_BUDGET_DEFAULT_MAX_READONLY)
	if (defaultMaxReadonly !== undefined) out.defaultMaxReadonly = defaultMaxReadonly

	const defaultMaxSameFileReads = parsePositiveIntEnv(env.TASK_BUDGET_DEFAULT_MAX_SAME_FILE_READS)
	if (defaultMaxSameFileReads !== undefined) {
		out.defaultMaxSameFileReads = defaultMaxSameFileReads
	}

	const readonlyTaskMaxReadonly = parsePositiveIntEnv(env.TASK_BUDGET_READONLY_TASK_MAX_READONLY)
	if (readonlyTaskMaxReadonly !== undefined) {
		out.readonlyTaskMaxReadonly = readonlyTaskMaxReadonly
	}

	const readonlyTaskMaxSameFileReads = parsePositiveIntEnv(
		env.TASK_BUDGET_READONLY_TASK_MAX_SAME_FILE_READS,
	)
	if (readonlyTaskMaxSameFileReads !== undefined) {
		out.readonlyTaskMaxSameFileReads = readonlyTaskMaxSameFileReads
	}

	const maxReadonlyRecoveries = parsePositiveIntEnv(env.TASK_BUDGET_MAX_READONLY_RECOVERIES)
	if (maxReadonlyRecoveries !== undefined) {
		out.maxReadonlyRecoveries = maxReadonlyRecoveries
	}

	return out
}

export function parseUserConfigObject(raw: unknown): UserConfig {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return {}
	}
	const obj = raw as Record<string, unknown>
	const out: UserConfig = {}

	if (typeof obj.profile === 'string' && VALID_PROFILES.has(obj.profile as GuardProfile)) {
		out.profile = obj.profile as GuardProfile
	}
	if (
		typeof obj.storageFailurePolicy === 'string' &&
		VALID_STORAGE_POLICIES.has(obj.storageFailurePolicy as StorageFailurePolicy)
	) {
		out.storageFailurePolicy = obj.storageFailurePolicy as StorageFailurePolicy
	}
	if (typeof obj.locale === 'string' && VALID_LOCALES.has(obj.locale as LocaleSetting)) {
		out.locale = obj.locale as LocaleSetting
	}
	if (typeof obj.disabled === 'boolean') {
		out.disabled = obj.disabled
	}
	const modelAliases = normalizeModelAliasesObject(obj.modelAliases)
	if (modelAliases) {
		out.modelAliases = modelAliases
	}

	const defaultMaxReadonly = asPositiveInt(obj.defaultMaxReadonly)
	if (defaultMaxReadonly !== undefined) out.defaultMaxReadonly = defaultMaxReadonly
	const defaultMaxSameFileReads = asPositiveInt(obj.defaultMaxSameFileReads)
	if (defaultMaxSameFileReads !== undefined) out.defaultMaxSameFileReads = defaultMaxSameFileReads
	const readonlyTaskMaxReadonly = asPositiveInt(obj.readonlyTaskMaxReadonly)
	if (readonlyTaskMaxReadonly !== undefined) out.readonlyTaskMaxReadonly = readonlyTaskMaxReadonly
	const readonlyTaskMaxSameFileReads = asPositiveInt(obj.readonlyTaskMaxSameFileReads)
	if (readonlyTaskMaxSameFileReads !== undefined) {
		out.readonlyTaskMaxSameFileReads = readonlyTaskMaxSameFileReads
	}
	const maxReadonlyRecoveries = asPositiveInt(obj.maxReadonlyRecoveries)
	if (maxReadonlyRecoveries !== undefined) out.maxReadonlyRecoveries = maxReadonlyRecoveries
	const maxWrapupChecksAfterBreak = asPositiveInt(obj.maxWrapupChecksAfterBreak)
	if (maxWrapupChecksAfterBreak !== undefined) {
		out.maxWrapupChecksAfterBreak = maxWrapupChecksAfterBreak
	}
	const minEffectiveNewLines = asPositiveInt(obj.minEffectiveNewLines)
	if (minEffectiveNewLines !== undefined) out.minEffectiveNewLines = minEffectiveNewLines
	const sameFileTotalReadsMultiplier = asPositiveNumber(obj.sameFileTotalReadsMultiplier)
	if (sameFileTotalReadsMultiplier !== undefined) {
		out.sameFileTotalReadsMultiplier = sameFileTotalReadsMultiplier
	}
	const sameFileOpaqueReadsMultiplier = asPositiveNumber(obj.sameFileOpaqueReadsMultiplier)
	if (sameFileOpaqueReadsMultiplier !== undefined) {
		out.sameFileOpaqueReadsMultiplier = sameFileOpaqueReadsMultiplier
	}

	return out
}

/**
 * Loads user-level trusted configuration (~/.config/task-budget/config.json).
 * Enforces regular non-symlink file, current user ownership, and private 0600 permissions.
 * Never loads untrusted project-level config files.
 */
export async function loadTrustedUserConfig(
	env: Record<string, string | undefined> = process.env,
): Promise<LoadedUserConfigResult> {
	const configPath = resolveConfigPath(env)
	const parentDir = path.dirname(configPath)

	try {
		const parentExists = await assertSafeExistingDirectory(parentDir)
		if (!parentExists) {
			return { config: {}, sourcePath: null, warning: null }
		}

		const content = await readSafeFileUtf8(configPath, {
			requirePrivateMode: true,
			maxBytes: MAX_CONFIG_BYTES,
		})
		if (content === null) {
			return { config: {}, sourcePath: null, warning: null }
		}
		const parsed = JSON.parse(content)
		return {
			config: parseUserConfigObject(parsed),
			sourcePath: configPath,
			warning: null,
		}
	} catch (err) {
		return {
			config: {},
			sourcePath: null,
			warning: err instanceof Error ? err.message : String(err),
		}
	}
}

export function loadTrustedUserConfigSync(
	env: Record<string, string | undefined> = process.env,
): LoadedUserConfigResult {
	const configPath = resolveConfigPath(env)
	try {
		const content = readSafeFileUtf8Sync(configPath, {
			requirePrivateMode: true,
			maxBytes: MAX_CONFIG_BYTES,
		})
		if (content === null) {
			return { config: {}, sourcePath: null, warning: null }
		}
		const parsed = JSON.parse(content)
		return {
			config: parseUserConfigObject(parsed),
			sourcePath: configPath,
			warning: null,
		}
	} catch (err) {
		return {
			config: {},
			sourcePath: null,
			warning: err instanceof Error ? err.message : String(err),
		}
	}
}

export interface ResolvedRuntimeSettings {
	budgetConfig: BudgetConfig
	locale: LocaleSetting
	modelAliases: Record<string, string>
}

export function resolveRuntimeSettings(params: {
	env?: Record<string, string | undefined>
	userConfig?: UserConfig
	hostConfig?: UserConfig
	manualDisable?: boolean
}): ResolvedRuntimeSettings {
	const envConfig = parseEnvConfig(params.env)
	const merged: UserConfig = {
		...params.userConfig,
		...params.hostConfig,
		...envConfig,
		modelAliases: {
			...params.userConfig?.modelAliases,
			...params.hostConfig?.modelAliases,
			...envConfig.modelAliases,
		},
	}

	let disabledSource: DisabledSource | null = null
	if (isTaskBudgetDisabledByEnv(params.env)) {
		disabledSource = 'env'
	} else if (merged.disabled === true) {
		disabledSource = 'user-config'
	} else if (params.manualDisable) {
		disabledSource = 'manual-command'
	}

	const budgetConfig = createDefaultBudgetConfig({
		profile: merged.profile ?? 'strict-if-explicit',
		storageFailurePolicy: merged.storageFailurePolicy,
		defaultMaxReadonly: merged.defaultMaxReadonly,
		defaultMaxSameFileReads: merged.defaultMaxSameFileReads,
		readonlyTaskMaxReadonly: merged.readonlyTaskMaxReadonly,
		readonlyTaskMaxSameFileReads: merged.readonlyTaskMaxSameFileReads,
		maxReadonlyRecoveries: merged.maxReadonlyRecoveries,
		maxWrapupChecksAfterBreak: merged.maxWrapupChecksAfterBreak,
		minEffectiveNewLines: merged.minEffectiveNewLines,
		sameFileTotalReadsMultiplier: merged.sameFileTotalReadsMultiplier,
		sameFileOpaqueReadsMultiplier: merged.sameFileOpaqueReadsMultiplier,
		disabledSource,
	})

	return {
		budgetConfig,
		locale: merged.locale ?? 'en',
		modelAliases: merged.modelAliases ?? {},
	}
}
