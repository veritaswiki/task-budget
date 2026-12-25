import { fingerprint12 } from './hash.js'
import { normalizePathPure, pathBasename } from './path.js'
import {
	BUDGET_TAG,
	type CanonicalToolInput,
	type LineRange,
	type ReadTarget,
	type ToolCategory,
} from './types.js'

const WRITE_TOOLS = new Set([
	'create_file',
	'edit_file',
	'write_file',
	'write',
	'edit',
	'apply_patch',
	'delete_file',
	'rename_file',
	'notebook_edit',
	'notebookedit',
	'multi_edit',
	'multiedit',
	'patch_file',
	'mcp_tools_create_file',
	'mcp_tools_edit_file',
])

const REPORTING_TOOLS = new Set([
	'send_thread_message',
	'mcp_tools_send_thread_message',
	'send_message',
])

const READONLY_TOOLS = new Set([
	'read',
	'read_file',
	'view_file',
	'grep',
	'grep_search',
	'glob',
	'finder',
	'find_by_name',
	'list_dir',
	'ls',
	'search',
	'codebase_search',
	'web_search',
	'websearch',
	'read_web_page',
	'webfetch',
	'read_thread',
	'get_thread_status',
	'list_resources',
	'read_resource',
	'look_at',
	'view_media',
	'mcp_tools_web_search',
	'mcp_tools_read_web_page',
	'mcp_tools_read_thread',
	'mcp_tools_get_thread_status',
	'mcp_tools_view_media',
])

const FILE_READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'look_at'])

const SHELL_READONLY_BINS = new Set([
	'rg',
	'grep',
	'egrep',
	'fgrep',
	'ag',
	'ack',
	'fd',
	'find',
	'ls',
	'll',
	'la',
	'tree',
	'cat',
	'head',
	'tail',
	'less',
	'more',
	'awk',
	'cut',
	'sort',
	'uniq',
	'wc',
	'tr',
	'nl',
	'bat',
	'stat',
	'file',
	'which',
	'whereis',
	'type',
	'pwd',
	'echo',
	'printf',
	'realpath',
	'readlink',
	'dirname',
	'basename',
	'jq',
	'yq',
	'du',
	'df',
	'env',
	'printenv',
	'uname',
	'whoami',
	'id',
	'ps',
	'pgrep',
	'ss',
	'lsof',
	'true',
	'false',
	'test',
	'[',
])

const SHELL_FILE_READ_BINS = new Set(['cat', 'head', 'tail', 'nl', 'bat', 'less', 'more', 'sed'])

const SHELL_WRITE_BINS = new Set([
	'tee',
	'cp',
	'mv',
	'rm',
	'mkdir',
	'touch',
	'chmod',
	'chown',
	'install',
	'patch',
	'ln',
	'truncate',
	'dd',
])

const GIT_READONLY_SUBCOMMANDS = new Set([
	'status',
	'log',
	'show',
	'diff',
	'rev-parse',
	'ls-files',
	'ls-tree',
	'blame',
	'grep',
	'describe',
	'shortlog',
	'reflog',
	'merge-base',
	'cat-file',
])

const GIT_WRITE_SUBCOMMANDS = new Set([
	'add',
	'commit',
	'push',
	'apply',
	'checkout',
	'switch',
	'restore',
	'stash',
	'rm',
	'mv',
	'merge',
	'rebase',
	'cherry-pick',
	'reset',
	'clean',
	'init',
])

const HEAVY_BUILD_TEST_PATTERNS: RegExp[] = [
	/^(?:bun|npm|pnpm|yarn)\s+(?:test|run\s+(?:test|build|lint|typecheck|check|ci|e2e)|build|check|typecheck|lint)\b/i,
	/^(?:bunx|npx)\s+(?:vitest|jest|mocha|playwright|cypress|tsc|eslint|biome|turbo|nx)\b/i,
	/^(?:vitest|jest|mocha|pytest|playwright|cypress|tsc|eslint|biome|ruff|mypy|pyright|flake8|turbo|nx)\b/i,
	/^python(?:3)?\s+-m\s+(?:pytest|unittest|mypy)\b/i,
	/^cargo\s+(?:test|build|check|clippy|nextest)\b/i,
	/^go\s+(?:test|build|vet)\b/i,
	/^(?:make|cmake|ninja|gradle|gradlew|mvn|bazel|xcodebuild|docker\s+build)\b/i,
	/^swift\s+(?:build|test)\b/i,
]

