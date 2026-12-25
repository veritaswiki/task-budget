import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dir, '..')
const ENTRY_FILE = path.join(REPO_ROOT, 'src', 'adapters', 'amp', 'entry.ts')
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'amp-plugin')
const OUT_FILE = path.join(OUT_DIR, 'index.js')
const MANIFEST_FILE = path.join(OUT_DIR, 'manifest.json')
const STATIC_DESC_EXPORT_RE = /^export const description = ("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*');?$/m

function getGitSha(): string {
	try {
		return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
			cwd: REPO_ROOT,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim()
	} catch {
		return 'uncommitted'
	}
}

async function readPackageVersion(): Promise<string> {
	const raw = await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')
	const parsed = JSON.parse(raw) as { version?: string }
	return parsed.version ?? '0.0.0'
}

function extractEntryDescriptionLiteral(entrySource: string): string {
	const match = entrySource.match(
		/export const description\s*=\s*\n?\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/,
	)
	if (!match?.[1]) {
		throw new Error('Could not find static string literal `export const description` in entry.ts')
	}
	const decoded = new Function(`return (${match[1]})`)() as string
	if (typeof decoded !== 'string' || decoded.length === 0 || decoded.length > 300) {
		throw new Error(`Invalid description length (${decoded.length}); must be 1..300 chars`)
	}
	return JSON.stringify(decoded)
}

/**
 * Ensures the bundled ESM output exposes a literal top-level
 * `export const description = "..."` declaration required by Amp's static plugin scanner.
 */
function ensureStaticDescriptionExport(bundleCode: string, jsonLiteral: string): string {
	if (STATIC_DESC_EXPORT_RE.test(bundleCode)) {
		return bundleCode
	}

	// Bun.build typically emits `var description = "..."; ... export { description, ... };`
	let rewritten = bundleCode
	rewritten = rewritten.replace(
		/^(?:var|const|let)\s+description\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*');?\n/m,
		'',
	)
	rewritten = rewritten.replace(/export\s*\{([^}]*)\};?/g, (full, body: string) => {
		const parts = body
			.split(',')
			.map((p) => p.trim())
			.filter((p) => p.length > 0 && p !== 'description' && !p.endsWith(' as description'))
		if (parts.length === 0) return ''
		return `export {\n  ${parts.join(',\n  ')}\n};`
	})

	return `export const description = ${jsonLiteral};\n${rewritten}`
}

async function main() {
	const version = await readPackageVersion()
	const gitSha = getGitSha()
	const entrySource = await readFile(ENTRY_FILE, 'utf8')
	const descriptionJsonLiteral = extractEntryDescriptionLiteral(entrySource)

	await mkdir(OUT_DIR, { recursive: true })

	const result = await Bun.build({
		entrypoints: [ENTRY_FILE],
		outdir: OUT_DIR,
		naming: 'index.js',
		target: 'bun',
		format: 'esm',
		external: ['@ampcode/plugin'],
		minify: false,
		sourcemap: 'none',
	})

	if (!result.success) {
		for (const log of result.logs) {
			console.error(log)
		}
		process.exit(1)
	}

	const rawBundle = await readFile(OUT_FILE, 'utf8')
	const normalizedBody = ensureStaticDescriptionExport(rawBundle, descriptionJsonLiteral)
	const header = `// Generated from veritaswiki/task-budget@${version} (${gitSha}) — DO NOT EDIT DIRECTLY\n`
	const finalCode = `${header}${normalizedBody}`

	// Static assertions required by the Wave 0 build gate.
	const descMatch = finalCode.match(STATIC_DESC_EXPORT_RE)
	if (!descMatch?.[1]) {
		throw new Error('Build assertion failed: missing top-level static `export const description = "..."`')
	}
	const decodedDesc = new Function(`return (${descMatch[1]})`)() as string
	if (decodedDesc.length === 0 || decodedDesc.length > 300) {
		throw new Error(`Build assertion failed: description length ${decodedDesc.length} exceeds 300 chars`)
	}

	const forbiddenSymbol = ['hasTaskBudget', 'DisableInText'].join('')
	if (finalCode.includes(forbiddenSymbol)) {
		throw new Error(`Build assertion failed: bundle still contains removed symbol ${forbiddenSymbol}`)
	}

	await writeFile(OUT_FILE, finalCode, 'utf8')

	const sha256 = createHash('sha256').update(finalCode, 'utf8').digest('hex')
	const manifest = {
		name: 'task-budget',
		version,
		sourceRepo: 'https://github.com/veritaswiki/task-budget',
		commit: gitSha,
		entryFile: 'index.js',
		sha256,
		descriptionLength: decodedDesc.length,
		builtAt: new Date().toISOString(),
	}
	await writeFile(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

	console.log(
		JSON.stringify(
			{
				ok: true,
				bundle: path.relative(REPO_ROOT, OUT_FILE),
				manifest: path.relative(REPO_ROOT, MANIFEST_FILE),
				bytes: Buffer.byteLength(finalCode, 'utf8'),
				sha256,
				descriptionLength: decodedDesc.length,
				staticDescriptionExport: true,
			},
			null,
			2,
		),
	)
}

await main()
