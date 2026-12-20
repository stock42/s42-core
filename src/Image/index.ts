/**
 * Image processing on top of Bun's native `Bun.Image` API (Bun >= 1.5).
 *
 * `Bun.Image` decodes, transforms and encodes JPEG/PNG/WebP (plus GIF/BMP
 * decoding everywhere and HEIC/AVIF/TIFF on macOS/Windows) without native
 * add-ons. This module adds the framework layer around it: safe defaults for
 * untrusted uploads, a declarative transform description, HTTP format
 * negotiation, query-string parsing with limits, format fallback for platforms
 * without AVIF/HEIC encoders, and `Response` helpers.
 */

export type ImageOutputFormat = 'jpeg' | 'png' | 'webp' | 'avif' | 'heic'
export type ImageFormat = Bun.Image.Format
export type ImageFit = 'fill' | 'inside'
export type ImageFilter = Bun.Image.Filter
export type ImageMetadata = Bun.Image.Metadata
export type ImageErrorCode = Bun.Image.ErrorCode

/** Anything `new Bun.Image()` accepts, or an existing `Bun.Image` pipeline. */
export type ImageInput = string | ArrayBuffer | NodeJS.TypedArray | Blob | Bun.Image

export type ImageLoadOptions = {
	/**
	 * Reject inputs whose `width * height` exceeds this value. Checked after
	 * the header is read and before pixels are allocated. Defaults to
	 * `ImageProcessor.defaults.maxPixels`.
	 */
	maxPixels?: number
	/** Apply the JPEG EXIF orientation before any other operation. Default `true`. */
	autoOrient?: boolean
}

export type ImageTransformOptions = {
	/** Target width. With only `width`, the aspect ratio is kept. */
	width?: number
	/** Target height. With only `height`, the aspect ratio is kept. */
	height?: number
	/** `fill` stretches to the exact box, `inside` fits within it. Default `inside` when both sides are given. */
	fit?: ImageFit
	/** Never upscale. Default `false`. */
	withoutEnlargement?: boolean
	/** Resampling filter. Bun's default is `lanczos3`. */
	filter?: ImageFilter
	/** Clockwise rotation in degrees. Multiples of 90 only. */
	rotate?: number
	/** Mirror vertically (about the x-axis). */
	flip?: boolean
	/** Mirror horizontally (about the y-axis). */
	flop?: boolean
	/** `1` = unchanged. */
	brightness?: number
	/** `0` = greyscale, `1` = unchanged, `>1` = boost. */
	saturation?: number
	/** Output format. Without it, the source format is reused. */
	format?: ImageOutputFormat
	/** Lossy quality, 1–100 (jpeg, webp, avif, heic). */
	quality?: number
	/** Lossless WebP. */
	lossless?: boolean
	/** Progressive JPEG. */
	progressive?: boolean
	/** JPEG only: lower the quality until the output fits in this many bytes. */
	maxBytes?: number
	/** PNG zlib level 0–9. */
	compressionLevel?: number
	/** Indexed (palette) PNG. */
	palette?: boolean
	/** Palette size for indexed PNG. */
	colors?: number
	/** Dither indexed PNG. */
	dither?: boolean
	/**
	 * Format used when `format` cannot be encoded on this platform
	 * (`ERR_IMAGE_FORMAT_UNSUPPORTED`, e.g. AVIF/HEIC on Linux). Default
	 * `webp`. `false` rethrows the error.
	 */
	fallbackFormat?: ImageOutputFormat | false
}

export type ImageResult = {
	bytes: Uint8Array
	format: ImageOutputFormat | ImageFormat
	mimeType: string
	width: number
	height: number
	size: number
}

export type ImageResponseOptions = {
	status?: number
	headers?: Record<string, string>
	/** Sets `Cache-Control`. Example: `public, max-age=31536000, immutable`. */
	cacheControl?: string
}

export type ImageQueryLimits = {
	/** Largest accepted `w`/`width`. Default `ImageProcessor.defaults.maxDimension`. */
	maxWidth?: number
	/** Largest accepted `h`/`height`. Default `ImageProcessor.defaults.maxDimension`. */
	maxHeight?: number
	/** Output formats a client may ask for. Default `jpeg`, `png`, `webp`, `avif`. */
	allowedFormats?: ImageOutputFormat[]
	/** Quality used when the query has none. */
	defaultQuality?: number
}

