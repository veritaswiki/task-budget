import { splitModelAndEffort } from '../../core/parser.js'
import type { HarnessCapabilities } from '../../core/types.js'

export interface ThreadModelInfo {
	model: string | null
	reasoningEffort: string | null
}

export const AMP_HARNESS_CAPABILITIES: HarnessCapabilities = {
	harness: 'amp',
	processModel: 'long-lived',
	canBlockLocalTools: true,
	hasActiveTimers: true,
	reminderChannel: 'tool-result-rewrite',
	statusChannel: 'thread-card-7w',
	parentAlertChannel: 'direct-thread-message',
	unobservableToolClasses: [
		'Task (subagent launcher itself)',
		'code_exec',
		'skill',
		'remote MCP servers configured in Amp settings',
	],
}

function tryParseJsonObject(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>
	}
	if (typeof value === 'string') {
		const trimmed = value.trim()
		if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
			try {
				const parsed = JSON.parse(trimmed)
				if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
					return parsed as Record<string, unknown>
				}
			} catch {
				return null
			}
		}
	}
	return null
}

export function extractModelInfoFromThreadStatus(result: unknown): ThreadModelInfo {
	let obj = tryParseJsonObject(result)
	if (obj && Array.isArray(obj.content)) {
		for (const block of obj.content) {
			if (
				typeof block === 'object' &&
				block !== null &&
				typeof (block as Record<string, unknown>).text === 'string'
			) {
				const nested = tryParseJsonObject((block as Record<string, unknown>).text)
				if (nested) {
					obj = nested
					break
				}
			}
		}
	}
	if (!obj) return { model: null, reasoningEffort: null }

	const rawModel =
		typeof obj.model === 'string' && obj.model.trim()
			? obj.model.trim()
			: typeof obj.agentMode === 'string' && obj.agentMode.trim()
				? obj.agentMode.trim()
				: null
	const rawEffort =
		typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim()
			? obj.reasoningEffort.trim()
			: null

	return splitModelAndEffort(rawModel, rawEffort)
}

export function extractModelInfoFromAgent(agent: unknown): ThreadModelInfo {
	const obj = tryParseJsonObject(agent)
	if (!obj) return { model: null, reasoningEffort: null }
	const def = tryParseJsonObject(obj.definition) ?? obj

	if (def.kind === 'builtin-agent' && typeof def.mode === 'string' && def.mode.trim()) {
		return splitModelAndEffort(def.mode.trim(), null)
	}

	const rawModel =
		typeof def.model === 'string' && def.model.trim()
			? def.model.trim()
			: typeof def.mode === 'string' && def.mode.trim()
				? def.mode.trim()
				: typeof (def.display as Record<string, unknown> | undefined)?.label === 'string'
					? ((def.display as Record<string, unknown>).label as string).trim()
					: null
	const rawEffort =
		typeof def.reasoningEffort === 'string' && def.reasoningEffort.trim()
			? def.reasoningEffort.trim()
			: null

	return splitModelAndEffort(rawModel, rawEffort)
}

export function getShellExitCode(output: unknown): number | null {
	if (typeof output === 'object' && output !== null) {
		const record = output as Record<string, unknown>
		if (typeof record.exitCode === 'number') return record.exitCode
		if (typeof record.exit_code === 'number') return record.exit_code
		if (typeof record.code === 'number') return record.code
	}
	return null
}

export function extractTextFromToolOutput(output: unknown): string | null {
	if (typeof output === 'string') return output
	if (typeof output === 'object' && output !== null) {
		const record = output as Record<string, unknown>
		if (typeof record.output === 'string') return record.output
		if (typeof record.content === 'string') return record.content
	}
	return null
}

export function appendReminderToToolResult(
	event: { status: 'done' | 'error' | 'cancelled'; output?: unknown; error?: string },
	reminder: string,
): { status: 'done'; output?: unknown } | undefined {
	if (event.status !== 'done') return undefined
	if (typeof event.output === 'string') {
		return { status: 'done', output: `${event.output}\n\n${reminder}` }
	}
	if (typeof event.output === 'object' && event.output !== null) {
		const record = event.output as Record<string, unknown>
		if (typeof record.output === 'string') {
			return {
				status: 'done',
				output: { ...record, output: `${record.output}\n\n${reminder}` },
			}
		}
		if (typeof record.content === 'string') {
			return {
				status: 'done',
				output: { ...record, content: `${record.content}\n\n${reminder}` },
			}
		}
	}
	return undefined
}
