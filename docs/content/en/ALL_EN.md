# S42-Core Master Documentation (ALL_EN)

Last reviewed against all `src/` files: 2026-08-06
Package baseline: `s42-core@3.0.14`
Runtime requirement: Bun `>=1.5.0`

This document is the primary technical overview of the repository. It describes
the behavior implemented by `src/`, not an aspirational API.

Audit scope: all 55 TypeScript source/test files under `src/`, the root package
exports, every component guide in `DOCUMENTATION/`, and the website mirrors.
Repository-only helpers are documented explicitly as internal rather than
presented as supported deep imports.

## 1. Framework Scope

S42-Core is a Bun-first TypeScript framework for:

- HTTP, native multi-route WebSocket, and exact static file services based on
  `Bun.serve`.
- Convention-based, module-oriented service composition.
- Distributed domain events through Redis or SQS adapters.
- MongoDB, Redis/Valkey, PostgreSQL, MySQL, and SQLite access.
- Native image processing (resize, rotate, convert, placeholders) on `Bun.Image`.
- Worker clustering, SSE, introspection, logging, and small runtime utilities.

The package is ESM and ships its TypeScript source. The supported package
boundary is the root export map in `package.json`, backed by `src/index.ts`.

## 2. Supported Public API

### 2.1 Runtime values exported from `s42-core`

| Area            | Exports                                                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| HTTP/realtime   | `Server`, `RouteControllers`, `Controller`, `Res`, `WebSocketController`, `WebSocketControllers`, HTTP/WebSocket/static statistics |
| Modules         | `Modules`, `Module`, `Model`, `Service`, `Controllers`, `getModulesStats` and static module/route contracts                        |
| Events          | `EventsDomain`, `RedisEventsAdapter`, `RedisStreamsEventsAdapter`, `PostgresEventsAdapter`, `SQSEventsAdapter`                     |
| Security        | `createCsrfHook`, `generateCsrfToken`, `verifyCsrfToken`, `CsrfError`                                                              |
| Data            | `MongoClient`, `RedisClient`, `SQL`, `SQLite`, `Dependencies`                                                                      |
| Runtime         | `Cluster`, `SSE`, `CoreStats`                                                                                                      |
| Markdown        | `markdownToHTML`, `markdownToANSI`, `MarkdownStream`, `isSafeMarkdownUrl`, `DEFAULT_MARKDOWN_PROTOCOLS`                            |
| Images          | `ImageProcessor`, `ImageError`, `isImageError`, `getImageErrorStatus`                                                              |
| Logging/testing | `logger`, `setLogLevel`, `getLogLevel`, `setLogSink`, `Test`                                                                       |

The root entrypoint also exports these public type families:

- CoreStats command, payload, system, memory, disk, endpoint, and module types.
- Typed WebSocket data, peer, message, lifecycle, error, upgrade, server-option,
  module-definition, publication, and statistics contracts.
- Logger `LogLevel` and `LogSink`.
- SQS and Redis Streams adapter options.
- Redis Streams entry, add, and read option types.
- Controller and module statistics plus module model/service/controller types.
- Static module definition, route registry, route-map, metadata, kind, and
  statistics contracts.
- SQL connection, row, column, key/value, write-result, index, and transaction
  contracts.
- Event input, payload, adapter, and event registry contracts.
- `TypeSSEventToSend`.
- `MarkdownHTMLOptions`, `MarkdownANSIOptions`, `MarkdownParserOptions`.
- Image input, load, transform, result, response, query-limit, negotiation,
  format, and error-code types.

### 2.2 Internal repository utilities

The following source modules exist but are not root exports:

- `src/MongoDBStorage`
- `src/Mailgun` (`sendEmail`)
- `src/ViewTemplates`

The package export map exposes only `s42-core` and `s42-core/package.json`.
Therefore imports such as `s42-core/dist/Test`, `s42-core/dist/Mailgun`, or
`s42-core/src/ViewTemplates` are unsupported. `Test` is public as a namespace:

```ts
import { Test } from 's42-core'
```

Changing the public status of an internal utility requires an explicit
`src/index.ts` and package-contract decision.

## 3. Installation and Minimal Bootstrap

```bash
bun add s42-core
```

```ts
import { Modules, RouteControllers, Server, WebSocketControllers } from 's42-core'

const modules = new Modules('./modules')
await modules.load()

const server = new Server()
await server.start({
	port: 5678,
	idleTimeout: 120,
	RouteControllers: new RouteControllers(modules.getControllers()),
	StaticRoutes: modules.getStaticRoutes(),
	WebSocketControllers: new WebSocketControllers(modules.getWebSocketControllers()),
	hooks: modules.getHooks(),
})

console.info(server.getURL())
```

`Server.start()` resolves after `Bun.serve` has been created (and, when
requested, after the cluster start signal). `Server.stop(force?)` shuts down the
listener; WebSocket services can first call `closeWebSockets()` for a graceful
close frame.

The repository includes this local module demo entrypoint:

```bash
bun run modules/server.ts
```

In the current checkout, that demo stops while importing
`modules/operators/controllers/operatorList.ts`: the controller references the
missing `../events/emit` fixture. The minimal package bootstrap above is not
affected.

## 4. Runtime Mental Model

Typical startup:

1. Create database, Redis, and other shared clients.
2. Optionally register them in `Dependencies`.
3. Create `EventsDomain` if modules use events.
4. Create `Modules(path, eventsDomain?)` and call `load()`.
5. Create `RouteControllers` from `modules.getControllers()`.
6. Obtain the static registry from `modules.getStaticRoutes()`.
7. Optionally create `WebSocketControllers` from
   `modules.getWebSocketControllers()`.
8. Start `Server`.

Typical HTTP request:

1. Bun attempts the merged native controller and exact static route map.
2. A static `GET`/`HEAD` handler streams its registered `Bun.file`, when matched.
3. The fallback callback handles wildcard or otherwise unsupported patterns.
4. `RouteControllers` normalizes a controller request.
5. Matching global `before` hooks run.
6. Controller-specific `mws` before handlers run.
7. The controller handler returns a `Response`.
8. Controller-specific `mws` after handlers run.
9. Matching global `after` hooks run.
10. The original controller response is returned.

Typical WebSocket connection:

1. A native `GET` route or fallback detects `Upgrade: websocket` before HTTP.
2. The registry applies exact, parameterized, then terminal-wildcard matching.
3. The required route `upgrade` callback authenticates and returns either an
   HTTP `Response` rejection or `{ data, headers? }`.
4. Bun upgrades on the same listener and the shared handler dispatches to the
   selected controller.
5. `open`, `message`, `drain`, `ping`, `pong`, and `close` receive the native
   `Bun.ServerWebSocket` with route-typed `ws.data`.

Typical domain event:

1. The name is normalized to uppercase and `$` becomes `.`.
2. The event must have a registered emitter.
3. Listener instances are selected from the distributed registry.
4. The adapter publishes to instance-specific channels.

## 5. Module System

`Modules` scans `**/__module__.ts` below the configured path using `Bun.Glob`.
Each default export is parsed with the public `Module` Zod schema.

The constructor takes a filesystem path, not a `file://` URL. Relative paths
resolve against `process.cwd()` at load time. Filesystem operations use Bun's
platform-aware `node:path` implementation, including Windows drive paths and
backslash separators on Windows.

```ts
const portable = new Modules('./modules')
const windows = new Modules(String.raw`C:\projects\my-api\modules`) // On Windows
```

Dynamic imports use `Bun.pathToFileURL()` to preserve spaces, Unicode, `#`, and
`%` in manifests, middleware, controllers, WebSocket definitions, and events.
Nested `events/**/emit.ts` files are recognized using the native filename
operation rather than splitting paths on `/`.

### 5.1 Manifest

```ts
export default {
	name: 'operators',
	version: '1.0.0',
	type: 'full',
	enabled: true,
	dependencies: [{ module: 'auth', version: 1 }],
	initialize: async () => {
		console.info('operators ready')
	},
}
```

Contract:

```ts
type StandardModule = {
	name: string
	version: string
	type?: 'mws' | 'share' | 'full' // default: 'full'
	path?: never
	enabled?: boolean // default: true
	initialize?: () => unknown | Promise<unknown>
	dependencies?: Array<Record<string, unknown>>
}

type StaticModule = {
	name: string
	version: string
	type: 'static'
	path: string
	enabled?: boolean // default: true
	initialize?: () => unknown | Promise<unknown>
	dependencies?: Array<Record<string, unknown>>
}
```

Current semantics:

- `enabled: false` skips the entire module.
- `initialize` runs after the module's type-specific load step and is awaited.
- `dependencies` is validated metadata only. The loader does not resolve,
  order, or enforce dependency versions.
- Order inside each module type follows discovery order; do not rely on
  alphabetical ordering.

### 5.2 Module types and load order

The loader processes all enabled modules in this order:

1. `mws`
2. `share`
3. `full`
4. `static`

#### `mws`

Required layout:

```text
auth/
  __module__.ts
  mws/
    index.ts
```

`mws/index.ts` must export:

- a default initialization function;
- `beforeRequest`;
- `afterRequest`, or the compatibility alias `exportRequest`.

Direct hook form:

```ts
export default async () => {
	// one-time initialization
}

export async function beforeRequest(req: Request, res: Response, next: Function) {
	if (!req.headers.get('authorization')) {
		throw new Error('Token required')
	}
	next(req, res)
}

export function afterRequest(req: Request, res: Response, next: Function) {
	next(req, res)
}
```

