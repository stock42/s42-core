import { type Controller } from '../Controller/index.js'
import { logger } from '../Logger'
import { getCoreStatsController, getCoreStatsPath } from '../CoreStats/index.js'
import { Res } from '../Response/index.js'
import type { TypeHook } from '../Server/types.js'
import {
	type TypeReturnCallback,
	type RouteCheckResult,
	type TypeRoutesMapCache,
	type TypeRequestInternalObject,
	type TypeRequestServer,
} from './types.d.js'

const BUN_ROUTE_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']

const derivedRouteHandlers = new WeakSet<object>()

/**
 * `true` for native handlers created from a wildcard path or a `*` method. Exact
 * static files replace them instead of raising a collision.
 */
export function isDerivedRouteHandler(handler: unknown): boolean {
	return typeof handler === 'function' && derivedRouteHandlers.has(handler)
}

export class RouteControllers {
	private readonly localControllers: Controller[]
	private headers: Record<string, string> = {}
	private routesMapCache: TypeRoutesMapCache = {}

	constructor(controllers: Controller[]) {
		this.localControllers = this.attachCoreStatsController(controllers)
		this.processAllControllers()
	}

	private attachCoreStatsController(controllers: Controller[]): Controller[] {
		const localControllers = [...controllers]
		const hasCoreStats = localControllers.some(controller => {
			return (
				controller.getPath() === getCoreStatsPath() &&
				controller.getMethods().includes('GET')
			)
		})

		if (hasCoreStats) {
			return localControllers
		}

		const coreStatsController = getCoreStatsController()
		if (!coreStatsController) {
			return localControllers
		}

		return [coreStatsController, ...localControllers]
	}

	private processAllControllers(): void {
		this.localControllers.forEach(controller => {
			controller.getMethods().forEach((method: string) => {
				const key = `${method}:${controller.getPath()}`
				this.routesMapCache[key] = controller.getCallback()
			})
		})
	}

	private checkRoute(route: string): RouteCheckResult {
		const result: RouteCheckResult = { exists: false, params: {}, key: '' }
		const [purePath] = route.split('?')
		const [method, ...routeParts] = purePath.split(':')
		const routePath = routeParts.join(':')

		for (const key in this.routesMapCache) {
			const [routeMethod, ...keyParts] = key.split(':')
			const keyPath = keyParts.join(':')

			if (routeMethod !== method && routeMethod !== '*') {
				continue
			}

			const keySegments = keyPath.split('/')
			const routeSegments = routePath.split('/')

			if (keySegments.length !== routeSegments.length && !keySegments.includes('*')) {
				continue
			}

			let isMatch = true
			const params: Record<string, string> = {}

			for (let i = 0; i < keySegments.length; i++) {
				const keySegment = keySegments[i]
				const routeSegment = routeSegments[i]

				if (keySegment === '*') {
					break
				}

				if (keySegment.startsWith(':')) {
					params[keySegment.substring(1)] = routeSegment
				} else if (keySegment !== routeSegment) {
					isMatch = false
					break
				}
			}

			if (isMatch) {
				result.exists = true
				result.params = params
				result.key = key
				break
			}
		}

		return result
	}

	private matchHooks(hooks: TypeHook[], method: string, path: string): TypeHook[] {
		const matchedHooks: TypeHook[] = []
		const routeKey = `${method}:${path}`

		for (const hook of hooks) {
			const hookKey = `${hook.method}:${hook.path}`

			// Check method match (exact or wildcard)
			if (hook.method !== method && hook.method !== '*') {
				continue
			}

			// Check path match
			const [, ...hookPathParts] = hookKey.split(':')
			const hookPath = hookPathParts.join(':')
			const [, ...reqPathParts] = routeKey.split(':')
			const reqPath = reqPathParts.join(':')

			const hookSegments = hookPath.split('/')
			const reqSegments = reqPath.split('/')

			if (hookSegments.length !== reqSegments.length && !hookSegments.includes('*')) {
				continue
			}

			let isMatch = true
			for (let i = 0; i < hookSegments.length; i++) {
				const hookSegment = hookSegments[i]
				const reqSegment = reqSegments[i]

				if (hookSegment === '*') {
					break
				}

				if (hookSegment.startsWith(':')) {
					continue // Parameters are allowed
				} else if (hookSegment !== reqSegment) {
					isMatch = false
					break
				}
			}

			if (isMatch) {
				matchedHooks.push(hook)
			}
		}

		return matchedHooks
	}

	private setHeaders(): void {
		this.headers = {
			'Surrogate-Control': 'no-store',
			'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
			Pragma: 'no-cache',
			Expires: '0',
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Credentials': 'true',
			'Access-Control-Allow-Methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
			'Access-Control-Expose-Headers': 'Content-Length',
			'Access-Control-Allow-Headers':
				'Accept, Authorization, Content-Type, X-Requested-With, Range, apikey, x-access-token',
			'Content-Security-Policy':
				"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self';",
		}
	}

