# CLUSTER

## Purpose

`Cluster` starts multiple Bun worker processes with `Bun.spawn` and connects
them through IPC.

## Constructor

```ts
import { Cluster } from 's42-core'

const cluster = new Cluster({
	name: 'api',
	maxCPU: 4,
	watchMode: false,
	args: [],
})
```

- `name: string`
- `maxCPU?: number` (capped at `navigator.hardwareConcurrency`)
- `watchMode?: boolean`
- `args?: string[]` (inserted as Bun arguments before `--watch` and the file)
- `restartOnExit?: boolean` (default `true`)
- `maxRestarts?: number` (default `5` per worker slot and window)
- `restartWindowMs?: number` (default `60000`)
- `restartDelayMs?: number` (default `500`; doubles per consecutive restart,
  capped at 30 s)

Pass a positive integer for `maxCPU`. An omitted or falsy `0` value selects all
available CPUs; the constructor does not validate negative, fractional, or
non-finite values before using them as an array length.

## API

- `start(file, fallback): void`
- `stop(signal = 'SIGTERM'): Promise<void>` kills every worker, disables
  restarts, and resolves once they exited
- `onWorkerMessage(callback): void`
- `sendMessageToWorkers(message): void`
- `getCurrentFile(): string`
- `getCurrentWorkers(): Array<Subprocess>`

`start()` avoids spawning a second set while tracked workers still have PIDs.
The fallback receives synchronous setup errors.

## Worker environment

Each worker receives:

- `S42_WORKER_INDEX`: slot number from `0` to `maxCPU - 1` (kept on restart);
- `S42_WORKER_COUNT`: number of worker slots;
- `S42_CLUSTER_NAME`: the cluster `name`.

Module cron tasks with `workers: 'first'` run only where `S42_WORKER_INDEX` is
`0`.

## Restarts

A worker that exits while the cluster is running is restarted in the same slot
after `restartDelayMs`, doubling per consecutive restart up to 30 s. After
`maxRestarts` exits within `restartWindowMs`, the slot stays down and an error is
logged. `stop()`, `SIGINT`, and `SIGTERM` disable restarts.

## IPC contract

Workers are spawned with Bun's `advanced` IPC serialization. The parent sends
structured commands `{ s42: 'command', command, message }`:

- `start`
- `setName`
- `sendMessageToCluster`

`server.sendMessageToWorkers(message)` sends `{ s42: 'broadcast', message }` and
the parent relays it to every live worker. A string with the legacy `>>.<<|`
prefix is still accepted. Other worker messages are delivered to callbacks
registered through `onWorkerMessage()`. Workers also accept the legacy JSON
string commands.

The worker-side helpers live on `Server`.

## Example

```ts
const cluster = new Cluster({ name: 's42-api', maxCPU: 2 })

cluster.onWorkerMessage(message => {
	console.info('worker:', message)
})

cluster.start('./modules/server.ts', error => {
	console.error('cluster setup failed', error)
})
```

The worker server must set `clustering: true` so Bun enables `reusePort`.

## WebSocket behavior

With native WebSockets, every accepted connection remains owned by the worker
that upgraded it. These surfaces are process-local:

- the active socket registry and `pendingWebSockets`;
- topic subscriptions and `subscriberCount(topic)`;
- `ws.publish()` and `server.publish()`;
- `closeWebSockets()` and WebSocket fields in `CoreStats`.

`reusePort` distributes new connections between workers on supported Linux
deployments; Bun ignores that option on macOS and Windows. It does not turn
native pub/sub into a cross-process bus.

For cross-worker or cross-host rooms, deliver an external Redis, SQS, or
`EventsDomain` event to each worker and call its local `server.publish()`. The
application must prevent bridge loops and define ordering, retries, and
delivery guarantees. S42-Core does not install this bridge implicitly.

See [WEBSOCKETS](./WEBSOCKETS.md) for the complete contract.

## Shutdown and current limits

The parent installs one-time `SIGINT` and `SIGTERM` handlers and kills all
tracked workers when either signal arrives.

Current limits:

- no readiness or health coordination;
- no rolling restart;
- worker stdout/stderr/stdin inherit the parent.
- Bun 1.5 writes each IPC message immediately, which makes large bursts slower
  than in 1.4; batch high-volume traffic instead of sending one message per item.

Add external supervision, readiness checks, and a load-balancer policy for
production high availability.
