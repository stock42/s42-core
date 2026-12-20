# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [4.0.0] - 2026-12-20

### Added

- **`bun build --compile` support for modules:** `new Modules(path, events, {
  files: import.meta.glob('./modules/**/*.ts'), filesRoot: import.meta.dir })`
  loads every module file from the bundled record, so compiled binaries no
  longer depend on the source tree. Files now load in sorted order.
- **Redis Streams:** `RedisClient` gains `streamAdd`, `streamEnsureGroup`,
  `streamReadGroup`, `streamRead`, `streamAck`, `streamClaimStale`,
  `streamLastId`, `streamLength`, and `streamTrim` over Bun 1.5's native stream
  commands. Blocking reads use a dedicated connection. `RedisClient.create()`
  returns an independent client.
- **`RedisStreamsEventsAdapter`:** EventsDomain transport over Redis Streams with
  consumer groups, acknowledgement after the handler, `XAUTOCLAIM` retries, a
  dead-letter stream, capped and expiring streams, and `XREAD` broadcast for
  the registry channel. Adapters can declare `acknowledgesHandlers` so
  EventsDomain rethrows local handler failures to them.
- **PostgreSQL LISTEN/NOTIFY:** `SQL.listen()` and `SQL.notify()` over Bun
  1.5's native API (PostgreSQL only; `notify()` in `begin()` is sent on commit).
- **`PostgresEventsAdapter`:** EventsDomain transport over LISTEN/NOTIFY for
  deployments without Redis. Long channel names are hashed to fit PostgreSQL's
  63-byte limit and oversized payloads reject.
- **Module cron tasks:** full modules can declare `cron/*.ts` tasks
  (`{ schedule, handler, tz?, enabled?, workers? }`) scheduled with Bun's native
  in-process `Bun.cron`. `workers: 'first'` (default) runs only in the first
  Cluster worker. `Modules.getCronJobs()` and `Modules.stopCron()` manage them.
- **Cluster supervision:** workers that exit unexpectedly are restarted in the
  same slot with exponential backoff (`restartOnExit`, `maxRestarts`,
  `restartWindowMs`, `restartDelayMs`). `Cluster.stop()` kills workers and waits
  for them. Workers receive `S42_WORKER_INDEX`, `S42_WORKER_COUNT`, and
  `S42_CLUSTER_NAME`.
- `bun run test:redis` runs the stream suite against `S42_REDIS_TEST_URL`.
- **Markdown to HTML:** `markdownToHTML`, `markdownToANSI`, `MarkdownStream`,
  and `isSafeMarkdownUrl`, built on Bun's native `Bun.markdown`. HTML output is
  safe by default for untrusted input such as LLM agent answers: raw HTML is
  escaped, link and image URLs are limited to `http:`, `https:`, and `mailto:`,
  and absolute links get `rel="nofollow noopener noreferrer"`. `allowHtml: true`
  opts out for trusted content.
- **`Res.markdown(markdown, options?)`** responds with the rendered HTML as
  `text/html; charset=utf-8`.
- **`SSE.sendMarkdown(eventName, markdown, options?)`** sends `{ html }`.

- **Request helpers:** the normalized controller request adds `ip` (socket
  address from `server.requestIP()`), `cookies` (Bun `CookieMap`), `signal`
  (client disconnect), and `setTimeout(seconds)` (`server.timeout()`).
  `realIp` now uses only the first `x-forwarded-for` entry and falls back to the
  socket address before `::1`.
- **Cookies:** `res.setCookie()` / `res.deleteCookie()` and changes to
  `req.cookies` are sent as `Set-Cookie`, including on redirects.
- **CSRF:** `createCsrfHook()`, `generateCsrfToken()`, `verifyCsrfToken()`, and
  `CsrfError` over Bun's native `Bun.CSRF`. Hook errors with a numeric `status`
  now use it.
- **Images (`ImageProcessor`):** native image processing on Bun 1.5's
  `Bun.Image`, with no native add-on. Load, inspect, resize, rotate, mirror,
  adjust, and encode JPEG/PNG/WebP (AVIF/HEIC on macOS/Windows) from paths,
  bytes, `Blob`, `Bun.file()`, `Bun.s3.file()`, or uploads. Adds a declarative
  transform object, safe defaults (`maxPixels` 40 MP, EXIF auto-orient),
  automatic WebP fallback where AVIF/HEIC cannot be encoded, `Accept`
  negotiation, query-string parsing with limits, LQIP placeholders, and
  `ImageError`/`isImageError`/`getImageErrorStatus`.
