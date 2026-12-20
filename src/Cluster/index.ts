import { spawn } from 'bun'

import { logger } from '../Logger'

import {
	type TypeClusterIPCMessage,
	type TypeCommandToWorkers,
	type TypeConstructor,
} from './types.ts'

/** Legacy string prefix a worker used to request a broadcast. Still accepted. */
const LEGACY_BROADCAST_PREFIX = '>>.<<|'
const MAX_RESTART_DELAY_MS = 30_000

type Worker = ReturnType<typeof spawn>

export class Cluster {
	private readonly cpus = navigator.hardwareConcurrency
	private buns: Array<Worker> = []
	private file: string = ''
	private name: string = 'noname'
	private maxCPU: number = 0
	private callbackOnWorkerMessage: Array<(message: string) => void> = []
	private watchMode: boolean = false
	private args: string[] = []
	private shuttingDown: boolean = false
	private readonly restartOnExit: boolean
	private readonly maxRestarts: number
	private readonly restartWindowMs: number
	private readonly restartDelayMs: number
	private restartHistory: number[][] = []
	private readonly restartTimers = new Set<ReturnType<typeof setTimeout>>()

	private readonly handleSigint = (): void => {
		void this.killWorkers('SIGINT')
	}

	private readonly handleSigterm = (): void => {
		void this.killWorkers('SIGTERM')
	}

	constructor(props: TypeConstructor & { watchMode?: boolean; args?: string[] }) {
		this.name = props.name
		this.maxCPU = props.maxCPU && props.maxCPU < this.cpus ? props.maxCPU : this.cpus
		this.buns = new Array(this.maxCPU)
		this.watchMode = props.watchMode ?? false
		this.args = props.args ?? []
		this.restartOnExit = props.restartOnExit ?? true
		this.maxRestarts = props.maxRestarts ?? 5
		this.restartWindowMs = props.restartWindowMs ?? 60_000
		this.restartDelayMs = props.restartDelayMs ?? 500
	}

	public onWorkerMessage(callback: (message: string) => void): void {
		this.callbackOnWorkerMessage.push(callback)
	}

	public start(file: string, fallback: (err: Error) => void): void {
		if (this.buns.length > 0 && this.buns.some(bun => bun?.pid && !bun.killed)) {
			logger.warn('Workers are already running.')
			return
		}

		try {
			this.file = file
			this.shuttingDown = false
			this.restartHistory = Array.from({ length: this.maxCPU }, () => [])
			logger.info(`Spawning ${this.maxCPU} worker(s) for ${this.name}`)

			for (let index = 0; index < this.maxCPU; index++) {
				this.spawnWorker(index)
			}

			process.off('SIGINT', this.handleSigint)
			process.off('SIGTERM', this.handleSigterm)
			process.once('SIGINT', this.handleSigint)
			process.once('SIGTERM', this.handleSigterm)
		} catch (unknownError) {
			const error =
				unknownError instanceof Error ? unknownError : new Error(String(unknownError))
			fallback(new Error(`Cluster setup failed: ${error.message}`))
		}
	}

