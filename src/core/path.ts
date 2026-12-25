// Pure JavaScript path utilities with zero runtime/Node dependencies
// so src/core remains strictly portable and free of node:* imports.

/**
 * Extracts the final path segment (POSIX or Windows separators).
 */
export function pathBasename(rawPath: string): string {
	const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
	if (!trimmed) return ''
	const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
	return lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed
}

/**
 * Pure POSIX/Windows-tolerant path normalization (resolves `.` and `..`, collapses slashes).
 */
export function normalizePathPure(rawPath: string): string {
	const trimmed = rawPath.trim()
	if (!trimmed) return ''

	// Normalize Windows backslashes to forward slashes for deterministic tracking keys.
	const unified = trimmed.replace(/\\/g, '/')
	const hasDrivePrefix = /^[A-Za-z]:\//.test(unified)
	const drivePrefix = hasDrivePrefix ? unified.slice(0, 2) : ''
	const body = hasDrivePrefix ? unified.slice(2) : unified
	const isAbsolute = body.startsWith('/')

	const parts = body.split('/')
	const stack: string[] = []
	for (const part of parts) {
		if (!part || part === '.') continue
		if (part === '..') {
			if (stack.length > 0 && stack[stack.length - 1] !== '..') {
				stack.pop()
			} else if (!isAbsolute) {
				stack.push('..')
			}
			continue
		}
		stack.push(part)
	}

	const joined = stack.join('/')
	if (isAbsolute) {
		return `${drivePrefix}/${joined}`
	}
	if (drivePrefix) {
		return `${drivePrefix}${joined || '.'}`
	}
	return joined || '.'
}