- **`Res.image()`:** returns an encoded image `Response` that keeps the `Res`
  status and headers and sets `Content-Type` and `Content-Length`.

- **Static file validators:** static routes send a weak `ETag` and
  `Accept-Ranges: bytes`, and answer `304` for a matching `If-None-Match`
  (which takes precedence over `If-Modified-Since`).

### Changed

- **Bun-only toolchain:** `typecheck` runs `bun check`, `lint` runs the built-in
  `bun lint` (rules moved from `eslint.config.js` to `bunfig.toml`), and the new
  `format` / `format:check` scripts run `bun fmt` with `.prettierrc`.
  `prepublishOnly` runs all three. ESLint, its plugins, and Prettier were
  removed from `devDependencies`.
- **Cluster IPC** uses Bun's `advanced` serialization with structured
  `{ s42: 'command' | 'broadcast' }` messages instead of JSON strings and the
  `>>.<<|` prefix (both legacy forms are still accepted). Broadcasts skip exited
  workers and send failures are logged.
- **Native wildcard routing:** terminal wildcard paths (`/files/*`) and the `*`
  method are served by Bun's router instead of the linear fallback matcher.
  Explicit controllers keep priority, and exact static files replace
  wildcard-derived slots.
- **`RedisClient.counter()`** is a single atomic `INCR` (it used `EXISTS` +
  `SET 0` + `INCR`, which could reset a concurrent increment).
- **Bun 1.5 baseline:** `engines.bun` is now `>=1.5.0`, `packageManager` is
  `bun@1.5.0`, and `@types/bun` is `^1.5.0`. Type and formatting fixes keep
  `typecheck` and `lint` green against the 1.5 type definitions.
- **`Server.stop()`** awaits Bun's native `server.stop(force)` directly. The
  Bun 1.3.14 pending-counter workaround is removed.

### Security

- **`ViewTemplates` escapes HTML:** `{{value}}` and `{{this.field}}` are escaped
  with `Bun.escapeHTML()`. Use `{{{value}}}` for trusted raw HTML.

### Fixed

- **`Server` default `idleTimeout`:** the default was `300`, which Bun rejects
  (maximum `255`), so `start()` without an explicit value threw. It is now `255`.
- **SQL on Bun 1.4+:** parameterized queries built by the `SQL` wrapper
  (`insert`, filtered `select`, `update`, `delete`, transactions, `RETURNING`,
  and `onConflict`) failed with `ERR_INVALID_ARG_VALUE` because Bun.SQL now
  rejects template objects with an enumerable `raw` property. The generated
  template now defines `raw` as non-enumerable, matching real template objects.

## [3.0.14] - 2026-09-14

### Fixed

- **Module loading on Windows:** replaced POSIX-only path manipulation with
  platform-aware `node:path` operations and `Bun.pathToFileURL()` for all dynamic
  imports. Windows drive paths and separators are handled correctly, nested
  event emitter files are recognized, and spaces, Unicode, `#`, and `%` in
  filesystem names no longer corrupt import URLs. Added portable loader
  regressions covering all module types, middleware execution, controller
  responses, WebSocket discovery, event registration, and static file reads.

## [3.0.13] - 2026-08-07

### Added

- **SQL conflict-aware inserts:** `SQL.insert()` now accepts a PostgreSQL/SQLite
  `onConflict` target with one or more validated columns and `action: 'nothing'`.
  The atomic result reports `inserted: true` for the caller that created the row
  and `false` for a conflict loser while preserving existing metadata and typed
  `returning` overloads. Unrelated constraints continue to throw, values remain
  bound, stale SQLite `lastInsertRowId` metadata is cleared for losers, and
  MySQL rejects the unsupported targeted contract before execution. Added real
  SQLite coverage and an opt-in PostgreSQL integration suite through
  `S42_POSTGRES_TEST_URL` / `bun run test:postgres`.

## [3.0.12] - 2026-08-06

### Added

