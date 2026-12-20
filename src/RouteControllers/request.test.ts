import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Controller } from '../Controller'
import { Server } from '../Server'
import { createCsrfHook, generateCsrfToken } from '../Security/csrf'
import { RouteControllers } from './index'
import type { TypeRequestInternalObject } from './types.d'

type Req = TypeRequestInternalObject

const secret = 'test-secret'
const server = new Server()
let baseURL = ''
let timeoutCalls = 0

beforeAll(async () => {
	const whoami = new Controller('GET', '/whoami', (rawReq, res) => {
		const req = rawReq as unknown as Req
		req.setTimeout(0)
		timeoutCalls++
		return res.json({
			ip: req.ip,
			realIp: req.realIp,
			session: req.cookies.get('session'),
			aborted: req.signal.aborted,
		})
	})
	const login = new Controller('POST', '/login', (rawReq, res) => {
		const req = rawReq as unknown as Req
		req.cookies.set('seen', '1')
		res.setCookie('session', 'abc', { maxAge: 60 })
		return res.json({ ok: true })
	})
	const logout = new Controller('POST', '/logout', (_req, res) => {
		res.deleteCookie('session')
		return res.redirect('/bye')
	})
	const wildcard = new Controller('GET', '/files/*', (req, res) =>
		res.json({ session: (req as unknown as Req).cookies.get('session') ?? null }),
	)

	await server.start({
		port: 0,
		RouteControllers: new RouteControllers([whoami, login, logout, wildcard]),
		hooks: [createCsrfHook({ secret, path: '/logout' })],
	})
	baseURL = server.getURL()!.replace(/\/$/, '')
})

afterAll(async () => {
	await server.stop(true)
})

describe('normalized request helpers', () => {
	test('exposes socket ip, first forwarded ip, cookies, signal and setTimeout', async () => {
		const response = await fetch(`${baseURL}/whoami`, {
			headers: {
				cookie: 'session=xyz; other=1',
				'x-forwarded-for': '203.0.113.7, 10.0.0.1',
			},
		})
		const body = (await response.json()) as Record<string, unknown>
		expect(body.ip).toMatch(/127\.0\.0\.1|::1/)
		expect(body.realIp).toBe('203.0.113.7')
		expect(body.session).toBe('xyz')
		expect(body.aborted).toBe(false)
		expect(timeoutCalls).toBe(1)
	})

	test('realIp falls back to the socket address', async () => {
		const body = (await (await fetch(`${baseURL}/whoami`)).json()) as Record<
			string,
			unknown
		>
		expect(body.realIp).toBe(body.ip)
	})

	test('cookie changes from req.cookies and res.setCookie become Set-Cookie headers', async () => {
		const response = await fetch(`${baseURL}/login`, { method: 'POST' })
		const setCookies = response.headers.getSetCookie()
		expect(setCookies.some(value => value.startsWith('seen=1'))).toBe(true)
		const session = setCookies.find(value => value.startsWith('session=abc'))
		expect(session).toContain('HttpOnly')
		expect(session?.toLowerCase()).toContain('samesite=lax')
		expect(session).toContain('Max-Age=60')
	})

	test('cookies work on fallback (wildcard) routes', async () => {
		const response = await fetch(`${baseURL}/files/a/b`, {
			headers: { cookie: 'session=w' },
		})
		expect(await response.json()).toEqual({ session: 'w' })
	})
})

describe('CSRF hook', () => {
	test('rejects a state-changing request without a token with 403', async () => {
		const response = await fetch(`${baseURL}/logout`, {
			method: 'POST',
			redirect: 'manual',
		})
		expect(response.status).toBe(403)
	})

	test('accepts a valid token and keeps Set-Cookie on redirects', async () => {
		const response = await fetch(`${baseURL}/logout`, {
			method: 'POST',
			redirect: 'manual',
			headers: { 'x-csrf-token': generateCsrfToken({ secret }) },
		})
		expect(response.status).toBe(302)
		expect(
			response.headers.getSetCookie().some(value => value.startsWith('session=')),
		).toBe(true)
	})

	test('does not apply to routes outside its path', async () => {
		const response = await fetch(`${baseURL}/login`, { method: 'POST' })
		expect(response.status).toBe(200)
	})
})
