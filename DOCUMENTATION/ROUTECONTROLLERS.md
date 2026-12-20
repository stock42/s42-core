# ROUTECONTROLLERS

## Purpose

`RouteControllers` composes `Controller` instances, generates Bun native routes,
provides a fallback matcher, normalizes requests, and executes global hooks.

## Constructor

```ts
const router = new RouteControllers(controllers)
```

- `controllers: Controller[]`

When `ENABLE_CORE_STATS=true` or `1`, construction also injects
`GET /core/stats` unless that exact method/path already exists.

## Public API

### `getRoutes(hooks)`

Returns the object supplied to `Bun.serve({ routes })`.

Eligible methods are `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, and
`HEAD`.

- Exact and `:param` paths map one to one.
- A single terminal wildcard such as `/files/*` maps to Bun's `/files/*` plus
  the exact `/files`, keeping S42's prefix semantics. `/*` maps to `/*` and `/`.
- Method `*` expands to every eligible method.
- Explicit method/path controllers win over slots filled by a wildcard path or
  a `*` method; Bun prefers exact and `:param` routes over wildcards.
- Wildcard-derived slots never collide with static files: an exact static route
  replaces them.
- Paths with a wildcard before the last segment and the non-standard `UPDATE`
  method stay on the fallback matcher.

### `getCallback(hooks)`

Returns the fallback `fetch` callback. It supports exact segments, `:params`,
wildcards, and method `*`. The first `*` segment stops comparison and consumes
the remaining suffix; segments written after that wildcard are not checked.

Unmatched routes return plain-text `404 Not Found`. Exceptions in fallback
matching, parsing, or dispatch are logged and become a plain-text `500 Internal
Server Error`.

## Normalized request

Controller callbacks receive a framework object, not the raw Web `Request`:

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

Parsing details:

- Every non-GET, non-form body is read and parsed as JSON regardless of its
  declared content type; an empty or invalid JSON body becomes `{}`.
- Multipart and URL-encoded forms are parsed once and exposed by `formData()`.
- A form parse failure produces an empty `FormData`.
- Query values preserve embedded `=`, decode percent escapes, and use the last
  value for repeated keys. Query keys themselves are not decoded. A malformed
  percent escape throws and becomes the fallback `500` response.
- `realIp` uses the first `x-forwarded-for` entry, then `cf-connecting-ip`, then
  the socket address from Bun's `server.requestIP()`, then `::1`.
- `ip` is the socket peer address only (no headers), or `null` when unknown.
- `cookies` is a Bun `CookieMap` parsed from the `Cookie` header. Cookies set or
  deleted on it (or through `res.setCookie()` / `res.deleteCookie()`) are sent
  back as `Set-Cookie` headers, also on redirects and fallback routes.
- `signal` aborts when the client disconnects; pass it to cancellable work.
- `setTimeout(seconds)` overrides the server idle timeout for this request
  (Bun's `server.timeout()`); `0` disables it, for example for long exports.
- The raw request is not included.

Only trust forwarded IP headers behind a controlled proxy; otherwise use `ip`.

## Global hooks

Hooks match method and path through exact, `:param`, or `*` segments.

Order:

1. matched `before` hooks;
2. controller callback;
3. matched `after` hooks.

Current hook semantics:

- Global hooks receive the raw Web `Request`, while controller callbacks
  receive the normalized object above. The `res` hook argument is the S42-Core
  `Res` builder at runtime even though the current public `TypeHook` contract
  types it as Web `Response`.
- The pipeline auto-advances when a hook does not call `next()`.
- Returning a `Response` does not short-circuit or replace the route response.
- A thrown `before` error returns JSON. An error with a numeric `status`
  (400–599) uses it; otherwise status `401` when its message matches
  token/auth/unauthorized/forbidden, and `500` for other errors.

## CSRF protection

`createCsrfHook({ secret, header?, methods?, path?, maxAge?, sessionId? })`
returns a global `before` hook backed by Bun's native `Bun.CSRF`. Requests with
`POST`, `PUT`, `PATCH`, or `DELETE` (configurable through `methods`) must send a
valid token in `x-csrf-token` (configurable through `header`); otherwise the
route answers `403` (`CsrfError`).

```ts
import { createCsrfHook, generateCsrfToken } from 's42-core'

const secret = process.env.CSRF_SECRET!

await server.start({
	port: 3000,
	RouteControllers: router,
	hooks: [createCsrfHook({ secret, path: '/api/*' })],
})

// Hand a token to the client, e.g. from a GET handler:
const token = generateCsrfToken({ secret, sessionId: session.id })
```

- Use the same `secret` in every worker and restart.
- `sessionId` binds a token to a session or user; supply the same id on verify
  through the hook's `sessionId(req)` option.
- `verifyCsrfToken(token, options)` is exported for custom flows.
- A thrown `after` error is logged and the controller response is kept.
- After hooks cannot modify the already-created response.

## Default headers and CORS

Every dispatched route receives fixed no-cache headers, a CSP, and:

```text
Access-Control-Allow-Origin: *
Access-Control-Allow-Credentials: true
Access-Control-Allow-Methods: GET,HEAD,PUT,PATCH,POST,DELETE
Access-Control-Allow-Headers: Accept, Authorization, Content-Type, X-Requested-With, Range, apikey, x-access-token
Access-Control-Expose-Headers: Content-Length
Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self';
```

There is no public CORS configuration option. The wildcard/credentials
combination is unsuitable for credentialed browser requests. Enforce an
explicit origin policy at a trusted reverse proxy or another approved boundary
before exposing a production service.

A matched `OPTIONS` request returns `204`. If no `OPTIONS` or wildcard route
matches first, the fallback can still return `404`.

## Example

```ts
import { Controller, RouteControllers, Server } from 's42-core'

const health = new Controller('GET', '/health', async (_req, res) => {
	return res.json({ ok: true })
})

const server = new Server()
await server.start({
	port: 3000,
	RouteControllers: new RouteControllers([health]),
	hooks: [
		{
			method: '*',
			path: '*',
			when: 'before',
			handle: (req, res, next) => {
				console.info(req.method, new URL(req.url).pathname)
				next(req, res)
			},
		},
	],
})
```
