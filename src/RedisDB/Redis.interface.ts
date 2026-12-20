export interface RedisInterface {
	close: () => void
	hset: (key: string, value: object) => Promise<void>
	hget: (key: string, subkey: string) => Promise<string | null>
	hgetall: (key: string) => Promise<Record<string, string>>
	subscribe: (channelName: string, callback: (payload: object) => void) => void
	unsubscribe: (channelName: string) => void
	publish: (channelName: string, payload: object) => void
	isConnected: () => Promise<boolean>
	counter: (key: string) => Promise<number>
	setCache: (key: string, value: object) => Promise<void>
	getCache: <T>(key: string) => Promise<T | null>
	streamAdd: (
		stream: string,
		payload: object,
		options?: RedisStreamAddOptions,
	) => Promise<string>
	streamEnsureGroup: (stream: string, group: string, startId?: string) => Promise<boolean>
	streamReadGroup: <T = unknown>(
		streams: string | string[],
		group: string,
		consumer: string,
		options?: RedisStreamReadOptions,
	) => Promise<Array<RedisStreamEntry<T>>>
	streamRead: <T = unknown>(
		lastIds: Record<string, string>,
		options?: RedisStreamReadOptions,
	) => Promise<Array<RedisStreamEntry<T>>>
	streamAck: (stream: string, group: string, ...ids: string[]) => Promise<number>
}

export type RedisStreamAddOptions = {
	/** Cap the stream to about this many entries on every write. */
	maxLen?: number
	/** Use exact trimming (`=`) instead of the cheaper approximate trim (`~`). Default `true`. */
	approximate?: boolean
	/** Refresh the stream key expiration (seconds) after the write. */
	ttlSeconds?: number
}

export type RedisStreamReadOptions = {
	/** Maximum entries per stream. */
	count?: number
	/** Wait up to this many milliseconds for new entries (uses a dedicated connection). */
	blockMs?: number
}

export type RedisStreamEntry<T = unknown> = {
	stream: string
	id: string
	/** The parsed `data` field, or every field when the entry was not written by S42-Core. */
	payload: T
	fields: Record<string, string>
}