const GIT_BRANCH_MUTATING_FLAGS =
	/^-(?:[dDmMcCfFu]|-delete|-move|-copy|-force|-set-upstream-to(?:=.*)?|-unset-upstream|-edit-description|-track(?:=.*)?|-no-track)$/

const GIT_BRANCH_OPTIONAL_VALUE_FLAGS = new Set([
	'--contains',
	'--no-contains',
	'--merged',
	'--no-merged',
	'--points-at',
	'--column',
	'--color',
	'--abbrev',
])

const GIT_BRANCH_REQUIRED_VALUE_FLAGS = new Set(['--sort', '--format'])

const GIT_DIFF_SUMMARY_FLAGS = new Set([
	'--stat',
	'--shortstat',
	'--numstat',
	'--name-only',
	'--name-status',
	'--summary',
])

const RUNNER_BANNER_PATTERNS: RegExp[] = [
	/^bun\s+test\s+v[\d.]+/i,
	/^vitest\s+v?[\d.]+/i,
	/^run\s+v[\d.]+/i,
	/^running\s+\d+\s+tests?/i,
	/^running\s+unittests?/i,
	/^ran\s+\d+\s+tests?/i,
	/^collected\s+\d+\s+items?/i,
	/^platform\s+\w+\s+--/i,
	/^(?:rootdir|cachedir|configfile|plugins):/i,
	/^=+\s*(?:test\s+session\s+starts|short\s+test\s+summary|run\b|failures|errors)\s*=*$/i,
	/^-+$/,
	/^=+\s*\d+\s+failed/i,
	/^test\s+result:\s*failed\./i,
	/^\(pass\)\s+/i,
	/^(?:pass|ok)\s+/i,
	/^[✓✔]\s+/,
	/^>\s+\S+/,
	/^\$\s+\S+/,
	/^(?:compiling|finished|checking|blocking\s+waiting\s+for\s+file\s+lock)\s+/i,
	/^npm\s+err!\s+(?:lifecycle|exit\s+status|code\s+\d+)/i,
	/^error:\s*script\s+"[^"]+"\s+exited\s+with\s+code\s+\d+/i,
]

const STRONG_ERROR_LINE_PATTERN =
	/\b(?:error|err!|fail(?:ed|ure)?|exception|panic|assertion(?:error)?|expected|traceback|syntaxerror|typeerror|referenceerror|rangeerror|cannot\s+find|undefined\s+reference|ts\d{4}|e\d{4})\b|\(fail\)|^✗|^×/i

export function splitShellCommandSegments(command: string): string[] {
	const segments: string[] = []
	let current = ''
	let quote: '"' | "'" | null = null
	let escaped = false

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!
		const next = command[i + 1]
		if (escaped) {
			current += ch
			escaped = false
			continue
		}
		if (ch === '\\' && quote !== "'") {
			current += ch
			escaped = true
			continue
		}
		if (quote) {
			current += ch
			if (ch === quote) quote = null
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			current += ch
			continue
		}
		if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
			if (current.trim()) segments.push(current.trim())
			current = ''
			i += 1
			continue
		}
		if (ch === ';' || ch === '|' || ch === '\n') {
			if (current.trim()) segments.push(current.trim())
			current = ''
			continue
		}
		current += ch
	}
	if (current.trim()) segments.push(current.trim())
	return segments
}

export function hasUnquotedPipe(command: string): boolean {
	let quote: '"' | "'" | null = null
	let escaped = false
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!
		const next = command[i + 1]
		if (escaped) {
			escaped = false
			continue
		}
		if (ch === '\\' && quote !== "'") {
			escaped = true
			continue
		}
		if (quote) {
			if (ch === quote) quote = null
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			continue
		}
		if (ch === '|') {
			if (next === '|') {
				i += 1
				continue
			}
			return true
		}
	}
	return false
}

export function tokenizeSimpleShellSegment(segment: string): string[] {
	const tokens: string[] = []
	let current = ''
	let quote: '"' | "'" | null = null
	let escaped = false

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!
		if (escaped) {
			current += ch
			escaped = false
			continue
		}
		if (ch === '\\' && quote !== "'") {
			escaped = true
			continue
		}
		if (quote) {
			if (ch === quote) {
				quote = null
			} else {
				current += ch
			}
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			continue
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current)
				current = ''
			}
			continue
		}
		current += ch
	}
	if (current) tokens.push(current)
	return tokens
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
	let idx = 0
	while (idx < tokens.length) {
		const tok = tokens[idx]!
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			idx += 1
			continue
		}
		if (tok === 'env' || tok === 'command' || tok === 'time' || tok === 'nice') {
			idx += 1
			continue
		}
		break
	}
	return tokens.slice(idx)
}

