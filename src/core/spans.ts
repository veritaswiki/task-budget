import {
	type BudgetConfig,
	type FileReadTracker,
	type LineRange,
	MAX_COVERED_SPANS,
	type ReadTarget,
} from './types.js'

export function createEmptyFileReadTracker(writeEpoch = 0): FileReadTracker {
	return {
		writeEpoch,
		coveredSpans: [],
		openEndedFrom: null,
		wholeFileReadCount: 0,
		redundantReads: 0,
		structuredTotalReads: 0,
		opaqueReads: 0,
	}
}

export function normalizeLineRange(range: LineRange | null | undefined): LineRange | null {
	if (!range) return null
	const start = Math.max(1, Math.floor(range.start))
	if (!Number.isFinite(start)) return null
	if (range.end === null || range.end === undefined) {
		return { start, end: null }
	}
	const end = Math.max(start, Math.floor(range.end))
	if (!Number.isFinite(end)) return { start, end: null }
	return { start, end }
}

/**
 * Counts how many lines in closed interval [start, end] are already covered by
 * sorted disjoint coveredSpans and an optional open-ended tail [openEndedFrom, +inf).
 */
export function computeOverlapLines(
	span: [number, number],
	coveredSpans: ReadonlyArray<[number, number]>,
	openEndedFrom: number | null = null,
): number {
	const [reqStart, reqEnd] = span
	if (reqEnd < reqStart) return 0

	// Combine coveredSpans with openEndedFrom clipped to reqEnd, then measure union intersection.
	const effectiveSpans: Array<[number, number]> = []
	for (const [s, e] of coveredSpans) {
		if (e < reqStart || s > reqEnd) continue
		effectiveSpans.push([Math.max(s, reqStart), Math.min(e, reqEnd)])
	}
	if (openEndedFrom !== null && openEndedFrom <= reqEnd) {
		effectiveSpans.push([Math.max(openEndedFrom, reqStart), reqEnd])
	}
	if (effectiveSpans.length === 0) return 0

	effectiveSpans.sort((a, b) => a[0] - b[0])
	let overlap = 0
	let curStart = effectiveSpans[0]![0]
	let curEnd = effectiveSpans[0]![1]
	for (let i = 1; i < effectiveSpans.length; i++) {
		const [s, e] = effectiveSpans[i]!
		if (s <= curEnd + 1) {
			if (e > curEnd) curEnd = e
		} else {
			overlap += curEnd - curStart + 1
			curStart = s
			curEnd = e
		}
	}
	overlap += curEnd - curStart + 1
	return overlap
}

/**
 * Merges a closed interval [start, end] into sorted disjoint coveredSpans.
 * Enforces MAX_COVERED_SPANS without fabricating gaps (drops smallest oldest span only on overflow).
 */
export function mergeCoveredSpan(
	coveredSpans: ReadonlyArray<[number, number]>,
	incoming: [number, number],
	maxSpans = MAX_COVERED_SPANS,
): Array<[number, number]> {
	const combined: Array<[number, number]> = [...coveredSpans.map(([s, e]): [number, number] => [s, e]), incoming]
	combined.sort((a, b) => a[0] - b[0] || a[1] - b[1])

	const merged: Array<[number, number]> = []
	for (const [s, e] of combined) {
		const prev = merged[merged.length - 1]
		if (prev && s <= prev[1] + 1) {
			if (e > prev[1]) prev[1] = e
		} else {
			merged.push([s, e])
		}
	}

	while (merged.length > maxSpans) {
		// Evict the smallest span (never coalesce across an unread gap).
		let minIdx = 0
		let minLen = merged[0]![1] - merged[0]![0]
		for (let i = 1; i < merged.length; i++) {
			const len = merged[i]![1] - merged[i]![0]
			if (len < minLen) {
				minLen = len
				minIdx = i
			}
		}
		merged.splice(minIdx, 1)
	}

	return merged
}

export interface FileReadEvaluation {
	nextTracker: FileReadTracker
	isRedundant: boolean
	exceedsRedundantLimit: boolean
	exceedsStructuredTotalLimit: boolean
	exceedsOpaqueLimit: boolean
	exceedsAnyLimit: boolean
	/** Effective count reported when same_file_limit triggers */
	effectiveCount: number
}

