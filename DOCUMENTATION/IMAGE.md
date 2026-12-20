# IMAGE (`ImageProcessor`)

## Purpose

`ImageProcessor` is the framework layer over Bun's native image API,
[`Bun.Image`](https://bun.sh/docs/runtime/image) (Bun 1.5+). It decodes,
resizes, rotates, mirrors, adjusts and re-encodes images inside the Bun process,
with no native add-on such as Sharp.

On top of `Bun.Image` it adds:

- safe defaults for untrusted input (`maxPixels` 40 MP, EXIF auto-orient);
- one declarative transform object instead of chained calls;
- automatic fallback when the platform cannot encode the requested format
  (AVIF/HEIC on Linux fall back to WebP);
- `Accept` negotiation (`avif` → `webp` → `jpeg`);
- query-string parsing with size limits for public resize endpoints;
- `Response` helpers, including `res.image()` in controllers;
- HTTP status mapping for image errors.

## API

```ts
import { ImageProcessor, ImageError, isImageError, getImageErrorStatus } from 's42-core'
```

| Method                                                                  | Returns                     |
| ----------------------------------------------------------------------- | --------------------------- |
| `ImageProcessor.load(input, loadOptions?)`                              | lazy `Bun.Image`            |
| `ImageProcessor.metadata(input, loadOptions?)`                          | `{ width, height, format }` |
| `ImageProcessor.pipeline(input, transform?, loadOptions?)`              | lazy `Bun.Image`            |
| `ImageProcessor.transform(input, transform?, loadOptions?)`             | `ImageResult`               |
| `ImageProcessor.toBlob(input, transform?, loadOptions?)`                | `Blob` with MIME `type`     |
| `ImageProcessor.toResponse(input, transform?, response?, load?)`        | `Response`                  |
| `ImageProcessor.write(input, destination, transform?, load?)`           | bytes written               |
| `ImageProcessor.dataUrl(input, transform?, loadOptions?)`               | `data:` URL                 |
| `ImageProcessor.placeholder(input, loadOptions?)`                       | blurred LQIP `data:` URL    |
| `ImageProcessor.negotiateFormat(accept, options?)`                      | output format               |
| `ImageProcessor.parseQuery(query, limits?)`                             | `ImageTransformOptions`     |
| `ImageProcessor.parseFormat(value)`                                     | format or `null`            |
| `ImageProcessor.mimeType(format)`                                       | MIME type                   |
| `ImageProcessor.canEncode(format)`                                      | `boolean`                   |
| `ImageProcessor.isAvailable()`                                          | `boolean`                   |
| `ImageProcessor.configure(defaults)` / `ImageProcessor.defaults`        | framework-wide defaults     |
| `res.image(input, transform?, { cacheControl, maxPixels, autoOrient })` | `Promise<Response>`         |

### Input

`input` is anything `new Bun.Image()` accepts, or an existing `Bun.Image`:

- a file path string (read from disk; never pass untrusted strings);
- `ArrayBuffer`, `Buffer`, or any typed array;
- a `Blob`, including `Bun.file()`, `Bun.s3.file()`, and `File` from
  `formData()`.

The format is detected from the bytes, not from the extension or
`Content-Type`.

### Load options

| Option       | Default    | Meaning                                                  |
| ------------ | ---------- | -------------------------------------------------------- |
| `maxPixels`  | 40 000 000 | Reject when `width * height` is larger, before decoding. |
| `autoOrient` | `true`     | Apply JPEG EXIF orientation before any other operation.  |

Bun's own default is about 268 MP (Sharp-compatible), which can allocate more
than 1 GB for one decode. S42-Core lowers it for server use. Change it per call
or globally:

```ts
ImageProcessor.configure({ maxPixels: 25_000_000, maxDimension: 2048 })
```

`configure()` also accepts `autoOrient`, `maxDimension` (the default
`parseQuery` limit, 4096) and `fallbackFormat` (default `'webp'`, `false`
disables fallback).

### Transform options

| Option                        | Meaning                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `width`, `height`             | Target size. One side keeps the aspect ratio.                                                                            |
| `fit`                         | `'inside'` (default when both sides are given) or `'fill'`.                                                              |
| `withoutEnlargement`          | Never upscale.                                                                                                           |
| `filter`                      | `lanczos3` (Bun default), `lanczos2`, `mitchell`, `cubic`, `mks2013`, `mks2021`, `bilinear`, `linear`, `box`, `nearest`. |
| `rotate`                      | Clockwise degrees, multiples of 90 (negative values allowed).                                                            |
| `flip` / `flop`               | Mirror vertically / horizontally.                                                                                        |
| `brightness`                  | `1` unchanged.                                                                                                           |
| `saturation`                  | `0` greyscale, `1` unchanged, `>1` boost.                                                                                |
| `format`                      | `jpeg`, `png`, `webp`, `avif`, `heic`. Omitted: source format.                                                           |
| `quality`                     | 1–100 for lossy encoders.                                                                                                |
| `lossless`                    | Lossless WebP.                                                                                                           |
| `progressive`                 | Progressive JPEG.                                                                                                        |
| `maxBytes`                    | JPEG only: lower quality until the output fits.                                                                          |
| `compressionLevel`            | PNG zlib level 0–9.                                                                                                      |
| `palette`, `colors`, `dither` | Indexed PNG.                                                                                                             |
| `fallbackFormat`              | Format used when `format` cannot be encoded here. Default `webp`.                                                        |

Operations run in this order: EXIF orientation, `rotate`, `flip`, `flop`,
resize, `brightness`/`saturation`, encode. Nothing is decoded until a terminal
method runs.

`transform()` returns:

```ts
type ImageResult = {
	bytes: Uint8Array
	format: string // the format actually produced (after any fallback)
	mimeType: string
	width: number
	height: number
	size: number
}
```

## Examples

### Image endpoint with resizing and format negotiation

```ts
import { Controller, ImageProcessor, getImageErrorStatus } from 's42-core'

export default new Controller('GET', '/images/:name', async (req, res) => {
	const { params, query, headers } = req as {
		params: Record<string, string>
		query: Record<string, string>
		headers: Headers
	}

	// Never build file paths from unchecked input.
	if (!/^[a-z0-9-]+\.(jpe?g|png|webp)$/.test(params.name ?? '')) {
		return res.status(400).json({ error: 'invalid name' })
	}

	try {
		const options = ImageProcessor.parseQuery(query, { maxWidth: 2000, maxHeight: 2000 })
		options.format ??= ImageProcessor.negotiateFormat(headers)
		res.setHeader('Vary', 'Accept')
		return await res.image(Bun.file(`./storage/images/${params.name}`), options, {
			cacheControl: 'public, max-age=86400',
		})
	} catch (error) {
		return res
			.status(getImageErrorStatus(error))
			.json({ error: (error as Error).message })
	}
})
```

`GET /images/hero.jpg?w=800&q=75` returns an 800 px wide AVIF or WebP,
depending on the browser and the platform.

`parseQuery()` accepts `w`/`width`, `h`/`height`, `fit` (`inside`, `contain`,
`fill`), `q`/`quality`, `format`/`fm` (`jpg` is accepted), `rotate`, `flip`,
`flop`, `lossless`, and `progressive`. Widths and heights above the limit,
unknown formats, and malformed values throw `ImageError` with code
`ERR_IMAGE_INVALID_OPTIONS`. Unknown keys are ignored.

### Upload, validate, and store thumbnails

```ts
import { Controller, ImageProcessor, getImageErrorStatus } from 's42-core'

export default new Controller('POST', '/avatars', async (req, res) => {
	const form = (req as { formData: () => FormData }).formData()
	const file = form.get('avatar')
	if (!(file instanceof Blob)) return res.status(400).json({ error: 'avatar required' })

	try {
		const { width, height, format } = await ImageProcessor.metadata(file, {
			maxPixels: 4096 * 4096,
		})
		const id = Bun.randomUUIDv7()
		await ImageProcessor.write(file, `./storage/avatars/${id}.webp`, {
			width: 256,
			height: 256,
			format: 'webp',
			quality: 80,
		})
		const placeholder = await ImageProcessor.placeholder(file)
		return res.status(201).json({ id, source: { width, height, format }, placeholder })
	} catch (error) {
		return res
			.status(getImageErrorStatus(error))
			.json({ error: (error as Error).message })
	}
})
```

`write()` accepts every `Bun.write` destination: a path, `Bun.file()`,
`Bun.s3.file()`, or a file descriptor.

### Without a controller

```ts
const result = await ImageProcessor.transform('./photo.jpg', {
	width: 1200,
	format: 'jpeg',
	quality: 90,
	maxBytes: 300_000,
})
await Bun.write('./photo-1200.jpg', result.bytes)
```

Use `ImageProcessor.pipeline()` or `ImageProcessor.load()` to keep working with
the raw `Bun.Image` object (for example to call `metadata()` or a terminal
yourself).

## Errors

`Bun.Image` errors carry a `code`. `isImageError()` recognizes them and
`ImageError` (thrown for invalid options). `getImageErrorStatus()` maps them:

| Code                           | HTTP |
| ------------------------------ | ---- |
| `ERR_IMAGE_INVALID_OPTIONS`    | 400  |
| `ERR_IMAGE_FORMAT_UNSUPPORTED` | 406  |
| `ERR_IMAGE_TOO_MANY_PIXELS`    | 413  |
| `ERR_IMAGE_UNKNOWN_FORMAT`     | 415  |
| `ERR_IMAGE_DECODE_FAILED`      | 415  |
| anything else                  | 500  |

`ERR_IMAGE_FORMAT_UNSUPPORTED` reaches the caller only when `fallbackFormat` is
`false`; otherwise the output falls back to WebP.

## Platform support

| Capability        | Linux | macOS    | Windows                |
| ----------------- | ----- | -------- | ---------------------- |
| JPEG / PNG / WebP | yes   | yes      | yes                    |
| GIF / BMP decode  | yes   | yes      | yes                    |
| TIFF decode       | no    | yes      | yes                    |
| HEIC / AVIF       | no    | yes (OS) | yes (Store extensions) |

`ImageProcessor.canEncode()` reports AVIF/HEIC as unavailable on Linux, and
`negotiateFormat()` skips them there by default. On macOS, AVIF encoding also
needs an OS AV1 encoder (Apple Silicon M3+); the automatic WebP fallback covers
machines without one.

## Notes

- Requires Bun 1.5 or newer (`engines.bun` is `>=1.5.0`).
- Memory use is about 4 bytes per decoded pixel. Keep `maxPixels` low for
  untrusted uploads.
- Path strings are read from the filesystem. Validate names before building
  paths, as in the examples.
- `toResponse()` and `res.image()` encode before responding and set
  `Content-Type` and `Content-Length`. Add `Vary: Accept` when the format is
  negotiated.
- `Bun.Image.fromClipboard()` and `Bun.Image.backend` are not wrapped; use
  `Bun.Image` directly for those desktop-oriented features.
