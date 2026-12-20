import { Glob } from 'bun'
import { basename, dirname, join, normalize, resolve, sep } from 'node:path'
import { z } from 'zod'
import { logger } from '../Logger'
import { Controller } from '../Controller'
import type { EventsDomain } from '../EventsDomain'
import type { TypeHook } from '../Server/types'
import {
	WebSocketController,
	type WebSocketControllerOptions,
	type WebSocketData,
} from '../WebSocketController'
import {
	getStaticModulePathError,
	StaticRoutesRegistry,
	type StaticRoutes,
} from '../StaticRoutes'

// 🤖🧩📡⚙️🔎⭕️
const ModuleBase = z.object({
	name: z.string(),
	version: z.string(),
	enabled: z.boolean().default(true),
	initialize: z.function().optional(),
	dependencies: z.array(z.record(z.string(), z.any())).optional(),
})

const StandardModule = ModuleBase.extend({
	type: z.enum(['mws', 'full', 'share']).default('full'),
	path: z.never().optional(),
})

const StaticModule = ModuleBase.extend({
	type: z.literal('static'),
	path: z.string().superRefine((path, context) => {
		const error = getStaticModulePathError(path)
		if (error) {
			context.addIssue({ code: 'custom', message: error })
		}
	}),
})

export const Module = z.union([StandardModule, StaticModule])

export const Model = z.object({
	name: z.string(),
	version: z.string(),
	handler: z.function(),
})

export const Service = z.object({
	name: z.string(),
	version: z.string(),
	handler: z.function(),
})

export const Controllers = z.array(
	z.object({
		name: z.string(),
		version: z.string(),
		handler: z.function({
			input: z.tuple([
				z.any(),
				z.any(),
				z.object({
					events: z.object({
						emit: z.function({
							input: z.tuple([z.string(), z.any().optional()]),
							output: z.void(),
						}),
					}),
				}),
			]),
			output: z.any(),
		}),
		handleError: z
			.function({
				input: z.tuple([z.any(), z.any(), z.any()]),
				output: z.void(),
			})
			.optional(),
		method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']),
		path: z.string(),
		enabled: z.boolean().optional(),
		requireBefore: z.array(z.string()).optional(),
		requireAfter: z.array(z.string()).optional(),
		beforeRequest: z.array(z.string()).optional(),
		afterRequest: z.array(z.string()).optional(),
	}),
)

export const Types = z.object(z.record(z.string(), z.any())).optional()

/** Default export of a file in a full module's `cron/` directory. */
export const CronTask = z.object({
	/** 5-field cron expression or nickname (`@hourly`, `@daily`, ...). */
	schedule: z.string().superRefine((schedule, context) => {
		try {
			Bun.cron.parse(schedule)
		} catch (error) {
			context.addIssue({
				code: 'custom',
				message: `Invalid cron schedule "${schedule}": ${error instanceof Error ? error.message : String(error)}`,
			})
		}
	}),
	handler: z.function(),
	/** IANA time zone. Default: the system's local time zone. */
	tz: z.string().optional(),
	enabled: z.boolean().default(true),
	/**
	 * `first` (default) runs only in the first Cluster worker (or in a process
	 * started outside Cluster); `all` runs in every process.
	 */
	workers: z.enum(['first', 'all']).default('first'),
})

export type CronTaskDefinition = z.input<typeof CronTask>

export type CronTaskContext = {
	module: string
	name: string
	schedule: string
	firedAt: Date
}

export type ModuleCronJob = {
	module: string
	name: string
	schedule: string
	tz?: string
	nextRun: Date | null
}

/** Lazy loader for one module file, as produced by `import.meta.glob`. */
export type ModuleFileLoader = () => Promise<unknown>

export type ModulesOptions = {
	/**
	 * Module files to load instead of scanning the disk, keyed by path. Pass
	 * `import.meta.glob('./modules/**\/*.ts')` so `bun build --compile` and
	 * `bun build` bundles include every module file.
	 */
	files?: Record<string, ModuleFileLoader>
	/** Directory the `files` keys are relative to. Defaults to the modules path. */
	filesRoot?: string
}

export type ModelType = z.infer<typeof Model>
export type ServiceType = z.infer<typeof Service>
export type ControllerType = z.infer<typeof Controllers>[number]
export type TypesType = z.infer<typeof Types>
export type ModuleType = z.infer<typeof Module>
export type StaticModuleType = z.infer<typeof StaticModule>
export type StaticModuleDefinition = z.input<typeof StaticModule>