Compatibility behavior also accepts a hook that returns another hook function.
The loader auto-advances when a middleware does not call `next()`.

#### `share`

A `share` module registers metadata only. It does not automatically import
services, types, models, controllers, events, WebSockets, or middleware. Code
inside the module remains available through normal project imports.

If a `share` module contains `controllers/`, `events/`, `mws/`, or
`websockets/`, those directories are ignored and a warning is logged.

#### `full`

A `full` module:

- imports every `*.ts` file below `controllers/`;
- optionally imports WebSocket definitions below `websockets/`;
- optionally imports event files below `events/`;
- runs `initialize` after controllers, WebSockets, and events are processed.

Each controller file must default-export controller metadata:

```ts
import type { ControllerType } from 's42-core'

export default {
	name: 'operatorList',
	version: '1.0.0',
	method: 'GET',
	path: '/operators/list',
	requireBefore: ['auth'],
	handler: async (req, res, { events }) => {
		events.emit('Operator$List$Completed', { ok: true })
		return res.json({ ok: true, docs: [] })
	},
	handleError: async (_req, res, error) => {
		return res.status(500).json({ ok: false, error: String(error) })
	},
} satisfies ControllerType
```

Controller metadata supports:

- `method`: `GET`, `POST`, `PUT`, `DELETE`, or `PATCH`;
- `path`;
- `handler(req, res, { events })`;
- optional `handleError(req, res, error)`;
- `requireBefore` / `beforeRequest`;
- `requireAfter` / `afterRequest`;
- optional `enabled` metadata.

Important current behavior:

- The loader does not call `Controllers.parse()` for imported controller files.
- `enabled` on controller metadata is not used to filter a controller. Only the
  module-level `enabled` flag controls loading.
- Every TypeScript file under `controllers/` is imported and expected to have a
  compatible default export.

#### `static`

A static module requires a canonical `path` and a real `public/` directory:

```ts
import type { StaticModuleDefinition } from 's42-core'

export default {
	name: 'admin-ui',
	version: '1.0.0',
	type: 'static',
	path: '/admin',
	enabled: true,
} satisfies StaticModuleDefinition
```

`path` must begin with `/`, may be `/`, and otherwise cannot end with `/`. The
schema rejects duplicate slashes, wildcards, parameters, query/hash syntax,
backslashes, NUL, external whitespace, and `.` or `..` segments. `path` is
rejected on the three standard module variants.

The loader scans names once with `Bun.Glob`, includes dotfiles, and rejects a
symlink used as `public/`, every symlink below it, and non-regular filesystem
entries. Missing `public/` rejects loading; an empty directory warns. Static
modules ignore `controllers/`, `events/`, `mws/`, and `websockets/`, then run
`initialize` after their inventory is complete.

Each file becomes an exact encoded `GET`/`HEAD` URL under the manifest `path`.
An `index.html` also serves its directory URL and creates a query-preserving
`308` redirect from the slashless path. Files use lazy `Bun.file()` bodies,
native streaming/ranges and MIME/length headers, plus framework
`Accept-Ranges`, weak `ETag`/`If-None-Match`, and
`Last-Modified`/`If-Modified-Since` handling. Content changes are visible on the
next request; pathname additions, renames, or removals require a module reload
and server restart/reload.

Static files bypass HTTP hooks and module middleware. Exact static-static and
static-controller method/path collisions fail before listening; another HTTP
method may coexist, exact files take precedence over parameter/wildcard
controllers, and WebSocket upgrade is still attempted first on a shared path.
There is no directory listing, SPA fallback, HMR, watcher, or bundler. See
[STATIC ROUTES](./STATIC_ROUTES.md) for the full file and security contract.

### 5.3 WebSocket files

Every enabled `websockets/**/*.ts` file in a `full` module default-exports a
definition:

```ts
import type { ModuleWebSocketControllerDefinition } from 's42-core'

type StreamData = { operatorId: string }

export default {
	name: 'operators.stream',
	version: '1.0.0',
	enabled: true,
	path: '/ws/operators/:operatorId',
	upgrade: ({ params }) => ({ data: { operatorId: params.operatorId } }),
	message: (ws, message) => ws.send(message),
} satisfies ModuleWebSocketControllerDefinition<StreamData>
```

`enabled: false` skips construction. Invalid enabled definitions reject
`load()` with the file and reason. A missing directory is valid. The resulting
controllers are returned by `getWebSocketControllers()` and must be passed to a
`WebSocketControllers` registry. HTTP middleware/hooks and the controller
`events.emit` facade are not injected into WebSocket handlers.

### 5.4 Controller-level middleware

Middleware modules are opt-in per controller:

```ts
requireBefore: ['auth']
requireAfter: ['audit']
```

Aliases:

```ts
beforeRequest: ['auth']
afterRequest: ['audit']
```

Special reference:

```ts
requireBefore: ['mws'] // every loaded middleware module
```

References are de-duplicated. An unknown middleware name logs a warning and is
skipped.

### 5.5 Events inside module controllers

The handler context exposes:

```ts
{
  events: {
    emit(eventName: string, payload?: unknown): void
  }
}
```

The module name is prefixed before `EventsDomain` normalizes the event:

```text
module "operators" + "Operator$List$Completed"
=> OPERATORS.OPERATOR.LIST.COMPLETED
```

If no `EventsDomain` was passed to `Modules`, controller execution continues but
this facade has no configured event bus.

### 5.6 Event file conventions

With an `EventsDomain` configured:

- Non-function named exports from `events/emit.ts` register emitters.
- Function exports from other event files register listeners.
- `EVENTS` can map handlers to explicit event names and `multiple` behavior.
- A default listener is registered only when `EVENTS` supplies its event name.
- Named handler exports fall back to their export name when no explicit mapping
  is present.

Explicit mapping is the clearest form:

```ts
import type { EventType } from 's42-core'

export const EVENTS = {
	onApproved: {
		eventName: 'ORDERS.ORDER.APPROVED',
		multiple: false,
	},
}

export async function onApproved(event: EventType) {
	console.info(event.payload)
}
```

### 5.7 Cron files

Full modules schedule in-process jobs with Bun's native `Bun.cron` through files
under `cron/` that default-export `{ schedule, handler, tz?, enabled?, workers? }`:

```ts
export default {
	schedule: '0 3 * * *',
	tz: 'UTC',
	handler: async ({ module, name, firedAt }) => buildDailyReport(firedAt),
}
```

Tasks are scheduled after `initialize`; invalid schedules fail `load()`.
`workers: 'first'` (default) runs only where `S42_WORKER_INDEX` is unset or `0`
(set by `Cluster`); `workers: 'all'` runs in every process. Runs of one job never
overlap, handler errors are logged, and jobs are unref'd. `getCronJobs()` lists
scheduled tasks with `nextRun`; `stopCron()` stops them.

### 5.8 `Modules` API and current compatibility getters

Instance methods:

- `load()`
- `setEventsDomain(eventsDomain)`
- `getControllers()`
- `getWebSocketControllers()`
- `getStaticRoutes()`
- `getHooks()`
- `getSharedModules()`
- `getLoadedModules()`
- `getServices()`
- `getModels()`
- `getTypes()`
- `getCronJobs()`, `stopCron()`

`getModulesStats()` is a standalone root export, not an instance method.

Constructor: `new Modules(path, eventsDomain?, { files?, filesRoot? })`. For
`bun build --compile` binaries pass `files: import.meta.glob('./modules/**/*.ts')`
and `filesRoot: import.meta.dir`; the loader then reads manifests, controllers,
WebSocket definitions, events, cron tasks, and middleware from that record
instead of scanning the disk. `static` modules still need `public/` on disk.
Files load in sorted order in both modes.

Current compatibility details:

- `mws` middleware is attached directly to opted-in controllers, so
  `getHooks()` currently returns the internal global-hook array, which the
  loader does not populate.
- Models, services, and types are not auto-discovered; their getters currently
  return empty collections or `undefined`.

## 6. HTTP and Realtime Layer

### 6.1 `Server`

```ts
await server.start({
	port: 5678,
	clustering: false,
	idleTimeout: 120,
	maxRequestBodySize: 1_000_000,
	hooks: [],
	RouteControllers: router,
	StaticRoutes: staticRoutes,
	WebSocketControllers: sockets,
	development: false,
	awaitForCluster: false,
	error: () => new Response('Internal Server Error', { status: 500 }),
})
```

Options and defaults:

| Option                 |                Default | Meaning                                                  |
| ---------------------- | ---------------------: | -------------------------------------------------------- |
| `port`                 |         `0` at runtime | Bun listener port; TypeScript contract requires a number |
| `clustering`           |                `false` | Passed to Bun as `reusePort`                             |
| `idleTimeout`          |                  `255` | Bun idle timeout                                         |
| `maxRequestBodySize`   |            `1_000_000` | Maximum request body bytes                               |
| `hooks`                |                   `[]` | Global route hooks                                       |
| `RouteControllers`     |                   none | Router and route-map source                              |
| `StaticRoutes`         |                   none | Exact `GET`/`HEAD` routes from static modules            |
| `WebSocketControllers` |                   none | WebSocket route registry and shared Bun handler          |
| `development`          |                `false` | Bun development mode                                     |
| `awaitForCluster`      |                `false` | Wait for cluster `start` IPC command                     |
| `error`                | built-in HTML response | Bun error handler override                               |

