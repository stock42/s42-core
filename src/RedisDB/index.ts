import { RedisClient as BunRedisClient } from 'bun'
import { logger } from '../Logger'
import {
	type RedisInterface,
	type RedisStreamAddOptions,
	type RedisStreamEntry,
	type RedisStreamReadOptions,
} from './Redis.interface.js'

export type {
	RedisStreamAddOptions,
	RedisStreamEntry,
	RedisStreamReadOptions,
} from './Redis.interface.js'

/** Field that stores the JSON payload of every stream entry written by S42-Core. */
const STREAM_DATA_FIELD = 'data'

export class RedisClient implements RedisInterface {
	private static instance: RedisClient
	private readonly redis: BunRedisClient
	private readonly connectionURI: string | undefined
	private redisSub: BunRedisClient | null = null
	private redisPub: BunRedisClient | null = null
	private redisBlocking: BunRedisClient | null = null
	private redisBlockingConnecting: Promise<BunRedisClient> | null = null
	private connected = false
	private connecting: Promise<void> | null = null
	private readonly subscribedChannels = new Set<string>()

	private constructor(connectionURI?: string) {
		this.connectionURI = RedisClient.resolveConnectionURI(connectionURI)
		this.redis =
			this.connectionURI ? new BunRedisClient(this.connectionURI) : new BunRedisClient()
	}

	/** The resolved connection URI, or `undefined` when Bun's defaults are used. */
	public getConnectionURI(): string | undefined {
		return this.connectionURI
	}

	async connect(): Promise<void> {
		if (this.connected) {
			return
		}

		if (this.connecting) {
			await this.connecting
			return
		}

		this.connecting = (async () => {
			await this.redis.connect()
			const redisSub = await this.redis.duplicate()
			const redisPub = await this.redis.duplicate()
			await redisSub.connect()
			await redisPub.connect()
			this.redisSub = redisSub
			this.redisPub = redisPub
			this.connected = true
		})()

		try {
			await this.connecting
		} finally {
			this.connecting = null
		}
	}

	async hset(key: string, value: object): Promise<void> {
		const args: string[] = []
		for (const [field, rawValue] of Object.entries(value as Record<string, unknown>)) {
			const serialized = RedisClient.serializeHashValue(rawValue)
			if (serialized === undefined) {
				continue
			}
			args.push(field, serialized)
		}

		if (!args.length) {
			return
		}

		await this.redis.send('HSET', [key, ...args])
	}

	async hget(key: string, subkey: string): Promise<string | null> {
		return await this.redis.hget(key, subkey)
	}

	async hgetall(key: string): Promise<Record<string, string>> {
		return (await this.redis.hgetall(key)) ?? {}
	}

	subscribe<T>(channelName: string, callback: (payload: T) => void): void {
		void (async () => {
			const ready = await this.ensurePubSubConnections()
			if (!ready || !this.redisSub) {
				return
			}

			this.subscribedChannels.add(channelName)
			await this.redisSub.subscribe(channelName, (message: string, channel: string) => {
				if (channel !== channelName) {
					return
				}

				try {
					callback(JSON.parse(message) as T)
				} catch (error) {
					logger.error(`Error parsing message from channel "${channelName}":`, error)
				}
			})
		})().catch(error => {
			logger.error(`Error subscribing to channel "${channelName}":`, error)
		})
	}

	unsubscribe(channelName: string): void {
		void (async () => {
			const ready = await this.ensurePubSubConnections()
			if (!ready || !this.redisSub) {
				return
			}

			this.subscribedChannels.delete(channelName)
			await this.redisSub.unsubscribe(channelName)
		})().catch(error =>
			logger.error(`Error unsubscribing from channel "${channelName}":`, error),
		)
	}

	publish(channelName: string, payload: object): void {
		let message: string
		try {
			message = JSON.stringify(payload)
		} catch (error) {
			logger.error(`Error serializing payload for channel "${channelName}":`, error)
			return
		}

		void (async () => {
			const ready = await this.ensurePubSubConnections()
			if (!ready || !this.redisPub) {
				return
			}
			await this.redisPub.publish(channelName, message)
		})().catch(error =>
			logger.error(`Error publishing to channel "${channelName}":`, error),
		)
	}

	/**
	 * Creates an independent client (not the shared singleton). Use it when a
	 * component needs its own connections, for example a dedicated stream reader.
	 */
	public static create(connectionURI?: string): RedisClient {
		return new RedisClient(connectionURI)
	}

	public static getInstance(connectionURI?: string): RedisClient {
		if (!RedisClient.instance) {
			RedisClient.instance = new RedisClient(connectionURI)
		}
		return RedisClient.instance
	}

	public async isConnected(): Promise<boolean> {
		try {
			await this.redis.send('PING', [])
			return true
		} catch {
			return false
		}
	}

