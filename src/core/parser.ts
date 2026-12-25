import {
	type BudgetConfig,
	type ParsedBudget,
	type ResolvedLocale,
	createDefaultBudgetConfig,
} from './types.js'

const UNIT_MS: Record<string, number> = {
	ms: 1,
	s: 1000,
	sec: 1000,
	secs: 1000,
	second: 1000,
	seconds: 1000,
	秒: 1000,
	m: 60 * 1000,
	min: 60 * 1000,
	mins: 60 * 1000,
	minute: 60 * 1000,
	minutes: 60 * 1000,
	分: 60 * 1000,
	分钟: 60 * 1000,
	h: 60 * 60 * 1000,
	hr: 60 * 60 * 1000,
	hrs: 60 * 60 * 1000,
	hour: 60 * 60 * 1000,
	hours: 60 * 60 * 1000,
	小时: 60 * 60 * 1000,
	时: 60 * 60 * 1000,
}

const UNIT_PATTERN =
	'(?:ms|seconds?|secs?|s|minutes?|mins?|min|m|hours?|hrs?|hr|h|分钟|分|小时|时|秒)(?![A-Za-z])'
const RANGE_SEP_PATTERN = '(?:\\s*(?:-|~|～|–|—|到|to)\\s*)'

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

const READONLY_TASK_PATTERNS: RegExp[] = [
	/\bstrictly\s+read-?only\b/i,
	/\bread-?only\s+(?:review|audit|mode|task|check|inspection|adjudication)\b/i,
	/\bdo\s+not\s+modify\s+(?:any\s+(?:tracked\s+|repo(?:sitory)?\s+|source\s+)?files?|(?:tracked\s+|repo(?:sitory)?\s+|source\s+)?files)(?!\s+(?:permissions?|modes?|names?|paths?|headers?|formats?|encodings?|structures?|ownership|timestamps?|extensions?)\b)\b/i,
	/\bnever\s+(?:edit|modify)\s+(?:any\s+(?:tracked\s+|repo(?:sitory)?\s+|source\s+)?files?|(?:tracked\s+|repo(?:sitory)?\s+|source\s+)?files)\b/i,
	/(?:纯只读|严格只读|仅只读|只读(?:复核|审查|审计|排查|模式|任务))/,
	/(?:不要|严禁|禁止|不得)(?:修改|改动|编辑)(?:(?:任何)?(?:源码|已?跟踪文件|受跟踪文件|仓库文件|项目文件|本地文件|工作区文件|代码文件)|任何文件|文件(?=$|[，,。；;！!？?、)）\]」』\r\n]))/,
	/独立\s*fresh-eyes\s*复核/i,
]

