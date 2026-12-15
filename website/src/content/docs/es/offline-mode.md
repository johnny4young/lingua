---
title: Modo offline
description: Qué corre sin conexión en Desktop y Web, qué necesita caché inicial y cómo se comportan los indicadores offline.
order: 8
section: guide
keywords: [offline, sin conexión, red, caché, service worker, barra de estado, desktop, web, duckdb, pyodide, cola]
---

Lingua está diseñado para que programar, analizar datos en SQL y usar las utilidades developer siga funcionando en un vuelo, un tren o una red restringida sin depender de la nube.

## Qué funciona completamente sin conexión

| Superficie | App de escritorio | App web (`app.linguacode.dev`) |
| --- | --- | --- |
| JavaScript y TypeScript (Worker) | Siempre offline tras instalar | Offline tras la primera carga en línea |
| Python (Pyodide) | Siempre offline tras instalar | Offline tras primera carga + wheels en caché |
| Ruby (WASM) | Siempre offline tras instalar | Offline tras la primera descarga de Ruby |
| Go, Rust, Node, Deno, Bun | Siempre offline si están instalados | Solo Desktop |
| DuckDB local SQL (JSON, ICU, Parquet) | Siempre offline tras instalar | Offline tras cargar DuckDB y Parquet una vez |
| Las 31 utilidades developer | Siempre offline | Offline tras la primera carga |
| Notebooks, Debugger, Timeline, Capsules | Siempre offline | Offline tras la primera carga |
| Verificación de licencia | Verificada localmente con Ed25519 | Verificada localmente con Ed25519 |
| IA local (`localhost` / Ollama) | Funciona offline en loopback | Requiere CORS en el servidor local |

## Qué requiere conexión a internet

Algunas acciones contactan servicios externos de forma intencional y no pueden completarse offline:

- **Workspace HTTP** hacia hosts públicos (las solicitudes a `localhost`, direcciones de red privada y hosts `.local` siguen enviándose normalmente offline).
- **Conexiones a bases de datos remotas** (Postgres, MySQL, SQL Server, ClickHouse, Turso, Neon, Cloudflare D1), salvo si son accesibles en localhost o red local.
- **Instalar dependencias nuevas** (paquetes npm, wheels de PyPI o descargar una versión nueva con `GOTOOLCHAIN`).
- **Endpoints remotos de IA** (**Mi endpoint** en Ajustes → Cuenta → IA).
- **Iniciar la prueba de 14 días, solicitar Educación o descargar actualizaciones.**

## Barra de estado offline y cola HTTP

- Cuando tu sistema operativo reporta ausencia de red, la barra de estado muestra **Sin conexión — todo sigue funcionando** sin interrumpirte con modales ni toasts. Pasa el cursor sobre el indicador para ver el alcance exacto.
- En el **workspace HTTP**, al pulsar Enviar sobre una solicitud a internet sin conexión, el botón pasa a **Encolar y enviar al volver en línea**. Al reconectar, los métodos de lectura (`GET`, `HEAD`, `OPTIONS`) se envían automáticamente, mientras las escrituras esperan tu clic en **Enviar ahora** para no repetir mutaciones sin confirmación.

## Límite del caché en la versión web

La app web guarda en caché su interfaz, sus runtimes versionados (Pyodide, DuckDB, Ruby WASM) y los wheels de Python instalados para que las visitas posteriores funcionen sin red. Las respuestas de APIs de terceros en el workspace HTTP o desde `fetch()` dentro de tu código **nunca** se sirven desde el caché offline: cada envío llega fresco a la red.