export type ImageNegotiateOptions = {
	/** Candidates in order of preference. Default `avif`, `webp`, then `fallback`. */
	prefer?: ImageOutputFormat[]
	/** Returned when the client accepts none of `prefer`. Default `jpeg`. */
	fallback?: ImageOutputFormat
	/** Skip formats this platform cannot encode. Default `true`. */
	onlyEncodable?: boolean
}

export type ImageDefaults = {
	maxPixels: number
	autoOrient: boolean
	maxDimension: number
	fallbackFormat: ImageOutputFormat | false
}

const OUTPUT_FORMATS: readonly ImageOutputFormat[] = [
	'jpeg',
	'png',
	'webp',
	'avif',
	'heic',
]

const MIME_TYPES: Record<string, string> = {
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	avif: 'image/avif',
	heic: 'image/heic',
	gif: 'image/gif',
	bmp: 'image/bmp',
	tiff: 'image/tiff',
}

const FORMAT_ALIASES: Record<string, ImageOutputFormat> = {
	jpg: 'jpeg',
	jpeg: 'jpeg',
	png: 'png',
	webp: 'webp',
	avif: 'avif',
	heic: 'heic',
	heif: 'heic',
}

const IMAGE_ERROR_CODES = new Set<string>([
	'ERR_IMAGE_FORMAT_UNSUPPORTED',
	'ERR_IMAGE_TOO_MANY_PIXELS',
	'ERR_IMAGE_DECODE_FAILED',
	'ERR_IMAGE_ENCODE_FAILED',
	'ERR_IMAGE_UNKNOWN_FORMAT',
])

/** Width used to express "height only" resizes as an `inside` fit. */
const UNBOUNDED = 1_000_000_000

const defaults: ImageDefaults = {
	// ~40 MP: enough for any phone camera, far below Bun's Sharp-compatible
	// ~268 MP default, which can allocate >1 GB for a single decode.
	maxPixels: 40_000_000,
	autoOrient: true,
	maxDimension: 4096,
	fallbackFormat: 'webp',
}

/** Error raised by `ImageProcessor` for invalid transform descriptions. */
export class ImageError extends Error {
	public readonly code: ImageErrorCode | 'ERR_IMAGE_INVALID_OPTIONS'

	public constructor(code: ImageError['code'], message: string) {
		super(message)
		this.name = 'ImageError'
		this.code = code
	}
}

/** True for errors thrown by `Bun.Image` or by `ImageProcessor`. */
export function isImageError(error: unknown): error is Error & { code: string } {
	if (error instanceof ImageError) return true
	if (!(error instanceof Error)) return false
	const code = (error as Error & { code?: unknown }).code
	return typeof code === 'string' && IMAGE_ERROR_CODES.has(code)
}

/**
 * HTTP status that best describes an image error: `413` too many pixels,
 * `415` unknown/undecodable input, `400` invalid options, `406` an output
 * format this platform cannot encode, `500` otherwise.
 */
export function getImageErrorStatus(error: unknown): number {
	if (!isImageError(error)) return 500
	switch (error.code) {
		case 'ERR_IMAGE_TOO_MANY_PIXELS':
			return 413
		case 'ERR_IMAGE_UNKNOWN_FORMAT':
		case 'ERR_IMAGE_DECODE_FAILED':
			return 415
		case 'ERR_IMAGE_INVALID_OPTIONS':
			return 400
		case 'ERR_IMAGE_FORMAT_UNSUPPORTED':
			return 406
		default:
			return 500
	}
}

function invalid(message: string): never {
	throw new ImageError('ERR_IMAGE_INVALID_OPTIONS', message)
}

function assertPositiveInt(name: string, value: number | undefined): void {
	if (value === undefined) return
	if (!Number.isInteger(value) || value <= 0) {
		invalid(`${name} must be a positive integer`)
	}
}

