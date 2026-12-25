import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PluginAPI } from '@ampcode/plugin'

const REPO_ROOT = path.resolve(import.meta.dir, '../..')
const BUNDLE_PATH = path.join(REPO_ROOT, 'dist', 'amp-plugin', 'index.js')

async function ensureBundleBuilt() {
	try {
		await access(BUNDLE_PATH)
	} catch {
		execFileSync('bun', ['run', 'build:amp'], { cwd: REPO_ROOT, stdio: 'pipe' })
	}
}

describe('Built Amp single-file bundle smoke verification', () => {
	test('preserves top-level static description literal (<=300 chars) and runs headless lifecycle cleanly', async () => {
		await ensureBundleBuilt()
		const code = await readFile(BUNDLE_PATH, 'utf8')
		const descMatch = code.match(/^export const description = ("(?:\\.|[^"\\]*)*");?$/m)
		expect(descMatch?.[1]).toBeTruthy()
		const parsedDesc = JSON.parse(descMatch![1]!) as string
		expect(parsedDesc.length).toBeGreaterThan(0)
		expect(parsedDesc.length).toBeLessThanOrEqual(300)

		const mod = await import(`${BUNDLE_PATH}?t=${Date.now()}`)
		expect(typeof mod.default).toBe('function')
		expect(mod.description).toBe(parsedDesc)

		const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'task-budget-bundle-smoke-'))
		try {
			const handlers = new Map<string, (...args: unknown[]) => unknown>()
			const ampMock = {
				logger: { log: () => {} },
				system: { cacheDirectory: tmpDir, workspaceRoot: null },
				helpers: {
					shellCommandFromToolCall: () => null,
					filesModifiedByToolCall: () => [],
					filePathFromURI: (u: { toString(): string }) => u.toString(),
					isPluginUINotAvailableError: () => true,
				},
				on: (event: string, fn: (...args: unknown[]) => unknown) => {
					handlers.set(event, fn)
				},
				onDispose: () => {},
				registerCommand: () => {},
			} as unknown as PluginAPI

			const register = mod.createTaskBudgetAmpPlugin({
				env: {},
				stateDir: tmpDir,
			})
			register(ampMock)

			const tid = 'T-77777777-7777-7777-7777-777777777777'
			const ctx = { thread: { id: tid } }
			handlers.get('agent.start')!(
				{ thread: { id: tid }, id: 'm1', message: '[budget: max_readonly=1] Smoke' },
				ctx,
			)
			const c1 = handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'u1', tool: 'grep', input: {} },
				ctx,
			) as { action: string }
			const c2 = handlers.get('tool.call')!(
				{ thread: { id: tid }, toolUseID: 'u2', tool: 'grep', input: {} },
				ctx,
			) as { action: string }
			expect(c1.action).toBe('allow')
			expect(c2.action).toBe('reject-and-continue')

			await handlers.get('agent.end')!(
				{ thread: { id: tid }, id: 'm1', status: 'done', message: '', messages: [] },
				ctx,
			)
			} finally {
			await rm(tmpDir, { recursive: true, force: true })
			}
			})

			test('built dist/ ESM library exports import directly in real Node 20+ runtime', () => {
			execFileSync('bun', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'pipe' })
			const out = execFileSync(
			'node',
			[
				'-e',
				`Promise.all([
					import('./dist/core/index.js'),
					import('./dist/format/index.js'),
					import('./dist/storage/index.js'),
					import('./dist/amp-plugin/index.js'),
				]).then(([core, format, storage, amp]) => {
					if (typeof core.reduceEvent !== 'function') process.exit(2);
					if (typeof core.getEffectiveDiagnosis !== 'function') process.exit(3);
					if (typeof format.formatLiveCardStatus !== 'function') process.exit(4);
					if (typeof storage.ensurePrivateDirectory !== 'function') process.exit(5);
					if (typeof amp.default !== 'function') process.exit(6);
					console.log('NODE_ESM_OK');
				})`,
			],
			{ cwd: REPO_ROOT, encoding: 'utf8' },
			)
			expect(out.trim()).toBe('NODE_ESM_OK')
			})
			})
