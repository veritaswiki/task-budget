import { MAX_EFFECT_BASENAME_LENGTH } from '../core/types.js'

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

const SECRET_PATTERNS: RegExp[] = [
	/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
	/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|token)\s*[:=]\s*['"]?)([^\s'",;]{6,})/gi,
]

export function sanitizeFileBasename(rawPath: string | null | undefined): string | null {
	if (!rawPath) return null
	const parts = rawPath.trim().split(/[/\\]+/).filter(Boolean)
	const base = parts[parts.length - 1]
	if (!base) return null
	const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '')
	if (!cleaned) return null
	return cleaned.length <= MAX_EFFECT_BASENAME_LENGTH
		? cleaned
		: cleaned.slice(0, MAX_EFFECT_BASENAME_LENGTH)
}

export function stripControlChars(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS_RE, '')
}

export function redactSecrets(text: string): string {
	let result = text
	for (let i = 0; i < SECRET_PATTERNS.length; i++) {
		const pattern = SECRET_PATTERNS[i]!
		if (i === SECRET_PATTERNS.length - 1) {
			result = result.replace(pattern, '$1[REDACTED]')
		} else {
			result = result.replace(pattern, '[REDACTED]')
		}
	}
	return result
}

export function sanitizeLogText(text: string, maxLength = 200): string {
	const cleaned = redactSecrets(stripControlChars(text)).replace(/\s+/g, ' ').trim()
	if (cleaned.length <= maxLength) return cleaned
	return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`
}