export type ModulesStats = {
	totalModulesLoaded: number
	totalModulesFull: number
	totalModulesShare: number
	totalModulesMws: number
	totalModulesStatic: number
	modulesNames: string[]
	modules: ModuleType[]
}

const loadedModulesRegistry = new Map<string, ModuleType>()

export function getModulesStats(): ModulesStats {
	const modules = Array.from(loadedModulesRegistry.values()).sort((left, right) => {
		if (left.type !== right.type) {
			return left.type.localeCompare(right.type)
		}

		if (left.name !== right.name) {
			return left.name.localeCompare(right.name)
		}

		return left.version.localeCompare(right.version)
	})

	return {
		totalModulesLoaded: modules.length,
		totalModulesFull: modules.filter(module => module.type === 'full').length,
		totalModulesShare: modules.filter(module => module.type === 'share').length,
		totalModulesMws: modules.filter(module => module.type === 'mws').length,
		totalModulesStatic: modules.filter(module => module.type === 'static').length,
		modulesNames: modules.map(module => module.name),
		modules,
	}
}

export function clearModulesStats(): void {
	loadedModulesRegistry.clear()
}

type TypeDiscoveredModule = {
	module: ModuleType
	moduleFilePath: string
}

type TypeModuleInitialize = () => Promise<unknown> | unknown
type TypeMWSConstructor = () => Promise<unknown> | unknown
type TypeMWSHook = (
	req: Request,
	res: Response,
	next: (req: Request, res: Response) => void,
) => Promise<unknown> | unknown

type TypeRegisteredMiddleware = {
	module: ModuleType
	beforeRequest: TypeHook['handle']
	afterRequest: TypeHook['handle']
}

export class Modules {
	private readonly controllers: Controller[] = []
	private readonly webSocketControllers: WebSocketController<any>[] = []
	private readonly hooks: TypeHook[] = []
	private readonly middlewareModules = new Map<string, TypeRegisteredMiddleware>()
	private readonly fullModules: ModuleType[] = []
	private readonly sharedModules: ModuleType[] = []
	private readonly staticModules: ModuleType[] = []
	private readonly staticRoutes = new StaticRoutesRegistry()
	private readonly services: ServiceType[] = []
	private readonly models: ModelType[] = []
	private readonly types: TypesType = undefined
	private eventsDomain?: EventsDomain
	private readonly cronJobs: Array<ModuleCronJob & { job: Bun.CronJob }> = []

	private readonly path: string = './'
	private readonly virtualFiles?: Map<string, ModuleFileLoader>
	constructor(path: string, eventsDomain?: EventsDomain, options: ModulesOptions = {}) {
		this.path = normalize(path.trim() || '.')
		this.eventsDomain = eventsDomain
		if (options.files) {
			const root = resolve(options.filesRoot ?? this.path)
			this.virtualFiles = new Map(
				Object.entries(options.files).map(([key, loader]) => [resolve(root, key), loader]),
			)
		}
	}

	async load() {
		logger.debug('🔎 Scanning for modules in', this.path)
		const discoveredModules = await this.discoverModules()

		const middlewareModules = discoveredModules.filter(
			discovered => discovered.module.type === 'mws',
		)
		const shareModules = discoveredModules.filter(
			discovered => discovered.module.type === 'share',
		)
		const fullModules = discoveredModules.filter(
			discovered => discovered.module.type === 'full',
		)
		const staticModules = discoveredModules.filter(
			(discovered): discovered is TypeDiscoveredModule & { module: StaticModuleType } =>
				discovered.module.type === 'static',
		)

		for (const discovered of middlewareModules) {
			await this.loadMiddleware(discovered.module, discovered.moduleFilePath)
			await this.initializeModule(discovered.module)
		}

		for (const discovered of shareModules) {
			await this.loadShare(discovered.module, discovered.moduleFilePath)
			await this.initializeModule(discovered.module)
		}

		for (const discovered of fullModules) {
			await this.loadControllers(discovered.module, discovered.moduleFilePath)
			await this.loadWebSocketControllers(discovered.module, discovered.moduleFilePath)
			await this.loadEvents(discovered.module, discovered.moduleFilePath)
			await this.initializeModule(discovered.module)
			await this.loadCron(discovered.module, discovered.moduleFilePath)
		}

		for (const discovered of staticModules) {
			await this.loadStatic(discovered.module, discovered.moduleFilePath)
			await this.initializeModule(discovered.module)
		}
	}

