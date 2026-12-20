# CLUSTER

## Propósito

`Cluster` inicia múltiples procesos worker de Bun mediante `Bun.spawn` y los
conecta por IPC.

## Constructor

```ts
import { Cluster } from 's42-core'

const cluster = new Cluster({
	name: 'api',
	maxCPU: 4,
	watchMode: false,
	args: [],
})
```

- `name: string`
- `maxCPU?: number` (limitado por `navigator.hardwareConcurrency`)
- `watchMode?: boolean`
- `args?: string[]` (se insertan como argumentos Bun antes de `--watch` y el archivo)
- `restartOnExit?: boolean` (default `true`)
- `maxRestarts?: number` (default `5` por slot de worker y ventana)
- `restartWindowMs?: number` (default `60000`)
- `restartDelayMs?: number` (default `500`; se duplica en cada reinicio
  consecutivo, con tope de 30 s)

Pasar un entero positivo en `maxCPU`. Omitirlo o usar el valor falsy `0`
selecciona todos los CPUs disponibles; el constructor no valida valores
negativos, fraccionales o no finitos antes de usarlos como longitud de array.

## API

- `start(file, fallback): void`
- `stop(signal = 'SIGTERM'): Promise<void>` mata todos los workers, desactiva
  los reinicios y resuelve cuando terminaron
- `onWorkerMessage(callback): void`
- `sendMessageToWorkers(message): void`
- `getCurrentFile(): string`
- `getCurrentWorkers(): Array<Subprocess>`

`start()` evita iniciar un segundo conjunto mientras los workers registrados
conserven PID. El fallback recibe errores sincrónicos de setup.

## Entorno del worker

Cada worker recibe:

- `S42_WORKER_INDEX`: número de slot de `0` a `maxCPU - 1` (se conserva al
  reiniciar);
- `S42_WORKER_COUNT`: cantidad de slots;
- `S42_CLUSTER_NAME`: el `name` del cluster.

Las tareas cron de módulos con `workers: 'first'` corren solo donde
`S42_WORKER_INDEX` es `0`.

## Reinicios

Un worker que termina mientras el cluster corre se reinicia en el mismo slot
después de `restartDelayMs`, duplicando la espera en cada reinicio consecutivo
hasta 30 s. Tras `maxRestarts` salidas dentro de `restartWindowMs`, el slot queda
caído y se registra un error. `stop()`, `SIGINT` y `SIGTERM` desactivan los
reinicios.

## Contrato IPC

Los workers se lanzan con la serialización IPC `advanced` de Bun. El padre envía
comandos estructurados `{ s42: 'command', command, message }`:

- `start`
- `setName`
- `sendMessageToCluster`

`server.sendMessageToWorkers(message)` envía `{ s42: 'broadcast', message }` y el
padre lo reenvía a todos los workers vivos. Un string con el prefijo legacy
`>>.<<|` sigue aceptándose. Los demás mensajes se entregan a callbacks
registrados con `onWorkerMessage()`. Los workers también aceptan los comandos
legacy en string JSON.

Los helpers del lado worker viven en `Server`.

## Ejemplo

```ts
const cluster = new Cluster({ name: 's42-api', maxCPU: 2 })

cluster.onWorkerMessage(message => {
	console.info('worker:', message)
})

cluster.start('./modules/server.ts', error => {
	console.error('cluster setup failed', error)
})
```

El server del worker debe usar `clustering: true` para que Bun habilite
`reusePort`.

## Comportamiento WebSocket

Con WebSockets nativos, cada conexión aceptada pertenece al worker que realizó
el upgrade. Son locales al proceso:

- el registro de sockets activos y `pendingWebSockets`;
- suscripciones y `subscriberCount(topic)`;
- `ws.publish()` y `server.publish()`;
- `closeWebSockets()` y los campos WebSocket de `CoreStats`.

`reusePort` distribuye conexiones nuevas entre workers en deployments Linux
soportados; Bun ignora esa opción en macOS y Windows. No convierte el pub/sub
nativo en un bus multiproceso.

Para rooms entre workers u hosts, entregar un evento Redis, SQS o
`EventsDomain` externo a cada worker y llamar su `server.publish()` local. La
aplicación debe evitar loops y definir orden, retries y garantías de entrega.
S42-Core no instala ese bridge implícitamente.

Ver [WEBSOCKETS](./WEBSOCKETS.es.md) para el contrato completo.

## Shutdown y límites actuales

El proceso padre instala handlers one-time para `SIGINT` y `SIGTERM` y mata los
workers registrados al recibir cualquiera de esas señales.

Límites actuales:

- no coordina readiness ni health;
- no ofrece rolling restart;
- stdout/stderr/stdin de workers heredan los del padre.
- Bun 1.5 escribe cada mensaje IPC al instante, lo que vuelve más lentas las
  ráfagas grandes que en 1.4; agrupar el tráfico de alto volumen en vez de
  mandar un mensaje por ítem.

Agregar supervisión externa, readiness checks y política de load balancer para
alta disponibilidad en producción.