	public close(): void {
		try {
			for (const channel of this.subscribedChannels) {
				void this.redisSub?.unsubscribe(channel)
			}
			this.subscribedChannels.clear()

			this.redisSub?.close()
			this.redisPub?.close()
			this.redisBlocking?.close()
			this.redis.close()
			this.redisSub = null
			this.redisPub = null
			this.redisBlocking = null
			this.redisBlockingConnecting = null
			this.connected = false
			this.connecting = null
			logger.debug('Redis connections closed')
		} catch (error) {
			logger.error('Error closing Redis connections:', error)
		}
	}

	/** Atomically increments `key` (created at 0 when missing) and returns the new value. */
	public async counter(key: string): Promise<number> {
		return await this.redis.incr(key)
	}

	/**
	 * Appends `payload` (stored as JSON in the `data` field) to a Redis Stream and
	 * returns the generated entry id. `maxLen` caps the stream (approximate trim by
	 * default) and `ttlSeconds` refreshes the key expiration after each write.
	 */
	public async streamAdd(
		stream: string,
		payload: object,
		options: RedisStreamAddOptions = {},
	): Promise<string> {
		const args: Array<string | number> = []
		if (options.maxLen !== undefined) {
			args.push('MAXLEN', options.approximate === false ? '=' : '~', options.maxLen)
		}
		args.push('*', STREAM_DATA_FIELD, JSON.stringify(payload))

		const id = await this.redis.xadd(stream, ...args)
		if (!id) {
			throw new Error(`Redis did not return an id for stream "${stream}".`)
		}

		if (options.ttlSeconds !== undefined) {
			await this.redis.expire(stream, options.ttlSeconds)
		}

		return id
	}

	/**
	 * Creates a consumer group (and the stream, if missing). Returns `true` when
	 * the group was created and `false` when it already existed.
	 */
	public async streamEnsureGroup(
		stream: string,
		group: string,
		startId: string = '$',
	): Promise<boolean> {
		try {
			await this.redis.xgroup('CREATE', stream, group, startId, 'MKSTREAM')
			return true
		} catch (error) {
			if (error instanceof Error && error.message.includes('BUSYGROUP')) {
				return false
			}
			throw error
		}
	}

	/**
	 * Reads new entries for `consumer` in `group` (XREADGROUP ... `>`). With
	 * `blockMs > 0` the call waits on a dedicated connection, so other commands on
	 * this client are never blocked. Entries stay pending until `streamAck`.
	 */
	public async streamReadGroup<T = unknown>(
		streams: string | string[],
		group: string,
		consumer: string,
		options: RedisStreamReadOptions = {},
	): Promise<Array<RedisStreamEntry<T>>> {
		const keys = Array.isArray(streams) ? streams : [streams]
		if (!keys.length) {
			return []
		}

		const args: Array<string | number> = ['GROUP', group, consumer]
		args.push(...RedisClient.readOptionArgs(options))
		args.push('STREAMS', ...keys, ...keys.map(() => '>'))

		const client = await this.getReadClient(options.blockMs)
		return RedisClient.parseStreamReply<T>(await client.xreadgroup(...args))
	}

	/**
	 * Reads entries newer than each stream's id (XREAD, no consumer group). Every
	 * reader receives every entry, which suits broadcast channels.
	 */
	public async streamRead<T = unknown>(
		lastIds: Record<string, string>,
		options: RedisStreamReadOptions = {},
	): Promise<Array<RedisStreamEntry<T>>> {
		const keys = Object.keys(lastIds)
		if (!keys.length) {
			return []
		}

		const args: Array<string | number> = [...RedisClient.readOptionArgs(options)]
		args.push('STREAMS', ...keys, ...keys.map(key => lastIds[key]))

		const client = await this.getReadClient(options.blockMs)
		return RedisClient.parseStreamReply<T>(await client.xread(...args))
	}

	/** Acknowledges processed entries so they leave the group's pending list. */
	public async streamAck(
		stream: string,
		group: string,
		...ids: string[]
	): Promise<number> {
		if (!ids.length) {
			return 0
		}
		const [first, ...rest] = ids
		return await this.redis.xack(stream, group, first, ...rest)
	}

	/**
	 * Claims entries that stayed pending longer than `minIdleMs` (XAUTOCLAIM) for
	 * `consumer`, returning them with their delivery count.
	 */
	public async streamClaimStale<T = unknown>(
		stream: string,
		group: string,
		consumer: string,
		minIdleMs: number,
		count: number = 50,
	): Promise<Array<RedisStreamEntry<T> & { deliveries: number }>> {
		const reply = await this.redis.xautoclaim(
			stream,
			group,
			consumer,
			minIdleMs,
			'0-0',
			'COUNT',
			count,
		)
		const rawEntries = Array.isArray(reply) ? reply[1] : []
		const entries = RedisClient.parseStreamEntries<T>(stream, rawEntries)
		if (!entries.length) {
			return []
		}

		const pending = await this.redis.xpending(
			stream,
			group,
			entries[0].id,
			entries[entries.length - 1].id,
			entries.length,
			consumer,
		)
		const deliveries = new Map<string, number>()
		if (Array.isArray(pending)) {
			for (const row of pending) {
				if (Array.isArray(row)) {
					deliveries.set(String(row[0]), Number(row[3]) || 1)
				}
			}
		}

		return entries.map(entry => ({ ...entry, deliveries: deliveries.get(entry.id) ?? 1 }))
	}