	private async getJSONBody(req: Request): Promise<Record<string, any>> {
		try {
			const bodyText = await req.text()
			return JSON.parse(bodyText)
		} catch {
			return {}
		}
	}

	private getQueryParams(url: string): Record<string, string> {
		const queryParams: Record<string, string> = {}
		const [, query] = url.split('?')
		if (query) {
			query.split('&').forEach(param => {
				// Split on the FIRST '=' only, so values containing '=' (e.g. base64,
				// JWTs) are no longer truncated. Decoding semantics are kept identical
				// to the previous implementation to avoid any behavior change.
				const separatorIndex = param.indexOf('=')
				const key = separatorIndex === -1 ? param : param.slice(0, separatorIndex)
				const value = separatorIndex === -1 ? '' : param.slice(separatorIndex + 1)
				queryParams[key] = decodeURIComponent(value)
			})
		}
		return queryParams
	}

	private resolveRealIp(req: Request, socketIp: string | null): string {
		const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
		return forwarded || req.headers.get('cf-connecting-ip')?.trim() || socketIp || '::1'
	}

	private async getRequestObject(
		req: Request,
		server?: TypeRequestServer,
		cookies: Bun.CookieMap = new Bun.CookieMap(req.headers.get('cookie') ?? ''),
	): Promise<TypeRequestInternalObject> {
		const url = new URL(req.url)
		const contentType = req.headers.get('content-type')?.toLowerCase() ?? ''
		const isFormData =
			contentType.includes('multipart/form-data') ||
			contentType.includes('application/x-www-form-urlencoded')

		let parsedFormData: any = null
		if (isFormData) {
			try {
				parsedFormData = await req.formData()
			} catch {
				parsedFormData = new FormData()
			}
		}

		const body = req.method !== 'GET' && !isFormData ? await this.getJSONBody(req) : {}
		const ip = server?.requestIP(req)?.address ?? null

		return {
			headers: req.headers,
			realIp: this.resolveRealIp(req, ip),
			ip,
			cookies,
			signal: req.signal,
			setTimeout: (seconds: number) => {
				server?.timeout(req, seconds)
			},
			query: this.getQueryParams(url.search),
			body,
			url: url.pathname,
			method: req.method,
			params: this.getParamsFromRequest(req),
			formData: () => parsedFormData ?? new FormData(),
		}
	}

	private notFound(): Response {
		return new Response('Not Found', {
			status: 404,
			headers: { 'Content-Type': 'text/plain' },
		})
	}

	private serverError(message = 'Internal Server Error'): Response {
		return new Response(message, {
			status: 500,
			headers: { 'Content-Type': 'text/plain' },
		})
	}

	private hookError(err: unknown): Response {
		const message = err instanceof Error ? err.message : 'Hook execution failed'
		const explicitStatus =
			err && typeof err === 'object' && 'status' in err ? Number(err.status) : NaN
		const isAuthError = /(token|auth|unauthoriz|forbidden)/i.test(message)
		const status =
			Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus <= 599 ?
				explicitStatus
			: isAuthError ? 401
			: 500

		return new Response(
			JSON.stringify({
				ok: false,
				error: message,
			}),
			{
				status,
				headers: {
					...this.headers,
					'Content-Type': 'application/json',
				},
			},
		)
	}

	private async executeHooks(
		hooks: TypeHook[],
		req: Request,
		res: Res,
		index = 0,
	): Promise<void> {
		if (index >= hooks.length) {
			return
		}

		await new Promise<void>((resolve, reject) => {
			const hook = hooks[index]
			let nextCalled = false

			const runNext = (nextReq: Request, nextRes: Response): void => {
				if (nextCalled) {
					return
				}

				nextCalled = true
				this.executeHooks(hooks, nextReq, nextRes as unknown as Res, index + 1)
					.then(resolve)
					.catch(reject)
			}

			Promise.resolve()
				.then(() => hook.handle(req, res as unknown as Response, runNext))
				.then(() => {
					// Keep chain moving even if hook forgot to call next()
					if (!nextCalled) {
						runNext(req, res as unknown as Response)
					}
				})
				.catch(reject)
		})
	}

	private getParamsFromRequest(req: Request): Record<string, string> {
		const params = (req as Request & { params?: Record<string, unknown> }).params
		if (!params || typeof params !== 'object') {
			return {}
		}

		const output: Record<string, string> = {}
		for (const [key, value] of Object.entries(params)) {
			if (typeof value === 'string') {
				output[key] = value
			}
		}
		return output
	}

