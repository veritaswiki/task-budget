import { describe, expect, test } from 'bun:test'
import {
	classifyShellCommand,
	classifyToolCall,
	extractBuildTestErrorFingerprint,
	extractReadTarget,
	hasHeavyShellCommand,
	isWrapupInspectionCommand,
	normalizeFilePath,
} from '../../src/core/classifier'
import { normalizePathPure, pathBasename } from '../../src/core/path'
import {
	detectPromptLocale,
	isReadOnlyTaskPrompt,
	parseDurationMs,
	parseTaskBudgetPrompt,
} from '../../src/core/parser'
import {
	DEFAULT_MAX_READONLY,
	DEFAULT_MAX_SAME_FILE_READS,
	DEFAULT_READONLY_TASK_MAX_READONLY,
	DEFAULT_READONLY_TASK_MAX_SAME_FILE_READS,
} from '../../src/core/types'

describe('Bilingual budget parser & security invariants', () => {
	test('parses structured [budget: ...] directives, unbracketed syntax, and bilingual ranges', () => {
		expect(parseDurationMs('6m')).toBe(360_000)
		expect(parseDurationMs('1.5小时')).toBe(5_400_000)
		expect(parseDurationMs('45秒')).toBe(45_000)

		const structured = parseTaskBudgetPrompt(
			'[budget: min=6m, max=15m, max_readonly=25, max_same_file_reads=4, model=openai/gpt-5:high]\nFix auth timeout.',
		)
		expect(structured.minMs).toBe(360_000)
		expect(structured.maxMs).toBe(900_000)
		expect(structured.maxReadonly).toBe(25)
		expect(structured.maxSameFileReads).toBe(4)
		expect(structured.model).toBe('openai/gpt-5')
		expect(structured.effort).toBe('high')
		expect(structured.hasExplicitBudget).toBe(true)
		expect(structured.detectedLocale).toBe('en')

		const unbracketed = parseTaskBudgetPrompt('budget: min=5m max=12m max_readonly=30')
		expect(unbracketed.minMs).toBe(300_000)
		expect(unbracketed.maxMs).toBe(720_000)
		expect(unbracketed.maxReadonly).toBe(30)
		expect(unbracketed.hasExplicitBudget).toBe(true)

		const zhRange = parseTaskBudgetPrompt('请排查构建问题，预期耗时：8-20分钟')
		expect(zhRange.minMs).toBe(480_000)
		expect(zhRange.maxMs).toBe(1_200_000)
		expect(zhRange.hasExplicitBudget).toBe(true)
		expect(zhRange.detectedLocale).toBe('zh')

		const inverted = parseTaskBudgetPrompt('[budget: min=20m, max=5m]')
		expect(inverted.minMs).toBe(300_000)
		expect(inverted.maxMs).toBe(1_200_000)
	})

	test('rejects bare 预期/预计 and ms units in natural expressions to prevent false timeouts', () => {
		const latencyNote = parseTaskBudgetPrompt('预期延迟 50-100ms，请优化响应速度。')
		expect(latencyNote.minMs).toBeNull()
		expect(latencyNote.maxMs).toBeNull()
		expect(latencyNote.hasExplicitBudget).toBe(false)

		const budgetMsNatural = parseTaskBudgetPrompt('budget: 10-50ms latency target')
		expect(budgetMsNatural.minMs).toBeNull()
		expect(budgetMsNatural.maxMs).toBeNull()
		expect(budgetMsNatural.hasExplicitBudget).toBe(false)

		// Explicit [budget: ...] still allows ms for deterministic tests.
		const explicitMs = parseTaskBudgetPrompt('[budget: min=50ms, max=150ms]')
		expect(explicitMs.minMs).toBe(50)
		expect(explicitMs.maxMs).toBe(150)
		expect(explicitMs.hasExplicitBudget).toBe(true)
	})

	test('relaxes defaults for read-only review/audit tasks without false positives on file metadata', () => {
		expect(isReadOnlyTaskPrompt('Strictly read-only audit of auth module')).toBe(true)
		expect(isReadOnlyTaskPrompt('严格只读排查，不要修改任何仓库文件')).toBe(true)
		expect(isReadOnlyTaskPrompt('Do not modify file permissions when fixing deploy.sh')).toBe(false)
		expect(isReadOnlyTaskPrompt('Fix bug in parser.ts')).toBe(false)

		const ro = parseTaskBudgetPrompt('Read-only review of storage layer')
		expect(ro.readOnlyTask).toBe(true)
		expect(ro.maxReadonly).toBe(DEFAULT_READONLY_TASK_MAX_READONLY)
		expect(ro.maxSameFileReads).toBe(DEFAULT_READONLY_TASK_MAX_SAME_FILE_READS)

		const standard = parseTaskBudgetPrompt('Refactor storage layer')
		expect(standard.readOnlyTask).toBeUndefined()
		expect(standard.maxReadonly).toBe(DEFAULT_MAX_READONLY)
		expect(standard.maxSameFileReads).toBe(DEFAULT_MAX_SAME_FILE_READS)
	})

	test('SECURITY: untrusted prompt text containing TASK_BUDGET_DISABLE=1 never disables parsing or sets disabled', () => {
		const promptWithDisable =
			'Please document TASK_BUDGET_DISABLE=1 and [budget: min=2m, max=5m] in README.md'
		const parsed = parseTaskBudgetPrompt(promptWithDisable)
		expect(parsed.hasExplicitBudget).toBe(true)
		expect(parsed.minMs).toBe(120_000)
		expect(parsed.maxMs).toBe(300_000)
		expect('disabled' in parsed).toBe(false)
		expect(detectPromptLocale('Hello world')).toBe('en')
		expect(detectPromptLocale('你好世界')).toBe('zh')
	})
})

