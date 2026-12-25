import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

export function resolveStateDir(env: Record<string, string | undefined> = process.env): string {
	const override = env.TASK_BUDGET_STATE_DIR?.trim()
	if (override) return path.resolve(override)

	const xdgState = env.XDG_STATE_HOME?.trim()
	if (xdgState) return path.join(path.resolve(xdgState), 'task-budget')

	const home = env.HOME?.trim() || os.homedir()
	return path.join(home, '.local', 'state', 'task-budget')
}

export function resolveConfigPath(env: Record<string, string | undefined> = process.env): string {
	const override = env.TASK_BUDGET_CONFIG_PATH?.trim()
	if (override) return path.resolve(override)

	const xdgConfig = env.XDG_CONFIG_HOME?.trim()
	if (xdgConfig) return path.join(path.resolve(xdgConfig), 'task-budget', 'config.json')

	const home = env.HOME?.trim() || os.homedir()
	return path.join(home, '.config', 'task-budget', 'config.json')
}

export function assertOwnedByCurrentUser(uid: number, label: string): void {
	if (typeof process.getuid === 'function') {
		const expectedUid = process.getuid()
		if (uid !== expectedUid) {
			throw new Error(`${label} is owned by uid ${uid}, expected ${expectedUid}`)
		}
	}
}

function listAncestorPaths(resolvedDir: string): string[] {
	const parsed = path.parse(resolvedDir)
	const rel = resolvedDir.slice(parsed.root.length)
	if (!rel) return []
	const segments = rel.split(path.sep).filter((part) => part.length > 0)
	const ancestors: string[] = []
	let current = parsed.root
	for (const segment of segments) {
		current = path.join(current, segment)
		ancestors.push(current)
	}
	return ancestors
}

function assertPrivateFileMode(mode: number, filePath: string): void {
	if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
		throw new Error(`File permissions too permissive (expected 0600): ${filePath}`)
	}
}

/**
 * Ensures a private 0700 directory exists, rejecting symlinks at the target
 * and every ancestor directory segment, and enforcing current-user ownership.
 */
export async function ensurePrivateDirectory(dirPath: string): Promise<void> {
	const resolved = path.resolve(dirPath)
	const ancestors = listAncestorPaths(resolved)

	for (const segmentPath of ancestors) {
		let st
		try {
			st = await lstat(segmentPath)
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				throw err
			}
			try {
				await mkdir(segmentPath, { mode: 0o700 })
			} catch (mkdirErr) {
				if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
					throw mkdirErr
				}
			}
			st = await lstat(segmentPath)
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new Error(`Unsafe state directory (symlink or non-directory): ${segmentPath}`)
			}
			assertOwnedByCurrentUser(st.uid, `State directory ${segmentPath}`)
			try {
				await chmod(segmentPath, 0o700)
			} catch {
				// Ignore chmod errors on platforms/filesystems without POSIX permissions.
			}
			continue
		}

		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Unsafe state directory (symlink or non-directory): ${segmentPath}`)
		}
	}

	const finalSt = await lstat(resolved)
	if (finalSt.isSymbolicLink() || !finalSt.isDirectory()) {
		throw new Error(`Unsafe state directory (symlink or non-directory): ${resolved}`)
	}
	assertOwnedByCurrentUser(finalSt.uid, `State directory ${resolved}`)
	try {
		await chmod(resolved, 0o700)
	} catch {
		// Ignore chmod errors on platforms/filesystems without POSIX permissions.
	}
}

/**
 * Verifies an existing file path is a regular non-symlink owned by the current user.
 * Returns null if the file does not exist.
 */
export async function assertSafeRegularFile(
	filePath: string,
	options: { requirePrivateMode?: boolean; maxBytes?: number } = {},
): Promise<boolean> {
	let st
	try {
		st = await lstat(filePath)
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
			return false
		}
		throw err
	}

	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`Refusing symlink or non-regular file: ${filePath}`)
	}
	assertOwnedByCurrentUser(st.uid, `File ${filePath}`)
	if (options.requirePrivateMode) {
		assertPrivateFileMode(st.mode, filePath)
	}
	if (options.maxBytes !== undefined && st.size > options.maxBytes) {
		throw new Error(`File exceeds max allowed size (${options.maxBytes} bytes): ${filePath}`)
	}
	return true
}

/**
 * Verifies that an existing directory and every ancestor segment are real non-symlink directories,
 * and that the target directory is owned by the current user.
 * Returns false if the directory does not exist.
 */
export async function assertSafeExistingDirectory(dirPath: string): Promise<boolean> {
	const resolved = path.resolve(dirPath)
	const ancestors = listAncestorPaths(resolved)
	let lastSt = null

	for (const segmentPath of ancestors) {
		let st
		try {
			st = await lstat(segmentPath)
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return false
			}
			throw err
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Refusing symlink or non-directory path: ${segmentPath}`)
		}
		lastSt = st
	}

	if (!lastSt) {
		const rootSt = await lstat(resolved)
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			throw new Error(`Refusing symlink or non-directory path: ${resolved}`)
		}
		lastSt = rootSt
	}
	assertOwnedByCurrentUser(lastSt.uid, `Directory ${resolved}`)
	return true
}