	/**
	 * Translates one S42 route into Bun router entries. Exact and `:param` paths
	 * map one to one. A single terminal wildcard (`/files/*`) maps to Bun's
	 * `/files/*` plus the exact `/files`, matching S42's prefix semantics. The
	 * `*` method expands to every standard method. Paths with a wildcard in the
	 * middle and the non-standard `UPDATE` method stay on the fallback matcher.
	 */
	private toBunRoutes(
		method: string,
		path: string,
	): { exact: boolean; entries: Array<{ method: string; path: string }> } | null {
		if (!BUN_ROUTE_METHODS.includes(method) && method !== '*') {
			return null
		}

		const wildcardCount = path.split('*').length - 1
		let paths: string[]
		if (wildcardCount === 0) {
			paths = [path]
		} else if (wildcardCount === 1 && path.endsWith('/*')) {
			const base = path.slice(0, -2) || '/'
			paths = base === '/' ? ['/*', '/'] : [path, base]
		} else {
			return null
		}

		const methods = method === '*' ? BUN_ROUTE_METHODS : [method]
		return {
			exact: wildcardCount === 0 && method !== '*',
			entries: paths.flatMap(routePath =>
				methods.map(routeMethod => ({ method: routeMethod, path: routePath })),
			),
		}
	}

	/** Appends `Set-Cookie` headers for cookies changed during the request. */
	private applyCookies(response: Response, cookies: Bun.CookieMap): Response {
		const setCookies = cookies.toSetCookieHeaders()
		if (!setCookies.length || !(response instanceof Response)) {
			return response
		}

		try {
			for (const value of setCookies) {
				response.headers.append('Set-Cookie', value)
			}
			return response
		} catch {
			// Immutable headers (e.g. Response.redirect()): copy into a new response.
			const headers = new Headers(response.headers)
			for (const value of setCookies) {
				headers.append('Set-Cookie', value)
			}
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			})
		}
	}

	private async dispatchRoute(
		req: Request,
		callback: (req: any, res: Res) => void | Promise<void> | Response | Promise<Response>,
		hooks: TypeHook[],
		params: Record<string, string> = {},
		server?: TypeRequestServer,
	): Promise<Response> {
		this.setHeaders()
		if (req.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: this.headers,
			})
		}

		const cookies = new Bun.CookieMap(req.headers.get('cookie') ?? '')
		const request = await this.getRequestObject(req, server, cookies)
		request.params = params
		const response = new Res({ headers: this.headers, cookies })

		const url = new URL(req.url)
		const matchedHooks = this.matchHooks(hooks, req.method, url.pathname)
		const beforeHooks = matchedHooks.filter(hook => hook.when === 'before')
		const afterHooks = matchedHooks.filter(hook => hook.when === 'after')

		let finalResponse: Response | null = null

		try {
			await this.executeHooks(beforeHooks, req, response)
		} catch (hookError) {
			logger.error('Error executing before hooks:', hookError)
			return this.hookError(hookError)
		}

		finalResponse = (await callback(request, response)) as unknown as Response

		try {
			await this.executeHooks(afterHooks, req, response)
		} catch (hookError) {
			// Keep response path healthy even if post-processing hook fails
			logger.error('Error executing after hooks:', hookError)
		}

		return this.applyCookies(finalResponse, cookies)
	}

	public getRoutes(
		hooks: TypeHook[],
	): Record<
		string,
		Record<string, (req: Request, server?: TypeRequestServer) => Promise<Response>>
	> {
		const routes: Record<
			string,
			Record<string, (req: Request, server?: TypeRequestServer) => Promise<Response>>
		> = {}

		const translated = Object.entries(this.routesMapCache).flatMap(
			([routeKey, callback]) => {
				const [method, ...pathParts] = routeKey.split(':')
				const bunRoutes = this.toBunRoutes(method, pathParts.join(':'))
				return bunRoutes ? [{ ...bunRoutes, callback }] : []
			},
		)

		// Explicit method + path routes first; wildcard paths and `*` methods only
		// fill the method/path slots that no explicit controller claimed.
		const ordered = [
			...translated.filter(route => route.exact),
			...translated.filter(route => !route.exact),
		]

		for (const { entries, callback, exact } of ordered) {
			for (const entry of entries) {
				routes[entry.path] ??= {}
				if (routes[entry.path][entry.method]) {
					continue
				}

				const handler = async (
					req: Request,
					server?: TypeRequestServer,
				): Promise<Response> => {
					const params = this.getParamsFromRequest(req)
					return this.dispatchRoute(req, callback, hooks, params, server)
				}
				if (!exact) {
					derivedRouteHandlers.add(handler)
				}
				routes[entry.path][entry.method] = handler
			}
		}

		return routes
	}

	public getCallback(hooks: TypeHook[]): TypeReturnCallback {
		return async (req: Request, server?: TypeRequestServer): Promise<Response> => {
			try {
				const url = new URL(req.url)
				const resultCheckPath = this.checkRoute(`${req.method}:${url.pathname}`)
				if (resultCheckPath.exists) {
					const callback = this.routesMapCache[resultCheckPath.key]
					return this.dispatchRoute(req, callback, hooks, resultCheckPath.params, server)
				}

				return this.notFound()
			} catch (err) {
				logger.error('Internal RouteControllers Error:', err)
				return this.serverError()
			}
		}
	}
}