export function evaluateFileRead(
	prev: FileReadTracker | undefined,
	target: ReadTarget,
	maxSameFileReads: number,
	config: Pick<
		BudgetConfig,
		'minEffectiveNewLines' | 'sameFileTotalReadsMultiplier' | 'sameFileOpaqueReadsMultiplier'
	>,
): FileReadEvaluation {
	const base = prev
		? {
				...prev,
				coveredSpans: prev.coveredSpans.map(([s, e]): [number, number] => [s, e]),
		  }
		: createEmptyFileReadTracker(0)

	let isRedundant = false

	if (target.confidence === 'opaque') {
		base.opaqueReads += 1
	} else {
		// Structured file read with optional line range
		const range = normalizeLineRange(target.range)
		base.structuredTotalReads += 1

		if (range === null) {
			// Whole-file read
			if (base.wholeFileReadCount === 0) {
				base.wholeFileReadCount = 1
				base.openEndedFrom = 1
			} else {
				base.wholeFileReadCount += 1
				base.redundantReads += 1
				base.openEndedFrom = 1
				isRedundant = true
			}
		} else if (range.end === null) {
			// Open-ended read [start, EOF)
			if (base.wholeFileReadCount === 0 && base.openEndedFrom === null) {
				base.wholeFileReadCount = 1
				base.openEndedFrom = range.start
			} else {
				base.wholeFileReadCount += 1
				base.redundantReads += 1
				base.openEndedFrom =
					base.openEndedFrom === null ? range.start : Math.min(base.openEndedFrom, range.start)
				isRedundant = true
			}
		} else {
			// Bounded closed interval [start, end]
			const reqSpan: [number, number] = [range.start, range.end]
			const reqLen = range.end - range.start + 1
			const overlap = computeOverlapLines(reqSpan, base.coveredSpans, base.openEndedFrom)
			const newLines = reqLen - overlap

			if (overlap / reqLen >= 0.5 || (overlap > 0 && newLines < config.minEffectiveNewLines)) {
				base.redundantReads += 1
				isRedundant = true
			} else {
				base.coveredSpans = mergeCoveredSpan(base.coveredSpans, reqSpan)
			}
		}
	}

	const structuredTotalCap = Math.ceil(maxSameFileReads * config.sameFileTotalReadsMultiplier)
	const opaqueCap = Math.ceil(maxSameFileReads * config.sameFileOpaqueReadsMultiplier)

	const exceedsRedundantLimit = base.redundantReads > maxSameFileReads
	const exceedsStructuredTotalLimit = base.structuredTotalReads > structuredTotalCap
	const exceedsOpaqueLimit = base.opaqueReads > opaqueCap
	const exceedsAnyLimit =
		exceedsRedundantLimit || exceedsStructuredTotalLimit || exceedsOpaqueLimit

	const effectiveCount = Math.max(
		base.redundantReads,
		exceedsStructuredTotalLimit ? base.structuredTotalReads : 0,
		exceedsOpaqueLimit ? base.opaqueReads : 0,
	)

	return {
		nextTracker: base,
		isRedundant,
		exceedsRedundantLimit,
		exceedsStructuredTotalLimit,
		exceedsOpaqueLimit,
		exceedsAnyLimit,
		effectiveCount,
	}
}

/**
 * Invalidates file read trackers on write.
 * - If specific modifiedPaths are known, increments writeEpoch and resets only those files.
 * - If modifiesUnknownFiles is true (e.g., shell write without changedFiles), resets all trackers.
 */
export function invalidateFileReadsOnWrite(
	fileReads: Record<string, FileReadTracker>,
	modifiedPaths: readonly string[] | undefined,
	modifiesUnknownFiles: boolean | undefined,
): Record<string, FileReadTracker> {
	const next: Record<string, FileReadTracker> = {}

	if (modifiesUnknownFiles) {
		for (const [key, tracker] of Object.entries(fileReads)) {
			next[key] = createEmptyFileReadTracker(tracker.writeEpoch + 1)
		}
		return next
	}

	const modifiedSet = new Set(modifiedPaths ?? [])
	for (const [key, tracker] of Object.entries(fileReads)) {
		if (modifiedSet.has(key)) {
			next[key] = createEmptyFileReadTracker(tracker.writeEpoch + 1)
		} else {
			next[key] = {
				...tracker,
				coveredSpans: tracker.coveredSpans.map(([s, e]): [number, number] => [s, e]),
			}
		}
	}
	return next
}