function assertRange(
	name: string,
	value: number | undefined,
	min: number,
	max: number,
): void {
	if (value === undefined) return
	if (!Number.isFinite(value) || value < min || value > max) {
		invalid(`${name} must be between ${min} and ${max}`)
	}
}

function validateTransform(options: ImageTransformOptions): void {
	assertPositiveInt('width', options.width)
	assertPositiveInt('height', options.height)
	assertRange('quality', options.quality, 1, 100)
	assertRange('compressionLevel', options.compressionLevel, 0, 9)
	assertRange('colors', options.colors, 2, 256)
	assertPositiveInt('maxBytes', options.maxBytes)
	if (
		options.brightness !== undefined &&
		(!Number.isFinite(options.brightness) || options.brightness < 0)
	) {
		invalid('brightness must be a number >= 0')
	}
	if (
		options.saturation !== undefined &&
		(!Number.isFinite(options.saturation) || options.saturation < 0)
	) {
		invalid('saturation must be a number >= 0')
	}
	if (
		options.rotate !== undefined &&
		(!Number.isInteger(options.rotate) || options.rotate % 90 !== 0)
	) {
		invalid('rotate must be a multiple of 90')
	}
	if (options.format !== undefined && !OUTPUT_FORMATS.includes(options.format)) {
		invalid(`format must be one of ${OUTPUT_FORMATS.join(', ')}`)
	}
	if (
		options.fallbackFormat !== undefined &&
		options.fallbackFormat !== false &&
		!OUTPUT_FORMATS.includes(options.fallbackFormat)
	) {
		invalid(`fallbackFormat must be one of ${OUTPUT_FORMATS.join(', ')} or false`)
	}
}

function applyFormat(
	image: Bun.Image,
	format: ImageOutputFormat,
	options: ImageTransformOptions,
): Bun.Image {
	switch (format) {
		case 'jpeg':
			return image.jpeg({
				quality: options.quality,
				progressive: options.progressive,
				maxBytes: options.maxBytes,
			})
		case 'png':
			return image.png({
				compressionLevel: options.compressionLevel,
				palette: options.palette,
				colors: options.colors,
				dither: options.dither,
			})
		case 'webp':
			return image.webp({ quality: options.quality, lossless: options.lossless })
		case 'avif':
			return image.avif({ quality: options.quality })
		case 'heic':
			return image.heic({ quality: options.quality })
	}
}

function stripUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

function parseNumber(value: string | null | undefined): number | undefined {
	if (value === null || value === undefined || value.trim() === '') return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : Number.NaN
}

function parseBoolean(value: string | null | undefined): boolean | undefined {
	if (value === null || value === undefined) return undefined
	if (value === '' || value === '1' || value === 'true') return true
	if (value === '0' || value === 'false') return false
	return invalid(`invalid boolean value "${value}"`)
}

function readQuery(
	query: URLSearchParams | Record<string, string>,
	...keys: string[]
): string | undefined {
	for (const key of keys) {
		const value = query instanceof URLSearchParams ? query.get(key) : query[key]
		if (value !== null && value !== undefined) return value
	}
	return undefined
}

function parseAccept(accept: string): Map<string, number> {
	const types = new Map<string, number>()
	for (const part of accept.split(',')) {
		const [rawType, ...params] = part.trim().split(';')
		const type = rawType?.trim().toLowerCase()
		if (!type) continue
		let q = 1
		for (const param of params) {
			const [key, value] = param.trim().split('=')
			if (key?.trim() === 'q') {
				const parsed = Number(value)
				q = Number.isFinite(parsed) ? parsed : 0
			}
		}
		types.set(type, Math.max(types.get(type) ?? 0, q))
	}
	return types
}

export class ImageProcessor {
	/** Framework-wide defaults. Change them with `ImageProcessor.configure()`. */
	public static get defaults(): Readonly<ImageDefaults> {
		return { ...defaults }
	}

