# MARKDOWN

## Purpose

`markdownToHTML`, `markdownToANSI`, and `MarkdownStream` convert Markdown with
Bun's native `Bun.markdown` renderer. No dependency is added. The main use case
is rendering answers from LLM agents, which usually reply in Markdown.

`markdownToHTML` is **safe by default** because agent output is untrusted: a
prompt injection can make an agent emit `<script>` tags, event-handler
attributes, or `javascript:` links.

## API

```ts
import {
	markdownToHTML,
	markdownToANSI,
	MarkdownStream,
	isSafeMarkdownUrl,
	DEFAULT_MARKDOWN_PROTOCOLS,
} from 's42-core'
```

- `markdownToHTML(markdown, options?): string` returns an HTML fragment.
- `markdownToANSI(markdown, theme?): string` returns a terminal string (wraps
  `Bun.markdown.ansi`). Pass `{ colors: false }` for plain text.
- `new MarkdownStream(options?)` accumulates streamed chunks:
  `append(chunk): string`, `toHTML(): string`, `markdown`, `reset()`.
- `isSafeMarkdownUrl(url, protocols?): boolean` applies the same URL check.
- `Res.markdown(markdown, options?)` responds with `text/html; charset=utf-8`.
- `SSE.sendMarkdown(eventName, markdown, options?)` sends `{ html }`.

## Example

```ts
import { Controller, markdownToHTML } from 's42-core'

const answer = new Controller('POST', '/agent/answer', async (req, res) => {
	const markdown = await agent.run(req.body.prompt)
	return res.markdown(markdown)
})

const html = markdownToHTML('# Hello\n\n- [x] done', { linkTarget: '_blank' })
```

## Default behavior

- GFM tables, strikethrough, task lists, and autolinks are enabled.
- Raw HTML blocks and spans are escaped (`noHtmlBlocks`, `noHtmlSpans`).
- Links whose protocol is not in `allowedProtocols` keep their text but lose
  `href`. The check decodes HTML entities and ignores control characters and
  whitespace, so `JAVASCRIPT:`, `java&#x73;cript:`, and `\tjavascript:` are
  all blocked. Relative URLs and fragments are allowed.
- Images with an unsafe `src` are replaced by their alt text.
- Links with an absolute URL get `rel="nofollow noopener noreferrer"`.

## Options

`MarkdownHTMLOptions` accepts every `Bun.markdown.Options` field (`headings`,
`hardSoftBreaks`, `latexMath`, `wikiLinks`, ...) plus:

| Option             | Default                          | Effect                                                    |
| ------------------ | -------------------------------- | --------------------------------------------------------- |
| `allowHtml`        | `false`                          | Keep raw HTML and skip URL filtering. Trusted input only. |
| `allowedProtocols` | `['http:', 'https:', 'mailto:']` | Protocols allowed in `href` and `src`.                    |
| `allowImages`      | `true`                           | When `false`, every image becomes its alt text.           |
| `linkRel`          | `'nofollow noopener noreferrer'` | `rel` for absolute links. `false` leaves links untouched. |
| `linkTarget`       | none                             | `target` for absolute links, for example `'_blank'`.      |

## Streaming agent output

`Bun.markdown` renders whole documents, so a stream re-renders everything
received so far on every chunk:

```ts
import { MarkdownStream, SSE } from 's42-core'

const stream = new SSE(request)
const markdown = new MarkdownStream()

for await (const token of agent.stream(prompt)) {
	stream.send({ eventName: 'answer', eventPayload: { html: markdown.append(token) } })
}
```

The client replaces the previous HTML with each new payload. Unclosed syntax
(for example `**b`) renders as text until the closing token arrives.

## Notes

- Images from untrusted sources can be used for tracking or data exfiltration
  through the URL. Use `allowImages: false` when the agent can see sensitive
  data.
- Output is an HTML fragment. Add your own layout and CSS.
- `markdownToHTML` is synchronous. URL filtering uses Bun's `HTMLRewriter` on
  the renderer's own output.
