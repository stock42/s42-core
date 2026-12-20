export type TypeConstructor = {
	name: string
	maxCPU?: number
	/** Restart a worker that exits unexpectedly. Default `true`. */
	restartOnExit?: boolean
	/** Maximum restarts per worker slot within `restartWindowMs`. Default `5`. */
	maxRestarts?: number
	/** Window for `maxRestarts`, in milliseconds. Default `60000`. */
	restartWindowMs?: number
	/** First restart delay; doubles per consecutive restart up to 30 s. Default `500`. */
	restartDelayMs?: number
}

export type TypeCommandToWorkers = {
	command: string
	message: string
}

/** Structured IPC envelope used between Cluster and Server (Bun "advanced" serialization). */
export type TypeClusterIPCMessage =
	| ({ s42: 'command' } & TypeCommandToWorkers & { ack?: string })
	| { s42: 'broadcast'; message: string }
