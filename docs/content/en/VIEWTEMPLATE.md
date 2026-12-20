# VIEWTEMPLATE (INTERNAL)

## Public API status

`src/ViewTemplates` contains a small string template renderer, but
`ViewTemplates` is not exported by `src/index.ts` or the package export map.

There is no supported `s42-core/...` import for package consumers. This page is
repository-maintainer reference only.

## Internal API

```ts
ViewTemplates(
  templateFilePath: string,
  data: Record<string, unknown>,
): Promise<string>
```

Supported patterns:

- `{{key}}`
- nested paths such as `{{user.name}}`
- `{{#each list}} ... {{/each}}`
- `{{this.field}}` inside each blocks
- `{{{key}}}` and `{{{this.field}}}` for trusted raw HTML

## Repository-only example

```ts
import { ViewTemplates } from './src/ViewTemplates'

const html = await ViewTemplates('./views/users.html', {
	title: 'Operators',
	users: [{ name: 'Ada' }, { name: 'Linus' }],
})
```

Template:

```html
<h1>{{title}}</h1>
<ul>
	{{#each users}}
	<li>{{this.name}}</li>
	{{/each}}
</ul>
```

Missing paths render as an empty string.

## Security

Double-brace values are HTML-escaped with `Bun.escapeHTML()`, so `<`, `>`, `&`,
`"`, and `'` from users, external APIs, or databases render as text. Triple
braces (`{{{value}}}`, `{{{this.field}}}`) output raw HTML and must only carry
trusted content.

Escaping targets HTML text and quoted attribute values. It does not make values
safe inside `<script>`, `<style>`, unquoted attributes, or `href="javascript:…"`
URLs; validate those contexts separately.
