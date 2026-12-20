import { describe, expect, test } from 'bun:test'
import { Res } from '../Response'
import { SSE, type TypeSSEventToSend } from '../SSE'
import {
	MarkdownStream,
	isSafeMarkdownUrl,
	markdownToANSI,
	markdownToHTML,
} from './index'

describe('markdownToHTML', () => {
	test('renders GFM: tables, task lists, strikethrough, code and autolinks', () => {
		const html = markdownToHTML(
			'# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n~~old~~ https://example.com\n\n```ts\nconst x = 1\n```',
		)
		expect(html).toContain('<h1>Title</h1>')
		expect(html).toContain('<td>1</td>')
		expect(html).toContain('type="checkbox"')
		expect(html).toContain('<del>old</del>')
		expect(html).toContain(
			'<a href="https://example.com" rel="nofollow noopener noreferrer">',
		)
		expect(html).toContain('<code class="language-ts">')
	})

	test('escapes raw HTML by default', () => {
		const html = markdownToHTML(
			'<script>alert(1)</script>\n\nhi <b onclick="x()">there</b>',
		)
		expect(html).not.toContain('<script>')
		expect(html).not.toContain('<b ')
		expect(html).toContain('&lt;script&gt;')
	})

	test('removes href from links with unsafe protocols', () => {
		const sources = [
			'[a](javascript:alert(1))',
			'[a](JAVASCRIPT:alert(1))',
			'[a](java&#x73;cript:alert(1))',
			'[a](\tjavascript:alert(1))',
			'[a](data:text/html,x)',
			'[a](vbscript:x)',
			'[ref]\n\n[ref]: javascript:alert(1)',
		]
		for (const source of sources) {
			const html = markdownToHTML(source)
			expect(html).toMatch(/<a>(a|ref)<\/a>/)
			expect(html.toLowerCase()).not.toContain('href')
		}
	})

	test('keeps relative links, fragments, mailto and does not add rel to them', () => {
		const html = markdownToHTML('[r](/docs?a=1&b=2) [h](#top) [m](mailto:a@b.co)')
		expect(html).toContain('<a href="/docs?a=1&amp;b=2">r</a>')
		expect(html).toContain('<a href="#top">h</a>')
		expect(html).toContain('href="mailto:a@b.co" rel=')
	})

	test('replaces unsafe images with their alt text', () => {
		expect(markdownToHTML('![pic](javascript:x)')).toBe('<p>pic</p>\n')
		expect(markdownToHTML('![a <b>](https://x.co/i.png)', { allowImages: false })).toBe(
			'<p>a &lt;b&gt;</p>\n',
		)
		expect(markdownToHTML('![pic](https://x.co/i.png)')).toContain(
			'<img src="https://x.co/i.png"',
		)
	})

	test('supports custom protocols, link target and rel', () => {
		const html = markdownToHTML('[t](tel:123) [w](https://x.co)', {
			allowedProtocols: ['https', 'tel:'],
			linkTarget: '_blank',
			linkRel: false,
		})
		expect(html).toContain('<a href="tel:123" target="_blank">t</a>')
		expect(html).toContain('<a href="https://x.co" target="_blank">w</a>')
	})

	test('allowHtml keeps trusted HTML and passes parser options', () => {
		expect(markdownToHTML('<div class="x">hi</div>', { allowHtml: true })).toContain(
			'<div class="x">hi</div>',
		)
		expect(markdownToHTML('## Hello', { headings: { ids: true } })).toContain(
			'<h2 id="hello">',
		)
	})
})

describe('isSafeMarkdownUrl', () => {
	test('classifies urls', () => {
		expect(isSafeMarkdownUrl('https://a.co')).toBe(true)
		expect(isSafeMarkdownUrl('/path')).toBe(true)
		expect(isSafeMarkdownUrl('//a.co')).toBe(true)
		expect(isSafeMarkdownUrl('java%73cript:x')).toBe(true)
		expect(isSafeMarkdownUrl(' javascript:x')).toBe(false)
		expect(isSafeMarkdownUrl('jav&#97;script:x')).toBe(false)
		expect(isSafeMarkdownUrl('ftp://a.co')).toBe(false)
		expect(isSafeMarkdownUrl('ftp://a.co', ['ftp'])).toBe(true)
	})
})

describe('markdownToANSI', () => {
	test('renders plain text without colors', () => {
		const out = markdownToANSI('# Hello\n\n**bold**', { colors: false })
		expect(out).toContain('Hello')
		expect(out).toContain('bold')
		expect(out).not.toContain('\u001b[')
	})
})

describe('MarkdownStream', () => {
	test('renders the accumulated document on each chunk', () => {
		const stream = new MarkdownStream()
		expect(stream.append('# Hel')).toBe('<h1>Hel</h1>\n')
		expect(stream.append('lo\n\n**b')).toBe('<h1>Hello</h1>\n<p>**b</p>\n')
		expect(stream.append('**')).toBe('<h1>Hello</h1>\n<p><strong>b</strong></p>\n')
		expect(stream.markdown).toBe('# Hello\n\n**b**')
		stream.reset()
		expect(stream.toHTML()).toBe('')
	})
})

describe('Res.markdown', () => {
	test('responds with safe HTML and utf-8 content type', async () => {
		const response = new Res({}).status(201).markdown('# Hola ñ\n\n<script>x</script>')
		expect(response.status).toBe(201)
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		const body = await response.text()
		expect(body).toContain('<h1>Hola ñ</h1>')
		expect(body).not.toContain('<script>')
	})
})

describe('SSE.sendMarkdown', () => {
	test('sends the rendered HTML as { html }', () => {
		const sse = new SSE(new Request('http://localhost/'))
		const sent: TypeSSEventToSend[] = []
		sse.send = (data: TypeSSEventToSend) => {
			sent.push(data)
		}
		sse.sendMarkdown('agent.answer', '**hi** <i>x</i>')
		expect(sent).toEqual([
			{
				eventName: 'agent.answer',
				eventPayload: { html: '<p><strong>hi</strong> &lt;i&gt;x&lt;/i&gt;</p>\n' },
			},
		])
	})
})