export function parseDurationMs(raw: string): number | null {
	const match = raw.trim().match(new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})$`, 'i'))
	if (!match) return null
	const value = Number.parseFloat(match[1]!)
	const unit = match[2]!.toLowerCase()
	const multiplier = UNIT_MS[unit]
	if (!Number.isFinite(value) || value < 0 || !multiplier) return null
	return Math.round(value * multiplier)
}

function parseDurationRangeMs(
	raw: string,
	options: { allowMs?: boolean } = {},
): { minMs: number; maxMs: number } | null {
	const allowMs = options.allowMs ?? true
	const regex = new RegExp(
		`(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})?${RANGE_SEP_PATTERN}(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})`,
		'i',
	)
	const match = raw.match(regex)
	if (!match) return null
	const lowVal = Number.parseFloat(match[1]!)
	const highUnit = match[4]!.toLowerCase()
	const lowUnit = (match[2] ?? highUnit).toLowerCase()
	if (!allowMs && (lowUnit === 'ms' || highUnit === 'ms')) {
		return null
	}
	const highVal = Number.parseFloat(match[3]!)
	const lowMul = UNIT_MS[lowUnit]
	const highMul = UNIT_MS[highUnit]
	if (!Number.isFinite(lowVal) || !Number.isFinite(highVal) || !lowMul || !highMul) {
		return null
	}
	const a = Math.round(lowVal * lowMul)
	const b = Math.round(highVal * highMul)
	return a <= b ? { minMs: a, maxMs: b } : { minMs: b, maxMs: a }
}

function parsePositiveInt(raw: string): number | null {
	if (!/^\d+$/.test(raw.trim())) return null
	const value = Number.parseInt(raw.trim(), 10)
	return Number.isFinite(value) && value > 0 ? value : null
}

function normalizeEffort(raw: string | null | undefined): string | null {
	if (!raw) return null
	const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '')
	return trimmed || null
}

export function splitModelAndEffort(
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

export function isReadOnlyTaskPrompt(message: string): boolean {
	return READONLY_TASK_PATTERNS.some((pattern) => pattern.test(message))
}

export function detectPromptLocale(message: string): ResolvedLocale {
	// Detect Chinese prompt when Han ideographs are present in the user message.
	return /[\u4e00-\u9fff]/.test(message) ? 'zh' : 'en'
}

export function hasTimeBudget(budget: Pick<ParsedBudget, 'minMs' | 'maxMs'>): boolean {
	return budget.minMs !== null || budget.maxMs !== null
}

/**
 * Parses bilingual task-budget directives from a prompt.
 *
 * Security invariant: untrusted prompt text can NEVER disable task-budget.
 * Disablement is accepted only from trusted sources injected via BudgetConfig.disabledSource.
 */
export function parseTaskBudgetPrompt(
	message: string,
	configInput?: Partial<BudgetConfig>,
): ParsedBudget {
	const config = createDefaultBudgetConfig(configInput)
	let minMs: number | null = null
	let maxMs: number | null = null
	const readOnlyTask = isReadOnlyTaskPrompt(message)
	let maxReadonly = readOnlyTask ? config.readonlyTaskMaxReadonly : config.defaultMaxReadonly
	let maxSameFileReads = readOnlyTask
		? config.readonlyTaskMaxSameFileReads
		: config.defaultMaxSameFileReads
	let model: string | undefined
	let effort: string | undefined
	let hasExplicitBudget = false

	const applyModelAndEffort = (rawModel?: string, rawEffort?: string) => {
		if (rawModel) {
			const parsed = splitModelAndEffort(rawModel, rawEffort)
			if (parsed.model) model = parsed.model
			if (parsed.reasoningEffort) effort = parsed.reasoningEffort
		} else if (rawEffort) {
			const cleanEffort = normalizeEffort(rawEffort)
			if (cleanEffort) effort = cleanEffort
		}
	}

	// 1. Structured bracketed directive: [budget: min=6m, max=15m, max_readonly=40, max_same_file_reads=6, model=GPT5:high]
	const bracketMatch = message.match(/\[\s*budget\s*:\s*([^\]]+)\]/i)
	if (bracketMatch) {
		const body = bracketMatch[1]!
		let rawModel: string | undefined
		let rawEffort: string | undefined
		let matchedDirectiveField = false

		const kvMatches = body.matchAll(/\b([a-z_]+)\s*=\s*([^\s,;]+)/gi)
		for (const kv of kvMatches) {
			const key = kv[1]!.toLowerCase()
			const value = kv[2]!.trim()
			if (key === 'min') {
				const parsed = parseDurationMs(value)
				if (parsed !== null) {
					minMs = parsed
					matchedDirectiveField = true
				}
			} else if (key === 'max') {
				const parsed = parseDurationMs(value)
				if (parsed !== null) {
					maxMs = parsed
					matchedDirectiveField = true
				}
			} else if (key === 'max_readonly') {
				const parsed = parsePositiveInt(value)
				if (parsed !== null) {
					maxReadonly = parsed
					matchedDirectiveField = true
				}
			} else if (key === 'max_same_file_reads') {
				const parsed = parsePositiveInt(value)
				if (parsed !== null) {
					maxSameFileReads = parsed
					matchedDirectiveField = true
				}
			} else if (key === 'model') {
				if (value) {
					rawModel = value
					matchedDirectiveField = true
				}
			} else if (key === 'effort' || key === 'reasoning_effort') {
				if (value) {
					rawEffort = value
					matchedDirectiveField = true
				}
			}
		}
		applyModelAndEffort(rawModel, rawEffort)

		if (minMs === null && maxMs === null) {
			const range = parseDurationRangeMs(body)
			if (range) {
				minMs = range.minMs
				maxMs = range.maxMs
				matchedDirectiveField = true
			}
		}
		if (matchedDirectiveField) {
			hasExplicitBudget = true
		}
	}

	// 2. Unbracketed key-value directive: budget: min=6m max=15m max_readonly=40
	if (minMs === null && maxMs === null) {
		const unbracketedBudgetLine = message.match(/\bbudget\s*[:：]\s*([^\n]+)/i)
		if (unbracketedBudgetLine) {
			const line = unbracketedBudgetLine[1]!
			let rawModel: string | undefined
			let rawEffort: string | undefined
			let matchedField = false

			for (const kv of line.matchAll(
				/\b(min|max|max_readonly|max_same_file_reads|model|effort|reasoning_effort)\s*=\s*([^\s,;]+)/gi,
			)) {
				const key = kv[1]!.toLowerCase()
				const value = kv[2]!.trim()
				if (key === 'min') {
					const parsed = parseDurationMs(value)
					if (parsed !== null) {
						minMs = parsed
						matchedField = true
					}
				} else if (key === 'max') {
					const parsed = parseDurationMs(value)
					if (parsed !== null) {
						maxMs = parsed
						matchedField = true
					}
				} else if (key === 'max_readonly') {
					const parsed = parsePositiveInt(value)
					if (parsed !== null) {
						maxReadonly = parsed
						matchedField = true
					}
				} else if (key === 'max_same_file_reads') {
					const parsed = parsePositiveInt(value)
					if (parsed !== null) {
						maxSameFileReads = parsed
						matchedField = true
					}
				} else if (key === 'model' && !model) {
					if (value) {
						rawModel = value
						matchedField = true
					}
				} else if ((key === 'effort' || key === 'reasoning_effort') && !effort) {
					if (value) {
						rawEffort = value
						matchedField = true
					}
				}
			}
			applyModelAndEffort(rawModel, rawEffort)
			if (matchedField) {
				hasExplicitBudget = true
			}
		}
	}

	// 3. Natural bilingual range expressions (e.g., "budget: 6-15m", "预期耗时：6-15分钟").
	if (minMs === null && maxMs === null) {
		const naturalPatterns = [
			new RegExp(
				`(?:预期时间|预期耗时|预计时间|预计耗时|预算时间|时间预算)\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?\\s*(?:${UNIT_PATTERN})?${RANGE_SEP_PATTERN}\\d+(?:\\.\\d+)?\\s*${UNIT_PATTERN})`,
				'gi',
			),
			new RegExp(
				`\\b(?:time\\s+)?budget\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?\\s*(?:${UNIT_PATTERN})?${RANGE_SEP_PATTERN}\\d+(?:\\.\\d+)?\\s*${UNIT_PATTERN})`,
				'gi',
			),
		]
		for (const pattern of naturalPatterns) {
			for (const match of message.matchAll(pattern)) {
				const range = parseDurationRangeMs(match[1]!, { allowMs: false })
				if (range) {
					minMs = range.minMs
					maxMs = range.maxMs
					hasExplicitBudget = true
					break
				}
			}
			if (minMs !== null || maxMs !== null) break
		}
	}

	// Normalize inverted bounds if both are provided.
	if (minMs !== null && maxMs !== null && minMs > maxMs) {
		const swap = minMs
		minMs = maxMs
		maxMs = swap
	}

	const result: ParsedBudget = {
		minMs,
		maxMs,
		maxReadonly,
		maxSameFileReads,
		hasExplicitBudget,
		...(readOnlyTask ? { readOnlyTask: true as const } : {}),
		detectedLocale: detectPromptLocale(message),
	}
	if (model) result.model = model
	if (effort) result.effort = effort
	return result
}
