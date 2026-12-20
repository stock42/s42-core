# MODULES

## Purpose

`Modules` discovers `**/__module__.ts` with `Bun.Glob`, validates module
manifests with Zod, and loads behavior or public files according to module type.

## Manifest contract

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

- `name: string`
- `version: string`
- `type?: 'mws' | 'share' | 'full'` (default: `full`), or `type: 'static'`
- `path: string` is required only for `static` and rejected for other types
- `enabled?: boolean` (default: `true`)
- `initialize?: () => unknown | Promise<unknown>`
- `dependencies?: Array<Record<string, unknown>>`

`dependencies` is metadata only. The loader does not resolve, order, or enforce
dependency versions.

The manifest is parsed with the exported Zod `Module` schema. Defaults are
applied during parsing and unknown properties are stripped from the normalized
manifest stored by the loader and statistics registry. Import failures and Zod
validation failures reject `load()`.

## Module types and load order

Enabled modules load in this order:

1. all `mws`;
2. all `share`;
3. all `full`;
4. all `static`.

Discovery order inside each group is not a dependency contract.

### `mws`

Requires `mws/index.ts` with:

- default initialization function;
- `beforeRequest`;
- `afterRequest`, or compatibility alias `exportRequest`.

Hooks may call `next(req, res)` directly. A compatibility form that returns a
second hook function is also supported. The loader auto-advances if the hook
does not call `next()`.

Middleware modules are keyed by manifest `name`; a later enabled `mws` module
with the same name replaces the earlier entry used for controller resolution.
Middleware attached to a controller receives the controller's normalized
request and `Res` object through the current compatibility casts. A returned
`Response` does not short-circuit this middleware pipeline. Thrown before,
handler, or after errors reach the controller metadata `handleError`, when it
exists.

### `share`

Registers module metadata only. It does not automatically load services, types,
models, controllers, events, WebSockets, or hooks. `controllers/`, `events/`,
`mws/`, and `websockets/` directories are ignored with a warning.

### `full`

Imports all TypeScript files under `controllers/`, optional `websockets/`,
optional `events/`, and optional `cron/`. Every controller file is expected to have a compatible
default export.

`initialize` is awaited after the type-specific load step. For `full`, the
order is controllers, WebSocket controllers, events, initialization, then cron
tasks.

### `static`

Requires a canonical `path` and a real `public/` directory. Every regular file
below `public/`, including dotfiles, is registered as an exact native Bun
`GET`/`HEAD` route. `index.html` also creates a directory alias and a
query-preserving `308` redirect from the slashless pathname.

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

The loader rejects missing public directories, symlinks, unsupported
filesystem entries, invalid mount paths, and duplicate static URLs. An empty
`public/` is valid with a warning. `controllers/`, `events/`, `mws/`, and
`websockets/` are ignored with a warning. Initialization runs after the file
inventory is complete.

Retrieve the registry with `getStaticRoutes()` and pass it to
`Server.start({ StaticRoutes })`. See [STATIC ROUTES](./STATIC_ROUTES.md) for
URL mapping, caching, range requests, routing precedence, reload behavior, and
security boundaries.

## Constructor

```ts
const modules = new Modules('./modules', eventsDomain?, options?)
```

The constructor accepts a filesystem path, resolved relative to `process.cwd()`
at load time unless it is absolute. Path normalization, directory joins, and
event filenames use the host platform's `node:path` implementation in Bun.
Windows drive paths and backslash separators are therefore handled on Windows,
while POSIX paths retain their normal behavior on Linux and macOS.

```ts
const portable = new Modules('./modules')
const windows = new Modules(String.raw`C:\projects\my-api\modules`) // On Windows
```

All dynamic imports use `Bun.pathToFileURL()` so spaces, Unicode, `#`, and `%`
in filesystem names are encoded correctly. This applies to manifests,
middleware, controllers, WebSocket definitions, and events, including nested
`events/**/emit.ts` files. Pass a filesystem path, not a `file://` URL.