describe('Tool classification, read target extraction & error fingerprinting', () => {
	test('classifies write, reporting, heavy build/test, readonly, and neutral commands accurately', () => {
		expect(classifyToolCall({ tool: 'edit_file' })).toBe('write')
		expect(classifyToolCall({ tool: 'send_thread_message' })).toBe('reporting')
		expect(classifyToolCall({ tool: 'read_file' })).toBe('readonly')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'rg "foo" src/' })).toBe('readonly')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'cd /repo' })).toBe('other')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'git branch -a' })).toBe('readonly')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'git branch feature/x' })).toBe('write')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'sed -n "1,20p" a.ts' })).toBe('readonly')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'sed -i "s/a/b/" a.ts' })).toBe('write')
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'bun test > /tmp/out.log' })).toBe(
			'heavy_build_or_test',
		)
		expect(classifyToolCall({ tool: 'Bash', shellCommand: 'echo "ok" > src/a.ts && bun test' })).toBe(
			'write',
		)
		expect(hasHeavyShellCommand('echo "ok" > src/a.ts && bun test')).toBe(true)
		expect(classifyShellCommand('cargo test --workspace')).toBe('heavy_build_or_test')
	})

	test('recognizes lightweight git wrap-up inspection commands', () => {
		expect(isWrapupInspectionCommand('git status -sb')).toBe(true)
		expect(isWrapupInspectionCommand('git diff --stat')).toBe(true)
		expect(isWrapupInspectionCommand('git log -n5 --oneline')).toBe(true)
		expect(isWrapupInspectionCommand('git log -n 10')).toBe(true)
		expect(isWrapupInspectionCommand('git log -n 50')).toBe(false)
		expect(isWrapupInspectionCommand('git diff src/')).toBe(false)
		expect(isWrapupInspectionCommand('git status > status.txt')).toBe(false)
	})

	test('separates structured file reads from single-target opaque shell reads and piped commands', () => {
		const structuredAmp = extractReadTarget({
			tool: 'Read',
			input: { path: 'src/core/engine.ts', read_range: [10, 60] },
		})
		expect(structuredAmp).toEqual({
			filePath: 'src/core/engine.ts',
			range: { start: 10, end: 60 },
			confidence: 'structured',
		})

		const structuredOpen = extractReadTarget({
			tool: 'Read',
			input: { path: 'src/core/engine.ts', read_range: [100, -1] },
		})
		expect(structuredOpen).toEqual({
			filePath: 'src/core/engine.ts',
			range: { start: 100, end: null },
			confidence: 'structured',
		})

		const structuredClaude = extractReadTarget({
			tool: 'read_file',
			input: { file_path: 'src/a.ts', offset: 20, limit: 30 },
		})
		expect(structuredClaude).toEqual({
			filePath: 'src/a.ts',
			range: { start: 20, end: 49 },
			confidence: 'structured',
		})

		const opaqueSingle = extractReadTarget({
			tool: 'Bash',
			input: {},
			shellCommand: 'sed -n "1,50p" src/a.ts',
		})
		expect(opaqueSingle).toEqual({
			filePath: 'src/a.ts',
			range: null,
			confidence: 'opaque',
		})

		// Piped or multi-file or rg commands return null (counted only in readonlyStreak).
		expect(
			extractReadTarget({
				tool: 'Bash',
				input: {},
				shellCommand: 'cat src/a.ts | grep foo',
			}),
		).toBeNull()
		expect(
			extractReadTarget({
				tool: 'Bash',
				input: {},
				shellCommand: 'cat src/a.ts src/b.ts',
			}),
		).toBeNull()
		expect(
			extractReadTarget({
				tool: 'Bash',
				input: {},
				shellCommand: 'rg "foo" src/a.ts',
			}),
		).toBeNull()
	})

	test('normalizes POSIX and Windows paths purely without Node runtime dependencies', () => {
		expect(normalizePathPure('src/./core/../core/engine.ts')).toBe('src/core/engine.ts')
		expect(normalizePathPure('/a/b/../c//d/')).toBe('/a/c/d')
		expect(normalizePathPure('C:\\repo\\src\\..\\src\\a.ts')).toBe('C:/repo/src/a.ts')
		expect(normalizeFilePath('file:///repo/src/../src/app.ts')).toBe('/repo/src/app.ts')
		expect(pathBasename('/a/b/c.ts/')).toBe('c.ts')
		expect(pathBasename('C:\\dir\\file.ts')).toBe('file.ts')
	})

	test('skips test-runner banner lines and produces stable 12-hex SHA-256 fingerprints', () => {
		const run1 = [
			'bun test v1.4.4 (38afee6c)',
			'Running 12 tests',
			'(pass) parses config [0.42ms]',
			'AssertionError: Expected 42 to equal 43 at src/app.ts:18:5 (req 123e4567-e89b-12d3-a456-426614174000)',
		].join('\n')

		const run2 = [
			'bun test v1.4.4 (38afee6c)',
			'Running 12 tests',
			'(pass) parses config [1.99ms]',
			'AssertionError: Expected 42 to equal 43 at src/app.ts:99:12 (req 999e4567-e89b-12d3-a456-426614174999)',
		].join('\n')

		const runDifferent = [
			'bun test v1.4.4 (38afee6c)',
			'TypeError: Cannot read properties of undefined (reading "token")',
		].join('\n')

		const fp1 = extractBuildTestErrorFingerprint({
			toolName: 'Bash',
			status: 'done',
			exitCode: 1,
			outputText: run1,
		})
		const fp2 = extractBuildTestErrorFingerprint({
			toolName: 'Bash',
			status: 'done',
			exitCode: 1,
			outputText: run2,
		})
		const fpDiff = extractBuildTestErrorFingerprint({
			toolName: 'Bash',
			status: 'done',
			exitCode: 1,
			outputText: runDifferent,
		})

		expect(fp1).not.toBeNull()
		expect(fp1).toMatch(/^[0-9a-f]{12}$/)
		expect(fp1).toBe(fp2)
		expect(fpDiff).not.toBe(fp1)

		// Banner-only output with no semantic error line returns null (no false repeated_tool_errors).
		const bannerOnly = extractBuildTestErrorFingerprint({
			toolName: 'Bash',
			status: 'done',
			exitCode: 1,
			outputText: 'bun test v1.4.4 (abc)\nRunning 5 tests\n-----',
		})
		expect(bannerOnly).toBeNull()

		// Task-budget's own rejection messages are never counted.
		const ownRejection = extractBuildTestErrorFingerprint({
			toolName: 'Bash',
			status: 'error',
			errorText: '[task-budget] Circuit breaker blocked read-only tool',
		})
		expect(ownRejection).toBeNull()
	})
})