	/** Override framework-wide defaults (for example `maxPixels` for uploads). */
	public static configure(options: Partial<ImageDefaults>): void {
		if (options.maxPixels !== undefined) {
			assertPositiveInt('maxPixels', options.maxPixels)
			defaults.maxPixels = options.maxPixels
		}
		if (options.maxDimension !== undefined) {
			assertPositiveInt('maxDimension', options.maxDimension)
			defaults.maxDimension = options.maxDimension
		}
		if (options.autoOrient !== undefined) defaults.autoOrient = options.autoOrient
		if (options.fallbackFormat !== undefined) {
			if (
				options.fallbackFormat !== false &&
				!OUTPUT_FORMATS.includes(options.fallbackFormat)
			) {
				invalid(`fallbackFormat must be one of ${OUTPUT_FORMATS.join(', ')} or false`)
			}
			defaults.fallbackFormat = options.fallbackFormat
		}
	}

	/** True when the native `Bun.Image` API is available in this runtime. */
	public static isAvailable(): boolean {
		return (
			typeof Bun !== 'undefined' &&
			typeof (Bun as { Image?: unknown }).Image === 'function'
		)
	}

	/**
	 * Whether this platform can encode `format`. JPEG/PNG/WebP always can;
	 * AVIF/HEIC need the OS codecs on macOS or Windows and are never
	 * available on Linux.
	 */
	public static canEncode(format: ImageOutputFormat): boolean {
		if (format === 'jpeg' || format === 'png' || format === 'webp') return true
		if (format === 'avif' || format === 'heic') return process.platform !== 'linux'
		return false
	}

	/** MIME type for a format name (`jpeg` → `image/jpeg`). */
	public static mimeType(format: string): string {
		return MIME_TYPES[format] ?? 'application/octet-stream'
	}

	/**
	 * Normalize a user-supplied format name (`jpg`, `JPEG`, `heif`, …) to an
	 * output format, or `null` when it is not one.
	 */
	public static parseFormat(value: string | null | undefined): ImageOutputFormat | null {
		if (!value) return null
		return FORMAT_ALIASES[value.trim().toLowerCase()] ?? null
	}

	/**
	 * Create a lazy `Bun.Image` with the framework defaults applied. Nothing is
	 * decoded until a terminal (`bytes()`, `blob()`, `write()`, …) runs.
	 *
	 * Path strings are read from the filesystem: never pass untrusted strings.
	 */
	public static load(input: ImageInput, options: ImageLoadOptions = {}): Bun.Image {
		if (input instanceof Bun.Image) return input
		assertPositiveInt('maxPixels', options.maxPixels)
		if (input instanceof SharedArrayBuffer) {
			invalid('SharedArrayBuffer is not accepted; copy it with slice() first')
		}
		return new Bun.Image(input, {
			maxPixels: options.maxPixels ?? defaults.maxPixels,
			autoOrient: options.autoOrient ?? defaults.autoOrient,
		})
	}

	/** Width, height and detected format. Reads only the header. */
	public static metadata(
		input: ImageInput,
		options: ImageLoadOptions = {},
	): Promise<ImageMetadata> {
		return ImageProcessor.load(input, options).metadata()
	}

