---
title: Workspace HTTP
description: Envía solicitudes HTTP, WebSocket y SSE, encadena variables por entorno, valida respuestas y consulta JSON o CSV en SQL.
order: 4
section: workspaces
keywords: [http, api, rest, curl, postman, har, websocket, sse, variables, entornos, pruebas, snapshots, puente sql]
---

Abre el workspace HTTP con `Cmd/Ctrl+Shift+K` (o **Nuevo → HTTP** en Start). Construye solicitudes REST, GraphQL, WebSocket (`ws://` / `wss://`) y Server-Sent Events junto a tu código sin cambiar de herramienta.

## Crear e importar solicitudes

- **Inicio rápido:** En una solicitud vacía puedes elegir **GET a JSON response**, **POST a JSON body** o pegar un comando `cURL` directo en el campo de URL para llenar método, headers y body automáticamente.
- **Importar colecciones:** Usa **Importar desde Postman o cURL** al pie de la lista de solicitudes, o arrastra un archivo `.har` o `.json` de Postman a cualquier parte de la ventana. Los headers de autenticación y cookies sensibles se vacían al importar.
- **Sincronización `.lingua/` para Git:** Con una carpeta de proyecto abierta, exporta e importa solicitudes sin secretos (`.lingua/http/*.json`) desde el panel de solicitudes o la Paleta de Comandos para versionar colecciones con tu equipo sin filtrar tokens.

## Variables, entornos y encadenamiento

Lingua resuelve `{{variable}}` en tres niveles con prioridad estricta:

1. **Solicitud (pestaña `Vars`)** — tiene prioridad sobre todo lo demás en esa solicitud.
2. **Entorno activo** — por ejemplo `dev`, `staging`, `prod` (con color configurable; `prod` inicia en rojo).
3. **Colección** — valores compartidos por todas las solicitudes.

Las `{{variables}}` sin definir se marcan en rojo y bloquean **Enviar** hasta que las definas para evitar disparos con URLs rotas.

### Encadenamiento de respuestas

Cualquier variable capturada desde la pestaña **Capture** de otra solicitud se convierte en una etiqueta encadenada (por ejemplo `response(Login) · token`):

- Haz clic en la etiqueta para elegir **Usar última respuesta**, **Enviar origen primero** o **Si tiene más de 5 min**.
- Usa **Ejecutar cadena** para disparar primero las solicitudes previas en orden.
- Las variables con nombres de credencial (`token`, `jwt`, `auth`, `session`, `cookie`) se tratan automáticamente como secretos y se ocultan en respuestas guardadas y snapshots.
- En Desktop, las variables secretas se cifran en el llavero del sistema. En Web, permanecen en el almacenamiento local del navegador.

## Pruebas, snapshots y pipelines

- **Aserciones (pestaña `Tests`):** Escribe verificaciones legibles como `status == 200`, `duration < 300 ms` o `body.items[0].status == "healthy"`. Usa **sugeridas** para generar pruebas base a partir de la última respuesta.
- **Snapshots de respuesta:** Activa **Snapshot** en una respuesta para guardar estado y cuerpo (hasta 256 KB) como referencia. Las ejecuciones futuras comparan por ruta JSON o por línea, ignorando timestamps, UUIDs y campos `*_id`.
- **Pipelines:** Abre **Pipelines** sobre la lista de solicitudes para correr secuencias guardadas con barras de tiempo por paso, valores capturados y parada opcional tras un fallo.

## Inspección de respuestas y puente a SQL o JS

- **Árbol JSON y vista de tabla:** Los arreglos de objetos con hasta ocho claves compartidas se muestran como tabla ordenable; presiona `T` para alternar entre tabla y árbol, o pasa sobre un valor y presiona `C` para capturarlo como variable.
- **Desglose de tiempos (Desktop):** Consulta DNS, Connect, TLS, Waiting, Download y conteo de redirecciones. (La versión web muestra solo el tiempo total.)
- **Consultar en SQL (`Query in SQL`):** En respuestas JSON (arreglos, envoltorios `{ data: [...] }` u objetos), NDJSON y CSV, haz clic en **Consultar en SQL** para cargar el payload en una tabla de DuckDB local sin colisiones y abrir un `SELECT` listo con Instant SQL activo.
- **Abrir como pestaña JS:** Genera una pestaña JavaScript con `fetch` desde cualquier solicitud. Los secretos detectados quedan como `{{placeholders}}` en un objeto `vars` arriba para no guardarse en el historial.

## Comportamiento sin conexión

Cuando tu dispositivo está sin conexión, las solicitudes a `localhost`, direcciones privadas y hosts `.local` se envían normalmente. Las solicitudes a internet muestran **Encolar y enviar al volver en línea**: los métodos de lectura (`GET`, `HEAD`, `OPTIONS`) se reenvían automáticamente al reconectar, mientras las escrituras esperan tu clic en **Enviar ahora**.
