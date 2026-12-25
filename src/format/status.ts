import type {
	BudgetDiagnosis,
	DisabledSource,
	EnforcementMode,
	LiveCardPhase,
	ParsedBudget,
	ResolvedLocale,
} from '../core/types.js'

export const MAX_THREAD_STATUS_WORDS = 7

const KNOWN_EFFORTS = new Set([
	'none',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
	'persistent',
])

const GENERIC_AGENT_MODES = new Set(['low', 'medium', 'high', 'ultra', 'smart', 'deep', 'rush'])
const DECORATIVE_SEPARATORS = new Set(['·', '|', '•'])

export interface LiveCardStatusInput {
	model?: string | null
	reasoningEffort?: string | null
	modelAliases?: Readonly<Record<string, string>>
	elapsedMs: number
	minMs: number | null
	maxMs: number | null
	readonlyStreak: number
	maxReadonly: number
	sameFileRedundantMax?: number
	maxSameFileReads?: number
	phase: LiveCardPhase
	diagnosis?: BudgetDiagnosis | null
	enforcementMode?: EnforcementMode
	disabledSource?: DisabledSource | null
	note?: string | null
}

export function formatDuration(ms: number): string {
	const clamped = Math.max(0, Math.round(ms))
	if (clamped < 1000) return `${clamped}ms`
	const totalSeconds = Math.round(clamped / 1000)
	if (totalSeconds < 60) return `${totalSeconds}s`
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = totalSeconds % 60
	return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`
}

export function formatBudgetWindow(budget: Pick<ParsedBudget, 'minMs' | 'maxMs'>): string {
	if (budget.minMs !== null && budget.maxMs !== null) {
		return `${formatDuration(budget.minMs)}–${formatDuration(budget.maxMs)}`
	}
	if (budget.maxMs !== null) {
		return `max=${formatDuration(budget.maxMs)}`
	}
	if (budget.minMs !== null) {
		return `min=${formatDuration(budget.minMs)}`
	}
	return 'none'
}

export function isGenericAgentMode(model: string | null | undefined): boolean {
	if (!model) return false
	return GENERIC_AGENT_MODES.has(model.trim().toLowerCase())
}

function normalizeEffort(raw: string | null | undefined): string | null {
	if (!raw) return null
	const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '')
	return trimmed || null
}

function splitModelEffort(
	rawModel?: string | null,
	rawEffort?: string | null,
): { model: string | null; reasoningEffort: string | null } {
	let model = rawModel?.trim() || null
	let effort = normalizeEffort(rawEffort)
	if (model) {
		const lastColon = model.lastIndexOf(':')
		if (lastColon > 0 && lastColon < model.length - 1) {
			const suffix = model.slice(lastColon + 1).trim().toLowerCase()
			if (KNOWN_EFFORTS.has(suffix)) {
				model = model.slice(0, lastColon).trim() || null
				if (!effort) effort = suffix
			}
		}
	}
	return { model, reasoningEffort: effort }
}

function capitalizeWord(word: string): string {
	return word ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word
}

function lookupModelAlias(
	fullModel: string,
	baseModel: string,
	aliases?: Readonly<Record<string, string>>,
): string | null {
	if (!aliases) return null
	const fullLower = fullModel.toLowerCase()
	const baseLower = baseModel.toLowerCase()
	for (const [key, val] of Object.entries(aliases)) {
		const keyLower = key.trim().toLowerCase()
		if (keyLower === fullLower || keyLower === baseLower) {
			const clean = val.trim().replace(/\s+/g, '-')
			if (clean) return clean.slice(0, 16)
		}
	}
	return null
}

/**
 * Normalizes public model identifiers into compact badges.
 * Custom/private model mappings should be supplied via user config `modelAliases`.
 */
export function normalizeModelShortName(
	rawModel: string | null | undefined,
	modelAliases?: Readonly<Record<string, string>>,
): string | null {
	const { model } = splitModelEffort(rawModel)
	if (!model) return null

	const hasSlash = model.includes('/')
	const base = hasSlash ? model.slice(model.lastIndexOf('/') + 1).trim() : model.trim()
	if (!base) return null

	const aliasHit = lookupModelAlias(model, base, modelAliases)
	if (aliasHit) return aliasHit

	const lower = base.toLowerCase()

	if (GENERIC_AGENT_MODES.has(lower)) {
		return lower
	}

	// OpenAI GPT family (public models: gpt-4o, gpt-4.1, gpt-5, gpt-5-codex, gpt-5-mini, o1, o3, o4-mini)
	const gptCodex = lower.match(/^gpt-(\d+(?:\.\d+)?)-codex$/)
	if (gptCodex) return `Codex${gptCodex[1]!}`

	const gptMini = lower.match(/^gpt-(\d+(?:\.\d+)?o?)-(mini|nano)$/)
	if (gptMini) return `GPT${gptMini[1]!}${gptMini[2] === 'mini' ? 'm' : 'n'}`

	const gptPlain = lower.match(/^gpt-(\d+(?:\.\d+)?o?)$/)
	if (gptPlain) return `GPT${gptPlain[1]!}`

	const oSeries = lower.match(/^(o\d+)(?:-(mini|pro))?$/)
	if (oSeries) {
		if (oSeries[2] === 'mini') return `${oSeries[1]!}m`
		if (oSeries[2] === 'pro') return `${oSeries[1]!}Pro`
		return oSeries[1]!
	}

	// Anthropic Claude public family (e.g. claude-opus-4-6, claude-sonnet-4-5, claude-haiku-3-5)
	const claude = lower.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-\d{6,8})?$/)
	if (claude) {
		const family = capitalizeWord(claude[1]!)
		const ver = claude[3] ? `${claude[2]!}.${claude[3]!}` : claude[2]!
		return `${family}${ver}`
	}
	const claudeLegacy = lower.match(/^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)(?:-\d{6,8})?$/)
	if (claudeLegacy) {
		const family = capitalizeWord(claudeLegacy[3]!)
		const ver = claudeLegacy[2] ? `${claudeLegacy[1]!}.${claudeLegacy[2]!}` : claudeLegacy[1]!
		return `${family}${ver}`
	}

	// Google Gemini public versioned models (e.g. gemini-2.5-pro, gemini-2.5-flash, gemini-2.5-flash-lite)
	const geminiVer = lower.match(/^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash|pro)(?:-preview|-\d{4,8})?$/)
	if (geminiVer) {
		const ver = geminiVer[1]!
		const tier = geminiVer[2]!
		if (tier === 'flash-lite') return `Gem${ver}FL`
		if (tier === 'flash') return `Gem${ver}F`
		return `Gem${ver}Pro`
	}

	// DeepSeek public models (deepseek-r1, deepseek-v3, deepseek-chat, deepseek-reasoner)
	if (lower.startsWith('deepseek')) {
		if (lower.includes('reasoner') || lower.startsWith('deepseek-r1')) return 'DS-R1'
		const dsVer = lower.match(/^deepseek-v(\d+(?:\.\d+)?)/)
		if (dsVer) return `DS-V${dsVer[1]!}`
		return 'DeepSeek'
	}

	// xAI Grok
	const grok = lower.match(/^grok-(\d+(?:\.\d+)?)(?:-(fast|mini))?$/)
	if (grok) {
		const suffix = grok[2] === 'fast' ? 'F' : grok[2] === 'mini' ? 'm' : ''
		return `Grok${grok[1]!}${suffix}`
	}

	// Zhipu GLM
	const glm = lower.match(/^glm-(\d+(?:\.\d+)?)(?:-(flash))?$/)
	if (glm) return glm[2] ? `GLM${glm[1]!}F` : `GLM${glm[1]!}`

	// Alibaba Qwen
	const qwen = lower.match(/^qwen(\d+(?:\.\d+)?)(?:-(?:max|coder|plus))?$/)
	if (qwen) return `Qwen${qwen[1]!}`

	// Moonshot Kimi
	const kimi = lower.match(/^kimi-(k\d+(?:\.\d+)?)/)
	if (kimi) return `Kimi${kimi[1]!.toUpperCase()}`

	// MiniMax
	const minimax = lower.match(/^minimax-m(\d+(?:\.\d+)?)(?:-(flash))?$/)
	if (minimax) return minimax[2] ? `MiniMaxM${minimax[1]!}F` : `MiniMaxM${minimax[1]!}`

	// Already short custom label without provider prefix
	if (!hasSlash) {
		const compact = base.replace(/\s+/g, '-')
		return compact.length <= 16 ? compact : compact.slice(0, 16)
	}

	// Generic provider/model fallback: strip trailing date stamps and compact to <= 14 chars
	const cleaned = base.replace(/-\d{4,8}$/, '').replace(/\s+/g, '-')
	return cleaned.length <= 14 ? cleaned : cleaned.slice(0, 14)
}

export function formatModelBadge(
	model?: string | null,
	reasoningEffort?: string | null,
	modelAliases?: Readonly<Record<string, string>>,
): string | null {
	const split = splitModelEffort(model, reasoningEffort)
	const shortModel = normalizeModelShortName(split.model, modelAliases)
	const effort = split.reasoningEffort
	if (!shortModel) return null
	if (!effort) return shortModel
	if (GENERIC_AGENT_MODES.has(shortModel.toLowerCase()) && shortModel.toLowerCase() === effort) {
		return shortModel
	}
	return `${shortModel}:${effort}`
}

export function countStatusWords(status: string): number {
	const trimmed = status.trim()
	if (!trimmed) return 0
	return trimmed.split(/\s+/).length
}

export function enforceMaxStatusWords(
	status: string,
	maxWords = MAX_THREAD_STATUS_WORDS,
): string {
	const trimmed = status.trim()
	if (!trimmed || maxWords <= 0) return ''
	const words = trimmed.split(/\s+/)
	if (words.length <= maxWords) return words.join(' ')

	const withoutSeparators = words.filter((w) => !DECORATIVE_SEPARATORS.has(w))
	if (withoutSeparators.length <= maxWords) {
		return withoutSeparators.join(' ')
	}
	return withoutSeparators.slice(0, maxWords).join(' ')
}

function formatCompactElapsed(ms: number, preferMs: boolean): string {
	const clamped = Math.max(0, Math.floor(ms))
	if (preferMs && clamped < 1000) return `${clamped}ms`
	const totalSeconds = Math.floor(clamped / 1000)
	if (totalSeconds < 60) return `${totalSeconds}s`
	const totalMinutes = Math.floor(totalSeconds / 60)
	if (totalMinutes < 60) return `${totalMinutes}m`
	const hours = Math.floor(totalMinutes / 60)
	const minutes = totalMinutes % 60
	return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`
}

