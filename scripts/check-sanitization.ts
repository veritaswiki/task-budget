import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dir, '..')
const SRC_ROOT = path.join(REPO_ROOT, 'src')

interface Violation {
	file: string
	rule: string
	detail: string
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.backup'])
const SKIP_FILES = new Set(['bun.lock', 'package-lock.json', 'pnpm-lock.yaml'])

async function walkFiles(dir: string): Promise<string[]> {
	const results: string[] = []
	const entries = await readdir(dir, { withFileTypes: true })
	for (const entry of entries) {
		if (SKIP_DIRS.has(entry.name)) continue
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) {
			results.push(...(await walkFiles(full)))
		} else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
			results.push(full)
		}
	}
	return results
}

function extractImportSpecifiers(source: string): string[] {
	const specs: string[] = []
	const regex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
	for (const match of source.matchAll(regex)) {
		if (match[1]) specs.push(match[1])
	}
	const dynRegex = /import\(\s*['"]([^'"]+)['"]\s*\)/g
	for (const match of source.matchAll(dynRegex)) {
		if (match[1]) specs.push(match[1])
	}
	return specs
}

function resolveLayer(relPath: string): { layer: string; adapterName?: string } | null {
	const normalized = relPath.split(path.sep).join('/')
	if (!normalized.startsWith('src/')) return null
	const parts = normalized.split('/')
	const layer = parts[1]
	if (!layer) return null
	if (layer === 'adapters') {
		return { layer: 'adapters', adapterName: parts[2] }
	}
	return { layer }
}

