import type { EventsAdapter } from '../types.d.js'
import { SQL } from '../../SQL/index.js'
import { logger } from '../../Logger'

type ChannelHandler = (payload: any, channel: string) => void | Promise<void>

type Envelope = { c: string; p: unknown }

export type PostgresEventsAdapterOptions = {
	/** S42 `SQL` client of type `postgres`. Default: a new client from `url`. */
	sql?: SQL
	/** Connection URL used when `sql` is omitted. Default `DATABASE_URL`. */
	url?: string
	/** Prefix of the PostgreSQL channel names. Default `s42_`. */
	prefix?: string
}

/** PostgreSQL NOTIFY payloads are limited to 8000 bytes. */
export const POSTGRES_NOTIFY_MAX_BYTES = 7999

/**
 * EventsDomain transport over PostgreSQL `LISTEN`/`NOTIFY` (Bun 1.5
 * `sql.listen()` / `sql.notify()`), for deployments that already run Postgres
 * and do not want to operate Redis.
 *
 * Delivery has pub/sub semantics: listeners connected at publish time receive
 * the notification; nothing is stored. EventsDomain channel names can exceed
 * PostgreSQL's 63-byte identifier limit, so each channel maps to
 * `prefix + xxHash64(channel)` and the original name travels in the payload.
 */
export class PostgresEventsAdapter implements EventsAdapter {
	public readonly name = 'postgres'
	private readonly sql: SQL
	private readonly ownsClient: boolean
	private readonly prefix: string
	private readonly handlers = new Map<string, ChannelHandler[]>()
	private readonly subscriptions = new Map<string, Promise<Bun.SQL.ListenSubscription>>()

	constructor(options: PostgresEventsAdapterOptions = {}) {
		this.prefix = options.prefix ?? 's42_'
		if (options.sql) {
			this.sql = options.sql
			this.ownsClient = false
		} else {
			const url = options.url ?? process.env.DATABASE_URL
			if (!url) {
				throw new Error('PostgresEventsAdapter requires `sql`, `url`, or DATABASE_URL.')
			}
			this.sql = new SQL({ type: 'postgres', url })
			this.ownsClient = true
		}
	}

	/** The PostgreSQL channel that carries `channel`. */
	public channelName(channel: string): string {
		return `${this.prefix}${Bun.hash.xxHash64(channel).toString(16).padStart(16, '0')}`
	}

	public async publish(channel: string, payload: object): Promise<void> {
		const message = JSON.stringify({ c: channel, p: payload } satisfies Envelope)
		const size = Buffer.byteLength(message)
		if (size > POSTGRES_NOTIFY_MAX_BYTES) {
			throw new Error(
				`PostgresEventsAdapter payload for "${channel}" is ${size} bytes; NOTIFY allows ${POSTGRES_NOTIFY_MAX_BYTES}.`,
			)
		}
		await this.sql.notify(this.channelName(channel), message)
	}

	public async subscribe(channel: string, handler: ChannelHandler): Promise<void> {
		const handlers = this.handlers.get(channel) ?? []
		handlers.push(handler)
		this.handlers.set(channel, handlers)

		const pgChannel = this.channelName(channel)
		if (!this.subscriptions.has(pgChannel)) {
			const subscription = this.sql.listen(pgChannel, raw => {
				void this.dispatch(raw)
			})
			this.subscriptions.set(pgChannel, subscription)
			subscription.catch(() => this.subscriptions.delete(pgChannel))
		}
		await this.subscriptions.get(pgChannel)
	}

	public async unsubscribe(channel: string): Promise<void> {
		this.handlers.delete(channel)
		const pgChannel = this.channelName(channel)
		const stillUsed = [...this.handlers.keys()].some(
			name => this.channelName(name) === pgChannel,
		)
		if (stillUsed) {
			return
		}
		const subscription = this.subscriptions.get(pgChannel)
		this.subscriptions.delete(pgChannel)
		await (await subscription)?.unlisten()
	}

	public async close(): Promise<void> {
		const subscriptions = [...this.subscriptions.values()]
		this.subscriptions.clear()
		this.handlers.clear()
		await Promise.allSettled(
			subscriptions.map(async subscription => (await subscription).unlisten()),
		)
		if (this.ownsClient) {
			await this.sql.close()
		}
	}

	private async dispatch(raw: string): Promise<void> {
		let envelope: Envelope
		try {
			envelope = JSON.parse(raw) as Envelope
		} catch (error) {
			logger.error('PostgresEventsAdapter received invalid JSON:', error)
			return
		}

		for (const handler of this.handlers.get(envelope.c) ?? []) {
			try {
				await handler(envelope.p, envelope.c)
			} catch (error) {
				logger.error(`PostgresEventsAdapter handler error (${envelope.c}):`, error)
			}
		}
	}
}