	/** Stops every worker and disables automatic restarts until the next `start()`. */
	public async stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
		const workers = this.buns.filter(Boolean)
		await this.killWorkers(signal)
		await Promise.allSettled(workers.map(worker => worker.exited))
	}

	private spawnWorker(index: number): Worker {
		// Use the current Bun executable to avoid env/path inconsistencies across hosts.
		const cmd = [
			process.execPath,
			...this.args,
			...(this.watchMode ? ['--watch'] : []),
			this.file,
		]

		const worker = spawn({
			cmd,
			env: {
				...process.env,
				S42_WORKER_INDEX: String(index),
				S42_WORKER_COUNT: String(this.maxCPU),
				S42_CLUSTER_NAME: this.name,
			},
			stdout: 'inherit',
			stderr: 'inherit',
			stdin: 'inherit',
			serialization: 'advanced',
			onExit: (_subprocess, code, signal) => {
				logger.info(
					`Worker ${index} exited with code ${code}${signal ? ` (${signal})` : ''}`,
				)
				this.scheduleRestart(index, worker)
			},
			ipc: message => {
				this.handleWorkerMessage(message)
			},
		})

		this.buns[index] = worker
		this.sendCommand(worker, { command: 'start', message: this.file })
		this.sendCommand(worker, { command: 'setName', message: this.name })
		return worker
	}

	private scheduleRestart(index: number, exited: Worker): void {
		if (this.shuttingDown || !this.restartOnExit || this.buns[index] !== exited) {
			return
		}

		const now = Date.now()
		const history = (this.restartHistory[index] ?? []).filter(
			at => now - at < this.restartWindowMs,
		)
		if (history.length >= this.maxRestarts) {
			logger.error(
				`Worker ${index} of ${this.name} exited ${history.length} times in ${this.restartWindowMs} ms; not restarting.`,
			)
			return
		}

		history.push(now)
		this.restartHistory[index] = history
		const delay = Math.min(
			this.restartDelayMs * 2 ** (history.length - 1),
			MAX_RESTART_DELAY_MS,
		)
		logger.warn(`Restarting worker ${index} of ${this.name} in ${delay} ms`)

		const timer = setTimeout(() => {
			this.restartTimers.delete(timer)
			if (!this.shuttingDown && this.buns[index] === exited) {
				this.spawnWorker(index)
			}
		}, delay)
		this.restartTimers.add(timer)
	}

	private sendCommand(worker: Worker, command: TypeCommandToWorkers): void {
		this.safeSend(worker, {
			s42: 'command',
			...command,
			ack: Bun.randomUUIDv7(),
		} satisfies TypeClusterIPCMessage)
	}

	private sendCommandToWorkers(command: TypeCommandToWorkers): void {
		const workers = this.liveWorkers()
		if (!workers.length) {
			logger.warn('No active workers to send the command.')
			return
		}

		for (const worker of workers) {
			this.sendCommand(worker, command)
		}
	}

	public sendMessageToWorkers(message: string): void {
		const workers = this.liveWorkers()
		if (!workers.length) {
			logger.warn('No active workers to send the message.')
			return
		}

		for (const worker of workers) {
			this.safeSend(worker, message)
		}
	}

	public getCurrentFile(): string {
		return this.file
	}

	public getCurrentWorkers(): Array<Worker> {
		return this.buns
	}

	private liveWorkers(): Worker[] {
		return this.buns.filter(
			worker => worker && !worker.killed && worker.exitCode === null,
		)
	}

	private safeSend(worker: Worker, message: unknown): void {
		try {
			worker.send(message)
		} catch (error) {
			logger.error(`Error sending IPC message to worker ${worker.pid}:`, error)
		}
	}

	private async killWorkers(reason = 'shutdown'): Promise<void> {
		if (this.shuttingDown) {
			return
		}

		this.shuttingDown = true
		for (const timer of this.restartTimers) {
			clearTimeout(timer)
		}
		this.restartTimers.clear()
		logger.info(`Shutting down ${this.name} workers (${reason})...`)

		for (const bun of this.buns) {
			if (bun?.pid && bun.exitCode === null) {
				logger.info(`Killing worker ${bun.pid}`)
				try {
					bun.kill(reason.startsWith('SIG') ? (reason as NodeJS.Signals) : undefined)
				} catch (error) {
					logger.error(`Error killing worker ${bun.pid}:`, error)
				}
			}
		}

		this.buns = new Array(this.maxCPU)
		process.off('SIGINT', this.handleSigint)
		process.off('SIGTERM', this.handleSigterm)
		logger.info('All workers have been terminated.')
	}

	private handleWorkerMessage(message: unknown): void {
		if (isClusterMessage(message) && message.s42 === 'broadcast') {
			this.sendCommandToWorkers({
				command: 'sendMessageToCluster',
				message: message.message,
			})
			return
		}

		if (typeof message === 'string' && message.startsWith(LEGACY_BROADCAST_PREFIX)) {
			this.sendCommandToWorkers({
				command: 'sendMessageToCluster',
				message: message.slice(LEGACY_BROADCAST_PREFIX.length),
			})
			return
		}

		for (const callback of this.callbackOnWorkerMessage) {
			callback(message as string)
		}
	}
}

export function isClusterMessage(message: unknown): message is TypeClusterIPCMessage {
	return (
		typeof message === 'object' &&
		message !== null &&
		's42' in message &&
		((message as { s42: unknown }).s42 === 'command' ||
			(message as { s42: unknown }).s42 === 'broadcast')
	)
}