Without `RouteControllers` or a matching `StaticRoutes` entry, non-upgrade HTTP
requests receive plain-text `404` responses.
The listener `idleTimeout` defaults to `255` seconds, the maximum Bun accepts.
WebSocket idle timeout is a separate registry option.

Security note: the built-in error handler includes the error message and stack
in an HTML response. Production services should pass a sanitizing `error`
handler and log internal details through a protected sink.

Helpers:

- `getPort()`
- `getURL()`
- `publish(topic, data, compress?)`
- `subscriberCount(topic)`
- `getPendingWebSockets()`
- `closeWebSockets(code?, reason?)`
- `stop(force?)`
- `isStartedFromCluster()`
- `getClusterName()`
- `sendMessageToCluster(message)`
- `sendMessageToWorkers(message)`
- `onMessageFromWorkers(callback)`

Publication and subscription counts are process-local. `publish()` and
`subscriberCount()` throw outside the started lifecycle. `stop(false)` is
graceful; `stop(true)` forces active work. Both await Bun's native stop.

Before calling Bun, `Server` merges native controller routes with the static
registry. An exact `GET`/`HEAD` collision throws with controller and static
source details. Static handlers do not enter `RouteControllers`; when
WebSockets are configured, their upgrade check wraps the merged `GET` map and
therefore retains priority over a normal file response at the same pathname.

### 6.2 Native WebSockets

```ts
const route = new WebSocketController<{ userId: string }>({
	path: '/ws/users/:userId',
	upgrade({ request, params }) {
		if (!authorize(request, params.userId)) {
			return new Response('Forbidden', { status: 403 })
		}
		return { data: { userId: params.userId } }
	},
	message: (ws, message) => ws.send(message),
})

const sockets = new WebSocketControllers([route], {
	maxPayloadLength: 1024 * 1024,
	idleTimeout: 60,
	backpressureLimit: 1024 * 1024,
	closeOnBackpressureLimit: true,
})
```

The registry supports exact, `:param`, and terminal `*` paths with exact,
parameterized, then wildcard precedence. Duplicate or structurally equivalent
ambiguous routes fail construction. Only `GET` requests with
`Upgrade: websocket` enter matching. Native HTTP `GET` handlers and the
fallback both try the upgrade before HTTP, so both transports may share a path.

`upgrade` is required. It receives raw `request`, `url`, readonly `params`,
`query`, and Bun `remoteAddress`. A `Response` rejects before `101`;
`{ data, headers? }` accepts. Data must be a non-null, non-array object and is
available as flat, route-typed `ws.data` in all lifecycle callbacks.

The native peer is not wrapped. Applications retain Bun `send`, binary,
ping/pong, compression, buffering, close, cork, and topic APIs. Supported
callbacks are `open`, optional `message`, `drain`, `close`, `ping`, `pong`, and
framework `handleError`. Unhandled application errors are logged without their
message/payload and close an open socket with `1011`; `upgrade` failures return
a sanitized `500` unless `handleError` returns a `Response`.

Native send/publish results remain `-1` for backpressure, `0` for dropped, and
positive for bytes sent. There are no automatic retries or application queues.
Global options forward payload/backpressure limits, timeout, pings,
`publishToSelf`, and per-message deflate without replacing Bun defaults.

HTTP hooks, module `mws`, and `requireBefore`/`requireAfter` do not execute for
WebSocket. Authenticate, authorize, validate browser `Origin`, and negotiate an
allow-listed subprotocol in `upgrade`. Browser clients cannot add arbitrary
headers; avoid durable credentials in query strings.

For shutdown, call `closeWebSockets()` and `stop()`, with an application timeout
that can call `stop(true)`. Native topics, subscribers, publication, metrics,
and socket tracking are local to one worker. Use an explicit external event
bridge for cross-worker broadcast.

See [WEBSOCKETS](./WEBSOCKETS.md) for the complete API, module convention,
security checklist, client behavior, and sidecar migration.

### 6.3 `RouteControllers`

```ts
const router = new RouteControllers(controllers)
```

Public methods:

- `getRoutes(hooks)`: produces Bun native routes for supported methods and paths.
- `getCallback(hooks)`: produces the fallback `fetch` callback.

Native route-map eligibility:

- methods: `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, `HEAD`, and `*`
  (expanded to all of them; explicit method controllers win);
- exact and `:param` paths, and a single terminal wildcard (`/files/*` maps to
  Bun's `/files/*` plus `/files`).

Middle wildcards (`/a/*/b`) and non-standard `UPDATE` use the fallback matcher.
Exact static files replace wildcard-derived slots instead of colliding.

#### Normalized controller request

Handlers receive this framework object, not the raw Web `Request`:

```ts
{
	headers: Headers
	realIp: string
	ip: string | null
	cookies: Bun.CookieMap
	signal: AbortSignal
	setTimeout: (seconds: number) => void
	query: Record<string, string>
	body: Record<string, unknown>
	url: string
	method: string
	params: Record<string, string>
	formData: () => FormData
}
```

Parsing behavior:

- JSON is parsed for non-GET, non-form requests; invalid JSON becomes `{}`.
- `multipart/form-data` and URL-encoded bodies are parsed once.
- Query values are decoded, values containing `=` are preserved, and the last
  repeated key wins.
- `realIp` uses the first `x-forwarded-for` entry, then `cf-connecting-ip`, then
  the socket address (`server.requestIP()`), then `::1`; only trust these
  headers behind a controlled proxy. `ip` is the socket address alone.
- `cookies` is a Bun `CookieMap`; changes (and `res.setCookie()` /
  `res.deleteCookie()`) are sent back as `Set-Cookie`.
- `signal` aborts on client disconnect. `setTimeout(seconds)` overrides the idle
  timeout for the request (`0` disables it).
- The normalized object does not expose the raw request.

#### CSRF protection

`createCsrfHook({ secret, header?, methods?, path?, maxAge?, sessionId? })`
returns a global `before` hook backed by Bun's native `Bun.CSRF`. `POST`, `PUT`,
`PATCH`, and `DELETE` requests (configurable) must carry a valid token in
`x-csrf-token` (configurable), otherwise the route answers `403`.

```ts
const secret = process.env.CSRF_SECRET!

await server.start({
	port: 3000,
	RouteControllers: router,
	hooks: [createCsrfHook({ secret, path: '/api/*' })],
})

// Hand a token to the client, e.g. in a GET handler:
const token = generateCsrfToken({ secret, sessionId: session.id })
```

`verifyCsrfToken(token, options)` is exported for custom flows. Use the same
`secret` in every worker; pass `sessionId` to bind tokens to a session.

#### Global hooks

Hooks match method and path using exact, `:param`, or `*` segments.

Execution:

1. matched `before` hooks;
2. controller;
3. matched `after` hooks.

Current semantics:

- The pipeline auto-advances even when a hook does not call `next()`.
- Returning a `Response` from a hook does not replace or short-circuit the route
  response.
- A thrown `before` error returns JSON. An error with a numeric `status`
  (400–599) uses it; otherwise messages containing token/auth/unauthorized/
  forbidden map to `401` and other errors to `500`.
- A thrown `after` error is logged and the controller response is retained.
- After hooks cannot currently replace or mutate the already-built response.

#### Default response headers

Dispatched routes receive fixed no-cache, CORS, and CSP headers. Current CORS
behavior includes:

```text
Access-Control-Allow-Origin: *
Access-Control-Allow-Credentials: true
```

This is permissive and the wildcard/credentials combination is not accepted by
browsers for credentialed CORS. There is no public CORS configuration option
yet. Production deployments should enforce an explicit origin policy at a
trusted reverse proxy or an approved routing layer.

`OPTIONS` returns `204` only after the request reaches `dispatchRoute`; an
unregistered `OPTIONS` method can still miss route matching and return `404`.

### 6.4 `Controller`

```ts
const endpoint = new Controller('GET', '/health', async (_req, res) => {
	return res.json({ ok: true })
})
```

Methods:

- `setPath`, `getPath`, `getMethods`
- `get`, `post`, `put`, `patch`, `delete`, `options`, `update`
- `use`
- `getCallback`

`use(callback)` prepends the callback. The last `use()` call runs first. A
returned `Response` stops the controller middleware chain; other return values
advance it. If the chain ends without a response, S42-Core returns plain text
`End without response`.

The non-standard `UPDATE` method is retained for compatibility but is excluded
from Bun's native route map.

Every constructed `Controller` is tracked in the process-wide controller
statistics registry. `getControllersStats()` de-duplicates endpoint
method/path pairs and sorts them by path and method.

### 6.5 `Res`

`Res` builds Web `Response` instances:

- `status(code): this`
- `setHeader(key, value): void`
- `json(object): Response`
- `send(string): Response`
- `html(string): Response`
- `markdown(markdown, options?): Response`
- `text(string): Response`
- `redirect(url): Response`
- `setCookie(name, value, options?): this` (defaults `path: '/'`,
  `httpOnly: true`, `sameSite: 'lax'`) and `deleteCookie(name, options?)`
- `image(input, transform?, options?): Promise<Response>` (see 9.8)

```ts
return res.status(201).json({ ok: true })
```

`json`, `html`, `markdown`, and `text` set their content type. `markdown`
renders with `markdownToHTML` (section 9.7) and uses
`text/html; charset=utf-8`. `send` does not add one.
`redirect` always sets status `302` and the `Location` header.

## 7. EventsDomain

`EventsDomain` is a process singleton with a distributed listener/emitter
registry.

```ts
import { EventsDomain, RedisClient } from 's42-core'

