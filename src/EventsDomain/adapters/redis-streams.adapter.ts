import type { EventsAdapter } from '../types.d.js'
import { RedisClient, type RedisStreamEntry } from '../../RedisDB/index.js'
import { logger } from '../../Logger'

type StreamHandler = (payload: any, channel: string) => void | Promise<void>

export type RedisStreamsEventsAdapterOptions = {
	/** Client used for writes and reads. Default: a new client from `REDIS_URL`/`VALKEY_URL`. */
	redis?: RedisClient
	/** Prefix for every stream key. Default `s42:stream:`. */
	prefix?: string
	/** Consumer group shared by the instances that read a channel. Default `s42`. */
	group?: string
	/** Consumer name of this process. Default: a UUIDv7. */
	consumer?: string
	/** Approximate maximum entries kept per stream. Default `10000`. */
	maxLen?: number
	/** Stream key expiration refreshed on every publish, in seconds. Default `86400`; `0` disables it. */
	ttlSeconds?: number
	/** Maximum entries read per call. Default `50`. */
	count?: number
	/** How long a read waits for new entries, in milliseconds. Default `2000`. */
	blockMs?: number
	/** Pending entries idle longer than this are claimed and retried. Default `30000`. */
	claimIdleMs?: number
	/** Deliveries before an entry moves to the dead-letter stream. Default `5`. */
	maxDeliveries?: number
	/** Suffix of the dead-letter stream. Default `:dead`. */
	deadLetterSuffix?: string
	/**
	 * Channels every subscriber must receive (read with XREAD instead of a
	 * consumer group). Default: channels starting with `$$`, such as the
	 * EventsDomain registry channel.
	 */
	isBroadcast?: (channel: string) => boolean
}

/**
 * EventsDomain transport over Redis Streams.
 *
 * - `publish` appends to the stream `prefix + channel` (XADD, capped and with TTL).
 * - Regular channels are read through a consumer group: entries are acknowledged
 *   (XACK) only after the handler resolves, failed or abandoned entries are
 *   claimed again (XAUTOCLAIM) after `claimIdleMs`, and after `maxDeliveries`
 *   they move to `stream + deadLetterSuffix`.
 * - Broadcast channels are read with XREAD so every subscriber receives them.
 */
export class RedisStreamsEventsAdapter implements EventsAdapter {
	public readonly name = 'redis-streams'
	public readonly acknowledgesHandlers = true
	private readonly redis: RedisClient
	private readonly prefix: string
	private readonly group: string
	private readonly consumer: string
	private readonly maxLen: number
	private readonly ttlSeconds: number
	private readonly count: number
	private readonly blockMs: number
	private readonly claimIdleMs: number
	private readonly maxDeliveries: number
	private readonly deadLetterSuffix: string
	private readonly isBroadcast: (channel: string) => boolean

	private readonly groupHandlers = new Map<string, StreamHandler[]>()
	private readonly broadcastHandlers = new Map<string, StreamHandler[]>()
	private readonly broadcastLastIds = new Map<string, string>()
	private readonly readyGroups = new Set<string>()
	private groupReader: RedisClient | null = null
	private broadcastReader: RedisClient | null = null
	private groupLoop: Promise<void> | null = null
	private broadcastLoop: Promise<void> | null = null
	private lastClaimAt = 0
	private running = true

	constructor(options: RedisStreamsEventsAdapterOptions = {}) {
		this.redis = options.redis ?? RedisClient.create()
		this.prefix = options.prefix ?? 's42:stream:'
		this.group = options.group ?? 's42'
		this.consumer = options.consumer ?? Bun.randomUUIDv7()
		this.maxLen = options.maxLen ?? 10_000
		this.ttlSeconds = options.ttlSeconds ?? 86_400
		this.count = options.count ?? 50
		this.blockMs = options.blockMs ?? 2_000
		this.claimIdleMs = options.claimIdleMs ?? 30_000
		this.maxDeliveries = options.maxDeliveries ?? 5
		this.deadLetterSuffix = options.deadLetterSuffix ?? ':dead'
		this.isBroadcast = options.isBroadcast ?? (channel => channel.startsWith('$$'))
	}

	public async publish(channel: string, payload: object): Promise<void> {
		await this.redis.streamAdd(this.streamKey(channel), payload, {
			maxLen: this.maxLen,
			ttlSeconds: this.ttlSeconds > 0 ? this.ttlSeconds : undefined,
		})
	}

	public async subscribe(channel: string, handler: StreamHandler): Promise<void> {
		const stream = this.streamKey(channel)

		if (this.isBroadcast(channel)) {
			if (!this.broadcastLastIds.has(stream)) {
				this.broadcastLastIds.set(stream, await this.redis.streamLastId(stream))
			}
			this.addHandler(this.broadcastHandlers, stream, handler)
			this.broadcastLoop ??= this.runBroadcastLoop()
			return
		}

		if (!this.readyGroups.has(stream)) {
			await this.redis.streamEnsureGroup(stream, this.group, '$')
			this.readyGroups.add(stream)
		}
		this.addHandler(this.groupHandlers, stream, handler)
		this.groupLoop ??= this.runGroupLoop()
	}