	/**
	 * Apply a transform description to an image and return the lazy pipeline
	 * (no fallback handling: use `transform()` or `toResponse()` for that).
	 */
	public static pipeline(
		input: ImageInput,
		options: ImageTransformOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Bun.Image {
		validateTransform(options)
		return ImageProcessor.applyOperations(
			ImageProcessor.load(input, loadOptions),
			options,
			options.format,
		)
	}

	/** Run a transform and return the encoded bytes and output details. */
	public static async transform(
		input: ImageInput,
		options: ImageTransformOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Promise<ImageResult> {
		validateTransform(options)
		const { image, format } = await ImageProcessor.encode(
			input,
			options,
			loadOptions,
			async img => img.blob(),
		)
		const blob = image.result
		const bytes = await blob.bytes()
		const mimeType = blob.type || 'application/octet-stream'
		const resolved =
			format ??
			(Object.keys(MIME_TYPES).find(key => MIME_TYPES[key] === mimeType) as
				ImageFormat | undefined) ??
			'jpeg'
		return {
			bytes,
			format: resolved,
			mimeType,
			width: image.pipeline.width,
			height: image.pipeline.height,
			size: bytes.byteLength,
		}
	}

	/** Run a transform and return a `Blob` whose `type` is the output MIME type. */
	public static async toBlob(
		input: ImageInput,
		options: ImageTransformOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Promise<Blob> {
		validateTransform(options)
		const { image } = await ImageProcessor.encode(
			input,
			options,
			loadOptions,
			async img => img.blob(),
		)
		return image.result
	}

	/** Run a transform and write the result (path, `Bun.file()`, `Bun.s3.file()` or fd). */
	public static async write(
		input: ImageInput,
		destination: Parameters<Bun.Image['write']>[0],
		options: ImageTransformOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Promise<number> {
		validateTransform(options)
		const { image } = await ImageProcessor.encode(
			input,
			options,
			loadOptions,
			async img => img.write(destination),
		)
		return image.result
	}

	/**
	 * Run a transform and build a `Response` with `Content-Type`,
	 * `Content-Length` and, when the output format was negotiated, `Vary: Accept`.
	 */
	public static async toResponse(
		input: ImageInput,
		options: ImageTransformOptions = {},
		responseOptions: ImageResponseOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Promise<Response> {
		const blob = await ImageProcessor.toBlob(input, options, loadOptions)
		const headers = new Headers(responseOptions.headers)
		headers.set('Content-Type', blob.type || 'application/octet-stream')
		headers.set('Content-Length', String(blob.size))
		if (responseOptions.cacheControl)
			headers.set('Cache-Control', responseOptions.cacheControl)
		return new Response(blob, { status: responseOptions.status ?? 200, headers })
	}

	/** Tiny blurred data URL (LQIP) to show while the real image loads. */
	public static placeholder(
		input: ImageInput,
		options: ImageLoadOptions = {},
	): Promise<string> {
		return ImageProcessor.load(input, options).placeholder()
	}

	/** Encode as a `data:` URL. */
	public static async dataUrl(
		input: ImageInput,
		options: ImageTransformOptions = {},
		loadOptions: ImageLoadOptions = {},
	): Promise<string> {
		validateTransform(options)
		const { image } = await ImageProcessor.encode(
			input,
			options,
			loadOptions,
			async img => img.dataurl(),
		)
		return image.result
	}

	/**
	 * Pick the best output format from an `Accept` header (or request
	 * headers). Formats the platform cannot encode are skipped by default.
	 */
	public static negotiateFormat(
		accept: string | Headers | null | undefined,
		options: ImageNegotiateOptions = {},
	): ImageOutputFormat {
		const fallback = options.fallback ?? 'jpeg'
		const prefer = options.prefer ?? ['avif', 'webp']
		const onlyEncodable = options.onlyEncodable ?? true
		const header = accept instanceof Headers ? accept.get('accept') : accept
		if (!header) return fallback
		const types = parseAccept(header)
		for (const format of prefer) {
			if (onlyEncodable && !ImageProcessor.canEncode(format)) continue
			const q = types.get(MIME_TYPES[format] ?? '')
			// Only pick modern formats when the client names them explicitly;
			// browsers send image/* even when they cannot decode AVIF.
			if (q !== undefined && q > 0) return format
		}
		return fallback
	}

	/**
	 * Turn query parameters into transform options with limits suitable for a
	 * public endpoint. Accepted keys: `w`/`width`, `h`/`height`, `fit`,
	 * `q`/`quality`, `format`/`fm`, `rotate`, `flip`, `flop`, `lossless`,
	 * `progressive`. Invalid values throw `ImageError` (HTTP 400 through
	 * `getImageErrorStatus`). Unknown keys are ignored.
	 */
	public static parseQuery(
		query: URLSearchParams | Record<string, string> | string,
		limits: ImageQueryLimits = {},
	): ImageTransformOptions {
		const params = typeof query === 'string' ? new URLSearchParams(query) : query
		const maxWidth = limits.maxWidth ?? defaults.maxDimension
		const maxHeight = limits.maxHeight ?? defaults.maxDimension
		const allowedFormats = limits.allowedFormats ?? ['jpeg', 'png', 'webp', 'avif']

		const width = parseNumber(readQuery(params, 'w', 'width'))
		const height = parseNumber(readQuery(params, 'h', 'height'))
		const quality =
			parseNumber(readQuery(params, 'q', 'quality')) ?? limits.defaultQuality
		const rotate = parseNumber(readQuery(params, 'rotate'))
		const fitValue = readQuery(params, 'fit')
		const formatValue = readQuery(params, 'format', 'fm')

		if (width !== undefined) {
			assertPositiveInt('width', width)
			if (width > maxWidth) invalid(`width must be <= ${maxWidth}`)
		}
		if (height !== undefined) {
			assertPositiveInt('height', height)
			if (height > maxHeight) invalid(`height must be <= ${maxHeight}`)
		}

		let fit: ImageFit | undefined
		if (fitValue !== undefined) {
			if (fitValue === 'inside' || fitValue === 'contain') fit = 'inside'
			else if (fitValue === 'fill') fit = 'fill'
			else invalid('fit must be "inside" or "fill"')
		}

		let format: ImageOutputFormat | undefined
		if (formatValue !== undefined) {
			const parsed = ImageProcessor.parseFormat(formatValue)
			if (!parsed || !allowedFormats.includes(parsed)) {
				invalid(`format must be one of ${allowedFormats.join(', ')}`)
			}
			format = parsed
		}

		const options = stripUndefined<ImageTransformOptions>({
			width,
			height,
			fit,
			quality,
			format,
			rotate,
			flip: parseBoolean(readQuery(params, 'flip')),
			flop: parseBoolean(readQuery(params, 'flop')),
			lossless: parseBoolean(readQuery(params, 'lossless')),
			progressive: parseBoolean(readQuery(params, 'progressive')),
		})
		validateTransform(options)
		return options
	}

	private static applyOperations(
		image: Bun.Image,
		options: ImageTransformOptions,
		format: ImageOutputFormat | undefined,
	): Bun.Image {
		const rotate = options.rotate ? ((options.rotate % 360) + 360) % 360 : 0
		if (rotate) image.rotate(rotate)
		if (options.flip) image.flip()
		if (options.flop) image.flop()

		const { width, height } = options
		if (width !== undefined || height !== undefined) {
			const resizeOptions = stripUndefined<Bun.Image.ResizeOptions>({
				filter: options.filter,
				withoutEnlargement: options.withoutEnlargement,
				fit: options.fit,
			})
			if (width !== undefined && height !== undefined) {
				image.resize(width, height, { fit: 'inside', ...resizeOptions })
			} else if (width !== undefined) {
				image.resize(width, undefined, resizeOptions)
			} else {
				image.resize(UNBOUNDED, height, { ...resizeOptions, fit: 'inside' })
			}
		}

		if (options.brightness !== undefined || options.saturation !== undefined) {
			image.modulate(
				stripUndefined<Bun.Image.ModulateOptions>({
					brightness: options.brightness,
					saturation: options.saturation,
				}),
			)
		}

		if (format) applyFormat(image, format, options)
		return image
	}

	private static async encode<T>(
		input: ImageInput,
		options: ImageTransformOptions,
		loadOptions: ImageLoadOptions,
		terminal: (image: Bun.Image) => Promise<T>,
	): Promise<{
		image: { pipeline: Bun.Image; result: T }
		format: ImageOutputFormat | undefined
	}> {
		const pipeline = ImageProcessor.applyOperations(
			ImageProcessor.load(input, loadOptions),
			options,
			options.format,
		)
		try {
			return {
				image: { pipeline, result: await terminal(pipeline) },
				format: options.format,
			}
		} catch (error) {
			const fallback = options.fallbackFormat ?? defaults.fallbackFormat
			const code = (error as { code?: unknown } | null)?.code
			if (
				code !== 'ERR_IMAGE_FORMAT_UNSUPPORTED' ||
				!fallback ||
				!options.format ||
				fallback === options.format
			) {
				throw error
			}
			// Operations are already queued on the pipeline: only swap the encoder.
			const retry = applyFormat(pipeline, fallback, options)
			return {
				image: { pipeline: retry, result: await terminal(retry) },
				format: fallback,
			}
		}
	}
}