	/** Returns the id of the newest entry, or `0-0` when the stream is empty or missing. */
	public async streamLastId(stream: string): Promise<string> {
		const entries = await this.redis.xrevrange(stream, '+', '-', 'COUNT', 1)
		return entries?.[0]?.[0] ?? '0-0'
	}

	/** Returns the number of entries in a stream (0 when missing). */
	public async streamLength(stream: string): Promise<number> {
		return await this.redis.xlen(stream)
	}

	/** Trims a stream to about `maxLen` entries and returns how many were removed. */
	public async streamTrim(
		stream: string,
		maxLen: number,
		approximate: boolean = true,
	): Promise<number> {
		return await this.redis.xtrim(stream, 'MAXLEN', approximate ? '~' : '=', maxLen)
	}

	private async getReadClient(blockMs?: number): Promise<BunRedisClient> {
		if (!blockMs || blockMs <= 0) {
			return this.redis
		}

		if (this.redisBlocking) {
			return this.redisBlocking
		}

		this.redisBlockingConnecting ??= (async () => {
			const client = await this.redis.duplicate()
			await client.connect()
			this.redisBlocking = client
			return client
		})()

		try {
			return await this.redisBlockingConnecting
		} finally {
			this.redisBlockingConnecting = null
		}
	}

	private static readOptionArgs(options: RedisStreamReadOptions): Array<string | number> {
		const args: Array<string | number> = []
		if (options.count !== undefined) {
			args.push('COUNT', options.count)
		}
		if (options.blockMs !== undefined && options.blockMs > 0) {
			args.push('BLOCK', options.blockMs)
		}
		return args
	}

	/** Normalizes XREAD/XREADGROUP replies (RESP3 map or RESP2 array) into entries. */
	private static parseStreamReply<T>(reply: unknown): Array<RedisStreamEntry<T>> {
		if (!reply) {
			return []
		}

		const pairs: Array<[string, unknown]> =
			Array.isArray(reply) ?
				reply
					.filter((item): item is [unknown, unknown] => Array.isArray(item))
					.map(([stream, entries]) => [String(stream), entries])
			:	Object.entries(reply as Record<string, unknown>)

		return pairs.flatMap(([stream, entries]) =>
			RedisClient.parseStreamEntries<T>(stream, entries),
		)
	}

	private static parseStreamEntries<T>(
		stream: string,
		rawEntries: unknown,
	): Array<RedisStreamEntry<T>> {
		if (!Array.isArray(rawEntries)) {
			return []
		}

		const entries: Array<RedisStreamEntry<T>> = []
		for (const rawEntry of rawEntries) {
			if (!Array.isArray(rawEntry) || rawEntry.length < 2) {
				continue
			}

			const [id, fields] = rawEntry as [unknown, unknown]
			const values: Record<string, string> = {}
			if (Array.isArray(fields)) {
				for (let index = 0; index + 1 < fields.length; index += 2) {
					values[String(fields[index])] = String(fields[index + 1])
				}
			} else if (fields && typeof fields === 'object') {
				for (const [field, value] of Object.entries(fields)) {
					values[field] = String(value)
				}
			}

			const raw = values[STREAM_DATA_FIELD]
			let payload: unknown = values
			if (raw !== undefined) {
				try {
					payload = JSON.parse(raw)
				} catch {
					payload = raw
				}
			}

			entries.push({ stream, id: String(id), payload: payload as T, fields: values })
		}

		return entries
	}

	public async setCache(key: string, value: object): Promise<void> {
		await this.redis.set(key, JSON.stringify(value))
	}

	public async getCache<T>(key: string): Promise<T | null> {
		const cachedValue = await this.redis.get(key)
		if (!cachedValue) {
			return null
		}

		try {
			return JSON.parse(cachedValue) as T
		} catch {
			return null
		}
	}

	private static resolveConnectionURI(connectionURI?: string): string | undefined {
		const envURI = connectionURI || process.env.REDIS_URL || process.env.VALKEY_URL
		if (!envURI) {
			return undefined
		}

		if (envURI.includes('://')) {
			return envURI
		}

		const hasPort = envURI.includes(':')
		return `redis://${envURI}${hasPort ? '' : ':6379'}`
	}

	private static serializeHashValue(value: unknown): string | undefined {
		if (value === undefined) {
			return undefined
		}

		if (typeof value === 'string') {
			return value
		}

		return JSON.stringify(value)
	}

	private async ensurePubSubConnections(): Promise<boolean> {
		try {
			if (!this.connected || !this.redisSub || !this.redisPub) {
				await this.connect()
			}
			return Boolean(this.redisSub && this.redisPub)
		} catch (error) {
			logger.error('Error ensuring Redis pub/sub connections:', error)
			return false
		}
	}
}