const redis = RedisClient.getInstance('redis://127.0.0.1:6379')
await redis.connect()

const events = EventsDomain.getInstance(redis)
```

The first call to `getInstance(redis?, uuid?, clusterId?)` creates the singleton.
Later arguments do not reconfigure it. Cluster ID resolution is:

1. explicit `clusterId`;
2. `S42_CLUSTER_ID`;
3. `CLUSTER_NAME`;
4. `default`.

### 7.1 Event names

Standard event names:

- have at least three non-empty dot-separated segments;
- use only `[A-Z0-9_-]` per segment after normalization;
- are uppercased;
- convert `$` to `.` and remove spaces.

```text
Operator$Signup$Approved
=> OPERATOR.SIGNUP.APPROVED
```

When a module name is supplied and is not already the first segment, it is
prepended.

### 7.2 API

- `listen({ eventName, multiple? }, handler?, moduleName?)`
- `emit({ eventName, payload }): Promise<boolean>`
- `registerEmitter(eventName, moduleName?)`
- `setAdapter(adapter)`
- `getAllRegisteredEvents()`
- `getAllRegisteredEventsIntoCluster()`
- `close()`
- compatibility: `listenEvent`, `emitEvent`

Example:

```ts
events.registerEmitter('OPERATORS.OPERATOR.CREATED', 'OPERATORS')

events.listen(
	{ eventName: 'OPERATORS.OPERATOR.CREATED' },
	async event => {
		console.info(event.payload)
	},
	'NOTIFICATIONS',
)

const targeted = await events.emit({
	eventName: 'OPERATORS.OPERATOR.CREATED',
	payload: { uuid: Bun.randomUUIDv7() },
})
```

`emit()` returns `false` when the event/emitter is not registered or when no
listener target exists. A `true` result means targets were selected and adapter
publish calls completed according to that adapter; it is not an end-to-end
consumer acknowledgement.

### 7.3 Single and multiple delivery

- `multiple: false` selects the first registered listener instance globally.
- `multiple: true` selects one listener instance per registered cluster and
  advances that cluster's round-robin cursor.
- On a selected local instance, all registered local handlers run for a
  multiple event; only the first local handler runs for a single event.

Once any listener registers an event with `multiple: true`, the registry entry
remains multiple for that process.

### 7.4 Registry liveness

Every five seconds, each instance re-announces local listeners and emitters.
Remote listener instances silent for more than fifteen seconds are evicted.
When the first listener disappears, a replacement is selected. The local
instance is not evicted by its own registry.

Call `close()` during shutdown to stop the heartbeat, announce instance removal,
and close the active adapter.

### 7.5 Adapters

`RedisEventsAdapter` is the default and uses `RedisClient` pub/sub.

```ts
events.setAdapter(new RedisEventsAdapter(redis))
```

`RedisStreamsEventsAdapter` (Bun 1.5 native stream commands) stores every
publication in a Redis Stream instead of fire-and-forget pub/sub:

```ts
const events = EventsDomain.getInstance(redis, `orders-${process.env.HOSTNAME}`)
events.setAdapter(new RedisStreamsEventsAdapter({ redis: RedisClient.create() }))
```

- `publish()` appends to `prefix + channel` (default prefix `s42:stream:`) with
  an approximate `MAXLEN` (`maxLen`, default `10000`) and refreshes a key TTL
  (`ttlSeconds`, default `86400`, `0` disables it). It is awaited, so
  `emit() === true` means Redis stored the entry.
- Instance channels are read through a consumer group (`group`, default `s42`)
  with `XREADGROUP`. An entry is acknowledged (`XACK`) only after the handler
  resolves. Because the adapter sets `acknowledgesHandlers`, `EventsDomain`
  rethrows local handler failures to it.
- Entries pending longer than `claimIdleMs` (default `30000`) are claimed with
  `XAUTOCLAIM` and retried. After `maxDeliveries` (default `5`) they move to
  `stream + deadLetterSuffix` (default `:dead`) and are acknowledged.
- Broadcast channels (`isBroadcast`, default: names starting with `$$`, such as
  the registry channel) are read with `XREAD` so every instance receives them.
- Reads block for `blockMs` (default `2000`) on dedicated connections; a new
  subscription starts being read within one block interval.
- Pass a stable instance id as the second `getInstance()` argument to resume an
  instance's backlog after a restart; with the default random UUIDv7, entries
  addressed to a dead instance are only removed by the TTL.
- Run `S42_REDIS_TEST_URL=redis://host:6379 bun run test:redis` to exercise the
  adapter and stream methods against a disposable server.

`PostgresEventsAdapter` carries EventsDomain over PostgreSQL LISTEN/NOTIFY, for
deployments without Redis:

```ts
events.setAdapter(new PostgresEventsAdapter({ url: process.env.DATABASE_URL }))
```

It accepts `sql` (an S42 `SQL` client of type `postgres`) or `url` (default
`DATABASE_URL`) and `prefix` (default `s42_`). Each channel maps to
`prefix + xxHash64(channel)` to respect PostgreSQL's 63-byte limit; the original
name travels in the JSON payload. Payloads above 7999 bytes reject. Delivery is
pub/sub: nothing is stored, and handler errors are logged.

`SQSEventsAdapter` accepts:

- `queueUrl` (required)
- `region` or an injected `SQSClient`
- `pollIntervalMs`
- `waitTimeSeconds`
- `visibilityTimeoutSeconds`
- `maxMessages`
- FIFO `messageGroupId`
- `messageDeduplicationId(payload)`

SQS queue topology, IAM, dead-letter policy, and FIFO requirements remain the
consumer's responsibility.

## 8. Persistence and Shared State

### 8.1 `Dependencies`

Process-local static dependency container:

```ts
Dependencies.add('db', db)
const resolved = Dependencies.get<MongoClient>('db')
Dependencies.has('db')
Dependencies.remove('db')
Dependencies.clear()
```

Duplicate keys throw. Missing keys return `null`. There are no scopes or
automatic lifecycle hooks.

### 8.2 MongoDB

```ts
const db = MongoClient.getInstance({
	connectionString: process.env.MONGO_URI!,
	database: process.env.MONGO_DB!,
})
await db.connect()
```

API:

- `connect()`
- `close()`
- `getDB()`
- `getCollection<T>(name)`
- `ObjectId(id)`
- `MongoClient.paginate(collection, query?, fields?, options?)`

The singleton's first connection configuration wins. `getDB()` throws until
`connect()` succeeds. `ObjectId(id)` validates before construction.

Pagination defaults:

- `page: 1`
- `limit: 30`
- `sort: { added: -1 }`

`page` and `limit` must be greater than zero. The result is:

```ts
{
  docs: T[]
  count: number
  limit: number
  page: number
  totalPages: number
}
```

`MongoDBStorage` is an internal base class and has no supported package import.
Repository code using it must resolve a `MongoClient` under the `Dependencies`
key `db`.

### 8.3 Redis/Valkey

```ts
const redis = RedisClient.getInstance(process.env.REDIS_URL)
await redis.connect()
```

Connection URI resolution on the first singleton call:

1. explicit URI;
2. `REDIS_URL`;
3. `VALKEY_URL`;
4. Bun client defaults.

A host without a URI scheme is normalized to `redis://host:6379` unless it
already includes a port.

API:

- `connect`, `close`, `isConnected`
- `hset`, `hget`, `hgetall`
- `setCache`, `getCache`
- `counter`
- `subscribe`, `unsubscribe`, `publish`
- Streams: `streamAdd`, `streamEnsureGroup`, `streamReadGroup`, `streamRead`,
  `streamAck`, `streamClaimStale`, `streamLastId`, `streamLength`, `streamTrim`
- `RedisClient.create(uri?)` returns an independent client;
  `getConnectionURI()` returns the resolved URI

Stream entries store their JSON payload in the `data` field and are returned as
`{ stream, id, payload, fields }`. Reads with `blockMs > 0` wait on a dedicated
duplicated connection so they never block other commands of the same client.
`counter()` is a single atomic `INCR`.

Pub/sub uses dedicated duplicated connections. `publish()` and `subscribe()`
return `void`; connection and delivery errors are logged asynchronously rather
than returned to the caller. Payloads are JSON serialized.

### 8.4 Multi-engine `SQL`

`SQL` is the promise-based persistence wrapper over Bun's unified `SQL` client
for PostgreSQL, MySQL, and SQLite. The direct `SQLite` class in the next section
continues to use the separate synchronous `bun:sqlite` API.

It is a focused SQL execution helper, not an ORM: common operations are
structured, while engine-specific SQL remains available through `executeRaw()`.

```ts
const sql = new SQL({
	type: 'postgres', // 'mysql' | 'sqlite'
	url: process.env.DATABASE_URL,
	tls: { rejectUnauthorized: true },
	max: 20,
	connectionTimeout: 10,
	idleTimeout: 30,
	maxLifetime: 3600,
	connection: {
		statement_timeout: 15_000,
		lock_timeout: 5_000,
	},
})
```

For SQLite, `url` is a filename and defaults to `db.sqlite`; `:memory:` creates
an in-memory database and WAL is enabled before the first query. For PostgreSQL
or MySQL, omitting `url` delegates connection defaults to `Bun.SQL`. `type`
always remains authoritative for the adapter, including when a URI is supplied.
`tls` is passed only to PostgreSQL/MySQL.

