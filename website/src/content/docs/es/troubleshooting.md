---
title: Solución de problemas y preguntas frecuentes
description: Soluciones para Windows SmartScreen, detección de Go y Rust, Modo Seguro y recuperación, conflictos al guardar, licencias y CORS de IA local.
order: 10
section: guide
keywords: [problemas, faq, smartscreen, go, rust, delve, lldb-dap, modo seguro, crash, recuperación, conflicto, licencia, inotify, cors]
---

Respuestas rápidas a las dudas más comunes sobre instalación, runtimes, recuperación y licencias.

## Windows muestra "Windows protegió tu PC" (SmartScreen)

El instalador de Windows todavía no cuenta con firma EV de código, por lo que Microsoft Defender SmartScreen muestra una advertencia la primera vez.

1. Descarga `SHA256SUMS.txt` junto al `.exe` desde [Descargas](/es/releases).
2. Verifica el hash en PowerShell o Símbolo del sistema:

```powershell
certutil -hashfile Lingua-2.6.0-win-x64.exe SHA256
```

3. Confirma que el SHA-256 coincide con `SHA256SUMS.txt` y luego elige **Más información → Ejecutar de todas formas** en SmartScreen.

## Lingua no detecta Go, Rust, Node, Deno o Bun

Las aplicaciones de escritorio abiertas desde el Dock de macOS, Spotlight o un lanzador en Linux a menudo no heredan cambios de `PATH` definidos en `~/.zshrc` o `~/.bashrc`.

- **Go y Rust:** Haz clic en **Detectar de nuevo** en la Consola, o abre **Ajustes → Lenguajes** y usa **Elegir binario…** para señalar directamente `go` o `rustc` (por ejemplo `~/.cargo/bin/rustc` o `/usr/local/go/bin/go`).
- **Depuradores de Go y Rust:** Confirma en una terminal que `dlv version` (Go) o `xcrun --find lldb-dap` / `lldb-dap --version` (Rust) respondan. Los depuradores y servidores de lenguaje leen desde `PATH`.
- **Node.js, Deno, Bun y Ruby del sistema:** Asegúrate de que el binario esté en el `PATH` de aplicaciones gráficas y haz clic en **Volver a comprobar** sin reiniciar Lingua.

## La app falló o no carga bien (Modo Seguro y Recuperación)

Lingua incluye límites de error, **Modo Seguro** y reinicios selectivos que conservan tu licencia intacta.

- **Recuperación automática:** Si el proceso gráfico falla o se queda sin memoria en Desktop, Lingua recarga automáticamente con un aviso de recuperación y preserva los cambios sin guardar de pestañas respaldadas por archivos.
- **Iniciar en Modo Seguro:** Abre **Ajustes → Recuperación → Recargar en modo seguro** (o agrega `?safe-mode=1` en Web). Modo Seguro omite restaurar pestañas, reabrir el último proyecto y cargar plugins sin borrar ajustes, snippets ni tu licencia.
- **Reinicios selectivos (Ajustes → Recuperación):** Restablece ajustes del editor, snippets, variables de entorno, sesión reciente o **Restablecer todo (conservar licencia)** por separado.
- **Carpeta de recuperación manual (Desktop):** Si un JSON dañado impide iniciar por completo, elimina el archivo afectado en la carpeta de configuración de tu sistema:
  - **macOS:** `~/Library/Application Support/Lingua/`
  - **Windows:** `%APPDATA%\Lingua\`
  - **Linux:** `~/.config/Lingua/`

## Diálogo de conflicto de archivo modificado al guardar

Antes de guardar una pestaña ligada a un archivo, Lingua escribe de forma atómica y compara el hash SHA-256 del archivo en disco contra la versión que abriste. Si otra herramienta (como Git o un formateador) cambió el archivo por fuera, Lingua se detiene y te ofrece **Sobrescribir**, **Recargar desde disco** o **Comparar** en lugar de pisar tus cambios.

## Token de licencia rechazado o límite de dispositivos alcanzado

- **Revisa el token:** Verifica que copiaste la cadena completa sin saltos de línea ni comillas extra y aplícalo en **Ajustes → Cuenta → Licencia → Pegar un token de licencia**.
- **Límite de dispositivos (3 equipos en Pro):** Desactiva un equipo anterior desde **Ajustes → Cuenta → Licencia** para liberar el espacio al instante.
- **Recuperar un token perdido:** Usa el flujo de recuperación en **Ajustes → Cuenta → Licencia** con el correo de compra o escribe a `hello@linguacode.dev`.

## El observador de archivos en Linux deja de actualizar en repos grandes

Linux usa `inotify`, que tiene un límite de observadores por usuario. Carpetas grandes como `node_modules` pueden agotarlo y mostrar un aviso. Puedes aumentar el límite del sistema:

```sh
sudo sysctl fs.inotify.max_user_watches=524288
```

También puedes hacer clic en **Actualizar** en el encabezado del Explorador para refrescar manualmente.

## La IA local (Ollama / LM Studio) no responde en el navegador

- **Ollama:** Permite el origen web definiendo `OLLAMA_ORIGINS="https://app.linguacode.dev"` antes de iniciar Ollama (Desktop conecta directo a `localhost` sin bloqueos CORS).
- **LM Studio:** Activa **Enable CORS** en la configuración del servidor local de LM Studio.
- **Safari en Web:** Safari bloquea llamadas desde páginas `https://` hacia `http://localhost`; usa la app de escritorio o un navegador Chromium/Firefox para IA local.

## Reportar un error de forma segura

Si ves una pantalla de error, haz clic en **Copiar reporte de error redactado** y pégalo en un [Issue de GitHub](https://github.com/johnny4young/lingua/issues). El reporte elimina rutas absolutas, código propio y secretos automáticamente.
