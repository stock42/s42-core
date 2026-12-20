import { describe, expect, test } from 'bun:test'
import { Controller } from '../Controller'
import { RouteControllers, isDerivedRouteHandler } from './index'
import { Server } from '../Server'

function makeRouter(): RouteControllers {
	const controller = new Controller('GET', '/noop', (_req, res) => res.json({}))
	return new RouteControllers([controller])
}

// getQueryParams is private; we drive it directly to assert parsing behavior.
function parse(search: string): Record<string, string> {
	return (makeRouter() as any).getQueryParams(search)
}

describe('RouteControllers.getQueryParams', () => {
	test('parses simple pairs', () => {
		expect(parse('?a=1&b=2')).toEqual({ a: '1', b: '2' })
	})

	test('does NOT truncate values containing "=" (the bug fix)', () => {
		expect(parse('?token=ab=cd==')).toEqual({ token: 'ab=cd==' })
	})

	test('key without value yields empty string', () => {
		expect(parse('?flag')).toEqual({ flag: '' })
		expect(parse('?flag=')).toEqual({ flag: '' })
	})

	test('decodes percent-encoded values like before', () => {
		expect(parse('?q=hello%20world')).toEqual({ q: 'hello world' })
	})

	test('last value wins for repeated keys (unchanged)', () => {
		expect(parse('?a=1&a=2')).toEqual({ a: '2' })
	})

	test('empty query yields empty object', () => {
		expect(parse('')).toEqual({})
		expect(parse('?')).toEqual({})
	})
})

describe('RouteControllers.getRoutes — native Bun router translation', () => {
	test('maps a terminal wildcard to the Bun wildcard and its base path', () => {
		const router = new RouteControllers([
			new Controller('GET', '/files/*', (_req, res) => res.text('wild')),
		])
		const routes = router.getRoutes([])
		expect(Object.keys(routes['/files/*'])).toEqual(['GET'])
		expect(Object.keys(routes['/files'])).toEqual(['GET'])
		expect(isDerivedRouteHandler(routes['/files/*'].GET)).toBe(true)
	})

	test('expands the * method and lets explicit controllers win', async () => {
		const router = new RouteControllers([
			new Controller('*', '/any', (_req, res) => res.text('any')),
			new Controller('POST', '/any', (_req, res) => res.text('post')),
		])
		const routes = router.getRoutes([])
		expect(Object.keys(routes['/any']).sort()).toEqual(
			['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'].sort(),
		)
		const post = await routes['/any'].POST(
			new Request('http://x/any', { method: 'POST' }),
		)
		expect(await post.text()).toBe('post')
		expect(isDerivedRouteHandler(routes['/any'].POST)).toBe(false)
		const get = await routes['/any'].GET(new Request('http://x/any'))
		expect(await get.text()).toBe('any')
	})

	test('keeps middle wildcards and UPDATE on the fallback matcher', () => {
		const router = new RouteControllers([
			new Controller('GET', '/a/*/b', (_req, res) => res.text('mid')),
			new Controller('UPDATE', '/legacy', (_req, res) => res.text('update')),
		])
		const routes = router.getRoutes([])
		expect(routes['/a/*/b']).toBeUndefined()
		expect(routes['/legacy']).toBeUndefined()
	})
})

describe('wildcard routes through Bun.serve', () => {
	test('serve the base path, nested paths and more specific routes', async () => {
		const server = new Server()
		await server.start({
			port: 0,
			RouteControllers: new RouteControllers([
				new Controller('GET', '/docs/*', (_req, res) => res.text('wild')),
				new Controller('GET', '/docs/:id', (req, res) =>
					res.text(`id:${(req as { params: Record<string, string> }).params.id}`),
				),
			]),
		})
		const base = server.getURL()!.replace(/\/$/, '')
		try {
			expect(await (await fetch(`${base}/docs`)).text()).toBe('wild')
			expect(await (await fetch(`${base}/docs/a/b`)).text()).toBe('wild')
			expect(await (await fetch(`${base}/docs/7`)).text()).toBe('id:7')
		} finally {
			await server.stop(true)
		}
	})
})