PostgreSQL/MySQL pool configuration uses Bun's native, seconds-based options:
`max` limits pool connections, `connectionTimeout` bounds connection
establishment, `idleTimeout` configures Bun's native pool idle timeout, and
`maxLifetime` limits connection lifetime. PostgreSQL additionally accepts
`connection: Record<string, string | number | boolean>` for runtime parameters
sent to every new connection, including `statement_timeout`, `lock_timeout`, and
`application_name`. `connection` is rejected for MySQL; all five options are
rejected for SQLite instead of being ignored.

Advanced PostgreSQL/MySQL configuration is available through
`driverOptions?: Omit<Bun.SQL.PostgresOrMySQLOptions, 'adapter' | 'url'>`.
S42-Core shallowly merges these native options after the top-level fields, so
they win and nested objects are replaced rather than deep-merged. The framework
still owns `adapter` and `url`, rejects them at runtime if supplied through a
cast, and rejects all `driverOptions` for SQLite.

```ts
const sql = new SQL({
	type: 'postgres',
	driverOptions: {
		hostname,
		port,
		username,
		database,
		password: () => getToken({ host: hostname, port, username }),
		tls: { ca, serverName: hostname, rejectUnauthorized: true },
	},
})
```

Bun resolves a synchronous or asynchronous `password` function when it opens a
connection. This supports short-lived IAM/Vault-style credentials without
placing the secret in a URI. Do not log the returned credential. The callback
is evaluated per newly opened pool connection; it is not a timer and does not
re-authenticate an established session. Use `maxLifetime` when policy requires
pooled sessions to be recycled. The callback assumes a stable username;
rotating the username requires a new `SQL` instance and a controlled drain of
the old pool.

These pool options do not bound a running query. Use PostgreSQL
`connection.statement_timeout` or database/role configuration when the server
must cancel slow statements. S42-Core neither simulates query cancellation with
`Promise.race` nor retries SQL operations automatically; application retries
must wrap complete, explicitly idempotent work.

Connection lifecycle:

| Method                               | Contract                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `connect(): Promise<this>`           | Establishes a native connection, initializes SQLite WAL state, and returns the S42-Core wrapper. |
| `ping(): Promise<void>`              | Executes `SELECT 1`; success resolves and driver failures throw normalized `SQLError`.           |
| `close({ timeout? }): Promise<void>` | Waits for pending queries by default; timeout is in seconds and `0` closes immediately.          |
| `end({ timeout? }): Promise<void>`   | Exact alias of `close()`.                                                                        |

Construction remains lazy when `connect()` is omitted. `connect()` establishes
one usable connection rather than warming the entire pool; `ping()` performs a
real query round trip. No lifecycle method retries or hides errors. Treat a
closed instance as terminal. Transaction-scoped clients reject all four methods
so they cannot close a reserved connection. SQL shutdown does not stop or drain
the HTTP server.

Normalized driver errors:

```ts
import { SQLError, isSQLError, type SQLErrorCode } from 's42-core'

try {
	await sql.insert('wallet_bindings', binding)
} catch (error) {
	if (isSQLError(error, 'unique_violation')) {
		console.log(error.nativeCode, error.sqlstate, error.constraint)
	}
	throw error
}
```

Database failures from structured queries, `executeRaw()`, and transaction or
connection lifecycle operations use the public `SQLError` class. Its normalized
`code` is one of `unique_violation`, `foreign_key_violation`, `not_null_violation`,
`check_violation`, `duplicate_column`, `duplicate_table`,
`serialization_failure`, `deadlock_detected`, `connection_failure`,
`database_busy`, or `unknown`. `message` remains the original driver message;
`nativeCode`, `errno`, `sqlstate`, `constraint`, and `cause` preserve available
native metadata. `isSQLError(error, code?)` is the public type guard.

Validation and transaction-callback errors remain unchanged. SQLite duplicate
column/table failures remain `unknown` because SQLite exposes only generic
`SQLITE_ERROR` for them; S42-Core does not classify database errors by parsing
message text. The wrapper does not attach query text or bound parameters, but
native messages and causes can still contain sensitive data. No category
implies an automatic retry or proves that a unique violation is a safe replay.

Schema API:

| Method                                           | Contract                                                                                |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `createTable(tableName, schema)`                 | `CREATE TABLE IF NOT EXISTS`; returns `true`. Schema definitions are trusted raw DDL.   |
| `alterTable(tableName, alterationOrArray)`       | Executes one `ALTER TABLE` per trusted raw clause, sequentially; returns `true`.        |
| `addTableColumns(tableName, changes)`            | Sequential columns; PostgreSQL can opt into `IF NOT EXISTS` with `$checkIfExists`.      |
| `dropColumn(tableName, columnName)`              | Validated identifiers; delegates `DROP COLUMN` to the configured engine.                |
| `createIndex(tableName, columns, options?)`      | Single/compound, ordered, unique, partial, named, and engine-specific advanced indexes. |
| `dropIndex(tableName, indexName, options?)`      | Removes a standalone index with validated identifiers and adapter-specific syntax.      |
| `dropTable(tableName)`                           | `DROP TABLE IF EXISTS`; destructive; currently returns `true`.                          |
| `getAllTables()`                                 | Lists tables through the adapter and normalizes the common shape.                       |
| `getTableSchema(tableName)`                      | Normalized column metadata; not complete constraint/index introspection.                |
| `validateTableSchema(tableName, expectedSchema)` | Checks column-name presence only; does not compare types, defaults, keys, or indexes.   |

```ts
await sql.addTableColumns('products', {
	$checkIfExists: true,
	sku: 'VARCHAR(80)',
	updated_at: 'TIMESTAMP',
})
```

`$checkIfExists` is absent/`false` by default. `true` emits PostgreSQL
`ADD COLUMN IF NOT EXISTS` for every entry. MySQL, multi-engine SQLite, and the
direct `SQLite` wrapper reject `true` before execution because they do not
support the clause natively; S42-Core does not substitute a non-atomic schema
pre-check. An existing PostgreSQL column is matched only by name, not by whether
its definition equals the supplied DDL.

`createIndex` accepts the backwards-compatible single-column form and an
advanced form:

```ts
await sql.createIndex('products', 'sku')

await sql.createIndex(
	'products',
	[
		{ name: 'tenant_id', order: 'ASC' },
		{ name: 'updated_at', order: 'DESC' },
	],
	{
		name: 'idx_products_tenant_updated',
		unique: false,
		where: 'enabled = TRUE',
	},
)
```

`CreateIndexOptions`:

- `name`: explicit index name; default `idx_<table>_<columns>`;
- `unique`: add `UNIQUE`;
- `ifNotExists`: default `true` on PostgreSQL/SQLite and `false` on MySQL;
- `concurrently`: PostgreSQL only;
- `using`: PostgreSQL/MySQL access method;
- `include`: PostgreSQL-only non-key columns;
- `where`: trusted raw PostgreSQL/SQLite partial-index predicate.

Unsupported option/adapter combinations reject before query execution. Index
identifiers are validated; `where` remains raw trusted SQL. PostgreSQL
`CONCURRENTLY` indexes must be created outside `begin()`/`transaction()`.

`dropIndex(tableName, indexName, options?)` removes standalone indexes. Its
`DropIndexOptions` supports `ifExists` (default `true` on PostgreSQL/SQLite and
`false` on MySQL) and PostgreSQL-only `concurrently`. MySQL requires the table
name and rejects `ifExists: true`; PostgreSQL concurrent drops must run outside
a transaction. Expression indexes and constraint-owned indexes remain explicit
engine-specific DDL through `executeRaw()` or `alterTable()`.

Data API:

| Method                                     | Contract                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `insert(tableName, data, options?)`        | Bound values; optional typed `returning` rows and targeted PostgreSQL/SQLite conflict claims. |
| `select(options)`                          | Projection/filter/sort with defaults `limit: 100`, `page: 1`; returns rows or `null`.         |
| `selectPaginate(options)`                  | Defaults `limit: 10`; returns `{ data, total, page, limit }` from separate select/count.      |
| `update({ tableName, whereClause, data })` | Bound values; returns normalized affected-row count.                                          |
| `updateById(tableName, id, data)`          | Delegates to `update` with `{ id }`.                                                          |
| `delete(tableName, whereClause?)`          | Returns affected-row count; omitting the filter deletes every row.                            |
| `deleteById(tableName, id)`                | Delegates to `delete` with `{ id }`.                                                          |
| `count({ tableName, whereClause? })`       | Returns `COUNT(*)` as a JavaScript number.                                                    |

`insert` keeps its backwards-compatible metadata/returned-row overloads and adds
targeted PostgreSQL/SQLite conflict claims:

```ts
insert(tableName: string, data: KeyValueData): Promise<TypeReturnQuery | null>

insert<T = KeyValueData>(
	tableName: string,
	data: KeyValueData,
	options: { returning: readonly string[] },
): Promise<(TypeReturnQuery & { rows: T[] }) | null>

insert(
	tableName: string,
	data: KeyValueData,
	options: {
		onConflict: {
			columns: readonly string[]
			action: 'nothing'
		}
	},
): Promise<(TypeReturnQuery & { inserted: boolean }) | null>
```

Omitting options preserves the original runtime shape with no `rows` property.
PostgreSQL still executes its legacy `RETURNING *` internally; SQLite/MySQL use
native write metadata. A non-empty `returning` list on PostgreSQL or SQLite
returns only those columns in `rows`:

