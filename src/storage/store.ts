import type { TurnStateSnapshot } from '../core/types.js'

export interface StateStore {
	get(key: string): Promise<TurnStateSnapshot | null>
	set(key: string, state: TurnStateSnapshot): Promise<void>
	delete(key: string): Promise<void>
	keys(): Promise<string[]>
}

export class MemoryStateStore implements StateStore {
	private readonly entries = new Map<string, TurnStateSnapshot>()
	private readonly maxEntries: number

	constructor(maxEntries = 200) {
		this.maxEntries = Math.max(1, maxEntries)
	}

	async get(key: string): Promise<TurnStateSnapshot | null> {
		return this.entries.get(key) ?? null
	}

	getSync(key: string): TurnStateSnapshot | null {
		return this.entries.get(key) ?? null
	}

	async set(key: string, state: TurnStateSnapshot): Promise<void> {
		this.setSync(key, state)
	}

	setSync(key: string, state: TurnStateSnapshot): void {
		if (this.entries.has(key)) {
			this.entries.delete(key)
		} else if (this.entries.size >= this.maxEntries) {
			const oldest = this.entries.keys().next().value
			if (oldest !== undefined) {
				this.entries.delete(oldest)
			}
		}
		this.entries.set(key, state)
	}

	async delete(key: string): Promise<void> {
		this.entries.delete(key)
	}

	deleteSync(key: string): void {
		this.entries.delete(key)
	}

	async keys(): Promise<string[]> {
		return [...this.entries.keys()]
	}

	clear(): void {
		this.entries.clear()
	}

	get size(): number {
		return this.entries.size
	}
}