- **Static modules and native file routes:** modules can declare
  `type: 'static'` with a required `path` and publish every regular file below
  `public/` through exact Bun `GET`/`HEAD` routes. The loader validates mount
  paths, rejects symlinks and URL collisions, creates `index.html` aliases and
  slash redirects, and keeps dotfiles addressable. `Server` composes the static
  registry with HTTP and WebSocket routes; files retain Bun streaming/range
  behavior plus `Last-Modified`/`If-Modified-Since`, while CoreStats reports
  non-sensitive module, file, route, and public mount totals.
- **Native server WebSockets:** added typed `WebSocketController<TData>` routes
  and a shared `WebSocketControllers` dispatcher on the existing `Bun.serve`
  listener. Handshakes support exact/parameter/wildcard matching, typed flat
  `ws.data`, HTTP rejection responses, upgrade headers,
  `open`/`message`/`drain`/`close`/`ping`/`pong`, sanitized application error
  handling, native backpressure, compression, and process-local pub/sub. `Server` now exposes `publish`,
  `subscriberCount`, `getPendingWebSockets`, `closeWebSockets`, and graceful or
  forced `stop`. Full modules discover validated `websockets/**/*.ts`
  definitions, and CoreStats reports non-sensitive route/connection counts.
- **SQL native driver options and rotating credentials:** `TypeSQLConnection`
  now accepts PostgreSQL/MySQL `driverOptions`, shallow-merged after the
  top-level fields. This exposes Bun-native host configuration, TLS/SNI, and
  synchronous or asynchronous password providers for short-lived IAM/Vault-style
  credentials. S42-Core keeps `type` authoritative, owns `adapter`/`url`, and
  rejects the option for SQLite.
- **PostgreSQL idempotent column additions:** `addTableColumns()` accepts the
  reserved `$checkIfExists` boolean. `true` emits `ADD COLUMN IF NOT EXISTS` for
  every PostgreSQL column; MySQL and both SQLite surfaces reject it before query
  execution because their supported native grammars do not provide the clause.
  Omitted/`false` preserves the existing plain `ADD COLUMN` behavior.

## [3.0.11] - 2026-08-03

### Added

- **SQL INSERT RETURNING controls:** `insert()` now has an additive typed
  `returning` overload for PostgreSQL and SQLite, returning selected rows together
  with the existing normalized write metadata. `{ returning: [] }` explicitly
  omits the clause on every adapter; non-empty lists fail early on MySQL. Calls
  without options preserve the previous PostgreSQL `RETURNING *` query and exact
  metadata-only result shape.
- **SQL transactions and raw execution:** `SQL` now wraps Bun's `begin`/`transaction`,
  savepoints, and distributed transaction lifecycle (`beginDistributed`/`distributed`,
  `commitDistributed`, `rollbackDistributed`). Transaction callbacks receive a scoped
  S42-Core `SQL` instance, so existing CRUD methods stay on the transaction connection.
  Added `executeRaw<T>(query, params?)` as an explicit trusted-query bypass over
  `Bun.SQL.unsafe()`.
- **SQL connection lifecycle:** added `connect()` for explicit fail-fast startup,
  `ping()` for a real `SELECT 1` health check, and Bun-compatible `close({ timeout })`
  plus its `end()` alias. Lifecycle errors use `SQLError`; transaction-scoped clients
  reject lifecycle calls so they cannot close their reserved connection.
- **SQL pool and timeout configuration:** `TypeSQLConnection` now forwards Bun's
  native `max`, `connectionTimeout`, `idleTimeout`, and `maxLifetime` options to
  PostgreSQL/MySQL. PostgreSQL also accepts per-connection runtime parameters through
  `connection`, including server-enforced `statement_timeout`; incompatible MySQL and
  SQLite combinations fail during construction instead of being silently ignored.
- **SQL schema operations:** added `alterTable`, `dropColumn`, and `dropIndex`, and
  expanded `createIndex` without breaking its original two-argument form. Indexes can
  now be compound, ordered, unique, named and partial, with adapter-aware existence
  guards, PostgreSQL `concurrently`/`include`, and PostgreSQL/MySQL `using` options.