function hasFileWriteRedirection(segment: string): boolean {
	const unquoted = segment.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
	const stripped = unquoted
		.replace(/(?:\d|&)?>\s*&\d+/g, '')
		.replace(/(?:\d|&)?>>?\s*\/dev\/null\b/g, '')
	return /(?:^|[^<])(?:>>?|&>)\s*[^\s&|;]+/.test(stripped)
}

function isHeavyBuildOrTestTokens(tokens: string[]): boolean {
	if (tokens.length === 0) return false
	const bin = pathBasename(tokens[0]!.replace(/[<>].*$/, '')).toLowerCase()
	if (!bin) return false
	const normalized = [bin, ...tokens.slice(1)].join(' ')
	return HEAVY_BUILD_TEST_PATTERNS.some((pattern) => pattern.test(normalized))
}

export function hasHeavyShellCommand(command: string): boolean {
	const segments = splitShellCommandSegments(command)
	for (const seg of segments) {
		const tokens = stripLeadingEnvAndWrappers(tokenizeSimpleShellSegment(seg))
		if (isHeavyBuildOrTestTokens(tokens)) {
			return true
		}
	}
	return false
}

function getGitSubcommand(tokens: string[]): { subcommand: string | null; rest: string[] } {
	let i = 1
	while (i < tokens.length) {
		const tok = tokens[i]!
		if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') {
			i += 2
			continue
		}
		if (tok.startsWith('-')) {
			i += 1
			continue
		}
		return { subcommand: tok.toLowerCase(), rest: tokens.slice(i + 1) }
	}
	return { subcommand: null, rest: [] }
}

function classifyGitBranch(rest: string[]): 'write' | 'readonly' {
	let isListMode = false
	let hasPositional = false
	let skipNext = false

	for (let i = 0; i < rest.length; i++) {
		const tok = rest[i]!
		if (skipNext) {
			skipNext = false
			continue
		}
		if (tok === '--') {
			if (i + 1 < rest.length) hasPositional = true
			break
		}
		if (GIT_BRANCH_MUTATING_FLAGS.test(tok)) {
			return 'write'
		}
		if (/^-[a-zA-Z]{2,}$/.test(tok) && /[dDmMcCfFu]/.test(tok.slice(1))) {
			return 'write'
		}
		if (tok === '-l' || tok === '--list') {
			isListMode = true
			continue
		}
		if (tok.startsWith('-')) {
			if (GIT_BRANCH_REQUIRED_VALUE_FLAGS.has(tok)) {
				skipNext = true
			} else if (GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(tok)) {
				const next = rest[i + 1]
				if (next !== undefined && !next.startsWith('-')) {
					skipNext = true
				}
			}
			continue
		}
		hasPositional = true
	}

	return hasPositional && !isListMode ? 'write' : 'readonly'
}

export function isWrapupInspectionCommand(command: string): boolean {
	const segments = splitShellCommandSegments(command)
	if (segments.length === 0) return false

	let hasWrapupCheck = false
	for (const seg of segments) {
		if (hasFileWriteRedirection(seg)) return false
		const tokens = stripLeadingEnvAndWrappers(tokenizeSimpleShellSegment(seg))
		if (tokens.length === 0) continue

		const bin = pathBasename(tokens[0]!).toLowerCase()
		if (bin === 'cd') continue
		if (bin !== 'git') return false

		const { subcommand, rest } = getGitSubcommand(tokens)
		if (!subcommand) return false

		if (subcommand === 'status' || subcommand === 'rev-parse') {
			hasWrapupCheck = true
			continue
		}
		if (
			subcommand === 'branch' &&
			rest.includes('--show-current') &&
			classifyGitBranch(rest) === 'readonly'
		) {
			hasWrapupCheck = true
			continue
		}
		if (
			subcommand === 'diff' &&
			rest.some((tok) => GIT_DIFF_SUMMARY_FLAGS.has(tok) || tok.startsWith('--stat='))
		) {
			hasWrapupCheck = true
			continue
		}
		if (subcommand === 'log') {
			const hasSmallLimit = rest.some((tok, idx) => {
				if (/^-[1-9]$|^-(?:10)$/.test(tok)) return true
				if (/^-n(?:[1-9]|10)$/.test(tok)) return true
				if (/^--max-count=(?:[1-9]|10)$/.test(tok)) return true
				if ((tok === '-n' || tok === '--max-count') && idx + 1 < rest.length) {
					return /^(?:[1-9]|10)$/.test(rest[idx + 1]!)
				}
				return false
			})
			if (hasSmallLimit) {
				hasWrapupCheck = true
				continue
			}
		}

		return false
	}

	return hasWrapupCheck
}

