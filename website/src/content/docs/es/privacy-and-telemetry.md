---
title: Privacidad, seguridad y límites de IA
description: Qué se queda en tu equipo, cómo funciona la telemetría opt-in, guardas de red para tu código, vista previa de IA y MCP local solo lectura.
order: 9
section: guide
keywords: [privacidad, telemetría, seguridad, redacción, llavero, ia, ollama, mcp, red, run ledger, secretos]
---

Lingua mantiene tu código fuente, archivos de proyecto, filas de bases de datos y entradas en tu equipo. La telemetría y los reportes de fallos están **desactivados por defecto**, y ningún prompt de IA sale de tu máquina hasta que revises y apruebes lo que se enviará.

## Qué se queda estrictamente local

- **Código fuente y snippets:** Se guardan localmente en tu workspace o almacenamiento de la app — nunca se suben a servidores de Lingua.
- **Metadatos del sistema de archivos:** Rutas de archivo, árboles de carpetas y diffs de Git nunca se incluyen en telemetría.
- **Entrada y portapapeles:** No se registran pulsaciones ni historial de comandos. La detección de portapapeles de Pro en Utilidades corre únicamente en memoria en tu equipo y nunca guarda ni transmite el texto copiado.
- **Secretos:** En Desktop, las claves de API de IA, contraseñas de bases de datos, passphrases SSH y variables HTTP secretas se cifran en el **llavero del sistema operativo**. (En la versión web, los navegadores no ofrecen llavero del sistema, así que quedan en almacenamiento local.)

## Telemetría opt-in y verificaciones automáticas

- **Telemetría (desactivada por defecto):** Si decides activarla, Lingua solo envía nombres fijos de eventos (como `runner.executed`) con propiedades estructurales filtradas (lenguaje, estado, sistema operativo, versión, plan y un ID de sesión aleatorio por arranque). Puedes revocar el permiso en cualquier momento en **Ajustes → Privacidad** para detener el envío y descartar la cola local al instante.
- **Reportes de fallos (opt-in):** Siguen el mismo flujo de consentimiento. Ten en cuenta que los minidumps de Electron pueden contener datos que estaban en memoria al fallar el proceso.
- **Actualizaciones y licencias:** La app de escritorio consulta GitHub Releases para buscar actualizaciones; los planes pagos sincronizan cupos de dispositivo contra `licenses.linguacode.dev` usando encabezados de autorización (nunca tokens en la URL). Ninguna consulta envía tu código ni datos de proyecto.

## Control de red desde el código que ejecutas

En **Ajustes → Privacidad → Red desde el código en ejecución**, decide si el código ejecutado en el Worker de JS/TS, Pyodide o Ruby WASM puede abrir conexiones salientes:

- **Permitir** (por defecto) — habilita solicitudes sujetas a CORS y reglas del runtime.
- **Preguntar** — pausa llamadas asíncronas `fetch` / `pyfetch` en el primer intento hacia cada host para que decidas si permitirlo o bloquearlo en la pestaña actual.
- **Bloquear** — rechaza `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` y lecturas `file:` desde los runtimes integrados y registra el host bloqueado en **Ajustes → Privacidad → Actividad reciente**.

> **Alcance:** Es una guarda de mejor esfuerzo para los runtimes dentro de la app, no un sandbox del sistema operativo. Los runtimes nativos (Node.js, Deno, Bun, Go, Rust, Ruby del sistema) corren como procesos locales normales con los permisos de tu usuario.

## Vista previa de consentimiento y redacción de IA (Pro)

Las funciones de IA (**Explicar error**, **Editar con IA**, **Preguntar a la IA** en SQL) permanecen inactivas hasta que configures un proveedor en **Ajustes → Cuenta → IA**:

- **Local · Ollama:** Envía solicitudes únicamente a `localhost` o `127.0.0.1` (Ollama, LM Studio, llama.cpp). Nada sale de tu equipo.
- **Mi endpoint:** Envía solicitudes al proveedor compatible con OpenAI que configures con tu propia clave.
- **Qué se envía:** Antes de cada envío, Lingua te muestra el texto exacto después de redactar tokens, claves y credenciales detectadas. En SQL, **Preguntar a la IA** envía nombres y tipos de tablas/columnas — **nunca filas de datos**. Los valores de variables en tiempo de ejecución no se incluyen salvo que marques **Incluir valores en ejecución**.

## Límite del servidor MCP local (Desktop)

El **servidor MCP local** integrado permite que herramientas de IA compatibles inspeccionen el contexto abierto de tu workspace con seguridad:

- **Solo lectura por diseño:** Las herramientas MCP de Desktop **no** ejecutan código arbitrario ni modifican archivos en tu equipo.
- **Separación con el CLI:** Si das acceso de shell a un agente para usar el CLI `lingua` por separado, recuerda que `lingua capsule validate` es inerte, mientras que `lingua capsule replay` ejecuta código con tus permisos de sistema. Lee la [guía de agentes del CLI](/es/cli/ai-agents) antes de conectarlo.

## Run Ledger (historial local opt-in)

Activa **Run Ledger** en **Ajustes → Privacidad** para registrar metadatos de tus ejecuciones manuales (lenguaje, estado, duración y hash SHA-256 del código — nunca el código ni la salida) en tu DuckDB local bajo el esquema `lingua_ledger`. Puedes exportarlo o borrarlo en cualquier momento desde **Ajustes → Privacidad**.

Consulta la política legal completa en la página de [Privacidad](/es/privacy).
