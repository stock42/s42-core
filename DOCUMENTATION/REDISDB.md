# REDISDB

## Purpose

`RedisClient` wraps Bun's native `RedisClient` with a process-wide singleton,
cache/hash helpers, counters, and dedicated pub/sub connections. It can be used
with Redis or Valkey-compatible endpoints.

## Singleton and URI resolution

```ts
import { RedisClient } from 's42-core'

const redis = RedisClient.getInstance('redis://localhost:6379')
await redis.connect()
```

The first call creates the singleton. Later URIs do not reconfigure it.

URI resolution:

1. explicit argument;
2. `REDIS_URL`;
3. `VALKEY_URL`;
4. Bun client defaults.

A host without a scheme is normalized to `redis://host:6379`, unless a port is
already present.

`connect()` is safe to call concurrently: callers share the same in-flight
promise. It connects the main client and two duplicates for pub/sub. A partial
failure rejects and clears the in-flight marker, but connections opened before
that failure are not explicitly rolled back by this wrapper.

## API

- `connect()`
- `close()`
- `isConnected()`
- `hset(key, value)`
- `hget(key, field)`
- `hgetall(key)`
- `setCache(key, value)`
- `getCache<T>(key)`
- `counter(key)`
- `subscribe(channel, callback)`
- `unsubscribe(channel)`
- `publish(channel, payload)`
- `streamAdd(stream, payload, { maxLen?, approximate?, ttlSeconds? })`
- `streamEnsureGroup(stream, group, startId = '$')`
- `streamReadGroup<T>(streams, group, consumer, { count?, blockMs? })`
- `streamRead<T>({ [stream]: lastId }, { count?, blockMs? })`
- `streamAck(stream, group, ...ids)`
- `streamClaimStale<T>(stream, group, consumer, minIdleMs, count = 50)`
- `streamLastId(stream)`, `streamLength(stream)`, `streamTrim(stream, maxLen)`
- `RedisClient.create(uri?)` (independent, non-singleton client) and
  `getConnectionURI()`

## Streams

Redis Streams use Bun 1.5's native `xadd`, `xreadgroup`, `xack`, `xautoclaim`
and related commands. Payloads are stored as JSON in the `data` field and read
back as `{ stream, id, payload, fields }`.

```ts
await redis.streamEnsureGroup('orders', 'billing')
await redis.streamAdd('orders', { orderId: 7 }, { maxLen: 10_000 })

const entries = await redis.streamReadGroup<{ orderId: number }>(
	'orders',
	'billing',
	'worker-1',
	{ count: 50, blockMs: 2_000 },
)
for (const entry of entries) {
	await charge(entry.payload.orderId)
	await redis.streamAck('orders', 'billing', entry.id)
}

// Retry entries another worker left pending for more than 30 s
const stale = await redis.streamClaimStale('orders', 'billing', 'worker-1', 30_000)
```

- `streamEnsureGroup()` creates the stream when missing (`MKSTREAM`) and returns
  `false` instead of throwing when the group already exists.
- `streamReadGroup()` reads only new entries (`>`); they stay pending until
  `streamAck()`.
- `blockMs > 0` waits on a dedicated duplicated connection, so a blocked read
  never delays other commands of the same client.
- `streamClaimStale()` returns each claimed entry with its `deliveries` count,
  useful to send poison messages to a dead-letter stream.
- `streamRead()` (no group) delivers every entry to every reader; pair it with
  `streamLastId()` to start after the current tail.

For EventsDomain transport over streams, see `RedisStreamsEventsAdapter` in
[EVENTSDOMAIN](./EVENTSDOMAIN.md).

## Serialization

- Cache and pub/sub payloads use JSON.
- `getCache()` returns `null` for a missing key or invalid cached JSON.
- `hset()` preserves string values, JSON-serializes other defined values, and
  skips `undefined`.
- `hgetall()` returns `{}` for a missing hash.

`JSON.stringify()` errors from cyclic values, `BigInt`, or unsupported payloads
can reject `hset()`/`setCache()`. `publish()` catches serialization errors,
logs them, and returns without publishing.

## Pub/sub

The implementation duplicates the main connection:

- `redisSub` handles subscriptions;
- `redisPub` handles publications.

`subscribe()` and `publish()` return `void`. They ensure their connections
asynchronously and log failures; callers cannot await subscription readiness or
delivery through these methods.

```ts
redis.subscribe<{ ok: boolean }>('OPS', payload => {
	console.info(payload.ok)
})

redis.publish('OPS', { ok: true })
```

## Notes

- Call `connect()` during bootstrap and `close()` during shutdown.
- `isConnected()` performs a real `PING`; it does not merely read the internal
  connection flag.
- `close()` returns `void`, starts unsubscribe operations without awaiting
  them, closes all three clients, and logs/swallows synchronous close errors.
- `counter()` is a single atomic `INCR`; a missing key starts at `0`.
- Keep payloads JSON-serializable.
- Invalid JSON received from pub/sub is logged and dropped; callback errors are
  caught by the same parsing/callback boundary and logged.
- Use `RedisClient.create(uri)` when one process requires independently
  configured Redis connections.