export function classifyShellCommand(command: string): ToolCategory {
	const segments = splitShellCommandSegments(command)
	if (segments.length === 0) return 'other'

	let hasWrite = false
	let hasHeavy = false
	let hasReadonly = false
	let allReadonly = true

	for (const seg of segments) {
		const tokens = stripLeadingEnvAndWrappers(tokenizeSimpleShellSegment(seg))

		if (isHeavyBuildOrTestTokens(tokens)) {
			hasHeavy = true
			allReadonly = false
			continue
		}

		if (hasFileWriteRedirection(seg)) {
			hasWrite = true
			allReadonly = false
			continue
		}

		if (tokens.length === 0) continue

		const bin = pathBasename(tokens[0]!).toLowerCase()

		if (bin === 'cd') {
			continue
		}

		if (SHELL_WRITE_BINS.has(bin)) {
			hasWrite = true
			allReadonly = false
			continue
		}

		if (bin === 'sed' || bin === 'perl') {
			const isInPlace = tokens.slice(1).some((t) => /^-i(?:\S*)?$|^--in-place(?:=.*)?$/.test(t))
			if (isInPlace) {
				hasWrite = true
				allReadonly = false
			} else if (bin === 'sed') {
				hasReadonly = true
			} else {
				allReadonly = false
			}
			continue
		}

		if (bin === 'git') {
			const { subcommand, rest } = getGitSubcommand(tokens)
			if (subcommand && GIT_WRITE_SUBCOMMANDS.has(subcommand)) {
				hasWrite = true
				allReadonly = false
				continue
			}
			if (subcommand === 'branch') {
				if (classifyGitBranch(rest) === 'write') {
					hasWrite = true
					allReadonly = false
				} else {
					hasReadonly = true
				}
				continue
			}
			if (subcommand && GIT_READONLY_SUBCOMMANDS.has(subcommand)) {
				hasReadonly = true
				continue
			}
			allReadonly = false
			continue
		}

		if (SHELL_READONLY_BINS.has(bin)) {
			hasReadonly = true
			continue
		}

		if (bin === 'amp' && tokens[1] === 'plugins' && tokens[2] === 'list') {
			hasReadonly = true
			continue
		}

		if (
			(bin === 'gh' || bin === 'glab') &&
			tokens.some((t) => t === 'view' || t === 'list' || t === 'status' || t === 'diff')
		) {
			hasReadonly = true
			continue
		}

		allReadonly = false
	}

	if (hasWrite) return 'write'
	if (hasHeavy) return 'heavy_build_or_test'
	if (allReadonly && hasReadonly) return 'readonly'
	return 'other'
}

export function classifyToolCall(params: {
	tool: string
	shellCommand?: string | null
	modifiedFilesCount?: number
	isReportingTool?: boolean
}): ToolCategory {
	const normalizedTool = params.tool.trim().toLowerCase()

	if (params.isReportingTool || REPORTING_TOOLS.has(normalizedTool)) {
		return 'reporting'
	}
	if ((params.modifiedFilesCount ?? 0) > 0 || WRITE_TOOLS.has(normalizedTool)) {
		return 'write'
	}
	if (params.shellCommand) {
		return classifyShellCommand(params.shellCommand)
	}
	if (READONLY_TOOLS.has(normalizedTool)) {
		return 'readonly'
	}
	return 'other'
}

export function classifyCanonicalTool(tool: CanonicalToolInput): ToolCategory {
	return classifyToolCall({
		tool: tool.rawToolName,
		shellCommand: tool.shellCommand,
		modifiedFilesCount: tool.modifiedFilePaths?.length ?? 0,
		isReportingTool: tool.isReportingTool,
	})
}