function assertSafeExistingDirectorySync(dirPath: string): boolean {
	const resolved = path.resolve(dirPath)
	const ancestors = listAncestorPaths(resolved)
	let lastSt = null

	for (const segmentPath of ancestors) {
		let st
		try {
			st = lstatSync(segmentPath)
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return false
			}
			throw err
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Refusing symlink or non-directory parent: ${segmentPath}`)
		}
		lastSt = st
	}

	if (!lastSt) {
		const rootSt = lstatSync(resolved)
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			throw new Error(`Refusing symlink or non-directory parent: ${resolved}`)
		}
		lastSt = rootSt
	}
	assertOwnedByCurrentUser(lastSt.uid, `Directory ${resolved}`)
	return true
}

/**
 * Synchronous variant of safe private file reading for hook hot paths.
 */
export function readSafeFileUtf8Sync(
	filePath: string,
	options: { requirePrivateMode?: boolean; maxBytes?: number } = {},
): string | null {
	const parentDir = path.dirname(path.resolve(filePath))
	if (!assertSafeExistingDirectorySync(parentDir)) {
		return null
	}

	let st
	try {
		st = lstatSync(filePath)
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
			return null
		}
		throw err
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`Refusing symlink or non-regular file: ${filePath}`)
	}
	assertOwnedByCurrentUser(st.uid, `File ${filePath}`)
	if (options.requirePrivateMode) {
		assertPrivateFileMode(st.mode, filePath)
	}
	if (options.maxBytes !== undefined && st.size > options.maxBytes) {
		throw new Error(`File exceeds max allowed size (${options.maxBytes} bytes): ${filePath}`)
	}

	const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW)
	try {
		const fdSt = fstatSync(fd)
		if (!fdSt.isFile()) {
			throw new Error(`Refusing non-regular file descriptor: ${filePath}`)
		}
		assertOwnedByCurrentUser(fdSt.uid, `File ${filePath}`)
		if (options.requirePrivateMode) {
			assertPrivateFileMode(fdSt.mode, filePath)
		}
		if (options.maxBytes !== undefined && fdSt.size > options.maxBytes) {
			throw new Error(`File exceeds max allowed size (${options.maxBytes} bytes): ${filePath}`)
		}
		return readFileSync(fd, 'utf8')
	} finally {
		closeSync(fd)
	}
}

/**
 * Reads a private file safely using O_NOFOLLOW, ancestor symlink validation, and fd fstat checks.
 */
export async function readSafeFileUtf8(
	filePath: string,
	options: { requirePrivateMode?: boolean; maxBytes?: number } = {},
): Promise<string | null> {
	const parentDir = path.dirname(path.resolve(filePath))
	const parentExists = await assertSafeExistingDirectory(parentDir)
	if (!parentExists) return null

	const exists = await assertSafeRegularFile(filePath, options)
	if (!exists) return null

	const handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW)
	try {
		const st = await handle.stat()
		if (!st.isFile()) {
			throw new Error(`Refusing non-regular file descriptor: ${filePath}`)
		}
		assertOwnedByCurrentUser(st.uid, `File ${filePath}`)
		if (options.requirePrivateMode) {
			assertPrivateFileMode(st.mode, filePath)
		}
		if (options.maxBytes !== undefined && st.size > options.maxBytes) {
			throw new Error(`File exceeds max allowed size (${options.maxBytes} bytes): ${filePath}`)
		}
		return await handle.readFile({ encoding: 'utf8' })
	} finally {
		await handle.close()
	}
}

/**
 * Appends a UTF-8 line safely to a 0600 regular file inside a 0700 directory using O_NOFOLLOW.
 */
export async function appendPrivateJsonlLine(dirPath: string, filename: string, line: string): Promise<string> {
	await ensurePrivateDirectory(dirPath)
	const filePath = path.join(path.resolve(dirPath), filename)
	await assertSafeRegularFile(filePath)

	const flags = fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | O_NOFOLLOW
	const handle = await open(filePath, flags, 0o600)
	try {
		const st = await handle.stat()
		if (!st.isFile()) {
			throw new Error(`Refusing non-regular file target: ${filePath}`)
		}
		assertOwnedByCurrentUser(st.uid, `File ${filePath}`)
		await handle.writeFile(line.endsWith('\n') ? line : `${line}\n`, { encoding: 'utf8' })
		try {
			await handle.chmod(0o600)
		} catch {
			// Best effort on non-POSIX filesystems.
		}
	} finally {
		await handle.close()
	}
	return filePath
}