	private async initializeModule(module: ModuleType): Promise<void> {
		const initialize = module.initialize as TypeModuleInitialize | undefined
		if (typeof initialize !== 'function') {
			return
		}

		await initialize()
	}

	private async loadShare(module: ModuleType, moduleFilePath: string): Promise<void> {
		registerModuleStats(module)
		this.trackModule(this.sharedModules, module)

		const moduleDir = dirname(moduleFilePath)
		const unsupportedShareDirs = ['controllers', 'events', 'mws', 'websockets', 'cron']

		for (const dirName of unsupportedShareDirs) {
			const fullDirPath = join(moduleDir, dirName)
			if (await this.directoryExists(fullDirPath)) {
				logger.warn(
					`⭕️ Share module ${module.name}@${module.version} ignores "${dirName}" directory (${fullDirPath}).`,
				)
			}
		}
	}

	private async loadStatic(
		module: StaticModuleType,
		moduleFilePath: string,
	): Promise<void> {
		const moduleDir = dirname(moduleFilePath)
		const publicDirectory = join(moduleDir, 'public')

		await this.staticRoutes.addModule({
			name: module.name,
			version: module.version,
			path: module.path,
			publicDirectory,
		})

		registerModuleStats(module)
		this.trackModule(this.staticModules, module)

		for (const dirName of ['controllers', 'events', 'mws', 'websockets', 'cron']) {
			const fullDirPath = join(moduleDir, dirName)
			if (await this.directoryExists(fullDirPath)) {
				logger.warn(
					`⭕️ Static module ${module.name}@${module.version} ignores "${dirName}" directory (${fullDirPath}).`,
				)
			}
		}
	}

	private async discoverModules(): Promise<TypeDiscoveredModule[]> {
		const modulesFound: TypeDiscoveredModule[] = []
		const files = await this.listFiles(this.path, '**/__module__.ts')

		for (const file of files) {
			if (!file.endsWith('__module__.ts')) {
				continue
			}

			logger.debug('📦 Loading module:', file)
			const moduleFilePath = resolve(this.path, file)
			const loadedModule = await this.importFile(moduleFilePath)
			const module = Module.parse(loadedModule.default)
			if (!module.enabled) {
				logger.debug('⏭️  Skipping disabled module:', module.name)
				continue
			}
			modulesFound.push({ module, moduleFilePath })
		}

		return modulesFound
	}

	private async loadMiddleware(
		module: ModuleType,
		moduleFilePath: string,
	): Promise<void> {
		registerModuleStats(module)
		const middlewarePath = join(dirname(moduleFilePath), 'mws', 'index.ts')

		if (!(await this.fileExists(middlewarePath))) {
			throw new Error(
				`Module ${module.name}@${module.version} is type "mws" but missing ${middlewarePath}`,
			)
		}

		const middlewareModule = await this.importFile(middlewarePath)
		const constructor = middlewareModule.default as TypeMWSConstructor | undefined

		if (typeof constructor !== 'function') {
			throw new Error(
				`Module ${module.name}@${module.version} must export default constructor in mws/index.ts`,
			)
		}

		await constructor()

		const beforeRequest = middlewareModule.beforeRequest as TypeMWSHook | undefined
		const afterRequest = (middlewareModule.afterRequest ??
			middlewareModule.exportRequest) as TypeMWSHook | undefined

		if (typeof beforeRequest !== 'function') {
			throw new Error(
				`Module ${module.name}@${module.version} must export beforeRequest in mws/index.ts`,
			)
		}

		if (typeof afterRequest !== 'function') {
			throw new Error(
				`Module ${module.name}@${module.version} must export afterRequest/exportRequest in mws/index.ts`,
			)
		}

		const normalizedBefore = this.wrapMiddlewareHook(beforeRequest)
		const normalizedAfter = this.wrapMiddlewareHook(afterRequest)

		this.middlewareModules.set(module.name, {
			module,
			beforeRequest: normalizedBefore,
			afterRequest: normalizedAfter,
		})
	}

