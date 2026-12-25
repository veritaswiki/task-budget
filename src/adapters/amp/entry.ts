import { createTaskBudgetAmpPlugin } from './plugin.js'

export const description =
	'Deterministic task time-budget guardrails: live thread card status (<=7 words), dual-lock anti-spin circuit breaker, span-aware file reads, deduplicated parent alerts, and local private JSONL telemetry.'

export { createTaskBudgetAmpPlugin }
export default createTaskBudgetAmpPlugin()