function checkDependencyDirection(filePath: string, source: string): Violation[] {
	const violations: Violation[] = []
	const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join('/')
	const info = resolveLayer(rel)
	if (!info) return violations

	const specs = extractImportSpecifiers(source)
	for (const spec of specs) {
		if (spec.startsWith('.')) {
			const targetAbs = path.resolve(path.dirname(filePath), spec)
			const targetRel = path.relative(REPO_ROOT, targetAbs).split(path.sep).join('/')
			const targetInfo = resolveLayer(targetRel)

			if (info.layer === 'core') {
				if (!targetInfo || targetInfo.layer !== 'core') {
					violations.push({
						file: rel,
						rule: 'dep-direction:core',
						detail: `src/core must not import outside core: "${spec}" -> ${targetRel}`,
					})
				}
			} else if (info.layer === 'format') {
				const allowed =
					targetInfo?.layer === 'format' ||
					targetRel === 'src/core/types' ||
					targetRel === 'src/core/types.ts' ||
					targetRel === 'src/core/types.js'
				if (!allowed) {
					violations.push({
						file: rel,
						rule: 'dep-direction:format',
						detail: `src/format may only import src/format or src/core/types: "${spec}" -> ${targetRel}`,
					})
				}
			} else if (info.layer === 'storage') {
				const allowed =
					targetInfo?.layer === 'storage' ||
					targetRel === 'src/core/types' ||
					targetRel === 'src/core/types.ts' ||
					targetRel === 'src/core/types.js'
				if (!allowed) {
					violations.push({
						file: rel,
						rule: 'dep-direction:storage',
						detail: `src/storage may only import src/storage or src/core/types: "${spec}" -> ${targetRel}`,
					})
				}
			} else if (info.layer === 'adapters') {
				if (targetInfo?.layer === 'adapters' && targetInfo.adapterName !== info.adapterName) {
					violations.push({
						file: rel,
						rule: 'dep-direction:adapters',
						detail: `Adapter "${info.adapterName}" must not import sibling adapter "${targetInfo.adapterName}": "${spec}"`,
					})
				}
				if (targetInfo?.layer === 'cli') {
					violations.push({
						file: rel,
						rule: 'dep-direction:adapters',
						detail: `Adapter must not import src/cli: "${spec}"`,
					})
				}
			}
			continue
		}

		// External / built-in imports
		if (info.layer === 'core') {
			violations.push({
				file: rel,
				rule: 'dep-direction:core-zero-io',
				detail: `src/core forbids all external, host, and node:* imports, found "${spec}"`,
			})
		} else if (info.layer === 'format') {
			violations.push({
				file: rel,
				rule: 'dep-direction:format-zero-io',
				detail: `src/format forbids external/IO import "${spec}"`,
			})
		} else if (info.layer === 'storage') {
			if (!spec.startsWith('node:')) {
				violations.push({
					file: rel,
					rule: 'dep-direction:storage-node-only',
					detail: `src/storage allows only node:* built-in imports, found "${spec}"`,
				})
			}
		}
	}

	if (info.layer === 'core' || info.layer === 'format') {
		const bypassChecks: Array<{ label: string; regex: RegExp }> = [
			{ label: 'require(', regex: /\brequire\s*\(/ },
			{ label: 'process.getBuiltinModule(', regex: /\bprocess\s*\.\s*getBuiltinModule\s*\(/ },
			{ label: 'getBuiltinModule(', regex: /\bgetBuiltinModule\s*\(/ },
		]
		for (const check of bypassChecks) {
			if (check.regex.test(source)) {
				violations.push({
					file: rel,
					rule: `dep-direction:${info.layer}-zero-io`,
					detail: `src/${info.layer} forbids runtime CJS/builtin bypass "${check.label}"`,
				})
			}
		}
	}

	return violations
}

// Build patterns dynamically so this gate script itself never triggers private-token scans.
const FORBIDDEN_CONTENT_RULES: Array<{ name: string; regex: RegExp; skipPaths?: RegExp }> = [
	{
		name: 'personal-thread-id',
		regex: new RegExp(`T-01a2[0-9a-f-]+`, 'i'),
	},
	{
		name: 'private-codename-or-repo',
		regex: new RegExp(
			[
				['veritas', 'topos'].join('/'),
				['ai', 'config'].join('-'),
				'\b' + ['Cy', 'ril'].join('') + '\b',
				'\b' + ['Lec', 'tio'].join('') + '\b',
				'\b' + ['Nor', 'ma'].join('') + '\b',
				'\b' + ['Pu', 'ck'].join('') + '\b',
				'\bL3\b',
			].join('|'),
			'i',
		),
	},
	{
		name: 'hardcoded-local-home-path',
		regex: new RegExp(['/home/' + 'user\b', '/Users/' + '[A-Za-z0-9._-]+'].join('|')),
	},
	{
		name: 'removed-text-disable-symbol',
		regex: new RegExp(['hasTaskBudget', 'DisableInText'].join('')),
	},
	{
		name: 'leaked-token-pattern',
		regex: new RegExp(['gh[pousr]_[A-Za-z0-9_]{20,}', 'AKIA[0-9A-Z]{16}'].join('|')),
		// Allow intentional fake redaction fixtures inside test/ only
		skipPaths: /^test\//,
	},
]

function checkSanitization(filePath: string, source: string): Violation[] {
	const violations: Violation[] = []
	const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join('/')
	if (rel === 'scripts/check-sanitization.ts') return violations

	const lines = source.split(/\r?\n/)
	for (const rule of FORBIDDEN_CONTENT_RULES) {
		if (rule.skipPaths?.test(rel)) continue
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!
			const match = line.match(rule.regex)
			if (match) {
				violations.push({
					file: `${rel}:${i + 1}`,
					rule: `sanitize:${rule.name}`,
					detail: `Matched forbidden pattern "${match[0]}"`,
				})
			}
		}
	}
	return violations
}

async function main() {
	const allFiles = await walkFiles(REPO_ROOT)
	const srcFiles = await walkFiles(SRC_ROOT)

	const violations: Violation[] = []

	for (const file of srcFiles) {
		if (!file.endsWith('.ts') && !file.endsWith('.js')) continue
		const content = await readFile(file, 'utf8')
		violations.push(...checkDependencyDirection(file, content))
	}

	for (const file of allFiles) {
		const content = await readFile(file, 'utf8')
		violations.push(...checkSanitization(file, content))
	}

	if (violations.length > 0) {
		console.error(`Gate check FAILED with ${violations.length} violation(s):`)
		for (const v of violations) {
			console.error(`  [${v.rule}] ${v.file} — ${v.detail}`)
		}
		process.exit(1)
	}

	console.log(
		`Gate check PASSED: ${srcFiles.length} src files checked for dependency direction, ${allFiles.length} repo files checked for sanitization (0 violations).`,
	)
}

await main()
