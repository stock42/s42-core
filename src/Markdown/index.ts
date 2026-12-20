/**
 * Markdown helpers built on Bun's native `Bun.markdown` renderer.
 *
 * `markdownToHTML` is safe by default: raw HTML in the source is escaped and
 * link/image URLs are limited to an allowlist of protocols. This makes it
 * suitable for content that is not trusted, such as answers produced by LLM
 * agents (which can be steered by prompt injection).
 */

export type MarkdownParserOptions = Bun.markdown.Options

export type MarkdownHTMLOptions = MarkdownParserOptions & {
	/**
	 * Keep raw HTML from the source and skip URL filtering. Only use it for
	 * trusted content. Default: `false`.
	 */
	allowHtml?: boolean
	/**
	 * Protocols allowed in link `href` and image `src`. Relative URLs and
	 * fragments are always allowed. Default: `['http:', 'https:', 'mailto:']`.
	 */
	allowedProtocols?: string[]
	/**
	 * Render images. When `false`, images are replaced by their alt text.
	 * Default: `true`.
	 */
	allowImages?: boolean
	/**
	 * `rel` attribute added to links with an absolute URL. Pass `false` to
	 * leave links untouched. Default: `'nofollow noopener noreferrer'`.
	 */
	linkRel?: string | false
	/** `target` attribute added to links with an absolute URL, e.g. `'_blank'`. */
	linkTarget?: string
}

export type MarkdownANSIOptions = Bun.markdown.AnsiTheme

export const DEFAULT_MARKDOWN_PROTOCOLS: readonly string[] = Object.freeze([
	'http:',
	'https:',
	'mailto:',
])

const DEFAULT_LINK_REL = 'nofollow noopener noreferrer'

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	colon: ':',
	tab: '\t',
	newline: '\n',
}

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (match, entity: string) => {
		if (entity[0] === '#') {
			const code =
				entity[1] === 'x' || entity[1] === 'X' ?
					Number.parseInt(entity.slice(2), 16)
				:	Number.parseInt(entity.slice(1), 10)
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ?
					String.fromCodePoint(code)
				:	''
		}
		return NAMED_ENTITIES[entity.toLowerCase()] ?? match
	})
}

function normalizeProtocol(protocol: string): string {
	const lower = protocol.trim().toLowerCase()
	return lower.endsWith(':') ? lower : `${lower}:`
}

function getProtocol(url: string): string | null {
	// Browsers ignore ASCII control characters and whitespace inside schemes.
	// eslint-disable-next-line no-control-regex
	const cleaned = decodeEntities(url).replace(/[\u0000-\u0020\u007f]+/g, '')
	const match = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned)
	return match ? `${match[1]!.toLowerCase()}:` : null
}

/**
 * Returns `true` when `url` is relative (path, query or fragment) or uses one
 * of the allowed protocols.
 */
export function isSafeMarkdownUrl(
	url: string,
	allowedProtocols: readonly string[] = DEFAULT_MARKDOWN_PROTOCOLS,
): boolean {
	const protocol = getProtocol(url)
	if (protocol === null) return true
	return allowedProtocols.some(allowed => normalizeProtocol(allowed) === protocol)
}

function isAbsoluteUrl(url: string): boolean {
	return getProtocol(url) !== null || url.startsWith('//')
}

/**
 * Converts Markdown to an HTML fragment with `Bun.markdown.html`.
 *
 * GFM tables, strikethrough, task lists and autolinks are enabled. Unless
 * `allowHtml` is `true`, raw HTML is escaped, links with a protocol outside
 * `allowedProtocols` lose their `href`, and unsafe images become alt text.
 */
export function markdownToHTML(
	markdown: string,
	options: MarkdownHTMLOptions = {},
): string {
	const {
		allowHtml = false,
		allowedProtocols = DEFAULT_MARKDOWN_PROTOCOLS,
		allowImages = true,
		linkRel = DEFAULT_LINK_REL,
		linkTarget,
		...parserOptions
	} = options

	const html = Bun.markdown.html(String(markdown ?? ''), {
		autolinks: true,
		...parserOptions,
		...(allowHtml ? {} : { noHtmlBlocks: true, noHtmlSpans: true }),
	})

	if (allowHtml) return html

	return new HTMLRewriter()
		.on('a[href]', {
			element(element) {
				const href = element.getAttribute('href') ?? ''
				if (!isSafeMarkdownUrl(href, allowedProtocols)) {
					element.removeAttribute('href')
					return
				}
				if (isAbsoluteUrl(href)) {
					if (linkRel) element.setAttribute('rel', linkRel)
					if (linkTarget) element.setAttribute('target', linkTarget)
				}
			},
		})
		.on('img', {
			element(element) {
				const src = element.getAttribute('src') ?? ''
				if (!allowImages || !isSafeMarkdownUrl(src, allowedProtocols)) {
					const alt = decodeEntities(element.getAttribute('alt') ?? '')
					element.replace(alt, { html: false })
				}
			},
		})
		.transform(html)
}

/**
 * Converts Markdown to a terminal string with `Bun.markdown.ansi`, useful for
 * logs and CLIs. Pass `{ colors: false }` for plain text.
 */
export function markdownToANSI(markdown: string, options?: MarkdownANSIOptions): string {
	return Bun.markdown.ansi(String(markdown ?? ''), options)
}

/**
 * Accumulates streamed Markdown chunks (for example tokens from an LLM) and
 * renders the full document so far on every `append`.
 */
export class MarkdownStream {
	private buffer = ''

	constructor(private readonly options: MarkdownHTMLOptions = {}) {}

	/** Adds a chunk and returns the HTML of everything received so far. */
	public append(chunk: string): string {
		this.buffer += chunk
		return this.toHTML()
	}

	/** HTML of everything received so far. */
	public toHTML(): string {
		return markdownToHTML(this.buffer, this.options)
	}

	/** Markdown received so far. */
	public get markdown(): string {
		return this.buffer
	}

	public reset(): void {
		this.buffer = ''
	}
}
