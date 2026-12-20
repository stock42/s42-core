# MARKDOWN

## Propósito

`markdownToHTML`, `markdownToANSI` y `MarkdownStream` convierten Markdown con
el renderer nativo `Bun.markdown`. No agregan dependencias. El caso principal
es mostrar respuestas de agentes LLM, que suelen responder en Markdown.

`markdownToHTML` es **seguro por defecto** porque la salida de un agente no es
de confianza: un prompt injection puede hacer que el agente emita tags
`<script>`, atributos de eventos o links `javascript:`.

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

- `markdownToHTML(markdown, options?): string` devuelve un fragmento HTML.
- `markdownToANSI(markdown, theme?): string` devuelve texto para terminal
  (envuelve `Bun.markdown.ansi`). Con `{ colors: false }` sale texto plano.
- `new MarkdownStream(options?)` acumula chunks de un stream:
  `append(chunk): string`, `toHTML(): string`, `markdown`, `reset()`.
- `isSafeMarkdownUrl(url, protocols?): boolean` aplica el mismo chequeo de URL.
- `Res.markdown(markdown, options?)` responde con `text/html; charset=utf-8`.
- `SSE.sendMarkdown(eventName, markdown, options?)` envía `{ html }`.

## Ejemplo

```ts
import { Controller, markdownToHTML } from 's42-core'

const answer = new Controller('POST', '/agent/answer', async (req, res) => {
	const markdown = await agent.run(req.body.prompt)
	return res.markdown(markdown)
})

const html = markdownToHTML('# Hola\n\n- [x] listo', { linkTarget: '_blank' })
```

## Comportamiento por defecto

- Tablas GFM, tachado, task lists y autolinks activados.
- El HTML crudo (bloques y spans) se escapa (`noHtmlBlocks`, `noHtmlSpans`).
- Los links cuyo protocolo no está en `allowedProtocols` conservan el texto
  pero pierden el `href`. El chequeo decodifica entidades HTML e ignora
  caracteres de control y espacios, así que `JAVASCRIPT:`, `java&#x73;cript:`
  y `\tjavascript:` quedan bloqueados. URLs relativas y fragmentos se permiten.
- Las imágenes con `src` inseguro se reemplazan por su texto alternativo.
- Los links con URL absoluta reciben `rel="nofollow noopener noreferrer"`.

## Opciones

`MarkdownHTMLOptions` acepta todos los campos de `Bun.markdown.Options`
(`headings`, `hardSoftBreaks`, `latexMath`, `wikiLinks`, ...) y además:

| Opción             | Default                          | Efecto                                                        |
| ------------------ | -------------------------------- | ------------------------------------------------------------- |
| `allowHtml`        | `false`                          | Conserva el HTML crudo y no filtra URLs. Solo contenido fiel. |
| `allowedProtocols` | `['http:', 'https:', 'mailto:']` | Protocolos permitidos en `href` y `src`.                      |
| `allowImages`      | `true`                           | Con `false`, toda imagen pasa a ser su texto alternativo.     |
| `linkRel`          | `'nofollow noopener noreferrer'` | `rel` de links absolutos. `false` no toca los links.          |
| `linkTarget`       | ninguno                          | `target` de links absolutos, por ejemplo `'_blank'`.          |

## Streaming de respuestas de agentes

`Bun.markdown` renderiza documentos completos, así que en un stream se
re-renderiza todo lo recibido en cada chunk:

```ts
import { MarkdownStream, SSE } from 's42-core'

const stream = new SSE(request)
const markdown = new MarkdownStream()

for await (const token of agent.stream(prompt)) {
	stream.send({ eventName: 'answer', eventPayload: { html: markdown.append(token) } })
}
```

El cliente reemplaza el HTML anterior con cada payload. La sintaxis sin cerrar
(por ejemplo `**b`) se muestra como texto hasta que llega el cierre.

## Notas

- Las imágenes de fuentes no confiables pueden usarse para tracking o para
  exfiltrar datos por la URL. Usá `allowImages: false` cuando el agente ve
  datos sensibles.
- La salida es un fragmento HTML. El layout y el CSS van por tu cuenta.
- `markdownToHTML` es sincrónico. El filtrado de URLs usa `HTMLRewriter` de Bun
  sobre la salida del propio renderer.