	private wrapMiddlewareHook(hookHandler: TypeMWSHook): TypeHook['handle'] {
		return async (req, res, next) => {
			let nextWasCalled = false
			const trackedNext = (nextReq: Request, nextRes: Response): void => {
				nextWasCalled = true
				next(nextReq, nextRes)
			}

			const result = await hookHandler(req, res, trackedNext)
			if (typeof result === 'function') {
				await result(req, res, trackedNext)
			}

			if (!nextWasCalled) {
				trackedNext(req, res)
			}
		}
	}

	async loadControllers(module: ModuleType, moduleFilePath: string) {
		registerModuleStats(module)
		this.trackModule(this.fullModules, module)
		logger.debug(
			`⚙️ Loading all controllers for ${module.name}@${module.version} - ${moduleFilePath}`,
		)
		const controllersDir = join(dirname(moduleFilePath), 'controllers')
		try {
			for (const file of await this.listFiles(controllersDir, '**/*.ts')) {
				logger.debug('🧩 Loading controller:', file)
				const controllerPath = join(controllersDir, file)
				const controllerModule = await this.importFile(controllerPath)
				const controller = controllerModule.default as ControllerType &
					Record<string, unknown>

				const beforeMiddlewareRefs = this.extractRequiredMiddlewareReferences(
					controller,
					'before',
				)
				const afterMiddlewareRefs = this.extractRequiredMiddlewareReferences(
					controller,
					'after',
				)
				const beforeMiddlewares = this.resolveMiddlewareReferences(
					beforeMiddlewareRefs,
				).map(middleware => middleware.beforeRequest)
				const afterMiddlewares = this.resolveMiddlewareReferences(
					afterMiddlewareRefs,
				).map(middleware => middleware.afterRequest)

				this.controllers.push(
					new Controller(controller.method, controller.path, async (req, res) => {
						try {
							await this.executeMiddlewareHandlers(
								beforeMiddlewares,
								req as unknown as Request,
								res as unknown as Response,
							)

							const response = (await controller.handler(req, res, {
								events: {
									emit: (event: string, payload: any) =>
										this.eventsDomain?.emit({
											eventName: `${module.name}.${event}`,
											payload: payload ?? undefined,
										}),
								},
							})) as Response

							await this.executeMiddlewareHandlers(
								afterMiddlewares,
								req as unknown as Request,
								res as unknown as Response,
							)
							return response
						} catch (err: unknown) {
							if (controller.handleError) {
								return controller.handleError(req, res, err)
							}
							throw err
						}
					}),
				)
			}
		} catch (error) {
			if (this.isPathNotFoundError(error)) {
				return
			}
			throw error
		}
	}