- **SQL WHERE grammar:** `SQL` and direct `SQLite` filters now support recursive
  `$and`, `$or`, and `$not` groups plus inclusive `$between`. Nested identifiers
  remain validated and every comparison value remains bound. Engine-specific
  expressions and `$ilike` remain available through `SQL.executeRaw()` rather than
  the portable filter grammar.
- **Normalized SQL errors:** added public `SQLError`, `SQLErrorCode`, `SQLDialect`,
  and `isSQLError()` exports. The multi-engine `SQL` class and direct `SQLite`
  wrapper now map the most important constraint, concurrency, and connection
  failures to stable categories with an `unknown` fallback while preserving the
  original driver `message`, `code`, `errno`, SQLSTATE, constraint, and `cause`.
  Validation and transaction-callback errors remain unchanged; query text and
  bound parameters are not attached to errors.
- **LICENSE:** added the MIT license file (already declared in `package.json` and listed in
  `files`, but previously missing from the repo/package).
- **Leveled logger:** new injectable `logger` (exported from the package) replaces raw
  `console.*` across the framework. Defaults to `debug` (everything on — no behavior change);
  set `S42_LOG_LEVEL`/`LOG_LEVEL` or call `setLogLevel(...)` to control verbosity, and
  `setLogSink(...)` to redirect output. See `DOCUMENTATION/LOGGER.md`.

### Tooling

- **ESLint 9 flat config:** migrated `.eslintrc.cjs` to `eslint.config.js` so `bun run lint`
  works again (ESLint 9 no longer reads the legacy config). Applied the existing rules and
  fixed all resulting findings (prettier formatting, dead vars, useless try/catch, `this`
  aliasing in SSE); `bun run lint` now passes clean.

### Removed

- **Dependency:** removed the unused `jsonwebtoken` dependency (not referenced anywhere in
  `src/`).
- **SSE:** removed the dead, unused private `sendSSECustom` method; documented the 1s flush
  cadence as the keep-alive heartbeat.

### Fixed

- **SQL / SQLite — null and filter safety:** direct null and `$eq: null` now emit
  `IS NULL`, while `$ne: null` emits `IS NOT NULL`. Empty `$in`/`$nin` arrays and
  null-containing membership arrays now have deterministic cross-adapter semantics.
  Invalid operands, empty operator/logical objects, and `undefined` throw instead of
  silently dropping predicates; `Date` and typed-array values are treated as scalar
  bindings. Added translator and integration coverage for both Bun SQL APIs.
- **RouteControllers — query parsing:** `getQueryParams` no longer truncates query string
  values that contain `=` (e.g. base64 / JWT). Decoding semantics are unchanged. Added tests
  (`src/RouteControllers/index.test.ts`).
- **EventsDomain — evict dead instances:** listener instances now carry a `lastSeen` timestamp
  refreshed by the 5s heartbeat; instances silent for more than 3 heartbeats (15s) are purged
  from the registry, and `firstListener` is re-selected so single-listener events are no longer
  routed to a crashed instance. The local instance is never evicted. Added tests
  (`src/EventsDomain/index.test.ts`).

### Changed

- **Documentation website:** replaced the marketing-first page with a focused,
  example-first Markdown reader. The new static site adds categorized navigation,
  shareable document/heading URLs, full-text search, generated tables of contents,
  copyable code examples, adjacent-guide navigation, EN/ES switching, accessible
  mobile navigation, reduced-motion support, and light/dark themes while keeping
  `DOCUMENTATION/` as the canonical content source.
- **Source-aligned documentation audit:** reviewed every TypeScript file under
  `src/` against the English/Spanish component guides and expanded the contracts
  for module loading, request/hook behavior, event delivery, database lifecycle,
  direct SQLite, clustering, CoreStats, and internal MongoDB storage. Added an
  example-first `GETTING_STARTED` guide and refreshed `ALL_EN.md` as the
  authoritative implementation-oriented reference.
- **SQL transaction guidance:** documented the boundary between atomicity,
  concurrency control, and retry idempotency. Added a guarded single-use update
  example, affected-row validation, database-constraint defense, scoped-client
  requirements, and guidance for row locks and external side effects.