### Bundled and compiled apps (`bun build --compile`)

A compiled binary has no module tree on disk to scan. Pass the module files
through `import.meta.glob` so Bun bundles every file and `Modules` reads from
that record instead of the filesystem:

```ts
// main.ts
const modules = new Modules(import.meta.dir + '/modules', eventsDomain, {
	files: import.meta.glob('./modules/**/*.ts'),
	filesRoot: import.meta.dir, // the glob keys are relative to this file
})
await modules.load()
```

```bash
bun build --compile ./main.ts --outfile server
```

- `files` maps paths to lazy loaders (`() => Promise<module>`). Keys are
  resolved against `filesRoot`, which defaults to the modules path.
- When `files` is set, discovery, controllers, WebSocket definitions, events,
  cron tasks, and `mws/index.ts` all come from the record; files missing from it
  are treated as absent.
- `static` modules still serve `public/` from disk: ship that folder next to
  the binary.
- Without `files`, the loader scans the disk as before. Files are now loaded in
  sorted order in both modes.

## Controller metadata

```ts
import type { ControllerType } from 's42-core'

export default {
	name: 'operatorList',
	version: '1.0.0',
	method: 'GET',
	path: '/operators/list',
	requireBefore: ['auth'],
	handler: async (_req, res, { events }) => {
		events.emit('Operator$List$Completed', { ok: true })
		return res.json({ ok: true })
	},
	handleError: async (_req, res, error) => {
		return res.status(500).json({ ok: false, error: String(error) })
	},
} satisfies ControllerType
```

Supported middleware references:

- `requireBefore?: string[]`
- `requireAfter?: string[]`
- `beforeRequest?: string[]` (alias)
- `afterRequest?: string[]` (alias)
- `['mws']` means every loaded middleware module
- a module name such as `['auth']` selects that middleware

Unknown names log a warning and are skipped. Duplicate references are removed.

The handler context currently exposes `events.emit()`. The module name is
prefixed before event normalization.

The `ControllerType` contract types this helper as fire-and-forget. Its runtime
implementation returns the optional `EventsDomain.emit()` promise, but module
handlers should not depend on awaiting it through this compatibility surface.
Inject and use `EventsDomain` directly when publish completion is part of the
application flow.

## WebSocket controller files

A `full` module may define any number of `websockets/**/*.ts` files:

```ts
import type { ModuleWebSocketControllerDefinition } from 's42-core'

type OperatorSocketData = {
	operatorId: string
}

export default {
	name: 'operators.stream',
	version: '1.0.0',
	enabled: true,
	path: '/ws/operators/:operatorId',
	upgrade: ({ request, params }) => {
		if (!isAuthorized(request, params.operatorId)) {
			return new Response('Forbidden', { status: 403 })
		}

		return { data: { operatorId: params.operatorId } }
	},
	message: (ws, message) => ws.send(message),
} satisfies ModuleWebSocketControllerDefinition<OperatorSocketData>
```

An enabled definition requires string `name` and `version`, a valid `path`, and
an `upgrade` function. Optional lifecycle/error properties must be functions.
`enabled: false` skips the file before controller construction. An invalid
enabled definition rejects `load()` with its file and reason. A missing or empty
`websockets/` directory is valid.

Retrieve constructed controllers with `getWebSocketControllers()` and pass
them explicitly to a registry:

```ts
const sockets = new WebSocketControllers(modules.getWebSocketControllers())
await server.start({ port: 5678, WebSocketControllers: sockets })
```

HTTP `mws`, global hooks, and controller `requireBefore`/`requireAfter` are not
applied to WebSocket handshakes or lifecycle callbacks. Authentication belongs
in the required `upgrade` callback. The loader does not inject the HTTP
`events.emit` context into WebSocket definitions.

See [WEBSOCKETS](./WEBSOCKETS.md) for the complete runtime contract.

## Event files

When an `EventsDomain` is configured:

- `events/emit.ts` registers every non-function named export except `default`,
  `EVENTS`, and names ending in `$Multiple`; the exported value itself is not
  used;
- a default listener function in another event file is registered only when an
  `EVENTS` configuration supplies its event name;
- named listener functions fall back to their export name when no mapping
  exists;
- `EVENTS` may be a string/array for a default handler, a global object with
  `eventName` or `events`, or a map keyed by handler name;
- `multiple` can live in the handler's `EVENTS` entry; named handlers also
  support a companion `<handlerName>$Multiple` truthy export.

Every discovered event name is prefixed with the module manifest name before
`EventsDomain` normalization. Non-function exports in listener files and
function exports in `emit.ts` are ignored.

Prefer explicit `EVENTS` mappings for stable contracts.

## Cron files

A `full` module can schedule in-process jobs with Bun's native `Bun.cron` by
adding files under `cron/`. Each file default-exports a task:

```ts
// modules/reports/cron/nightly.ts
import type { CronTaskContext, CronTaskDefinition } from 's42-core'

export default {
	schedule: '0 3 * * *', // 5-field expression or @hourly, @daily, ...
	tz: 'UTC', // optional IANA time zone; default: system local time
	workers: 'first', // 'first' (default) or 'all'
	handler: async ({ module, name, firedAt }: CronTaskContext) => {
		await buildDailyReport(firedAt)
	},
} satisfies CronTaskDefinition
```

- Tasks are scheduled after the module's `initialize`, so they can use the
  services it prepares. Invalid schedules fail `load()` with the module and file.
- `enabled: false` skips the task.
- `workers: 'first'` runs only in the first `Cluster` worker
  (`S42_WORKER_INDEX=0`) or in a process started without `Cluster`;
  `workers: 'all'` runs in every process. Several machines still run their own
  copy: use a distributed lock when a job must run once globally.
- Bun never overlaps runs of one job: the next fire time is computed after the
  handler settles. Handler errors are logged.
- Jobs are `unref()`'d, so they do not keep a process alive on their own.
- `getCronJobs()` lists `{ module, name, schedule, tz, nextRun }`; `stopCron()`
  stops every job.

## Instance API

- `load()`
- `setEventsDomain(eventsDomain): this`
- `getControllers()`
- `getWebSocketControllers()`
- `getStaticRoutes()`
- `getHooks()`
- `getSharedModules()`
- `getLoadedModules()`
- `getServices()`
- `getModels()`
- `getTypes()`
- `getCronJobs()`
- `stopCron()`

`getModulesStats()` is a standalone package export, not an instance method.

## Current compatibility behavior

- Module-level `enabled: false` skips the module.
- Controller-level `enabled` metadata is not used to skip a controller.
- Static files do not run through HTTP hooks or module middleware. Use an HTTP
  controller for protected files.
- Imported controller metadata is not parsed with the exported `Controllers`
  schema by the loader.
- `mws` middleware is attached directly to opted-in controllers, so
  `getHooks()` is not populated by those modules.
- Models, services, and types are not auto-discovered; their getters return
  empty collections or `undefined`.
- A missing `controllers/`, `websockets/`, or `events/` directory is allowed for
  `full`.
- A missing or invalid `mws/index.ts` contract throws and stops `load()`.
- `setEventsDomain()` must be called before `load()` to register event files.
  Setting it afterwards does not retroactively scan skipped events.
- `load()` has no idempotency guard or rollback. Calling it again can append
  duplicate controllers and run initialization again; a failure can leave
  components loaded earlier in that invocation registered.
- Discovery, import, and initialization failures reject immediately. The
  loader does not continue with the remaining modules.

## Statistics

`getModulesStats()` returns totals by type, including `totalModulesStatic`,
module names, and the normalized loaded manifests. Its registry is
process-wide.

WebSocket controller and active-connection statistics use the separate
process-wide `getWebSocketControllersStats()` registry.