	public unsubscribe(channel: string): void {
		const stream = this.streamKey(channel)
		this.groupHandlers.delete(stream)
		this.broadcastHandlers.delete(stream)
		this.broadcastLastIds.delete(stream)
	}

	public async close(): Promise<void> {
		this.running = false
		this.groupReader?.close()
		this.broadcastReader?.close()
		await Promise.allSettled([this.groupLoop, this.broadcastLoop])
		this.groupReader = null
		this.broadcastReader = null
		this.redis.close()
	}

	/** Returns the Redis key used for `channel`. */
	public streamKey(channel: string): string {
		return `${this.prefix}${channel}`
	}

	private addHandler(
		map: Map<string, StreamHandler[]>,
		stream: string,
		handler: StreamHandler,
	): void {
		const handlers = map.get(stream) ?? []
		handlers.push(handler)
		map.set(stream, handlers)
	}

	private async runGroupLoop(): Promise<void> {
		while (this.running) {
			try {
				const streams = [...this.groupHandlers.keys()]
				if (!streams.length) {
					await Bun.sleep(Math.min(this.blockMs, 250))
					continue
				}

				this.groupReader ??= RedisClient.create(this.redisURL())
				const entries = await this.groupReader.streamReadGroup(
					streams,
					this.group,
					this.consumer,
					{ count: this.count, blockMs: this.blockMs },
				)
				for (const entry of entries) {
					await this.deliverGroupEntry(entry)
				}

				await this.claimStaleEntries()
			} catch (error) {
				if (!this.running) {
					return
				}
				logger.error('Redis Streams adapter read error:', error)
				await Bun.sleep(Math.min(this.blockMs, 1_000))
			}
		}
	}

	private async runBroadcastLoop(): Promise<void> {
		while (this.running) {
			try {
				const lastIds = Object.fromEntries(this.broadcastLastIds)
				if (!Object.keys(lastIds).length) {
					await Bun.sleep(Math.min(this.blockMs, 250))
					continue
				}

				this.broadcastReader ??= RedisClient.create(this.redisURL())
				const entries = await this.broadcastReader.streamRead(lastIds, {
					count: this.count,
					blockMs: this.blockMs,
				})
				for (const entry of entries) {
					if (this.broadcastLastIds.has(entry.stream)) {
						this.broadcastLastIds.set(entry.stream, entry.id)
					}
					const handlers = this.broadcastHandlers.get(entry.stream) ?? []
					await this.runHandlers(handlers, entry).catch(error => {
						logger.error(
							`Redis Streams broadcast handler error (${entry.stream}):`,
							error,
						)
					})
				}
			} catch (error) {
				if (!this.running) {
					return
				}
				logger.error('Redis Streams adapter broadcast error:', error)
				await Bun.sleep(Math.min(this.blockMs, 1_000))
			}
		}
	}

	private async deliverGroupEntry(entry: RedisStreamEntry): Promise<void> {
		const handlers = this.groupHandlers.get(entry.stream)
		if (!handlers?.length) {
			return
		}

		try {
			await this.runHandlers(handlers, entry)
			await this.redis.streamAck(entry.stream, this.group, entry.id)
		} catch (error) {
			// Left pending on purpose: claimStaleEntries() retries it later.
			logger.error(`Redis Streams handler error (${entry.stream} ${entry.id}):`, error)
		}
	}

	private async claimStaleEntries(now: number = Date.now()): Promise<void> {
		if (now - this.lastClaimAt < this.claimIdleMs) {
			return
		}
		this.lastClaimAt = now

		for (const stream of this.groupHandlers.keys()) {
			const stale = await this.redis.streamClaimStale(
				stream,
				this.group,
				this.consumer,
				this.claimIdleMs,
				this.count,
			)

			for (const entry of stale) {
				if (entry.deliveries > this.maxDeliveries) {
					await this.redis.streamAdd(`${stream}${this.deadLetterSuffix}`, {
						stream,
						id: entry.id,
						deliveries: entry.deliveries,
						payload: entry.payload,
					})
					await this.redis.streamAck(stream, this.group, entry.id)
					logger.warn(
						`Redis Streams entry ${entry.id} moved to ${stream}${this.deadLetterSuffix} after ${entry.deliveries} deliveries.`,
					)
					continue
				}

				await this.deliverGroupEntry(entry)
			}
		}
	}

	private async runHandlers(
		handlers: StreamHandler[],
		entry: RedisStreamEntry,
	): Promise<void> {
		const channel = entry.stream.slice(this.prefix.length)
		for (const handler of handlers) {
			await handler(entry.payload, channel)
		}
	}

	private redisURL(): string | undefined {
		return this.redis.getConnectionURI()
	}
}
