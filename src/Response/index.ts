import { markdownToHTML, type MarkdownHTMLOptions } from '../Markdown'
import {
	ImageProcessor,
	type ImageInput,
	type ImageLoadOptions,
	type ImageResponseOptions,
	type ImageTransformOptions,
} from '../Image'

type TypeResponseConstructor = {
	headers?: Record<string, string>
	cookies?: Bun.CookieMap
}

export class Res {
	private headers: Record<string, string> = {}
	private httpStatus: number = 200
	private readonly cookies: Bun.CookieMap | undefined

	constructor({ headers, cookies }: TypeResponseConstructor) {
		this.headers = headers ?? {}
		this.cookies = cookies
	}

	/**
	 * Sets a cookie sent back as `Set-Cookie`. Defaults: `path: '/'`,
	 * `httpOnly: true`, `sameSite: 'lax'`. Available inside RouteControllers.
	 */
	public setCookie(name: string, value: string, options: Bun.CookieInit = {}): this {
		this.requireCookies('setCookie').set({
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			...options,
			name,
			value,
		})
		return this
	}

	/** Expires a cookie in the client. */
	public deleteCookie(
		name: string,
		options: Pick<Bun.CookieInit, 'path' | 'domain'> = {},
	): this {
		this.requireCookies('deleteCookie').delete({ path: '/', ...options, name })
		return this
	}

	private requireCookies(operation: string): Bun.CookieMap {
		if (!this.cookies) {
			throw new Error(
				`Res.${operation}() requires a response created by RouteControllers.`,
			)
		}
		return this.cookies
	}

	public status(status: number): this {
		this.httpStatus = status
		return this
	}

	public setHeader(key: string, value: string): void {
		this.headers[key] = value
	}

	public json(data: object): Response {
		this.setHeader('Content-Type', 'application/json')
		return new Response(JSON.stringify(data), {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	public send(data: string): Response {
		return new Response(data, {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	public html(data: string): Response {
		this.setHeader('Content-Type', 'text/html')
		return new Response(data, {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	/**
	 * Renders Markdown with `markdownToHTML` (safe by default) and responds
	 * with `text/html; charset=utf-8`.
	 */
	public markdown(markdown: string, options?: MarkdownHTMLOptions): Response {
		this.setHeader('Content-Type', 'text/html; charset=utf-8')
		return new Response(markdownToHTML(markdown, options), {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	public text(data: string): Response {
		this.setHeader('Content-Type', 'text/plain')
		return new Response(data, {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	public redirect(url: string): Response {
		this.setHeader('Location', url)
		this.httpStatus = 302
		return new Response(null, {
			status: this.httpStatus,
			headers: { ...this.headers },
		})
	}

	/**
	 * Encode an image with `Bun.Image` and return it with the current status
	 * and headers plus `Content-Type`/`Content-Length` for the output format.
	 */
	public async image(
		input: ImageInput,
		options: ImageTransformOptions = {},
		responseOptions: Pick<ImageResponseOptions, 'cacheControl'> & ImageLoadOptions = {},
	): Promise<Response> {
		const { cacheControl, ...loadOptions } = responseOptions
		return ImageProcessor.toResponse(
			input,
			options,
			{ status: this.httpStatus, headers: { ...this.headers }, cacheControl },
			loadOptions,
		)
	}
}