```ts
const inserted = await sql.insert<{ id: number; created_at: Date }>(
	'users',
	{ email: 'user@example.com' },
	{ returning: ['id', 'created_at'] },
)
```

`{ returning: [] }` omits the clause and returns `rows: []`, providing an
explicit PostgreSQL opt-out from the legacy `RETURNING *`. MySQL accepts the
empty list but rejects a non-empty one before execution because the engine does
not support `RETURNING`. Columns are identifier-validated; `['*']` is accepted
only by itself. Use `executeRaw()` for expressions or aliases.

`onConflict` emits one atomic `ON CONFLICT (<columns>) DO NOTHING` statement.
The single-row winner reports `inserted: true` and one affected row; the loser
reports `inserted: false`, zero affected rows, and no `lastInsertRowId`.
`returning` can be combined with `onConflict`: the winner returns its projected
row and the loser returns `rows: []`. Single/compound target columns must be a
non-empty, duplicate-free list of validated, unqualified identifiers resolving to a
compatible non-partial unique index or constraint. Because the target is
explicit, unrelated unique, foreign-key, `NOT NULL`, and other errors still
throw. Values remain bound. MySQL rejects `onConflict`; use trusted
`executeRaw()` when a partial-index predicate or engine-specific conflict
contract is required.

```ts
const claim = await sql.insert(
	'webhook_calls',
	{
		uuid: crypto.randomUUID(),
		source: 'dynamic-checkout',
		delivery_key: messageId,
		status: 'processing',
	},
	{
		onConflict: {
			columns: ['source', 'delivery_key'],
			action: 'nothing',
		},
	},
)
```

`translateMongoJsonToSql` supports `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`,
`$in`, `$nin`, `$like`, inclusive `$between`, and recursive `$and`, `$or`, and
`$not` groups. Top-level fields and groups use implicit `AND`; logical groups are
parenthesized and must not be empty.

```ts
const rows = await sql.select({
	tableName: 'items',
	whereClause: {
		tenant_id: tenantId,
		deleted_at: null,
		$or: [{ status: 'active' }, { score: { $between: [10, 20] } }],
	},
})
```

Direct `null` and `$eq: null` emit `IS NULL`; `$ne: null` emits `IS NOT NULL`.
Empty `$in` is always false and empty `$nin` is always true. Null elements in
membership arrays are expanded into explicit `IS NULL`/`IS NOT NULL` predicates
instead of relying on SQL's unknown result. Values remain bound and nested field
identifiers remain validated.

Only non-empty plain objects are operator maps. Invalid operands, `undefined`,
direct arrays, empty operator objects, and empty logical groups throw before SQL
execution. An empty top-level object remains backwards compatible and produces
no `WHERE`. `$like` case behavior follows the database/collation; `$ilike` and
raw field expressions remain unsupported. Use `executeRaw()` for trusted,
engine-specific SQL.

Transactions:

```ts
const result = await sql.begin(async transaction => {
	await transaction.insert('orders', order)
	await transaction.update({
		tableName: 'inventory',
		whereClause: { product_id: order.product_id },
		data: { reserved: true },
	})
	return transaction.count({ tableName: 'orders' })
})
```

- `begin(callback)` and `begin(options, callback)` commit on callback success
  and roll back on rejection.
- `transaction(...)` is Bun's alias with the same overloads.
- The callback receives a scoped S42-Core `SQL` wrapper, so the documented
  schema/data/raw methods execute on the transaction connection.
- Returning an array of query promises pipelines them and Bun resolves the
  array before committing.
- Transaction option strings are trusted, unparsed, and engine-specific.
- `savepoint(callback)` and `savepoint(name, callback)` are available only on
  scoped transaction/savepoint wrappers. A failure rolls back to the savepoint
  and rethrows; catch it inside the outer transaction to continue.

Atomicity does not by itself prevent two concurrent callers from making the
same application-level decision. Put the invariant in a conditional write and
verify the affected-row count:

```ts
await sql.transaction(async transaction => {
	const changed = await transaction.update({
		tableName: 'invitation_codes',
		whereClause: { uuid, used_count: 0 },
		data: { used_count: 1 },
	})

	if (changed !== 1) throw new Error('Invitation code is already used')

	await transaction.insert('code_redemptions', {
		invitation_code_uuid: uuid,
		redeemed_by: userId,
	})
})
```

Back critical invariants with database constraints, such as a unique redemption
index. For read-before-write invariants, use engine-specific locking through
`transaction.executeRaw()` or an appropriate isolation option. Every query must
use the scoped wrapper; calls through the root `sql` instance are outside the
transaction. Idempotency keys remain necessary for retries after an ambiguous
commit, and external Redis/HTTP side effects require an outbox or another
coordination pattern.

Distributed transactions use Bun's two-phase-commit API:

```ts
await sql.beginDistributed('order_2026_00042', async transaction => {
	await transaction.insert('orders', order)
})

await sql.commitDistributed('order_2026_00042')
// or: await sql.rollbackDistributed('order_2026_00042')
```

- `distributed(name, callback)` aliases `beginDistributed`.
- A successful phase 1 remains prepared until an explicit commit or rollback.
- Uncaught callback failures roll back automatically.
- PostgreSQL uses prepared transactions and MySQL uses XA transactions.
- SQLite does not support 2PC; all distributed wrappers reject with Bun's
  adapter error.

Raw bypass:

```ts
const rows = await sql.executeRaw<Array<{ id: number }>>(
	'SELECT id FROM products WHERE id = $1',
	[productId],
)
```

`executeRaw<T>(query, params?)` delegates directly to `Bun.SQL.unsafe()` and
returns the native adapter result. It bypasses all S42-Core identifier,
filter/schema, pagination, and result normalization. Query text must be trusted;
request data belongs only in bound `params`. Native placeholders are `$1`,
`$2`, ... for PostgreSQL and `?` for MySQL/SQLite. Multi-statement behavior is
adapter-specific.

PostgreSQL `listen(channel, onNotify, onListen?)` and `notify(channel,
payload?)` delegate to Bun 1.5's native LISTEN/NOTIFY (dedicated, auto-
reconnecting listener connection; `notify()` inside `begin()` is sent on
commit). They throw on MySQL and SQLite.

Identifier safety:

- table, column, filter, sort, and index identifiers are allow-listed;
- dot-separated qualified identifiers are accepted;
- `*` is accepted as a projection;
- raw expressions and aliases such as `COUNT(*) AS total` are rejected;
- filter and write values are bound as parameters.

Trusted raw surfaces are schema type definitions, `alterTable` clauses,
`createIndex.where`, transaction option strings, and the `executeRaw` query.

Write results:

- `insert` without options returns `{ lastInsertRowId?, changes, affectedRows }`;
- `insert` with explicit `returning` options adds typed `rows`;
- `update` and `delete` return an affected-row count.

Validate and bound pagination values before passing request input. `limit` and
`page` are numeric TypeScript inputs but are rendered into the generated SQL.
`selectPaginate` runs its data and count statements separately. `close()` and
`end()` release SQL resources only; they do not stop the HTTP server.

Parameterized structured methods still convert generated `?` placeholders by
splitting the query into a Bun tagged-template call. A literal `?` in the same
generated SQL text can desynchronize bindings. `executeRaw()` bypasses this
bridge and delegates directly to Bun.

