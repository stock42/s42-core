import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearControllersStats } from '../Controller'
import { clearStaticRoutesStats } from '../StaticRoutes'
import { clearWebSocketControllersStats } from '../WebSocketController'
import { clearModulesStats, Modules } from './index'

describe('module cron tasks', () => {
	let fixtureDir = ''
	let modules: Modules | undefined
	const previousWorker = process.env.S42_WORKER_INDEX

	beforeEach(async () => {
		clearControllersStats()
		clearWebSocketControllersStats()
		clearStaticRoutesStats()
		clearModulesStats()
		fixtureDir = await mkdtemp(join(tmpdir(), 's42-core-cron-'))
		await mkdir(join(fixtureDir, 'reports', 'cron'), { recursive: true })
		await writeFile(
			join(fixtureDir, 'reports', '__module__.ts'),
			`export default { name: 'reports', version: '1.0.0', type: 'full' }\n`,
		)
		await writeFile(
			join(fixtureDir, 'reports', 'cron', 'nightly.ts'),
			`export default { schedule: '0 3 * * *', tz: 'UTC', handler: () => {} }\n`,
		)
		await writeFile(
			join(fixtureDir, 'reports', 'cron', 'everywhere.ts'),
			`export default { schedule: '@hourly', workers: 'all', handler: () => {} }\n`,
		)
		await writeFile(
			join(fixtureDir, 'reports', 'cron', 'off.ts'),
			`export default { schedule: '@daily', enabled: false, handler: () => {} }\n`,
		)
	})

	afterEach(async () => {
		modules?.stopCron()
		modules = undefined
		if (previousWorker === undefined) {
			delete process.env.S42_WORKER_INDEX
		} else {
			process.env.S42_WORKER_INDEX = previousWorker
		}
		await rm(fixtureDir, { recursive: true, force: true })
	})

	test('schedules enabled tasks and reports their next run', async () => {
		delete process.env.S42_WORKER_INDEX
		modules = new Modules(fixtureDir)
		await modules.load()

		const jobs = modules.getCronJobs()
		expect(jobs.map(job => job.name)).toEqual(['everywhere', 'nightly'])
		const nightly = jobs.find(job => job.name === 'nightly')!
		expect(nightly).toMatchObject({ module: 'reports', schedule: '0 3 * * *', tz: 'UTC' })
		expect(nightly.nextRun?.getUTCHours()).toBe(3)
		expect(nightly.nextRun?.getUTCMinutes()).toBe(0)

		modules.stopCron()
		expect(modules.getCronJobs()).toEqual([])
	})

	test('runs workers: first tasks only in the first Cluster worker', async () => {
		process.env.S42_WORKER_INDEX = '2'
		modules = new Modules(fixtureDir)
		await modules.load()
		expect(modules.getCronJobs().map(job => job.name)).toEqual(['everywhere'])
	})

	test('rejects an invalid schedule with the module and file', async () => {
		await writeFile(
			join(fixtureDir, 'reports', 'cron', 'broken.ts'),
			`export default { schedule: 'every tuesday', handler: () => {} }\n`,
		)
		modules = new Modules(fixtureDir)
		await expect(modules.load()).rejects.toThrow('reports@1.0.0 cron/broken.ts')
	})
})
