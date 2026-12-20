import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { clearControllersStats } from '../Controller'
import { clearStaticRoutesStats } from '../StaticRoutes'
import { clearWebSocketControllersStats } from '../WebSocketController'
import { clearModulesStats, Modules } from './index'

const coreEntry = resolve(import.meta.dir, '..', 'index.ts')

describe('Modules with a files record (bundled / compiled apps)', () => {
	beforeEach(() => {
		clearControllersStats()
		clearWebSocketControllersStats()
		clearStaticRoutesStats()
		clearModulesStats()
	})

	test('loads modules from in-memory loaders without touching the disk', async () => {
		const base = join(tmpdir(), 's42-core-virtual-does-not-exist')
		const files = {
			'./users/__module__.ts': async () => ({
				default: { name: 'users', version: '1.0.0', type: 'full' },
			}),
			'./users/controllers/list.ts': async () => ({
				default: {
					name: 'users.list',
					version: '1.0.0',
					method: 'GET',
					path: '/users',
					handler: () => new Response('ok'),
				},
			}),
			'./users/controllers/nested/detail.ts': async () => ({
				default: {
					name: 'users.detail',
					version: '1.0.0',
					method: 'GET',
					path: '/users/:id',
					handler: () => new Response('detail'),
				},
			}),
			'./users/cron/cleanup.ts': async () => ({
				default: { schedule: '@daily', handler: () => {} },
			}),
			'./off/__module__.ts': async () => ({
				default: { name: 'off', version: '1.0.0', type: 'full', enabled: false },
			}),
		}

		const previousWorker = process.env.S42_WORKER_INDEX
		delete process.env.S42_WORKER_INDEX
		const modules = new Modules(base, undefined, { files })
		try {
			await modules.load()
			expect(modules.getLoadedModules().map(module => module.name)).toEqual(['users'])
			expect(
				modules
					.getControllers()
					.map(controller => controller.getPath())
					.sort(),
			).toEqual(['/users', '/users/:id'])
			expect(modules.getCronJobs().map(job => job.name)).toEqual(['cleanup'])
		} finally {
			modules.stopCron()
			if (previousWorker !== undefined) process.env.S42_WORKER_INDEX = previousWorker
		}
	})

	test('resolves keys against filesRoot', async () => {
		const root = join(tmpdir(), 's42-core-virtual-root')
		const modules = new Modules(join(root, 'modules'), undefined, {
			filesRoot: root,
			files: {
				'./modules/a/__module__.ts': async () => ({
					default: { name: 'a', version: '1.0.0', type: 'full' },
				}),
				'./elsewhere/__module__.ts': async () => ({
					default: { name: 'outside', version: '1.0.0', type: 'full' },
				}),
			},
		})
		await modules.load()
		expect(modules.getLoadedModules().map(module => module.name)).toEqual(['a'])
	})

	test('mws modules fail clearly when mws/index.ts is missing from the record', async () => {
		const modules = new Modules('/virtual', undefined, {
			files: {
				'./auth/__module__.ts': async () => ({
					default: { name: 'auth', version: '1.0.0', type: 'mws' },
				}),
			},
		})
		await expect(modules.load()).rejects.toThrow('missing')
	})
})

describe('bun build --compile', () => {
	let workDir = ''

	afterEach(async () => {
		if (workDir) await rm(workDir, { recursive: true, force: true })
	})

	test('a compiled binary loads modules passed through import.meta.glob', async () => {
		workDir = await mkdtemp(join(tmpdir(), 's42-core-compile-'))
		const appDir = join(workDir, 'app')
		await mkdir(join(appDir, 'modules', 'hello', 'controllers'), { recursive: true })
		await writeFile(
			join(appDir, 'modules', 'hello', '__module__.ts'),
			`export default { name: 'hello', version: '1.0.0', type: 'full' }\n`,
		)
		await writeFile(
			join(appDir, 'modules', 'hello', 'controllers', 'greet.ts'),
			`export default { name: 'hello.greet', version: '1.0.0', method: 'GET', path: '/hello', handler: () => new Response('hi') }\n`,
		)
		await writeFile(
			join(appDir, 'main.ts'),
			[
				`import { Modules } from ${JSON.stringify(coreEntry)}`,
				`const modules = new Modules(import.meta.dir + '/modules', undefined, {`,
				`	files: import.meta.glob('./modules/**/*.ts'),`,
				`	filesRoot: import.meta.dir,`,
				`})`,
				`await modules.load()`,
				`console.log(JSON.stringify(modules.getControllers().map(c => c.getPath())))`,
				`process.exit(0)`,
			].join('\n'),
		)

		const binary = join(workDir, 'server-bin')
		const build = Bun.spawnSync(
			[process.execPath, 'build', '--compile', join(appDir, 'main.ts'), '--outfile', binary],
			{ stdout: 'pipe', stderr: 'pipe' },
		)
		expect(build.stderr.toString()).not.toContain('error')
		expect(build.exitCode).toBe(0)

		// Remove the sources so the binary cannot fall back to the filesystem.
		await rm(appDir, { recursive: true, force: true })

		const run = Bun.spawnSync([binary], {
			cwd: tmpdir(),
			stdout: 'pipe',
			stderr: 'pipe',
			env: { ...process.env, S42_LOG_LEVEL: 'error' },
		})
		expect(run.exitCode).toBe(0)
		const lines = run.stdout.toString().trim().split('\n')
		expect(JSON.parse(lines.at(-1)!)).toEqual(['/hello'])
	}, 60_000)
})
