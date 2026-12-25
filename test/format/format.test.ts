import { describe, expect, test } from 'bun:test'
import type { LiveCardPhase } from '../../src/core/types'
import { redactSecrets, sanitizeFileBasename, sanitizeLogText } from '../../src/format/sanitize'
import {
	MAX_THREAD_STATUS_WORDS,
	countStatusWords,
	formatLiveCardStatus,
	formatModelBadge,
	normalizeModelShortName,
} from '../../src/format/status'
import {
	renderParentAlertMessage,
	renderRejectionMessage,
	renderReminderMessage,
	resolveLocale,
} from '../../src/format/templates'

describe('Display layer: sanitization, model badges, <=7 words matrix & bilingual templates', () => {
	test('sanitizes file basenames and redacts tokens/secrets from logs', () => {
		expect(sanitizeFileBasename('/var/private/dir/my file (1).ts')).toBe('my_file__1_.ts')
		expect(sanitizeFileBasename('a'.repeat(80) + '.ts')?.length).toBeLessThanOrEqual(48)

		const dirty = '\u001b[31mAuth failed: Bearer eyJhbGciOiJIUzI1NiJ9.secret token=my_secret_value_123\u001b[0m'
		const clean = sanitizeLogText(dirty)
		expect(clean).not.toContain('\u001b')
		expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
		expect(clean).not.toContain('my_secret_value_123')
		expect(clean).toContain('[REDACTED]')

		const awsText = redactSecrets('key AKIA1234567890ABCDEF leaked')
		expect(awsText).not.toContain('AKIA1234567890ABCDEF')
	})

	test('normalizes public model families and supports custom modelAliases injection', () => {
		expect(normalizeModelShortName('openai/gpt-5')).toBe('GPT5')
		expect(normalizeModelShortName('openai/gpt-5-codex')).toBe('Codex5')
		expect(normalizeModelShortName('openai/o4-mini')).toBe('o4m')
		expect(normalizeModelShortName('anthropic/claude-sonnet-4-5-20250929')).toBe('Sonnet4.5')
		expect(normalizeModelShortName('google/gemini-2.5-pro')).toBe('Gem2.5Pro')
		expect(normalizeModelShortName('deepseek/deepseek-r1')).toBe('DS-R1')
		expect(formatModelBadge('openai/gpt-5', 'high')).toBe('GPT5:high')
		expect(formatModelBadge('high', 'high')).toBe('high')

		// User-injected modelAliases override default formatting cleanly.
		const aliases = { 'custom/my-fast-model': 'FastM' }
		expect(formatModelBadge('custom/my-fast-model', 'medium', aliases)).toBe('FastM:medium')
	})

	test('enforces <= 7 words across every live card phase, warn-only, and disabled state', () => {
		const phases: LiveCardPhase[] = [
			'running',
			'spin_warning',
			'circuit_break',
			'over_budget',
			'done',
			'early_finish',
			'error',
			'cancelled',
		]

		for (const phase of phases) {
			const status = formatLiveCardStatus({
				model: 'openai/gpt-5',
				reasoningEffort: 'high',
				elapsedMs: 4 * 60_000,
				minMs: 5 * 60_000,
				maxMs: 15 * 60_000,
				readonlyStreak: 18,
				maxReadonly: 40,
				sameFileRedundantMax: 7,
				maxSameFileReads: 6,
				phase,
				diagnosis: phase === 'circuit_break' ? 'repeated_file_reads' : 'over_budget',
				enforcementMode: 'enforce',
			})
			expect(countStatusWords(status)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
		}

		// Warn-only over_budget renders [~OVER]
		const warnOver = formatLiveCardStatus({
			model: 'openai/gpt-5',
			reasoningEffort: 'high',
			elapsedMs: 16 * 60_000,
			minMs: null,
			maxMs: 15 * 60_000,
			readonlyStreak: 5,
			maxReadonly: 40,
			phase: 'over_budget',
			enforcementMode: 'warn-only',
		})
		expect(warnOver).toContain('[~OVER]')
		expect(countStatusWords(warnOver)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)

		// Disabled state explicitly surfaces disabled:<source>
		const disabledStatus = formatLiveCardStatus({
			model: 'openai/gpt-5',
			reasoningEffort: 'high',
			elapsedMs: 1_000,
			minMs: null,
			maxMs: null,
			readonlyStreak: 0,
			maxReadonly: 40,
			phase: 'running',
			enforcementMode: 'disabled',
			disabledSource: 'manual-command',
		})
		expect(disabledStatus).toContain('disabled:manual-command')
		expect(countStatusWords(disabledStatus)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
	})

	test('multi-model x multi-effort x multi-phase <= 7 words matrix', () => {
		const models: Array<string | null> = [
			'openai/gpt-5',
			'openai/gpt-5-codex',
			'openai/gpt-4o-mini',
			'openai/o4-mini',
			'anthropic/claude-opus-4-6',
			'anthropic/claude-sonnet-4-5-20250929',
			'google/gemini-2.5-pro',
			'google/gemini-2.5-flash-lite',
			'deepseek/deepseek-r1',
			'deepseek/deepseek-v3',
			'xai/grok-3-fast',
			'zhipu/glm-4.5-flash',
			'qwen/qwen3-coder',
			'moonshot/kimi-k2',
			'minimax/minimax-m2-flash',
			'provider/extra-long-custom-model-name-20261225',
			null,
		]
		const efforts: Array<string | null> = ['high', 'xhigh', 'medium', null]
		const phases: LiveCardPhase[] = [
			'running',
			'spin_warning',
			'circuit_break',
			'over_budget',
			'done',
			'early_finish',
			'error',
			'cancelled',
		]
		const aliases = { 'provider/extra-long-custom-model-name-20261225': 'CustomLongAlias' }

		let checked = 0
		for (const model of models) {
			for (const effort of efforts) {
				for (const phase of phases) {
					for (const enforcementMode of ['enforce', 'warn-only'] as const) {
						const status = formatLiveCardStatus({
							model,
							reasoningEffort: effort,
							modelAliases: aliases,
							elapsedMs: 12 * 60_000 + 30_000,
							minMs: 5 * 60_000,
							maxMs: 20 * 60_000,
							readonlyStreak: 19,
							maxReadonly: 40,
							sameFileRedundantMax: 8,
							maxSameFileReads: 6,
							phase,
							diagnosis: phase === 'circuit_break' ? 'repeated_file_reads' : 'over_budget',
							enforcementMode,
							note: phase === 'error' ? 'retry' : null,
						})
						expect(status.length).toBeGreaterThan(0)
						expect(countStatusWords(status)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
						checked += 1
					}
				}
				for (const disabledSource of ['env', 'user-config', 'manual-command'] as const) {
					const status = formatLiveCardStatus({
						model,
						reasoningEffort: effort,
						modelAliases: aliases,
						elapsedMs: 5_000,
						minMs: null,
						maxMs: null,
						readonlyStreak: 0,
						maxReadonly: 40,
						phase: 'running',
						enforcementMode: 'disabled',
						disabledSource,
					})
					expect(status).toContain(`disabled:${disabledSource}`)
					expect(countStatusWords(status)).toBeLessThanOrEqual(MAX_THREAD_STATUS_WORDS)
					checked += 1
				}
			}
		}
		expect(checked).toBeGreaterThan(1000)
	})

	test('renders English (default) and Chinese templates and supports locale=auto', () => {
		expect(resolveLocale('en', 'zh')).toBe('en')
		expect(resolveLocale('zh', 'en')).toBe('zh')
		expect(resolveLocale('auto', 'zh')).toBe('zh')
		expect(resolveLocale('auto', 'en')).toBe('en')

		const rejectEffect = {
			type: 'tool.decision' as const,
			action: 'reject' as const,
			lockKind: 'same_file_limit' as const,
			diagnosis: 'repeated_file_reads' as const,
			toolName: 'read_file',
			elapsedMs: 120_000,
			maxMs: 600_000,
			readonlyStreak: 12,
			readonlyStreakMax: 12,
			maxReadonly: 40,
			sameFileRedundantMax: 7,
			maxSameFileReads: 6,
			fileBasename: 'engine.ts',
			readOnlyTask: false,
			permanent: false,
		}
		const enReject = renderRejectionMessage(rejectEffect, 'en')
		const zhReject = renderRejectionMessage(rejectEffect, 'zh')
		expect(enReject).toContain('Circuit breaker blocked')
		expect(enReject).toContain('engine.ts')
		expect(zhReject).toContain('熔断拦截')
		expect(zhReject).toContain('engine.ts')

		const reminderEn = renderReminderMessage(
			{
				type: 'reminder.inject',
				kind: 'min_spin_warning',
				elapsedMs: 360_000,
				minMs: 360_000,
				toolCalls: 25,
				writeCalls: 0,
				readonlyStreak: 22,
				sameFileRedundantMax: 3,
				buildTestFailures: 0,
			},
			'en',
		)
		expect(reminderEn).toContain('Reached min checkpoint')

		const alertZh = renderParentAlertMessage(
			{
				type: 'parent.alert',
				checkpoint: 'max_exceeded',
				parentRef: 'T-parent',
				elapsedMs: 900_000,
				minMs: 360_000,
				maxMs: 900_000,
				diagnosis: 'over_budget',
				toolCalls: 10,
				writeCalls: 2,
				readonlyStreakMax: 4,
				sameFileRedundantMax: 1,
				buildTestFailures: 0,
			},
			'T-child',
			'zh',
		)
		expect(alertZh).toContain('触发超预期检查点')
	})
})
