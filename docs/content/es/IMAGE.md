# IMAGE (`ImageProcessor`)

## Propósito

`ImageProcessor` es la capa del framework sobre la API nativa de imágenes de
Bun, [`Bun.Image`](https://bun.sh/docs/runtime/image) (Bun 1.5+). Decodifica,
redimensiona, rota, espeja, ajusta y vuelve a codificar imágenes dentro del
proceso de Bun, sin add-ons nativos como Sharp.

Sobre `Bun.Image` agrega:

- defaults seguros para input no confiable (`maxPixels` 40 MP, orientación
  EXIF automática);
- un único objeto declarativo de transformación en lugar de llamadas
  encadenadas;
- fallback automático cuando la plataforma no puede codificar el formato pedido
  (AVIF/HEIC en Linux caen a WebP);
- negociación por `Accept` (`avif` → `webp` → `jpeg`);
- parseo de query string con límites de tamaño para endpoints públicos;
- helpers de `Response`, incluido `res.image()` en controllers;
- mapeo de errores de imagen a status HTTP.

## API

```ts
import { ImageProcessor, ImageError, isImageError, getImageErrorStatus } from 's42-core'
```

| Método                                                                  | Devuelve                      |
| ----------------------------------------------------------------------- | ----------------------------- |
| `ImageProcessor.load(input, loadOptions?)`                              | `Bun.Image` lazy              |
| `ImageProcessor.metadata(input, loadOptions?)`                          | `{ width, height, format }`   |
| `ImageProcessor.pipeline(input, transform?, loadOptions?)`              | `Bun.Image` lazy              |
| `ImageProcessor.transform(input, transform?, loadOptions?)`             | `ImageResult`                 |
| `ImageProcessor.toBlob(input, transform?, loadOptions?)`                | `Blob` con `type` MIME        |
| `ImageProcessor.toResponse(input, transform?, response?, load?)`        | `Response`                    |
| `ImageProcessor.write(input, destination, transform?, load?)`           | bytes escritos                |
| `ImageProcessor.dataUrl(input, transform?, loadOptions?)`               | URL `data:`                   |
| `ImageProcessor.placeholder(input, loadOptions?)`                       | LQIP borroso como URL `data:` |
| `ImageProcessor.negotiateFormat(accept, options?)`                      | formato de salida             |
| `ImageProcessor.parseQuery(query, limits?)`                             | `ImageTransformOptions`       |
| `ImageProcessor.parseFormat(value)`                                     | formato o `null`              |
| `ImageProcessor.mimeType(format)`                                       | tipo MIME                     |
| `ImageProcessor.canEncode(format)`                                      | `boolean`                     |
| `ImageProcessor.isAvailable()`                                          | `boolean`                     |
| `ImageProcessor.configure(defaults)` / `ImageProcessor.defaults`        | defaults globales             |
| `res.image(input, transform?, { cacheControl, maxPixels, autoOrient })` | `Promise<Response>`           |

### Input

`input` es cualquier cosa que acepte `new Bun.Image()`, o un `Bun.Image`
existente:

- un path de archivo (se lee del disco; nunca pases strings no confiables);
- `ArrayBuffer`, `Buffer` o cualquier typed array;
- un `Blob`, incluidos `Bun.file()`, `Bun.s3.file()` y el `File` de
  `formData()`.

El formato se detecta por los bytes, no por la extensión ni por el
`Content-Type`.

### Opciones de carga

| Opción       | Default    | Significado                                                      |
| ------------ | ---------- | ---------------------------------------------------------------- |
| `maxPixels`  | 40 000 000 | Rechaza si `width * height` es mayor, antes de decodificar.      |
| `autoOrient` | `true`     | Aplica la orientación EXIF de JPEG antes de cualquier operación. |

El default propio de Bun es de unos 268 MP (compatible con Sharp), lo que puede
reservar más de 1 GB para un solo decode. S42-Core lo baja para uso en
servidor. Se cambia por llamada o globalmente:

```ts
ImageProcessor.configure({ maxPixels: 25_000_000, maxDimension: 2048 })
```

`configure()` también acepta `autoOrient`, `maxDimension` (límite default de
`parseQuery`, 4096) y `fallbackFormat` (default `'webp'`; `false` desactiva el
fallback).

### Opciones de transformación

| Opción                        | Significado                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `width`, `height`             | Tamaño destino. Con un solo lado se mantiene la proporción.                                                                 |
| `fit`                         | `'inside'` (default con ambos lados) o `'fill'`.                                                                            |
| `withoutEnlargement`          | Nunca agrandar.                                                                                                             |
| `filter`                      | `lanczos3` (default de Bun), `lanczos2`, `mitchell`, `cubic`, `mks2013`, `mks2021`, `bilinear`, `linear`, `box`, `nearest`. |
| `rotate`                      | Grados en sentido horario, múltiplos de 90 (se aceptan negativos).                                                          |
| `flip` / `flop`               | Espejo vertical / horizontal.                                                                                               |
| `brightness`                  | `1` sin cambios.                                                                                                            |
| `saturation`                  | `0` escala de grises, `1` sin cambios, `>1` más saturación.                                                                 |
| `format`                      | `jpeg`, `png`, `webp`, `avif`, `heic`. Sin él: formato de origen.                                                           |
| `quality`                     | 1–100 para encoders con pérdida.                                                                                            |
| `lossless`                    | WebP sin pérdida.                                                                                                           |
| `progressive`                 | JPEG progresivo.                                                                                                            |
| `maxBytes`                    | Solo JPEG: baja la calidad hasta que la salida entre.                                                                       |
| `compressionLevel`            | Nivel zlib de PNG, 0–9.                                                                                                     |
| `palette`, `colors`, `dither` | PNG indexado.                                                                                                               |
| `fallbackFormat`              | Formato si `format` no se puede codificar acá. Default `webp`.                                                              |

Las operaciones corren en este orden: orientación EXIF, `rotate`, `flip`,
`flop`, resize, `brightness`/`saturation`, encode. Nada se decodifica hasta que
corre un método terminal.

`transform()` devuelve:

```ts
type ImageResult = {
	bytes: Uint8Array
	format: string // el formato realmente producido (después de un fallback)
	mimeType: string
	width: number
	height: number
	size: number
}
```

## Ejemplos

### Endpoint de imágenes con resize y negociación de formato

```ts
import { Controller, ImageProcessor, getImageErrorStatus } from 's42-core'

export default new Controller('GET', '/images/:name', async (req, res) => {
	const { params, query, headers } = req as {
		params: Record<string, string>
		query: Record<string, string>
		headers: Headers
	}

	// Nunca armes paths con input sin validar.
	if (!/^[a-z0-9-]+\.(jpe?g|png|webp)$/.test(params.name ?? '')) {
		return res.status(400).json({ error: 'invalid name' })
	}

	try {
		const options = ImageProcessor.parseQuery(query, { maxWidth: 2000, maxHeight: 2000 })
		options.format ??= ImageProcessor.negotiateFormat(headers)
		res.setHeader('Vary', 'Accept')
		return await res.image(Bun.file(`./storage/images/${params.name}`), options, {
			cacheControl: 'public, max-age=86400',
		})
	} catch (error) {
		return res
			.status(getImageErrorStatus(error))
			.json({ error: (error as Error).message })
	}
})
```

`GET /images/hero.jpg?w=800&q=75` devuelve un AVIF o WebP de 800 px de ancho,
según el navegador y la plataforma.

`parseQuery()` acepta `w`/`width`, `h`/`height`, `fit` (`inside`, `contain`,
`fill`), `q`/`quality`, `format`/`fm` (acepta `jpg`), `rotate`, `flip`, `flop`,
`lossless` y `progressive`. Anchos y altos sobre el límite, formatos
desconocidos y valores mal formados lanzan `ImageError` con código
`ERR_IMAGE_INVALID_OPTIONS`. Las claves desconocidas se ignoran.

### Subir, validar y guardar miniaturas

```ts
import { Controller, ImageProcessor, getImageErrorStatus } from 's42-core'

export default new Controller('POST', '/avatars', async (req, res) => {
	const form = (req as { formData: () => FormData }).formData()
	const file = form.get('avatar')
	if (!(file instanceof Blob)) return res.status(400).json({ error: 'avatar required' })

	try {
		const { width, height, format } = await ImageProcessor.metadata(file, {
			maxPixels: 4096 * 4096,
		})
		const id = Bun.randomUUIDv7()
		await ImageProcessor.write(file, `./storage/avatars/${id}.webp`, {
			width: 256,
			height: 256,
			format: 'webp',
			quality: 80,
		})
		const placeholder = await ImageProcessor.placeholder(file)
		return res.status(201).json({ id, source: { width, height, format }, placeholder })
	} catch (error) {
		return res
			.status(getImageErrorStatus(error))
			.json({ error: (error as Error).message })
	}
})
```

`write()` acepta todos los destinos de `Bun.write`: un path, `Bun.file()`,
`Bun.s3.file()` o un file descriptor.

### Sin controller

```ts
const result = await ImageProcessor.transform('./photo.jpg', {
	width: 1200,
	format: 'jpeg',
	quality: 90,
	maxBytes: 300_000,
})
await Bun.write('./photo-1200.jpg', result.bytes)
```

Usá `ImageProcessor.pipeline()` o `ImageProcessor.load()` para seguir trabajando
con el objeto `Bun.Image` crudo (por ejemplo para llamar a `metadata()` o a un
terminal por tu cuenta).

## Errores

Los errores de `Bun.Image` traen un `code`. `isImageError()` los reconoce, igual
que a `ImageError` (opciones inválidas). `getImageErrorStatus()` los mapea:

| Código                         | HTTP |
| ------------------------------ | ---- |
| `ERR_IMAGE_INVALID_OPTIONS`    | 400  |
| `ERR_IMAGE_FORMAT_UNSUPPORTED` | 406  |
| `ERR_IMAGE_TOO_MANY_PIXELS`    | 413  |
| `ERR_IMAGE_UNKNOWN_FORMAT`     | 415  |
| `ERR_IMAGE_DECODE_FAILED`      | 415  |
| cualquier otro                 | 500  |

`ERR_IMAGE_FORMAT_UNSUPPORTED` llega al llamador solo cuando `fallbackFormat`
es `false`; si no, la salida cae a WebP.

## Soporte por plataforma

| Capacidad         | Linux | macOS   | Windows                      |
| ----------------- | ----- | ------- | ---------------------------- |
| JPEG / PNG / WebP | sí    | sí      | sí                           |
| Decode GIF / BMP  | sí    | sí      | sí                           |
| Decode TIFF       | no    | sí      | sí                           |
| HEIC / AVIF       | no    | sí (SO) | sí (extensiones de la Store) |

`ImageProcessor.canEncode()` informa AVIF/HEIC como no disponibles en Linux, y
`negotiateFormat()` los saltea ahí por default. En macOS, codificar AVIF además
necesita un encoder AV1 del sistema (Apple Silicon M3+); el fallback automático
a WebP cubre las máquinas sin él.

## Notas

- Requiere Bun 1.5 o superior (`engines.bun` es `>=1.5.0`).
- El uso de memoria es de unos 4 bytes por píxel decodificado. Mantené
  `maxPixels` bajo para uploads no confiables.
- Los paths en string se leen del filesystem. Validá los nombres antes de armar
  paths, como en los ejemplos.
- `toResponse()` y `res.image()` codifican antes de responder y setean
  `Content-Type` y `Content-Length`. Agregá `Vary: Accept` cuando el formato se
  negocia.
- `Bun.Image.fromClipboard()` y `Bun.Image.backend` no están envueltos; usá
  `Bun.Image` directamente para esas funciones orientadas a escritorio.
