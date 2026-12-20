import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ViewTemplates } from './index'

const directory = await mkdtemp(join(tmpdir(), 's42-view-'))

afterAll(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function render(template: string, data: Record<string, unknown>): Promise<string> {
	const file = join(directory, `${Bun.randomUUIDv7()}.html`)
	await Bun.write(file, template)
	return ViewTemplates(file, data)
}

describe('ViewTemplates', () => {
	test('escapes values by default and renders nested paths', async () => {
		const html = await render('<h1>{{ user.name }}</h1><p>{{missing.path}}</p>', {
			user: { name: '<script>alert("x")</script>' },
		})
		expect(html).toBe('<h1>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</h1><p></p>')
	})

	test('renders trusted values raw with triple braces', async () => {
		const html = await render('<div>{{{body}}}</div>', { body: '<b>ok</b>' })
		expect(html).toBe('<div><b>ok</b></div>')
	})

	test('escapes each-block fields and supports raw fields', async () => {
		const html = await render(
			'<ul>{{#each users}}<li>{{this.name}}{{{this.badge}}}</li>{{/each}}</ul>',
			{
				users: [
					{ name: 'Ada & Co', badge: '<i>1</i>' },
					{ name: '<b>', badge: '' },
				],
			},
		)
		expect(html).toBe('<ul><li>Ada &amp; Co<i>1</i></li><li>&lt;b&gt;</li></ul>')
	})
})