See [the complete SQL component guide](./SQL.md), the
[Bun SQL documentation](https://bun.sh/docs/runtime/sql), and
[`TransactionSQL.beginDistributed`](https://bun.com/reference/bun/TransactionSQL/beginDistributed).
Database-code mappings follow the official
[PostgreSQL](https://www.postgresql.org/docs/current/errcodes-appendix.html),
[MySQL](https://dev.mysql.com/doc/mysql-errors/8.0/en/server-error-reference.html),
and [SQLite](https://www.sqlite.org/rescode.html) references.

### 8.5 Direct `SQLite`

```ts
const memory = new SQLite({ type: 'memory' })
const file = new SQLite({ type: 'file', filename: './service.sqlite' })
```

API:

- `createTable`, `addTableColumns`, `createIndex`, `dropTable`
- `insert`, `select`, `update`, `delete`
- `getAllTables`, `getTableSchema`
- `close`

This class automatically adds an `added` integer column in `createTable()` and
an `added` timestamp value in `insert()`. Both methods mutate the object passed
by the caller. The direct wrapper does not provide the `SQL` class's pagination
or count methods.

Identifiers and the recursive filter grammar use the same validation and null
semantics as `SQL`; values are bound parameters. This direct wrapper does not
expose `SQL.executeRaw()`. Its query/schema driver failures use the same public
`SQLError` categories and preserve the native `bun:sqlite` error as `cause`.

## 9. Runtime Utilities

### 9.1 `Cluster`

```ts
const cluster = new Cluster({
	name: 'api',
	maxCPU: 4,
	watchMode: false,
	args: [],
})

cluster.start('./modules/server.ts', error => {
	console.error(error)
})
```

The cluster:

- limits workers to available hardware concurrency;
- spawns the current Bun executable;
- can add Bun arguments and `--watch`;
- sets `S42_WORKER_INDEX`, `S42_WORKER_COUNT`, and `S42_CLUSTER_NAME` in each
  worker's environment;
- sends startup/name commands as structured IPC objects (Bun `advanced`
  serialization);
- forwards worker broadcasts (`server.sendMessageToWorkers()`; the legacy
  `>>.<<|` string prefix is still accepted);
- restarts a worker that exits unexpectedly (`restartOnExit`, default `true`)
  with exponential backoff from `restartDelayMs` (default `500`, capped at
  30 s), up to `maxRestarts` (default `5`) per `restartWindowMs` (default
  `60000`) for each worker slot;
- kills workers when the parent receives `SIGINT` or `SIGTERM`.

Public API:

- `start`
- `stop(signal?)` (kills workers, disables restarts, awaits exit)
- `onWorkerMessage`
- `sendMessageToWorkers`
- `getCurrentFile`
- `getCurrentWorkers`

There is no readiness coordination or rolling-restart mechanism. Worker servers must use
`clustering: true` to enable Bun `reusePort`.

Each upgraded WebSocket remains in one worker. Native topics,
`server.publish()`, subscriber counts, connection metrics, and coordinated
close are process-local. `reusePort` distributes new connections on supported
Linux deployments and is ignored by Bun on macOS/Windows. Cross-worker rooms
need an explicit Redis/SQS/EventsDomain bridge into each worker's local publish.

### 9.2 `SSE`

`SSE` builds a `text/event-stream` response from a raw Web `Request`.

```ts
import { SSE } from 's42-core'

Bun.serve({
	port: 3000,
	routes: {
		'/stream': (request: Request) => {
			const stream = new SSE(request)
			const timer = setInterval(() => {
				stream.send({
					eventName: 'tick',
					eventPayload: { now: Date.now() },
				})
			}, 1_000)

			request.signal.addEventListener('abort', () => {
				clearInterval(timer)
				stream.close()
			})

			return stream.getResponse()
		},
	},
})
```

API:

- `getResponse`
- `getUUID`
- `send`
- `sendMarkdown(eventName, markdown, options?)`: renders with `markdownToHTML`
  and sends `{ html }`
- `close`

The stream flushes once per second. Messages sent before Bun supplies the direct
stream controller can be dropped.

Important integration constraint: `RouteControllers` passes a normalized request
that does not currently preserve `Request.signal`. Use `SSE` only where the raw
request is available, and always release timers/resources on abort.

### 9.3 `CoreStats`

Automatic mode:

```bash
ENABLE_CORE_STATS=true
```

When the environment value is `true` or `1` before `RouteControllers` is
constructed, it injects `GET /core/stats` unless that exact GET route already
exists.

The payload contains:

- controller and endpoint counts;
- WebSocket controller paths and active connection counts;
- loaded module counts and manifests;
- static module/file/route totals and public mount paths, without physical
  filesystem paths or file names;
- `free -m`, `df -h`, `uptime`, `who`, and
  `cpupower frequency-info` output.

Static additions use this shape:

```ts
summary: {
  totalModulesStatic: number
  totalStaticFiles: number
  totalStaticRoutes: number
}
staticRoutes: {
  totalModules: number
  totalFiles: number
  totalRoutes: number
  paths: string[]
}
```

Missing host commands do not fail the endpoint; their sections report
`ok: false` and raw error text.

Security: the route adds no authentication or authorization and exposes host
details, connected-user output, route inventory, and module metadata. Keep it
disabled on public services unless access is protected by a trusted layer.
The WebSocket inventory omits topics, IPs, headers, query values, payloads, and
`ws.data`.

Manual API:

```ts
const stats = new CoreStats({
	enabled: true,
	path: '/internal/core/stats',
	commandRunner,
})
```

- `isEnabled`
- `getPath`
- `getController`
- `getStats`

A custom path applies to that manually created instance. Automatic injection
uses the default `/core/stats` singleton and environment flag.

### 9.4 Logger

Levels:

```text
debug < info < warn < error < silent
```

The default is `debug`. Initial level resolution uses `S42_LOG_LEVEL`, then
`LOG_LEVEL`.

```ts
import { logger, setLogLevel, setLogSink } from 's42-core'

setLogLevel('warn')
logger.warn('degraded')

setLogSink({
	debug: (...args) => transport.debug(args),
	info: (...args) => transport.info(args),
	warn: (...args) => transport.warn(args),
	error: (...args) => transport.error(args),
})
```

### 9.5 Test namespace

```ts
import { Test } from 's42-core'

Test.Init('Starting smoke test')
Test.Request('GET', '/health')
Test.Ok('Health endpoint responded')
Test.Finish()
```

These are console-formatting helpers, not a replacement for `bun:test`.

### 9.6 Internal Mailgun and template helpers

`src/Mailgun` and `src/ViewTemplates` are documented for repository maintainers
only. They do not have supported package imports.

`ViewTemplates` HTML-escapes `{{value}}` with `Bun.escapeHTML()`; `{{{value}}}`
renders raw HTML and is only for trusted content.

### 9.7 Markdown

`markdownToHTML`, `markdownToANSI`, and `MarkdownStream` wrap Bun's native
`Bun.markdown` (no dependency). The target use case is LLM agent output, which
is untrusted, so `markdownToHTML` is safe by default:

- GFM tables, strikethrough, task lists, and autolinks are on.
- Raw HTML is escaped (`noHtmlBlocks` and `noHtmlSpans`).
- Link and image URLs must be relative or use `allowedProtocols` (default
  `http:`, `https:`, `mailto:`). The check decodes entities and ignores control
  characters and whitespace. Unsafe links lose `href`; unsafe images become
  their alt text.
- Absolute links get `rel="nofollow noopener noreferrer"` (`linkRel`) and an
  optional `linkTarget`.

```ts
import { markdownToHTML, MarkdownStream } from 's42-core'

const html = markdownToHTML(answer) // safe fragment
const trusted = markdownToHTML(readme, { allowHtml: true })

const live = new MarkdownStream()
for await (const token of agent.stream(prompt)) {
	sse.send({ eventName: 'answer', eventPayload: { html: live.append(token) } })
}
```

Options also accept every `Bun.markdown.Options` field. `allowImages: false`
drops images, which can leak data through their URL. `markdownToANSI` renders
for terminals and logs (`{ colors: false }` for plain text). `Res.markdown()`
and `SSE.sendMarkdown()` use `markdownToHTML`. Full reference:
`DOCUMENTATION/MARKDOWN.md`.

### 9.8 Images (`ImageProcessor`)

`ImageProcessor` wraps Bun 1.5's native `Bun.Image` (no Sharp or other native
add-on). See [IMAGE](./IMAGE.md) for the full contract.

```ts
import { Controller, ImageProcessor, getImageErrorStatus } from 's42-core'

export default new Controller('GET', '/thumb/:id', async (req, res) => {
	const { params, query, headers } = req as {
		params: Record<string, string>
		query: Record<string, string>
		headers: Headers
	}
	if (!/^[a-z0-9]+$/.test(params.id ?? '')) return res.status(400).json({ error: 'id' })
	try {
		const options = ImageProcessor.parseQuery(query, { maxWidth: 1600 })
		options.format ??= ImageProcessor.negotiateFormat(headers)
		res.setHeader('Vary', 'Accept')
		return await res.image(Bun.file(`./storage/${params.id}.jpg`), options, {
			cacheControl: 'public, max-age=86400',
		})
	} catch (error) {
		return res
			.status(getImageErrorStatus(error))
			.json({ error: (error as Error).message })
	}
})
```

Behavior:

- Inputs: path string, bytes, `Blob`, `Bun.file()`, `Bun.s3.file()`, uploaded
  `File`, or an existing `Bun.Image`. Format is sniffed from bytes.
- Defaults: `maxPixels` 40 MP (Bun's own default is ~268 MP), EXIF
  auto-orient on, `parseQuery` dimension limit 4096. Change them with
  `ImageProcessor.configure()`.
- Transform: `width`/`height` (one side keeps aspect ratio, both default to
  `fit: 'inside'`), `fit`, `withoutEnlargement`, `filter`, `rotate` (multiples
  of 90), `flip`, `flop`, `brightness`, `saturation`, `format`, `quality`,
  `lossless`, `progressive`, `maxBytes`, PNG options, `fallbackFormat`.
- AVIF/HEIC cannot be encoded on Linux; `transform`, `toBlob`, `toResponse`,
  `write`, `dataUrl`, and `res.image()` fall back to WebP unless
  `fallbackFormat: false`. `negotiateFormat()` skips unavailable formats.
- Errors: `getImageErrorStatus()` maps invalid options to 400, unsupported
  output to 406, too many pixels to 413, unknown/undecodable input to 415.
- `res.image()` keeps the `Res` status and headers and adds `Content-Type` and
  `Content-Length`.

## 10. Source-Audited Runtime Boundaries

These details are easy to miss from method signatures and are part of the
current implementation contract.

### 10.1 Modules and controllers

- `Modules.load()` is not idempotent and has no rollback. A repeated load can
  append duplicate controllers and rerun initialization; a failed load can
  leave earlier components from that invocation registered.
- Configure `EventsDomain` before loading modules. A later
  `setEventsDomain()` does not retroactively scan event files.
- Module manifests are Zod-parsed with defaults and stripped unknown keys.
  Controller metadata is currently cast, not parsed by the exported
  `Controllers` schema.
- Controller middleware and global hooks auto-advance. A returned `Response`
  only terminates the local `Controller.use()` chain; it does not short-circuit
  the module-middleware or global-hook pipelines.
- The generic controller error response includes the thrown value and route
  path. Catch and sanitize expected failures before that boundary.
- `websockets/**/*.ts` is validated separately from HTTP controller metadata.
  Disabled definitions are skipped; invalid enabled definitions fail with file
  and reason. WebSocket handlers receive no implicit middleware/event context.

### 10.2 HTTP/WebSocket request and server lifecycle

- Global route hooks receive the raw Web `Request`; controller callbacks receive
  the normalized request object. The hook `res` argument is a runtime `Res`
  builder despite the current `TypeHook` Web `Response` annotation.
- Every non-GET, non-form body is attempted as JSON regardless of content type.
  Invalid JSON becomes `{}`. Query values are decoded but query keys are not;
  malformed percent escapes become a fallback `500`.
- A route wildcard consumes the remaining suffix from its first `*` segment.
- `Server.start({ awaitForCluster: true })` creates the Bun listener before
  waiting for the parent signal. Repeated `start()` calls are not guarded and
  can orphan the previously stored handle.
- WebSocket routing runs before HTTP only for `GET` plus
  `Upgrade: websocket`; a non-upgrade request follows normal HTTP behavior.
- WebSocket authorization is independent of HTTP hooks and module `mws`.
- `closeWebSockets()` tracks framework-upgraded sockets. `stop(false)` is
  graceful and `stop(true)` is forced; both await Bun's native stop without
  exposing the complete native handle.
- WebSocket pub/sub, metrics, and registries are local to each worker.

### 10.3 Event delivery

- `EventsDomain` supplies distributed routing, not durable delivery. It has no
  processing acknowledgement, retry, ordering, persistence, deduplication, or
  dead-letter guarantee by itself. `RedisStreamsEventsAdapter` adds stored
  entries, acknowledgement after the handler, retries, and a dead-letter stream;
  deduplication remains the handler's responsibility (delivery is at least once).
- Redis publish is fire-and-forget through the bundled wrapper, so
  `emit() === true` can precede Redis acceptance. SQS publish is awaited but
  proves only queue acceptance.
- The current SQS poller does not await promises returned by handlers and
  deletes received messages even when no local handler exists or processing
  fails. Critical work requires an application-owned delivery design.
- `EventsDomain.close()` is synchronous and does not await async adapter close.
  `setAdapter()` does not clean up the previous adapter.

### 10.4 MongoDB and Redis clients

- MongoDB pagination fetch and count are independent snapshots. `close()`
  swallows/logs close failures and retains the stored `Db` handle.
- Internal `MongoDBStorage` supports nested and flat insert shapes, but its
  `_search` contract targets the nested shape; `_update` uses `updateMany`, adds
  `updatedAt`, increments `_n`, and discards the native result.
- Redis pub/sub methods return `void` and log asynchronous failures. `close()`
  does not await unsubscribe operations.
- Redis `counter()` is a single atomic `INCR`.

### 10.5 SQL and direct SQLite

- Structured SQL identifiers are validated but not quoted; reserved engine
  words can still fail. Empty schema/data/projection collections can produce
  invalid SQL and must be validated by callers.
- Unfiltered `delete()` and `update()` with `{}` intentionally affect all rows.
  `select()` intentionally defaults to `limit: 100`; these contracts remain
  unchanged and are documented rather than silently altered.
- Direct `SQLite` uses synchronous `bun:sqlite`, does not enable WAL or foreign
  keys, and has no raw-query or transaction surface. Its schema type strings are
  uppercased as a whole and `addTableColumns()` is sequential/non-transactional.
- Multi-engine `SQL({ type: 'sqlite' })` is a separate asynchronous Bun.SQL
  implementation with WAL initialization and the full transaction/raw API.

### 10.6 Operational utilities

- `CoreStats` executes five host commands concurrently per request and exposes
  raw command/error output. It has no authentication.
- `Cluster.maxCPU` should be a positive integer; `0` selects every available
  CPU and invalid array-length inputs are not normalized. Broadcast failures
  are not caught.
- `SSE` requires the raw Web request to observe aborts; the normalized
  controller request does not carry `signal`.
- `Res` snapshots headers/status into each newly created Web `Response`; later
  mutations do not change an already returned response.
- `ImageProcessor` path-string inputs read the filesystem. Validate names before
  building paths. Decoding costs about 4 bytes per pixel; keep `maxPixels` low
  for untrusted uploads.

## 11. Production Review Checklist

- Provide a sanitized `Server.error` handler.
- Authenticate/authorize WebSockets in `upgrade`, validate cookie-authenticated
  browser origins, and allow-list subprotocols.
- Configure WebSocket payload, backpressure, and idle limits; do not put durable
  credentials in query strings.
- Treat every file below a static module's `public/`, including dotfiles, as
  public. Use an authenticated controller for protected files.
- Enforce an explicit CORS policy outside the current fixed router headers.
- Trust forwarded IP headers only behind a controlled proxy.
- Keep `CoreStats` disabled or authenticated and network-restricted.
- Validate pagination limits and avoid unbounded database reads.
- Register event emitters before emitting and call `EventsDomain.close()` on
  shutdown.
- Treat event publication as routing, not processing acknowledgement; use an
  outbox/queue contract for durable business events.
- Treat singleton configuration as immutable after first initialization.
- Close MongoDB, Redis, SQLite, event, and worker resources explicitly.
- Close WebSockets gracefully, then use an application timeout with forced
  `Server.stop(true)` fallback.
- Use the logger sink for protected structured diagnostics.
- Test PostgreSQL, MySQL, SQS, and external-service behavior against the actual
  deployment environment; unit tests do not prove provider connectivity.

## 12. Known Current Behaviors

- Global hooks auto-advance and cannot return a replacement response.
- After hooks cannot alter the controller response.
- `RouteControllers` CORS headers are fixed and permissive.
- The default server error page exposes stack details.
- HTTP hooks do not run for WebSocket and native pub/sub is process-local.
- Static files do not run through HTTP hooks or middleware. Their pathname
  inventory changes only after module/server reload.
- Module `dependencies` is metadata only.
- Controller-level `enabled` is not enforced by the loader.
- Models/services/types are not auto-discovered.
- `getHooks()` is not populated by controller-level `mws` modules.
- `modules/operators/controllers/operatorList.ts` imports a missing
  `../events/emit` fixture, so `bun run typecheck:modules` and the local module
  demo do not currently complete.
- MongoDB, Redis, and EventsDomain are first-configuration-wins singletons.
- SQL PostgreSQL/MySQL placeholder translation cannot safely represent a literal
  `?` in generated SQL.
- `SSE` requires a raw request, while normal controller handlers receive a
  normalized object.
- `Cluster` has no public stop/restart/readiness API.
- Mailgun, ViewTemplates, and MongoDBStorage are internal.

## 13. Validation and Documentation Map

Repository validation:

```bash
bun run typecheck        # bun check
bun run typecheck:modules
bun run lint             # bun lint (rules in bunfig.toml)
bun run format:check     # bun fmt --check (.prettierrc)
bun test

# Optional live integration suites
S42_POSTGRES_TEST_URL=postgresql://user@host/database bun run test:postgres
S42_REDIS_TEST_URL=redis://127.0.0.1:6379 bun run test:redis
```

Type checking, linting, and formatting use Bun 1.5's built-in `bun check`,
`bun lint`, and `bun fmt`; the former ESLint/Prettier dev dependencies are gone.
The main typecheck, lint, format check, and tests pass in the current checkout.
`typecheck:modules` reports the known missing fixture listed above.
The PostgreSQL integration suite is skipped unless `S42_POSTGRES_TEST_URL` is
provided; it creates and removes an isolated temporary table.

### Website publication model

`DOCUMENTATION/` is canonical. The static website keeps byte-identical content
mirrors under `docs/content/en/` and `docs/content/es/`; English files keep their
name, while `NAME.es.md` maps to `docs/content/es/NAME.md`. The English and
Spanish root READMEs are mirrored as each language's `FRAMEWORK.md`.

`docs/index.html` is a semantic shell. `docs/app.js` loads only files declared
in its fixed catalog, renders trusted repository Markdown with Marked, and adds
navigation, heading links, full-text search, code-copy controls, generated
tables of contents, language fallback, and adjacent-document links. Raw HTML in
Markdown is therefore trusted repository content, not user input.

Shareable website state uses:

```text
/?lang=en&doc=SQL#transactions
/?lang=es&doc=SQL#transacciones
```

When a component guide changes, update the canonical EN/ES files and both
mirrors in the same commit. When a new guide is added, also register it in the
website catalog.

Component documents:

- [GETTING STARTED](./GETTING_STARTED.md)
- [SERVER](./SERVER.md)
- [ROUTECONTROLLERS](./ROUTECONTROLLERS.md)
- [CONTROLLER](./CONTROLLER.md)
- [RESPONSE](./RESPONSE.md)
- [WEBSOCKETS](./WEBSOCKETS.md)
- [MODULES](./MODULES.md)
- [STATIC ROUTES](./STATIC_ROUTES.md)
- [IMAGE](./IMAGE.md)
- [CLUSTER](./CLUSTER.md)
- [EVENTSDOMAIN](./EVENTSDOMAIN.md)
- [REDISDB](./REDISDB.md)
- [MONGODB](./MONGODB.md)
- [SQL](./SQL.md)
- [SQLITE](./SQLITE.md)
- [SSE](./SSE.md)
- [CORESTATS](./CORESTATS.md)
- [DEPENDENCIES](./DEPENDENCIES.md)
- [LOGGER](./LOGGER.md)
- [TEST](./TEST.md)
- Internal: [MAILGUN](./MAILGUN.md), [VIEWTEMPLATE](./VIEWTEMPLATE.md)

Spanish references use the `.es.md` suffix.