- **SQL — unified Bun driver:** the multi-engine `SQL` class now uses the promise-based
  `Bun.SQL` client for SQLite as well as PostgreSQL/MySQL, enabling one asynchronous
  transaction contract across all three adapters. The separate direct `SQLite` class
  continues to use synchronous `bun:sqlite`; SQLite WAL initialization remains enabled.
  Added public index/transaction types, focused SQLite transaction/schema/raw tests, and
  complete EN/ES component and website documentation.
- **SQL — fewer `any`:** typed the result/row access in `count`, `getAllTables` and
  `getTableSchema` (`Record<string, unknown>` rows instead of `(row: any)` + `as any`). The
  remaining generic query-result bridge and `Bun.serve` casts are documented in code.
- **SQL — reliable write return values:** `insert`, `update` and `delete` now normalize the
  heterogeneous driver results (sqlite / Postgres / MySQL) through `src/SQL/results.ts` instead
  of per-branch `as any` guesses. `insert` returns `{ lastInsertRowId?, changes, affectedRows }`
  (`changes`/`affectedRows` carry the same count); `update`/`delete` return the affected-row
  count. Added per-driver-shape unit tests (`src/SQL/results.test.ts`).

### Security

- **SQL / SQLite — identifier hardening:** SQL identifiers (table, column and `WHERE` field
  names, plus `sort` keys) are now validated against a strict allow-list before being
  interpolated into queries, closing SQL-injection vectors through identifiers. Values were
  already parameterized. Centralized in `src/SQL/identifiers.ts` and shared by both classes;
  the duplicated `translateMongoJsonToSql` was deduplicated.
  - Backwards compatibility: **validate-only** — for any already-valid identifier the generated
    SQL is byte-identical. Breaking only for callers passing raw expressions/aliases in
    `columns` (e.g. `COUNT(*) AS total`); pass plain column names or `*`.
  - `SQL.getTableSchema` (Postgres) no longer interpolates the table name as a string literal;
    it is passed as a bound parameter.
  - Added tests: `src/SQL/identifiers.test.ts` and `src/SQL/index.test.ts`.

## [3.0.0] – [3.0.6]

> Consolidated from git history (the `3.x` line shipped without per-release notes).

### Added

- **Module-oriented v3:** the framework became 100% module-oriented — modules are discovered
  by convention (`__module__.ts`) and bundle controllers, events and lifecycle. Module types
  `full` / `mws` / `share`, `enabled` flag, and `initialize` lifecycle hooks.
- **CoreStats:** optional `/core/stats` endpoint (enabled via `ENABLE_CORE_STATS`) reporting
  controllers, modules and system metrics.
- **TLS support** for SQL connections.
- **SQS events adapter** alongside the Redis adapter for `EventsDomain`.
- Event object exposed in the handler/controller scope.
- LLM-oriented documentation (`DOCUMENTATION/ALL_EN.md`).

### Fixed

- Multiple P0 runtime and typing fixes across server / modules / storage.

## [2.0.10] - 2025-11-20

### Added

- **SQL Abstraction Layer**: Introduced a new `SQL` class to handle database interactions for PostgreSQL, MySQL, and SQLite with a unified API.
  - Supports connection management.
  - Provides `createTable`, `insert`, `select`, `updateById`, `deleteById`, and `selectPaginate` methods.
  - Includes schema definition capabilities.
- **Product Management Example**: Added a comprehensive example of a Product Management API (ABM) in `example/products/index.ts` demonstrating CRUD operations and pagination using the new `SQL` class.
- **Documentation**: Updated `README.md` and `README.es.md` with details about the new SQL features and the Product Management API example.

### Changed

- Updated `package.json` version to `2.0.10`.

## [2.0.11] - 2025-11-21

### Fixed

- Remove added column from insert method

## [2.0.12] - 2025-11-25

### Added

- **SQL**: Added `count` method to `SQL` class to count rows in a table with optional filtering.

## [2.0.13] - 2025-12-30

### Added

- **RouteControllers**: Documented `formData()` helper for `multipart/form-data` and `application/x-www-form-urlencoded` requests.
- **Examples**: Added `example/s3.ts` showcasing Bun's native S3 client usage with S42core.

### Changed

- **RouteControllers**: Parse `formData()` only for form payloads to avoid consuming JSON bodies.
- **Examples**: Updated `example/index.ts` to serialize form data for JSON responses.
