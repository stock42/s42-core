import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Controller } from '../Controller'
import { Res } from '../Response'
import { RouteControllers } from '../RouteControllers'
import { Server } from '../Server'
import { ImageError, ImageProcessor, getImageErrorStatus, isImageError } from './index'

// 64x32 PNG: left half blue, right half red.
const PNG_64x32 = Uint8Array.fromBase64(
	'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAQElEQVR42u3PAQkAIBAEwdMgH8uQJjGWKV4QZgMszKg66Wxntf5nPg8AAAAAAAAAAAAAAAAAAAAAAAAAAADgfRdbPwJEn/g5kQAAAABJRU5ErkJggg==',
)

const initialDefaults = ImageProcessor.defaults

describe('ImageProcessor', () => {
	beforeAll(() => {
		expect(ImageProcessor.isAvailable()).toBe(true)
	})

	afterEach(() => {
		ImageProcessor.configure(initialDefaults)
	})

	test('reads metadata from bytes and blobs', async () => {
		expect(await ImageProcessor.metadata(PNG_64x32)).toEqual({
			width: 64,
			height: 32,
			format: 'png',
		})
		expect(await ImageProcessor.metadata(new Blob([PNG_64x32]))).toEqual({
			width: 64,
			height: 32,
			format: 'png',
		})
	})

	test('resizes by width keeping the aspect ratio and converts format', async () => {
		const result = await ImageProcessor.transform(PNG_64x32, {
			width: 16,
			format: 'webp',
		})
		expect(result.format).toBe('webp')
		expect(result.mimeType).toBe('image/webp')
		expect(result.width).toBe(16)
		expect(result.height).toBe(8)
		expect(result.size).toBe(result.bytes.byteLength)
		expect(await ImageProcessor.metadata(result.bytes)).toEqual({
			width: 16,
			height: 8,
			format: 'webp',
		})
	})

	test('resizes by height only', async () => {
		const result = await ImageProcessor.transform(PNG_64x32, { height: 8 })
		expect([result.width, result.height]).toEqual([16, 8])
		expect(result.format).toBe('png')
	})

	test('fits inside a box by default and can stretch with fill', async () => {
		const inside = await ImageProcessor.transform(PNG_64x32, { width: 20, height: 20 })
		expect([inside.width, inside.height]).toEqual([20, 10])
		const fill = await ImageProcessor.transform(PNG_64x32, {
			width: 20,
			height: 20,
			fit: 'fill',
		})
		expect([fill.width, fill.height]).toEqual([20, 20])
	})

	test('does not enlarge when withoutEnlargement is set', async () => {
		const result = await ImageProcessor.transform(PNG_64x32, {
			width: 640,
			height: 640,
			withoutEnlargement: true,
		})
		expect([result.width, result.height]).toEqual([64, 32])
	})

	test('rotates before resizing', async () => {
		const result = await ImageProcessor.transform(PNG_64x32, { rotate: 90, width: 16 })
		expect([result.width, result.height]).toEqual([16, 32])
		const negative = await ImageProcessor.transform(PNG_64x32, { rotate: -90 })
		expect([negative.width, negative.height]).toEqual([32, 64])
	})

	test('falls back to webp when the platform cannot encode the format', async () => {
		const result = await ImageProcessor.transform(PNG_64x32, {
			format: 'avif',
			quality: 50,
		})
		if (ImageProcessor.canEncode('avif')) {
			expect(result.format).toBe('avif')
		} else {
			expect(result.format).toBe('webp')
			expect(result.mimeType).toBe('image/webp')
		}
	})

	test('rethrows unsupported formats when fallback is disabled', async () => {
		if (ImageProcessor.canEncode('heic')) return
		const error = await ImageProcessor.transform(PNG_64x32, {
			format: 'heic',
			fallbackFormat: false,
		}).catch((e: unknown) => e)
		expect(isImageError(error)).toBe(true)
		expect(getImageErrorStatus(error)).toBe(406)
	})

	test('rejects invalid transform options', () => {
		expect(() => ImageProcessor.pipeline(PNG_64x32, { width: 0 })).toThrow(ImageError)
		expect(() => ImageProcessor.pipeline(PNG_64x32, { rotate: 45 })).toThrow(
			'multiple of 90',
		)
		expect(() => ImageProcessor.pipeline(PNG_64x32, { quality: 101 })).toThrow('quality')
		expect(() => ImageProcessor.pipeline(PNG_64x32, { format: 'gif' as never })).toThrow(
			'format',
		)
	})

	test('enforces maxPixels on load and through configure()', async () => {
		const perCall = await ImageProcessor.metadata(PNG_64x32, { maxPixels: 100 }).catch(
			(e: unknown) => e,
		)
		expect(getImageErrorStatus(perCall)).toBe(413)

		ImageProcessor.configure({ maxPixels: 100 })
		const global = await ImageProcessor.transform(PNG_64x32).catch((e: unknown) => e)
		expect((global as { code: string }).code).toBe('ERR_IMAGE_TOO_MANY_PIXELS')
	})

	test('maps undecodable input to 415', async () => {
		const error = await ImageProcessor.metadata(new Uint8Array([1, 2, 3, 4])).catch(
			(e: unknown) => e,
		)
		expect(isImageError(error)).toBe(true)
		expect(getImageErrorStatus(error)).toBe(415)
		expect(getImageErrorStatus(new Error('boom'))).toBe(500)
	})

	test('builds a Response with content headers', async () => {
		const response = await ImageProcessor.toResponse(
			PNG_64x32,
			{ width: 32, format: 'jpeg', quality: 70 },
			{ cacheControl: 'public, max-age=60', headers: { 'X-Test': '1' }, status: 201 },
		)
		expect(response.status).toBe(201)
		expect(response.headers.get('content-type')).toBe('image/jpeg')
		expect(response.headers.get('cache-control')).toBe('public, max-age=60')
		expect(response.headers.get('x-test')).toBe('1')
		const body = new Uint8Array(await response.arrayBuffer())
		expect(response.headers.get('content-length')).toBe(String(body.byteLength))
		expect(await ImageProcessor.metadata(body)).toEqual({
			width: 32,
			height: 16,
			format: 'jpeg',
		})
	})

	test('writes to a path and produces placeholders and data URLs', async () => {
		const dir = await mkdtemp(join(tmpdir(), 's42-core-image-'))
		try {
			const target = join(dir, 'out.webp')
			const written = await ImageProcessor.write(PNG_64x32, target, {
				width: 8,
				format: 'webp',
			})
			expect(written).toBeGreaterThan(0)
			expect(await ImageProcessor.metadata(target)).toEqual({
				width: 8,
				height: 4,
				format: 'webp',
			})
			expect(await ImageProcessor.metadata(Bun.file(target))).toEqual({
				width: 8,
				height: 4,
				format: 'webp',
			})
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
		expect(await ImageProcessor.placeholder(PNG_64x32)).toStartWith('data:image/')
		expect(await ImageProcessor.dataUrl(PNG_64x32, { format: 'png' })).toStartWith(
			'data:image/png;base64,',
		)
	})

	test('negotiates output formats from Accept', () => {
		const chrome = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
		const expected = ImageProcessor.canEncode('avif') ? 'avif' : 'webp'
		expect(ImageProcessor.negotiateFormat(chrome)).toBe(expected)
		expect(ImageProcessor.negotiateFormat(new Headers({ accept: chrome }))).toBe(expected)
		expect(ImageProcessor.negotiateFormat('image/webp;q=0, image/*')).toBe('jpeg')
		expect(ImageProcessor.negotiateFormat('*/*')).toBe('jpeg')
		expect(ImageProcessor.negotiateFormat(null, { fallback: 'png' })).toBe('png')
		expect(
			ImageProcessor.negotiateFormat(chrome, { prefer: ['avif'], onlyEncodable: false }),
		).toBe('avif')
	})

	test('parses query parameters with limits', () => {
		expect(ImageProcessor.parseQuery('w=200&h=100&fit=fill&q=70&fm=jpg&flip')).toEqual({
			width: 200,
			height: 100,
			fit: 'fill',
			quality: 70,
			format: 'jpeg',
			flip: true,
		})
		expect(
			ImageProcessor.parseQuery({ width: '50', format: 'webp' }, { defaultQuality: 80 }),
		).toEqual({
			width: 50,
			format: 'webp',
			quality: 80,
		})
		expect(
			ImageProcessor.parseQuery(new URLSearchParams('rotate=180&fit=contain')),
		).toEqual({
			rotate: 180,
			fit: 'inside',
		})
		expect(() => ImageProcessor.parseQuery('w=5000')).toThrow('width must be <= 4096')
		expect(() => ImageProcessor.parseQuery('w=10', { maxWidth: 5 })).toThrow('width')
		expect(() => ImageProcessor.parseQuery('w=abc')).toThrow(ImageError)
		expect(() => ImageProcessor.parseQuery('fm=heic')).toThrow('format')
		expect(() => ImageProcessor.parseQuery('fit=cover')).toThrow('fit')
		const error = (() => {
			try {
				ImageProcessor.parseQuery('q=0')
			} catch (e) {
				return e
			}
		})()
		expect(getImageErrorStatus(error)).toBe(400)
	})

	test('normalizes format names and MIME types', () => {
		expect(ImageProcessor.parseFormat('JPG')).toBe('jpeg')
		expect(ImageProcessor.parseFormat('heif')).toBe('heic')
		expect(ImageProcessor.parseFormat('svg')).toBeNull()
		expect(ImageProcessor.mimeType('webp')).toBe('image/webp')
		expect(ImageProcessor.mimeType('nope')).toBe('application/octet-stream')
		expect(ImageProcessor.canEncode('jpeg')).toBe(true)
	})
})

describe('Res.image', () => {
	test('keeps status and headers from Res', async () => {
		const res = new Res({ headers: { 'X-Powered-By': 's42' } })
		const response = await res.status(202).image(
			PNG_64x32,
			{ width: 10, format: 'png' },
			{
				cacheControl: 'no-store',
			},
		)
		expect(response.status).toBe(202)
		expect(response.headers.get('x-powered-by')).toBe('s42')
		expect(response.headers.get('content-type')).toBe('image/png')
		expect(response.headers.get('cache-control')).toBe('no-store')
	})
})

describe('image endpoint through Server', () => {
	test('serves resized, negotiated images and maps errors to HTTP statuses', async () => {
		const server = new Server()
		await server.start({
			port: 0,
			idleTimeout: 30,
			RouteControllers: new RouteControllers([
				new Controller('GET', '/images/:name', async (req, res) => {
					const { query, headers } = req as {
						query: Record<string, string>
						headers: Headers
					}
					try {
						const options = ImageProcessor.parseQuery(query, { maxWidth: 100 })
						options.format ??= ImageProcessor.negotiateFormat(headers)
						res.setHeader('Vary', 'Accept')
						return await res.image(PNG_64x32, options)
					} catch (error) {
						return res
							.status(getImageErrorStatus(error))
							.json({ error: (error as Error).message })
					}
				}),
			]),
		})
		const base = `http://localhost:${server.getPort()}`
		try {
			const ok = await fetch(`${base}/images/a.png?w=32`, {
				headers: { accept: 'image/webp,image/*' },
			})
			expect(ok.status).toBe(200)
			expect(ok.headers.get('content-type')).toBe('image/webp')
			expect(ok.headers.get('vary')).toBe('Accept')
			const body = new Uint8Array(await ok.arrayBuffer())
			expect(await ImageProcessor.metadata(body)).toEqual({
				width: 32,
				height: 16,
				format: 'webp',
			})

			const tooWide = await fetch(`${base}/images/a.png?w=500`)
			expect(tooWide.status).toBe(400)
			expect(((await tooWide.json()) as { error: string }).error).toContain('width')
		} finally {
			await server.stop(true)
		}
	})
})
