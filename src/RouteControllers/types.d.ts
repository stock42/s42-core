import { type Res } from '../Response'

export type TypeReturnCallback = (
	req: Request,
	server?: TypeRequestServer,
) => Promise<Response>

/** The subset of Bun's server that request helpers use. */
export type TypeRequestServer = Pick<Bun.Server<any>, 'requestIP' | 'timeout'>

export type RouteCheckResult = {
	exists: boolean
	params: { [key: string]: string }
	key: string
}

export type TypeRoutesMapCache = {
	[key: string]: (
		req: any,
		res: Res,
	) => void | Promise<void> | Response | Promise<Response>
}

export type TypeRequestInternalObject = {
	headers: Headers
	/**
	 * Client IP: first `x-forwarded-for` entry, then `cf-connecting-ip`, then the
	 * socket address, then `::1`. Proxy headers can be forged; use `ip` when the
	 * service is not behind a trusted proxy.
	 */
	realIp: string
	/** Socket peer address from `server.requestIP()`, or `null` when unknown. */
	ip: string | null
	/** Request cookies. Changes made here are sent back as `Set-Cookie`. */
	cookies: Bun.CookieMap
	/** Aborts when the client disconnects. */
	signal: AbortSignal
	/** Overrides the idle timeout (seconds) for this request; `0` disables it. */
	setTimeout: (seconds: number) => void
	url: string
	method: string
	query: Record<string, string>
	body: Record<string, any>
	formData: () => any
	params?: Record<string, string>
}

export type TypeResponseInternalObject = {
	end: (body: string) => void
	json: (body: object) => void
	_404: (body: string) => void
	_500: (body: string) => void
}