export function formatLiveCardStatus(input: LiveCardStatusInput): string {
	if (input.enforcementMode === 'disabled' && input.disabledSource) {
		const badge = formatModelBadge(input.model, input.reasoningEffort, input.modelAliases)
		const raw = badge ? `${badge} · disabled:${input.disabledSource}` : `disabled:${input.disabledSource}`
		return enforceMaxStatusWords(raw, MAX_THREAD_STATUS_WORDS)
	}

	const badge = formatModelBadge(input.model, input.reasoningEffort, input.modelAliases)
	const preferMs =
		(input.maxMs !== null && input.maxMs < 1000) ||
		(input.minMs !== null && input.minMs < 1000 && input.elapsedMs < 1000)
	const elapsed = formatCompactElapsed(input.elapsedMs, preferMs)

	const timePart =
		input.maxMs !== null
			? `${elapsed}/${formatDuration(input.maxMs)}`
			: input.minMs !== null
				? `${elapsed}/min${formatDuration(input.minMs)}`
				: elapsed

	const counterPart =
		input.phase === 'circuit_break' &&
		input.diagnosis === 'repeated_file_reads' &&
		input.sameFileRedundantMax !== undefined &&
		input.maxSameFileReads !== undefined
			? `dup:${input.sameFileRedundantMax}/${input.maxSameFileReads}`
			: `ro:${Math.max(0, input.readonlyStreak)}/${input.maxReadonly}`

	const phaseTag =
		input.phase === 'over_budget'
			? input.enforcementMode === 'warn-only'
				? '[~OVER]'
				: '[OVER]'
			: input.phase === 'circuit_break'
				? '[BREAK]'
				: input.phase === 'spin_warning'
					? '[SPIN]'
					: input.phase === 'early_finish'
						? '[EARLY]'
						: input.phase === 'error'
							? '[ERR]'
							: input.phase === 'cancelled'
								? '[STOP]'
								: input.phase === 'done'
									? '✓'
									: null

	const segments = [badge, timePart, counterPart].filter((part): part is string => Boolean(part))
	let raw = segments.join(' · ')
	if (phaseTag) {
		raw = `${raw} ${phaseTag}`
	}
	if (input.note && input.note.trim()) {
		raw = `${raw} ${input.note.trim()}`
	}

	return enforceMaxStatusWords(raw, MAX_THREAD_STATUS_WORDS)
}