export function normalizeFilePath(
	raw: string,
	filePathFromURI?: (uri: string) => string,
): string {
	const trimmed = raw.trim()
	if (!trimmed) return ''
	let resolved = trimmed
	if (trimmed.startsWith('file://')) {
		resolved = filePathFromURI ? filePathFromURI(trimmed) : trimmed.replace(/^file:\/\//, '')
	}
	return normalizePathPure(resolved)
}

function parsePositiveNumber(val: unknown): number | null {
	if (typeof val === 'number' && Number.isFinite(val) && val >= 1) {
		return Math.floor(val)
	}
	return null
}

export function extractLineRangeFromInput(input: Record<string, unknown>): LineRange | null {
	// Amp Read: read_range: [start, end] (end=-1 means EOF)
	const readRange = input.read_range ?? input.readRange
	if (Array.isArray(readRange) && readRange.length >= 1) {
		const start = parsePositiveNumber(readRange[0])
		if (start !== null) {
			const rawEnd = readRange[1]
			if (typeof rawEnd === 'number' && Number.isFinite(rawEnd)) {
				return { start, end: rawEnd < 0 ? null : Math.max(start, Math.floor(rawEnd)) }
			}
			return { start, end: null }
		}
	}

	// StartLine / EndLine / start_line / end_line / startLine / endLine
	const startLine =
		parsePositiveNumber(input.StartLine) ??
		parsePositiveNumber(input.start_line) ??
		parsePositiveNumber(input.startLine)
	const endLine =
		parsePositiveNumber(input.EndLine) ??
		parsePositiveNumber(input.end_line) ??
		parsePositiveNumber(input.endLine)
	if (startLine !== null || endLine !== null) {
		const start = startLine ?? 1
		const end = endLine !== null ? Math.max(start, endLine) : null
		return { start, end }
	}

	// Claude Read: offset (1-based) + limit (line count)
	const offset = parsePositiveNumber(input.offset)
	const limit = parsePositiveNumber(input.limit)
	if (offset !== null || limit !== null) {
		const start = offset ?? 1
		const end = limit !== null ? start + limit - 1 : null
		return { start, end }
	}

	return null
}

/**
 * Extracts a structured or opaque read target:
 * - Structured file read tools (`read`, `read_file`, `view_file`, `look_at`) return confidence='structured' with optional line range.
 * - Single-target unpiped shell reads (`cat`, `head`, `tail`, `sed -n`, `nl`, `bat`, `less`, `more`) return confidence='opaque' without fabricating line numbers.
 * - Piped commands, `rg`, `grep`, `git show`, and multi-file shell reads return null (counted only in readonlyStreak).
 */
export function extractReadTarget(params: {
	tool: string
	input: Record<string, unknown>
	shellCommand?: string | null
	filePathFromURI?: (uri: string) => string
}): ReadTarget | null {
	const normalizedTool = params.tool.trim().toLowerCase()

	if (FILE_READ_TOOLS.has(normalizedTool)) {
		for (const key of ['path', 'Path', 'file_path', 'filePath', 'uri']) {
			const val = params.input[key]
			if (typeof val === 'string' && val.trim()) {
				const normalized = normalizeFilePath(val, params.filePathFromURI)
				if (!normalized) return null
				return {
					filePath: normalized,
					range: extractLineRangeFromInput(params.input),
					confidence: 'structured',
				}
			}
		}
		return null
	}

	if (params.shellCommand) {
		if (hasUnquotedPipe(params.shellCommand)) {
			return null
		}
		const segments = splitShellCommandSegments(params.shellCommand)
		const nonCdSegments: string[] = []
		for (const seg of segments) {
			if (hasFileWriteRedirection(seg)) return null
			const tokens = stripLeadingEnvAndWrappers(tokenizeSimpleShellSegment(seg))
			if (tokens.length === 0) continue
			const bin = pathBasename(tokens[0]!).toLowerCase()
			if (bin === 'cd') continue
			nonCdSegments.push(seg)
		}

		// Require single-target unpiped shell file read.
		if (nonCdSegments.length !== 1) return null
		const tokens = stripLeadingEnvAndWrappers(tokenizeSimpleShellSegment(nonCdSegments[0]!))
		if (tokens.length < 2) return null

		const bin = pathBasename(tokens[0]!).toLowerCase()
		if (!SHELL_FILE_READ_BINS.has(bin)) return null
		if (bin === 'sed' && tokens.some((t) => /^-i(?:\S*)?$|^--in-place(?:=.*)?$/.test(t))) {
			return null
		}

		let skipNext = false
		let skipSedScript = bin === 'sed' && !tokens.includes('-e') && !tokens.includes('-f')
		const fileTargets: string[] = []

		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i]!
			if (skipNext) {
				skipNext = false
				continue
			}
			if (tok === '--') continue
			if (tok.startsWith('-')) {
				const takesValue =
					((bin === 'head' || bin === 'tail') && (tok === '-n' || tok === '-c')) ||
					(bin === 'sed' && (tok === '-e' || tok === '-f')) ||
					(bin === 'bat' && (tok === '-r' || tok === '-l')) ||
					(bin === 'nl' &&
						(tok === '-b' || tok === '-n' || tok === '-v' || tok === '-w' || tok === '-s'))
				if (takesValue) {
					skipNext = true
				}
				continue
			}
			if (skipSedScript) {
				skipSedScript = false
				continue
			}
			if (tok.startsWith('>') || tok.startsWith('<') || tok === '/dev/null') continue
			fileTargets.push(tok)
		}

		if (fileTargets.length !== 1) return null
		const normalized = normalizeFilePath(fileTargets[0]!, params.filePathFromURI)
		if (!normalized) return null

		return {
			filePath: normalized,
			range: null,
			confidence: 'opaque',
		}
	}

	return null
}

