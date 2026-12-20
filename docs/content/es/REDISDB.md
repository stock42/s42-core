# REDISDB

## Propósito

`RedisClient` encapsula el `RedisClient` nativo de Bun con singleton por
proceso, helpers de cache/hash, contadores y conexiones dedicadas de pub/sub. Es
compatible con endpoints Redis o Valkey.

## Singleton y resolución de URI

```ts
import { RedisClient } from 's42-core'

const redis = RedisClient.getInstance('redis://localhost:6379')
await redis.connect()
```

La primera llamada crea el singleton. Las URI posteriores no lo reconfiguran.

Resolución de URI:

1. argumento explícito;
2. `REDIS_URL`;
3. `VALKEY_URL`;
4. defaults del cliente Bun.

Un host sin scheme se normaliza como `redis://host:6379`, salvo que ya incluya
puerto.

`connect()` es seguro ante llamadas concurrentes: los callers comparten la
misma promise en curso. Conecta el cliente principal y dos duplicados para
pub/sub. Una falla parcial rechaza y limpia el marcador in-flight, pero este
wrapper no revierte explícitamente conexiones abiertas antes de la falla.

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
- `RedisClient.create(uri?)` (cliente independiente, no singleton) y
  `getConnectionURI()`

## Streams

Redis Streams usa los comandos nativos de Bun 1.5 (`xadd`, `xreadgroup`,
`xack`, `xautoclaim` y relacionados). El payload se guarda como JSON en el campo
`data` y se lee como `{ stream, id, payload, fields }`.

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

// Reintentar entradas que otro worker dejó pendientes más de 30 s
const stale = await redis.streamClaimStale('orders', 'billing', 'worker-1', 30_000)
```

- `streamEnsureGroup()` crea el stream si falta (`MKSTREAM`) y devuelve `false`
  en vez de lanzar error si el grupo ya existe.
- `streamReadGroup()` lee solo entradas nuevas (`>`); quedan pendientes hasta
  `streamAck()`.
- Con `blockMs > 0` la espera usa una conexión duplicada dedicada, así que una
  lectura bloqueada no demora otros comandos del mismo cliente.
- `streamClaimStale()` devuelve cada entrada reclamada con su contador
  `deliveries`, útil para mandar mensajes problemáticos a un stream dead-letter.
- `streamRead()` (sin grupo) entrega cada entrada a todos los lectores;
  combinarlo con `streamLastId()` para empezar después del final actual.

Para usar streams como transporte de EventsDomain, ver
`RedisStreamsEventsAdapter` en [EVENTSDOMAIN](./EVENTSDOMAIN.es.md).

## Serialización

- Cache y pub/sub usan JSON.
- `getCache()` devuelve `null` ante key inexistente o JSON inválido.
- `hset()` conserva strings, serializa a JSON otros valores definidos y omite
  `undefined`.
- `hgetall()` devuelve `{}` ante un hash inexistente.

Errores de `JSON.stringify()` por valores cíclicos, `BigInt` o payloads no
soportados pueden rechazar `hset()`/`setCache()`. `publish()` captura errores de
serialización, los registra y retorna sin publicar.

## Pub/sub

La implementación duplica la conexión principal:

- `redisSub` maneja suscripciones;
- `redisPub` maneja publicaciones.

`subscribe()` y `publish()` devuelven `void`. Aseguran sus conexiones en forma
asíncrona y registran fallos; el caller no puede esperar readiness o entrega
mediante estos métodos.

```ts
redis.subscribe<{ ok: boolean }>('OPS', payload => {
	console.info(payload.ok)
})

redis.publish('OPS', { ok: true })
```

## Notas

- Llamar a `connect()` en bootstrap y a `close()` durante shutdown.
- `isConnected()` ejecuta un `PING` real; no se limita a leer el flag interno.
- `close()` devuelve `void`, inicia desuscripciones sin esperarlas, cierra los
  tres clientes y registra/absorbe errores sincrónicos de cierre.
- `counter()` es un único `INCR` atómico; una clave inexistente arranca en `0`.
- Mantener payloads serializables a JSON.
- JSON inválido recibido por pub/sub se registra y descarta; los errores del
  callback se capturan en la misma frontera de parseo/callback y se registran.
- Usar `RedisClient.create(uri)` si un proceso requiere conexiones Redis con
  configuraciones independientes.
