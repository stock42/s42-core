import { logger } from '../Logger'
import { markdownToHTML, type MarkdownHTMLOptions } from '../Markdown'

export type TypeSSEventToSend = {
	eventName: string
	eventPayload: Record<string, any>
}

export class SSE {
	private response: Response
	private readonly uuid: string
	private localID: number = 0
	private controller: ReadableStreamDirectController | null = null

	constructor(req: Request) {
		this.uuid = crypto.randomUUID()

		const signal = req.signal
		this.response = new Response(
			new ReadableStream({
				type: 'direct',
				// The stream stays open until the client disconnects (request signal
				// aborts). We flush once per second so buffered events are pushed
				// promptly; this interval also acts as the keep-alive heartbeat.
				// Arrow fn keeps `this` bound to the SSE instance.
				pull: async (controller: ReadableStreamDirectController) => {
					this.controller = controller
					while (!signal?.aborted) {
						await controller.flush()
						await Bun.sleep(1000)
					}
					controller.close()
				},
			}),
			{ status: 200, headers: { 'Content-Type': 'text/event-stream' } },
		)
	}

	public getResponse(): Response {
		return this.response
	}

	private sendSSEMessage(data: string) {
		return this?.controller?.write(data)
	}

	public getUUID(): string {
		return this.uuid
	}

	public send(data: TypeSSEventToSend): void {
		const formattedData = this.formatEvent(data)
		try {
			this.sendSSEMessage(formattedData)
		} catch (error) {
			logger.error('Error sending SSE data:', error)
		}
	}

	/**
	 * Renders Markdown with `markdownToHTML` (safe by default) and sends it as
	 * `{ html }`. For token streams, keep a `MarkdownStream` and send its
	 * accumulated output on every chunk.
	 */
	public sendMarkdown(
		eventName: string,
		markdown: string,
		options?: MarkdownHTMLOptions,
	): void {
		this.send({ eventName, eventPayload: { html: markdownToHTML(markdown, options) } })
	}

	public close(): void {
		try {
			this.controller?.close()
		} catch (error) {
			logger.error('Error closing SSE connection:', error)
		}
	}

	private formatEvent(data: TypeSSEventToSend): string {
		return `id: ${this.localID++}\nevent: ${data.eventName}\ndata: ${JSON.stringify(
			data.eventPayload,
		)}\n\n`
	}
}