	private async loadWebSocketControllers(
		module: ModuleType,
		moduleFilePath: string,
	): Promise<void> {
		const webSocketsDir = join(dirname(moduleFilePath), 'websockets')
		if (!(await this.directoryExists(webSocketsDir))) {
			return
		}

		for (const file of await this.listFiles(webSocketsDir, '**/*.ts')) {
			const definitionPath = join(webSocketsDir, file)
			logger.debug('🔌 Loading WebSocket controller:', definitionPath)

			try {
				const definitionModule = await this.importFile(definitionPath)
				const controller = this.createWebSocketController(definitionModule.default)
				if (controller) {
					this.webSocketControllers.push(controller)
				}
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error)
				throw new Error(
					`Invalid WebSocket controller ${definitionPath} in ${module.name}@${module.version}: ${reason}`,
					{ cause: error },
				)
			}
		}
	}

	private createWebSocketController(
		value: unknown,
	): WebSocketController<WebSocketData> | null {
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			throw new TypeError('default export must be an object.')
		}

		const definition = value as Record<string, unknown>
		if (definition.enabled !== undefined && typeof definition.enabled !== 'boolean') {
			throw new TypeError('enabled must be a boolean when provided.')
		}
		if (definition.enabled === false) {
			return null
		}

		for (const property of ['name', 'version'] as const) {
			if (typeof definition[property] !== 'string') {
				throw new TypeError(`${property} must be a string.`)
			}
		}

		const callbacks = [
			'upgrade',
			'open',
			'message',
			'drain',
			'close',
			'ping',
			'pong',
			'handleError',
		] as const

		for (const callback of callbacks) {
			if (
				definition[callback] !== undefined &&
				typeof definition[callback] !== 'function'
			) {
				throw new TypeError(`${callback} must be a function when provided.`)
			}
		}

		const properties: Record<string, unknown> = {
			path: definition.path,
			upgrade: definition.upgrade,
		}
		for (const callback of callbacks.slice(1)) {
			if (definition[callback] !== undefined) {
				properties[callback] = definition[callback]
			}
		}

		return new WebSocketController(
			properties as WebSocketControllerOptions<WebSocketData>,
		)
	}

	private executeMiddlewareHandlers(
		handlers: Array<TypeHook['handle']>,
		req: Request,
		res: Response,
		index = 0,
	): Promise<void> {
		if (index >= handlers.length) {
			return Promise.resolve()
		}

		return new Promise((resolve, reject) => {
			let nextCalled = false
			const next = (nextReq: Request, nextRes: Response): void => {
				if (nextCalled) {
					return
				}
				nextCalled = true
				this.executeMiddlewareHandlers(handlers, nextReq, nextRes, index + 1)
					.then(resolve)
					.catch(reject)
			}

			Promise.resolve()
				.then(() => handlers[index](req, res, next))
				.then(() => {
					// Keep chain moving even if middleware did not call next()
					if (!nextCalled) {
						next(req, res)
					}
				})
				.catch(reject)
		})
	}

	private extractRequiredMiddlewareReferences(
		controller: Record<string, unknown>,
		when: 'before' | 'after',
	): string[] {
		const explicitProperty = when === 'before' ? 'requireBefore' : 'requireAfter'
		const aliasProperty = when === 'before' ? 'beforeRequest' : 'afterRequest'

		const explicitRefs = this.toStringArray(controller[explicitProperty])
		const aliasRefs = this.toStringArray(controller[aliasProperty])
		return [...new Set([...explicitRefs, ...aliasRefs])]
	}

	private resolveMiddlewareReferences(references: string[]): TypeRegisteredMiddleware[] {
		const resolved: TypeRegisteredMiddleware[] = []
		const seen = new Set<string>()

		for (const reference of references) {
			if (reference === 'mws') {
				for (const [moduleName, middleware] of this.middlewareModules.entries()) {
					if (!seen.has(moduleName)) {
						seen.add(moduleName)
						resolved.push(middleware)
					}
				}
				continue
			}

			const middleware = this.middlewareModules.get(reference)
			if (!middleware) {
				logger.warn(`❗️ Middleware reference "${reference}" not found.`)
				continue
			}

			if (seen.has(reference)) {
				continue
			}

			seen.add(reference)
			resolved.push(middleware)
		}

		return resolved
	}

	private toStringArray(value: unknown): string[] {
		if (!Array.isArray(value)) {
			return []
		}

		return value.filter((item): item is string => typeof item === 'string')
	}

	private toFileImportURL(filePath: string): string {
		return Bun.pathToFileURL(resolve(filePath)).href
	}

	/**
	 * Lists files under `directory` matching `pattern`, relative to `directory`
	 * and sorted. Uses the `files` record when one was given (bundled or
	 * `bun build --compile` apps), otherwise scans the filesystem.
	 */
	private async listFiles(directory: string, pattern: string): Promise<string[]> {
		const glob = new Glob(pattern)
		if (this.virtualFiles) {
			const prefix = resolve(directory) + sep
			const matches: string[] = []
			for (const filePath of this.virtualFiles.keys()) {
				if (!filePath.startsWith(prefix)) continue
				const relativePath = filePath.slice(prefix.length)
				if (glob.match(relativePath.replaceAll('\\', '/'))) {
					matches.push(relativePath)
				}
			}
			return matches.sort()
		}

		try {
			return (await Array.fromAsync(glob.scan(directory))).sort()
		} catch (error) {
			if (this.isPathNotFoundError(error)) {
				return []
			}
			throw error
		}
	}

	private async importFile(filePath: string): Promise<any> {
		if (this.virtualFiles) {
			const loader = this.virtualFiles.get(resolve(filePath))
			if (!loader) {
				throw new Error(`Module file not found in the "files" record: ${filePath}`)
			}
			return loader()
		}
		return import(this.toFileImportURL(filePath))
	}

	private async fileExists(filePath: string): Promise<boolean> {
		if (this.virtualFiles) {
			return this.virtualFiles.has(resolve(filePath))
		}
		return Bun.file(filePath).exists()
	}

	private async directoryExists(directoryPath: string): Promise<boolean> {
		if (this.virtualFiles) {
			const prefix = resolve(directoryPath) + sep
			for (const filePath of this.virtualFiles.keys()) {
				if (filePath.startsWith(prefix)) return true
			}
			return false
		}
		const probe = new Glob('*')
		try {
			for await (const _ of probe.scan(directoryPath)) {
				return true
			}
			// Directory exists and may be empty.
			return true
		} catch (error) {
			if (this.isPathNotFoundError(error)) {
				return false
			}
			throw error
		}
	}

	private isPathNotFoundError(error: unknown): boolean {
		if (!error || typeof error !== 'object') {
			return false
		}

		return (
			('code' in error && error.code === 'ENOENT') ||
			('message' in error &&
				typeof error.message === 'string' &&
				error.message.includes('ENOENT'))
		)
	}

	private async loadCron(module: ModuleType, moduleFilePath: string): Promise<void> {
		const cronDir = join(dirname(moduleFilePath), 'cron')
		if (!(await this.directoryExists(cronDir))) {
			return
		}

		const workerIndex = process.env.S42_WORKER_INDEX
		const isFirstWorker = workerIndex === undefined || workerIndex === '0'
		const files = await this.listFiles(cronDir, '**/*.ts')

		for (const file of files.sort()) {
			const name = file.replaceAll('\\', '/').replace(/\.ts$/, '')
			const cronModule = await this.importFile(join(cronDir, file))
			const parsed = CronTask.safeParse(cronModule.default)
			if (!parsed.success) {
				throw new Error(
					`Invalid cron task ${module.name}@${module.version} cron/${file}: ${parsed.error.message}`,
				)
			}

			const task = parsed.data
			if (!task.enabled) {
				logger.debug(`⏭️  Skipping disabled cron task ${module.name}/${name}`)
				continue
			}
			if (task.workers === 'first' && !isFirstWorker) {
				logger.debug(`⏭️  Cron task ${module.name}/${name} runs only in the first worker`)
				continue
			}

			const handler = task.handler as (context: CronTaskContext) => unknown
			const job = Bun.cron(
				task.schedule,
				async () => {
					try {
						await handler({
							module: module.name,
							name,
							schedule: task.schedule,
							firedAt: new Date(),
						})
					} catch (error) {
						logger.error(`Cron task ${module.name}/${name} failed:`, error)
					}
				},
				task.tz ? { tz: task.tz } : undefined,
			).unref()

			this.cronJobs.push({
				module: module.name,
				name,
				schedule: task.schedule,
				tz: task.tz,
				nextRun: null,
				job,
			})
			logger.debug(`⏰ Cron task ${module.name}/${name} scheduled (${task.schedule})`)
		}
	}

	private async loadEvents(module: ModuleType, moduleFilePath: string) {
		if (!this.eventsDomain) {
			logger.warn('EventsDomain not configured. Skipping events registration.')
			return
		}

		const eventsDir = join(dirname(moduleFilePath), 'events')
		try {
			for (const file of await this.listFiles(eventsDir, '**/*.ts')) {
				const eventFilePath = join(eventsDir, file)
				const eventModule = await this.importFile(eventFilePath)
				const baseName = basename(file)

				if (baseName === 'emit.ts') {
					this.registerEmitEvents(module, eventModule)
				} else {
					this.registerListenerEvents(module, eventModule)
				}
			}
		} catch (error) {
			if (this.isPathNotFoundError(error)) {
				return
			}
			throw error
		}
	}

	private registerEmitEvents(module: ModuleType, eventModule: Record<string, any>): void {
		if (!this.eventsDomain) {
			return
		}

		for (const [exportName, value] of Object.entries(eventModule)) {
			if (exportName === 'default' || exportName === 'EVENTS') {
				continue
			}
			if (exportName.endsWith('$Multiple')) {
				continue
			}
			if (typeof value === 'function') {
				continue
			}
			this.eventsDomain.registerEmitter(exportName, module.name)
		}
	}

	private registerListenerEvents(
		module: ModuleType,
		eventModule: Record<string, any>,
	): void {
		if (!this.eventsDomain) {
			return
		}

		const eventsConfig = eventModule.EVENTS
		const defaultHandler = eventModule.default

		if (typeof defaultHandler === 'function') {
			const config = this.resolveEventConfig(eventsConfig, 'default')
			const eventNames = this.resolveEventNamesFromConfig(config)
			if (eventNames.length) {
				const multiple = config?.multiple ?? false
				for (const eventName of eventNames) {
					this.eventsDomain.listen({ eventName, multiple }, defaultHandler, module.name)
				}
			}
		}

		for (const [exportName, exported] of Object.entries(eventModule)) {
			if (exportName === 'default' || exportName === 'EVENTS') {
				continue
			}
			if (typeof exported !== 'function') {
				continue
			}
			const config = this.resolveEventConfig(eventsConfig, exportName)
			const eventNames = this.resolveEventNamesFromConfig(config, exportName)
			const multiple = config?.multiple ?? Boolean(eventModule[`${exportName}$Multiple`])

			for (const eventName of eventNames) {
				this.eventsDomain.listen({ eventName, multiple }, exported, module.name)
			}
		}
	}

	private resolveEventConfig(
		eventsConfig: any,
		handlerName: string,
	): { eventName?: string | string[]; multiple?: boolean } | null {
		if (!eventsConfig) {
			return null
		}
		if (typeof eventsConfig === 'string' || Array.isArray(eventsConfig)) {
			return { eventName: eventsConfig }
		}
		if (typeof eventsConfig !== 'object') {
			return null
		}
		if ((eventsConfig.eventName || eventsConfig.events) && handlerName === 'default') {
			return {
				eventName: eventsConfig.eventName ?? eventsConfig.events,
				multiple: eventsConfig.multiple,
			}
		}
		const handlerConfig = eventsConfig[handlerName]
		if (!handlerConfig) {
			return null
		}
		if (typeof handlerConfig === 'string' || Array.isArray(handlerConfig)) {
			return { eventName: handlerConfig }
		}
		if (typeof handlerConfig === 'boolean') {
			return { multiple: handlerConfig }
		}
		if (typeof handlerConfig === 'object') {
			return {
				eventName: handlerConfig.eventName ?? handlerConfig.events,
				multiple: handlerConfig.multiple,
			}
		}
		return null
	}

	private resolveEventNamesFromConfig(
		config: { eventName?: string | string[] } | null,
		fallbackName?: string,
	): string[] {
		const eventNames = config?.eventName ?? fallbackName
		if (!eventNames) {
			return []
		}
		return Array.isArray(eventNames) ? eventNames : [eventNames]
	}

	setEventsDomain(eventsDomain: EventsDomain): this {
		this.eventsDomain = eventsDomain
		return this
	}

	private trackModule(collection: ModuleType[], module: ModuleType): void {
		if (
			collection.some(item => {
				return (
					item.name === module.name &&
					item.version === module.version &&
					item.type === module.type
				)
			})
		) {
			return
		}

		collection.push(module)
	}

	/** Cron tasks scheduled by `load()`, with their next fire time. */
	getCronJobs(): ModuleCronJob[] {
		return this.cronJobs.map(({ module, name, schedule, tz }) => ({
			module,
			name,
			schedule,
			tz,
			nextRun: Bun.cron.parse(schedule, Date.now(), tz ? { tz } : undefined),
		}))
	}

	/** Stops every cron task scheduled by `load()`. */
	stopCron(): void {
		for (const { job } of this.cronJobs.splice(0)) {
			job.stop()
		}
	}

	getControllers(): Controller[] {
		return this.controllers
	}

	getWebSocketControllers(): WebSocketController<any>[] {
		return this.webSocketControllers
	}

	getStaticRoutes(): StaticRoutes {
		return this.staticRoutes
	}

	getHooks(): TypeHook[] {
		return this.hooks
	}

	getSharedModules(): ModuleType[] {
		return this.sharedModules
	}

	getLoadedModules(): ModuleType[] {
		return [
			...Array.from(this.middlewareModules.values()).map(middleware => middleware.module),
			...this.sharedModules,
			...this.fullModules,
			...this.staticModules,
		]
	}

	getServices(): ServiceType[] {
		return this.services
	}

	getModels(): ModelType[] {
		return this.models
	}

	getTypes(): TypesType {
		return this.types
	}
}

function registerModuleStats(module: ModuleType): void {
	loadedModulesRegistry.set(getModuleKey(module), module)
}

function getModuleKey(module: ModuleType): string {
	return `${module.type}:${module.name}:${module.version}`
}
