import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Cluster } from './index'

const fixtureDir = await mkdtemp(join(tmpdir(), 's42-core-cluster-'))
const serverModule = Bun.pathToFileURL(
	resolve(import.meta.dir, '../Server/index.ts'),
).href
const workerFile = join(fixtureDir, 'worker.ts')

await writeFile(
	workerFile,
	`import { Server } from ${JSON.stringify(serverModule)}
const server = new Server()
server.onMessageFromWorkers(message => {
	process.send?.('got:' + process.env.S42_WORKER_INDEX + ':' + message)
})
process.on('message', message => {
	if (message === 'exit') process.exit(1)
})
await Bun.sleep(100)
process.send?.('ready:' + process.env.S42_WORKER_INDEX + ':' + process.env.S42_WORKER_COUNT + ':' + server.getClusterName() + ':' + server.isStartedFromCluster())
if (process.env.S42_WORKER_INDEX === '1') {
	await Bun.sleep(100)
	server.sendMessageToWorkers('hello')
}
setInterval(() => {}, 1000)
`,
)

afterAll(async () => {
	await rm(fixtureDir, { recursive: true, force: true })
})

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!predicate() && Date.now() < deadline) {
		await Bun.sleep(25)
	}
}

describe.skipIf(navigator.hardwareConcurrency < 2)('Cluster', () => {
	test('sets worker env, relays broadcasts and restarts crashed workers', async () => {
		const cluster = new Cluster({ name: 'test-cluster', maxCPU: 2, restartDelayMs: 50 })
		const messages: string[] = []
		cluster.onWorkerMessage(message => messages.push(String(message)))
		cluster.start(workerFile, error => {
			throw error
		})

		try {
			await waitFor(() => messages.filter(m => m.startsWith('got:')).length >= 2)
			expect(messages).toContain('ready:0:2:test-cluster:true')
			expect(messages).toContain('ready:1:2:test-cluster:true')
			expect(messages).toContain('got:0:hello')
			expect(messages).toContain('got:1:hello')

			const firstPid = cluster.getCurrentWorkers()[0].pid
			cluster.getCurrentWorkers()[0].send('exit')
			await waitFor(
				() => messages.filter(m => m === 'ready:0:2:test-cluster:true').length >= 2,
			)
			expect(messages.filter(m => m === 'ready:0:2:test-cluster:true')).toHaveLength(2)
			expect(cluster.getCurrentWorkers()[0].pid).not.toBe(firstPid)
		} finally {
			await cluster.stop()
		}

		expect(cluster.getCurrentWorkers().filter(Boolean)).toHaveLength(0)
	}, 20_000)
})
