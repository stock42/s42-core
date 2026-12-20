# ROUTECONTROLLERS

## Propósito

`RouteControllers` compone instancias de `Controller`, genera rutas nativas de
Bun, provee un matcher fallback, normaliza requests y ejecuta hooks globales.

## Constructor

```ts
const router = new RouteControllers(controllers)
```

- `controllers: Controller[]`

Con `ENABLE_CORE_STATS=true` o `1`, el constructor también inyecta
`GET /core/stats`, salvo que ya exista ese método/path exacto.

## API pública

### `getRoutes(hooks)`

Devuelve el objeto enviado a `Bun.serve({ routes })`.

Los métodos elegibles son `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS` y
`HEAD`.

- Los paths exactos y con `:param` se mapean uno a uno.
- Un único wildcard final como `/files/*` se mapea a `/files/*` de Bun más el
  exacto `/files`, conservando la semántica de prefijo de S42. `/*` se mapea a
  `/*` y `/`.
- El método `*` se expande a todos los métodos elegibles.
- Los controladores explícitos de método/path ganan sobre los lugares que llena
  un wildcard o un método `*`; Bun prefiere rutas exactas y `:param` sobre
  wildcards.
- Los lugares derivados de wildcards nunca chocan con archivos estáticos: una
  ruta estática exacta los reemplaza.
- Los paths con un wildcard antes del último segmento y el método no estándar
  `UPDATE` siguen en el matcher fallback.

### `getCallback(hooks)`

Devuelve el callback `fetch` fallback. Soporta segmentos exactos, `:params`,
wildcards y método `*`. El primer segmento `*` detiene la comparación y consume
el sufijo restante; no se verifican segmentos escritos después del wildcard.

Rutas sin match devuelven `404 Not Found` en texto plano. Excepciones del
matching fallback, parseo o dispatch se registran y se convierten en
`500 Internal Server Error` de texto plano.

## Request normalizado

Los callbacks reciben un objeto del framework, no el `Request` Web crudo:

```ts
{
	headers: Headers
	realIp: string
	ip: string | null
	cookies: Bun.CookieMap
	signal: AbortSignal
	setTimeout: (seconds: number) => void
	query: Record<string, string>
	body: Record<string, unknown>
	url: string
	method: string
	params: Record<string, string>
	formData: () => FormData
}
```

Detalles de parseo:

- Todo body no GET y no-form se lee y parsea como JSON sin importar el content
  type declarado; un body vacío o JSON inválido se convierte en `{}`.
- Formularios multipart y URL-encoded se parsean una vez y se exponen mediante
  `formData()`.
- Una falla al parsear form produce un `FormData` vacío.
- Los valores de query conservan `=`, decodifican percent escapes y, ante claves
  repetidas, prevalece el último valor. Las keys de query no se decodifican. Un
  percent escape inválido lanza y se convierte en el response fallback `500`.
- `realIp` usa la primera entrada de `x-forwarded-for`, luego `cf-connecting-ip`,
  luego la dirección del socket que da `server.requestIP()` de Bun y por último
  `::1`.
- `ip` es solo la dirección del socket (sin headers), o `null` si no se conoce.
- `cookies` es un `CookieMap` de Bun armado con el header `Cookie`. Las cookies
  que se setean o borran ahí (o con `res.setCookie()` / `res.deleteCookie()`)
  vuelven como headers `Set-Cookie`, también en redirects y rutas fallback.
- `signal` aborta cuando el cliente se desconecta; pasarlo a trabajo cancelable.
- `setTimeout(seconds)` cambia el idle timeout del servidor para este request
  (`server.timeout()` de Bun); `0` lo desactiva, por ejemplo para exportaciones
  largas.
- No se incluye el request crudo.

Confiar en headers de IP reenviados solamente detrás de un proxy controlado; si
no, usar `ip`.

## Hooks globales

Los hooks matchean método y path mediante segmentos exactos, `:param` o `*`.

Orden:

1. hooks `before` matcheados;
2. callback del controlador;
3. hooks `after` matcheados.

Semántica actual:

- Los hooks globales reciben el `Request` Web crudo, mientras los callbacks de
  controller reciben el objeto normalizado anterior. El argumento `res` del
  hook es el builder S42-Core `Res` en runtime aunque el contrato público actual
  `TypeHook` lo tipa como Web `Response`.
- El pipeline avanza automáticamente aunque un hook no llame a `next()`.
- Retornar un `Response` no corta ni reemplaza la respuesta de la ruta.
- Un error lanzado en `before` devuelve JSON. Si el error tiene un `status`
  numérico (400–599) se usa ese; si no, `401` cuando el mensaje coincide con
  token/auth/unauthorized/forbidden y `500` para los demás.

## Protección CSRF

`createCsrfHook({ secret, header?, methods?, path?, maxAge?, sessionId? })`
devuelve un hook global `before` basado en `Bun.CSRF` nativo. Los requests
`POST`, `PUT`, `PATCH` o `DELETE` (configurable con `methods`) deben mandar un
token válido en `x-csrf-token` (configurable con `header`); si no, la ruta
responde `403` (`CsrfError`).

```ts
import { createCsrfHook, generateCsrfToken } from 's42-core'

const secret = process.env.CSRF_SECRET!

await server.start({
	port: 3000,
	RouteControllers: router,
	hooks: [createCsrfHook({ secret, path: '/api/*' })],
})

// Entregar un token al cliente, por ejemplo desde un handler GET:
const token = generateCsrfToken({ secret, sessionId: session.id })
```

- Usar el mismo `secret` en todos los workers y reinicios.
- `sessionId` ata el token a una sesión o usuario; el hook lo recibe con su
  opción `sessionId(req)`.
- `verifyCsrfToken(token, options)` se exporta para flujos propios.
- Un error de `after` se registra y se conserva la respuesta del controlador.
- Los hooks `after` no pueden modificar el response ya construido.

## Headers default y CORS

Cada ruta despachada recibe headers no-cache fijos, CSP y:

```text
Access-Control-Allow-Origin: *
Access-Control-Allow-Credentials: true
Access-Control-Allow-Methods: GET,HEAD,PUT,PATCH,POST,DELETE
Access-Control-Allow-Headers: Accept, Authorization, Content-Type, X-Requested-With, Range, apikey, x-access-token
Access-Control-Expose-Headers: Content-Length
Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self';
```

No existe hoy una opción pública para configurar CORS. La combinación de
wildcard con credenciales no es adecuada para requests credencializados de
browser. Aplicar una política explícita de orígenes en un reverse proxy
confiable u otra frontera aprobada antes de publicar un servicio.

Un request `OPTIONS` matcheado devuelve `204`. Si antes no matchea una ruta
`OPTIONS` o wildcard, el fallback todavía puede devolver `404`.

## Ejemplo

```ts
import { Controller, RouteControllers, Server } from 's42-core'

const health = new Controller('GET', '/health', async (_req, res) => {
	return res.json({ ok: true })
})

const server = new Server()
await server.start({
	port: 3000,
	RouteControllers: new RouteControllers([health]),
	hooks: [
		{
			method: '*',
			path: '*',
			when: 'before',
			handle: (req, res, next) => {
				console.info(req.method, new URL(req.url).pathname)
				next(req, res)
			},
		},
	],
})
```
