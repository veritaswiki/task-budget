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
	if (typeof obj.modelAliases === 'object' && obj.modelAliases !== null && !Array.isArray(obj.modelAliases)) {
		const aliases: Record<string, string> = {}
		for (const [k, v] of Object.entries(obj.modelAliases as Record<string, unknown>)) {
			if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
				aliases[k.trim()] = v.trim().slice(0, 16)
			}
		}
		if (Object.keys(aliases).length > 0) {
			out.modelAliases = aliases
		}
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
	const merged: UserConfig = {
		...params.userConfig,
		...params.hostConfig,
		modelAliases: {
			...params.userConfig?.modelAliases,
			...params.hostConfig?.modelAliases,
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