function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

function isRunnerBannerLine(line: string): boolean {
	return RUNNER_BANNER_PATTERNS.some((pattern) => pattern.test(line))
}

function normalizeErrorLineForFingerprint(line: string): string {
	return line
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
		.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
		.replace(/(?:\/tmp|\/var\/folders|\/private\/tmp)\/[^\s:'"]+/g, '<tmp>')
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, '<dur>')
		.replace(/:\d+(?::\d+)?/g, ':<line>')
		.replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 160)
}

/**
 * Extracts a short irreversible 12-hex SHA-256 fingerprint for build/test failures.
 *
 * Rules (frozen spec §3.5):
 * - Only called for build/test/lint/typecheck commands (never ordinary shell commands).
 * - Never counts task-budget's own rejections.
 * - Skips known test-runner banner lines and selects the first semantic error line.
 * - Returns null when no meaningful error line can be identified (preventing false repeated_tool_errors).
 */
export function extractBuildTestErrorFingerprint(params: {
	toolName: string
	status: 'done' | 'error' | 'cancelled'
	exitCode?: number | null
	errorText?: string | null
	outputText?: string | null
}): string | null {
	if (params.status === 'cancelled') return null

	const rawCombined = [params.errorText ?? '', params.outputText ?? '']
		.filter((part) => part.trim().length > 0)
		.join('\n')

	if (rawCombined.includes(BUDGET_TAG)) return null

	const isFailed =
		params.status === 'error' ||
		(params.exitCode !== undefined && params.exitCode !== null && params.exitCode !== 0)
	if (!isFailed) return null

	const lines = stripAnsi(rawCombined)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)

	const nonBannerLines = lines.filter((line) => !isRunnerBannerLine(line))
	if (nonBannerLines.length === 0) {
		return null
	}

	const preferredLine =
		nonBannerLines.find((line) => STRONG_ERROR_LINE_PATTERN.test(line)) ?? nonBannerLines[0]!

	const normalized = normalizeErrorLineForFingerprint(preferredLine)
	if (normalized.replace(/[^A-Za-z0-9]/g, '').length < 4) {
		return null
	}

	const normalizedTool = params.toolName.trim().toLowerCase()
	return fingerprint12(`${normalizedTool}:${normalized}`)
}

export function extractModifiedPathsFromInput(
	tool: string,
	input: Record<string, unknown>,
	filePathFromURI?: (uri: string) => string,
): string[] {
	const normalizedTool = tool.trim().toLowerCase()
	if (!WRITE_TOOLS.has(normalizedTool)) return []

	const paths: string[] = []
	for (const key of ['path', 'Path', 'file_path', 'filePath', 'notebook_path', 'uri']) {
		const val = input[key]
		if (typeof val === 'string' && val.trim()) {
			const norm = normalizeFilePath(val, filePathFromURI)
			if (norm) paths.push(norm)
		}
	}
	return paths
}
