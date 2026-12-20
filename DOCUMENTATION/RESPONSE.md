# RESPONSE (`Res`)

## Purpose

`Res` is the response builder passed to controller callbacks. Every terminal
method returns a Web `Response`.

`RouteControllers` constructs it with the framework's default headers. Direct
repository use requires `new Res({ headers?: Record<string, string> })`; the
initial status is `200` and the constructor options type is not a named root
export.

## API

- `status(code): this`
- `setHeader(key, value): void`
- `json(data): Response`
- `send(data): Response`
- `html(data): Response`
- `markdown(markdown, options?): Response`
- `text(data): Response`
- `redirect(url): Response`
- `setCookie(name, value, options?): this` (defaults `path: '/'`,
  `httpOnly: true`, `sameSite: 'lax'`)
- `deleteCookie(name, { path?, domain? }?): this`
- `image(input, transform?, options?): Promise<Response>`

Cookie helpers write to the request's `CookieMap`; `RouteControllers` turns the
changes into `Set-Cookie` headers on the returned response, including
redirects. A `Res` created outside `RouteControllers` throws on these calls.

## Example

```ts
import { Controller } from 's42-core'

const create = new Controller('POST', '/items', async (_req, res) => {
	res.setHeader('X-Resource-Type', 'item')
	return res.status(201).json({ ok: true })
})
```

## Images

`image()` encodes an image with `Bun.Image` through
[`ImageProcessor`](./IMAGE.md) and returns it with the current status and
headers plus `Content-Type` and `Content-Length` for the produced format. It is
asynchronous, so `await` or return its promise.

```ts
const avatar = new Controller('GET', '/avatar', async (_req, res) => {
	return res.image(
		Bun.file('./storage/avatar.jpg'),
		{ width: 128, height: 128, format: 'webp' },
		{ cacheControl: 'public, max-age=3600' },
	)
})
```

The third argument accepts `cacheControl`, `maxPixels`, and `autoOrient`. Image
errors propagate; map them with `getImageErrorStatus()`.

## Content types

- `json()` sets `Content-Type: application/json`.
- `html()` sets `Content-Type: text/html`.
- `markdown()` renders with `markdownToHTML` (safe by default, see
  [MARKDOWN](MARKDOWN.md)) and sets `Content-Type: text/html; charset=utf-8`.
- `text()` sets `Content-Type: text/plain`.
- `send()` preserves existing headers and does not set a content type.
- `redirect()` sets `Location`, forces status `302`, and returns an empty body.

Headers supplied by `RouteControllers` are copied into the generated response.
`setHeader()` is not chainable.

Each terminal call snapshots the current header map into a new Web `Response`.
Later `setHeader()` or `status()` calls do not mutate a response that was
already created.

## Notes

- Return the generated `Response` from every handler or middleware that
  terminates the chain.
- `json()` accepts objects; serialize primitives explicitly when needed.
- Header values are stored as strings and later passed to the Web `Response`
  constructor.
