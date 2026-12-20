import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { RedisClient } from './index'
import { RedisStreamsEventsAdapter } from '../EventsDomain/adapters/redis-streams.adapter'

// Opt-in: set S42_REDIS_TEST_URL (for example redis://127.0.0.1:6379) to run
// these tests against a disposable Redis/Valkey server.
const redisURL = process.env.S42_REDIS_TEST_URL
const describeRedis = redisURL ? describe : describe.skip
const prefix = `s42test:${Bun.randomUUIDv7()}:`

describeRedis('RedisClient streams', () => {
	let redis: RedisClient

	beforeAll(async () => {
		redis = RedisClient.create(redisURL)
		await redis.connect()
	})

	afterAll(() => {
		redis?.close()
	})

	test('adds, reads with a group, acknowledges and trims', async () => {
		const stream = `${prefix}orders`
		expect(await redis.streamEnsureGroup(stream, 'g1')).toBe(true)
		expect(await redis.streamEnsureGroup(stream, 'g1')).toBe(false)

		const id = await redis.streamAdd(
			stream,
			{ orderId: 7 },
			{ maxLen: 100, ttlSeconds: 60 },
		)
		expect(id).toMatch(/^\d+-\d+$/)
		expect(await redis.streamLength(stream)).toBe(1)

		const entries = await redis.streamReadGroup<{ orderId: number }>(stream, 'g1', 'c1', {
			count: 10,
			blockMs: 100,
		})
		expect(entries).toHaveLength(1)
		expect(entries[0]).toMatchObject({ stream, id, payload: { orderId: 7 } })

		expect(await redis.streamReadGroup(stream, 'g1', 'c1', { blockMs: 50 })).toEqual([])
		expect(await redis.streamAck(stream, 'g1', id)).toBe(1)
		expect(await redis.streamClaimStale(stream, 'g1', 'c2', 0)).toEqual([])
		expect(await redis.streamLastId(stream)).toBe(id)
	})

	test('claims stale entries with their delivery count', async () => {
		const stream = `${prefix}claims`
		await redis.streamEnsureGroup(stream, 'g1')
		const id = await redis.streamAdd(stream, { n: 1 })
		await redis.streamReadGroup(stream, 'g1', 'c1')

		const claimed = await redis.streamClaimStale(stream, 'g1', 'c2', 0)
		expect(claimed).toHaveLength(1)
		expect(claimed[0].id).toBe(id)
		expect(claimed[0].deliveries).toBeGreaterThanOrEqual(2)
	})

	test('reads broadcast entries after a given id', async () => {
		const stream = `${prefix}broadcast`
		const lastId = await redis.streamLastId(stream)
		expect(lastId).toBe('0-0')
		await redis.streamAdd(stream, { hello: 'world' })
		const entries = await redis.streamRead({ [stream]: lastId }, { count: 10 })
		expect(entries.map(entry => entry.payload)).toEqual([{ hello: 'world' }])
	})
})

describeRedis('RedisStreamsEventsAdapter', () => {
	test('delivers each grouped entry to one consumer and acknowledges it', async () => {
		const options = {
			prefix: `${prefix}adapter:`,
			blockMs: 100,
			claimIdleMs: 60_000,
		}
		const first = new RedisStreamsEventsAdapter({
			...options,
			redis: RedisClient.create(redisURL),
		})
		const second = new RedisStreamsEventsAdapter({
			...options,
			redis: RedisClient.create(redisURL),
		})
		const received: string[] = []

		await first.subscribe('ORDERS.CREATED.V1', payload => {
			received.push(`first:${payload.n}`)
		})
		await second.subscribe('ORDERS.CREATED.V1', payload => {
			received.push(`second:${payload.n}`)
		})

		for (let n = 0; n < 6; n++) {
			await first.publish('ORDERS.CREATED.V1', { n })
		}

		const deadline = Date.now() + 3_000
		while (received.length < 6 && Date.now() < deadline) {
			await Bun.sleep(25)
		}

		const values = received.map(item => Number(item.split(':')[1])).sort()
		expect(values).toEqual([0, 1, 2, 3, 4, 5])

		await first.close()
		await second.close()
	})

	test('broadcast channels reach every subscriber', async () => {
		const options = { prefix: `${prefix}adapter-b:`, blockMs: 100 }
		const first = new RedisStreamsEventsAdapter({
			...options,
			redis: RedisClient.create(redisURL),
		})
		const second = new RedisStreamsEventsAdapter({
			...options,
			redis: RedisClient.create(redisURL),
		})
		const received: string[] = []

		await first.subscribe('$$REGISTRY$$', payload => {
			received.push(`first:${payload.type}`)
		})
		await second.subscribe('$$REGISTRY$$', payload => {
			received.push(`second:${payload.type}`)
		})
		await first.publish('$$REGISTRY$$', { type: 'ping' })

		const deadline = Date.now() + 3_000
		while (received.length < 2 && Date.now() < deadline) {
			await Bun.sleep(25)
		}

		expect(received.sort()).toEqual(['first:ping', 'second:ping'])
		await first.close()
		await second.close()
	})

	test('retries failed entries and moves them to the dead-letter stream', async () => {
		const adapterPrefix = `${prefix}adapter-d:`
		const adapter = new RedisStreamsEventsAdapter({
			prefix: adapterPrefix,
			redis: RedisClient.create(redisURL),
			blockMs: 50,
			claimIdleMs: 1,
			maxDeliveries: 2,
		})
		let attempts = 0
		await adapter.subscribe('PAY.FAILED.V1', () => {
			attempts++
			throw new Error('boom')
		})
		await adapter.publish('PAY.FAILED.V1', { id: 'p1' })

		const inspector = RedisClient.create(redisURL)
		const deadStream = `${adapterPrefix}PAY.FAILED.V1:dead`
		const deadline = Date.now() + 5_000
		while ((await inspector.streamLength(deadStream)) === 0 && Date.now() < deadline) {
			await Bun.sleep(25)
		}

		expect(attempts).toBe(2)
		const dead = await inspector.streamRead<{ payload: { id: string } }>({
			[deadStream]: '0',
		})
		expect(dead[0].payload.payload).toEqual({ id: 'p1' })
		inspector.close()
		await adapter.close()
	})
})
