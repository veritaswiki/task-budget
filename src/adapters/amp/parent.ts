const HWS = '[ \\t]'
const BARE_UUID_THREAD_ID_PATTERN =
	'T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const THREAD_REF_PATTERN = `(?:https?:\\/\\/ampcode\\.com\\/threads\\/(T-[A-Za-z0-9][A-Za-z0-9-]*)|(?<![A-Za-z0-9_-])(${BARE_UUID_THREAD_ID_PATTERN})(?![A-Za-z0-9_-]))`
const THREAD_QUALIFIER_PATTERN = `(?:(?:父线程|主线程|原线程|发起线程|本线程|该线程|源线程|协调线程|线程|coordinator${HWS}+thread|orchestrator${HWS}+thread|parent${HWS}+thread|source${HWS}+thread|originating${HWS}+thread|this${HWS}+thread|thread|parent|to|send|with|给|至|到|向|\\[[^\\]\\n]{1,30}\\]\\()[ \\t:：\`"'(（=]*){0,4}`
const CHINESE_OBJECT_QUALIFIER_PATTERN = `(?:父线程|主线程|原线程|发起线程|本线程|该线程|源线程|协调线程|线程|\\[[^\\]\\n]{1,30}\\]\\()`
const NOTIFY_TARGET_QUALIFIER_PATTERN = `(?:父线程|主线程|发起线程|本线程|源线程|协调线程|\\[[^\\]\\n]{1,30}\\]\\()`
const THREAD_MESSAGE_METADATA_MARKER = /(?:^|[\s。！？.!?;；])Thread message metadata:[ \t\r\n]+/gi

function sanitizeThreadId(raw: string): string | null {
	const trimmed = raw.trim().replace(/^https?:\/\/[^/\s]+\/threads\//i, '')
	const match = trimmed.match(/^(T-[A-Za-z0-9][A-Za-z0-9-]*)/)
	return match ? match[1]! : null
}

/**
 * Strips Amp's appended `Thread message metadata:` tail so automatic reply
 * instructions on incoming messages never pollute parent-thread extraction.
 */
export function stripThreadMessageMetadata(message: string): string {
	let lastIndex = -1
	for (const match of message.matchAll(THREAD_MESSAGE_METADATA_MARKER)) {
		if (match.index !== undefined) {
			lastIndex = match.index
		}
	}
	return lastIndex >= 0 ? message.slice(0, lastIndex) : message
}

const CALLBACK_THREAD_PATTERNS: RegExp[] = [
	new RegExp(
		`(?<!(?:没有|未|不要|无需|不用|不必|别|勿|不再))(?:(?:回传|回报|汇报|回复)(?:(?:结果|报告|结论|状态|消息|进度|摘要|内容|进展|反馈)?(?:给|至|到)?)?|\\bsend_thread_message\\b|\\breport${HWS}+back${HWS}+to\\b|\\breply${HWS}+to\\b|(?<!\\b(?:not|never)${HWS}+)\\bnotify\\b)[ \\t:：\`"'(（=]*${THREAD_QUALIFIER_PATTERN}${THREAD_REF_PATTERN}`,
		'gi',
	),
	new RegExp(
		`(?<!(?:没有|未|不要|无需|不用|不必|别|勿|不再))通知(?:(?:给|至|到)[ \\t\`"'(（=]*(?:${THREAD_QUALIFIER_PATTERN})|[ \\t\`"'(（]*(?:${NOTIFY_TARGET_QUALIFIER_PATTERN}[ \\t:：\`"'(（=]*){1,3})${THREAD_REF_PATTERN}`,
		'gi',
	),
	new RegExp(
		`(?<!(?:没有|未|不要|无需|不用|不必|别|勿|不再))(?:向|给|至|到)[ \\t\`"'(（]*(?:${CHINESE_OBJECT_QUALIFIER_PATTERN}[ \\t:：\`"'(（=]*){1,3}${THREAD_REF_PATTERN}[ \\t\`"')）]{0,6}(?:(?!(?:不要|无需|不用|不必|别|勿|没有|未))[^\\n,，;；。！？.!?]){0,36}?(?:回传|回报|汇报|回复|发送(?:结果|报告|结论|状态|消息|进度|摘要|内容|进展|反馈))`,
		'gi',
	),
	new RegExp(
		`(?<!\\b(?:not|never)${HWS}+)\\bsend\\b[^.\\r\\n;!?。！？]{0,120}?\\bto${HWS}+(?:the${HWS}+)?(?:(?:coordinator|orchestrator|parent|source|originating|caller|this)${HWS}+)?thread[ \\t:：\`"'(（=]*${THREAD_REF_PATTERN}`,
		'gi',
	),
	new RegExp(
		`(?:(?:(?:coordinator|orchestrator|parent|source|originating|caller|this)${HWS}+)?thread|父线程|主线程|发起线程|本线程|协调线程|线程)[ \\t:：\`"'(（=]*${THREAD_REF_PATTERN}[ \\t\`"')）]{0,8}(?:via|using|with|通过|用)[ \\t\`"']{1,4}send_thread_message\\b`,
		'gi',
	),
]

/**
 * Extracts an Amp parent thread ID from explicit `parent=T-...` or callback wording
 * adjacent to an Amp thread URL or bare UUID thread ID.
 */
export function extractAmpParentThreadId(message: string, currentThreadId?: string): string | null {
	const body = stripThreadMessageMetadata(message)

	// 1. Explicit parent=T-... or parent=https://ampcode.com/threads/T-...
	const explicitMatches = body.matchAll(
		/\bparent[ \t]*=[ \t]*(?:https?:\/\/ampcode\.com\/threads\/)?(T-[A-Za-z0-9][A-Za-z0-9-]*)/gi,
	)
	for (const match of explicitMatches) {
		const id = sanitizeThreadId(match[1]!)
		if (id && id !== currentThreadId) {
			return id
		}
	}

	// 2. Amp thread URL or bare UUID thread ID adjacent to explicit callback wording.
	for (const pattern of CALLBACK_THREAD_PATTERNS) {
		for (const match of body.matchAll(pattern)) {
			const rawId = match[1] ?? match[2]
			if (!rawId) continue
			const id = sanitizeThreadId(rawId)
			if (id && id !== currentThreadId) {
				return id
			}
		}
	}

	return null
}