export function formatStatusItemText(params: {
	budget: Pick<ParsedBudget, 'minMs' | 'maxMs'>
	elapsedMs: number
	ended: boolean
	status?: 'done' | 'error' | 'cancelled'
	timeLocked: boolean
	readonlyLocked: boolean
	readonlyBreakCount: number
	earlyFinishWarning: boolean
	enforcementMode: EnforcementMode
	disabledSource?: DisabledSource | null
	locale?: ResolvedLocale
}): string {
	const locale = params.locale ?? 'en'
	if (params.enforcementMode === 'disabled' && params.disabledSource) {
		return `disabled:${params.disabledSource}`
	}

	const elapsed = formatDuration(params.elapsedMs)
	const hasBudget = params.budget.minMs !== null || params.budget.maxMs !== null

	if (!params.ended) {
		if (params.timeLocked) {
			return locale === 'zh' ? `⚠ 超限熔断 · ${elapsed}` : `⚠ OVER · ${elapsed}`
		}
		if (params.readonlyLocked) {
			return locale === 'zh' ? `⚠ 只读熔断 · ${elapsed}` : `⚠ BREAK · ${elapsed}`
		}
		if (hasBudget) {
			return locale === 'zh'
				? `⏱ 预算 ${formatBudgetWindow(params.budget)} · ${elapsed}`
				: `⏱ Budget ${formatBudgetWindow(params.budget)} · ${elapsed}`
		}
		return `⏱ ${elapsed}`
	}

	const exceededMax =
		params.timeLocked || (params.budget.maxMs !== null && params.elapsedMs >= params.budget.maxMs)
	if (params.status && params.status !== 'done') {
		return `• ${elapsed} (${params.status})`
	}
	if (exceededMax) {
		return locale === 'zh' ? `⚠ ${elapsed} 超限` : `⚠ ${elapsed} over`
	}
	if (params.earlyFinishWarning) {
		return locale === 'zh' ? `⚠ ${elapsed} 偏快` : `⚠ ${elapsed} early`
	}
	if (params.readonlyBreakCount > 0) {
		return locale === 'zh' ? `⚠ ${elapsed} 只读熔断` : `⚠ ${elapsed} break`
	}
	return locale === 'zh' ? `✓ ${elapsed} 达标` : `✓ ${elapsed} ok`
}
