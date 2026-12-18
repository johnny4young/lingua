---
title: Lenguajes y runtimes
description: Runtimes incluidos vs. nativos, toolchains de Go y Rust, Node/Deno/Bun, caché npm para scratchpads y diferencias Web vs. Desktop.
order: 6
section: guide
keywords: [lenguajes, runtimes, javascript, typescript, python, ruby, go, rust, node, deno, bun, pyodide, wasm, npm, gotoolchain]
---

Lingua ejecuta **6 lenguajes**: JavaScript, TypeScript, Python, Ruby, Go y Rust. Cuatro funcionan desde el primer minuto con runtimes incluidos; Go, Rust y los runtimes nativos opcionales usan las toolchains instaladas en tu máquina.

## Matriz de runtimes

| Lenguaje | Tier | Runtime por defecto | Runtimes nativos opcionales (Desktop) | Depurador |
| --- | --- | --- | --- | --- |
| JavaScript | Free | Worker incluido | Node.js, Deno, Bun, Vista previa navegador | Sí |
| TypeScript | Free | Worker incluido | Node.js, Deno, Bun, Vista previa navegador | Sí |
| Python | Free | Pyodide incluido (WASM) | — | Sí |
| Ruby | Free | Ruby WASM incluido (`auto`) | Ruby del sistema | No |
| Go | Pro | Binario local `go` (Desktop) | Respeta `GOTOOLCHAIN` | Sí (`dlv`) |
| Rust | Pro | Binario local `rustc` (Desktop) | Edición Auto / 2021 / 2024 | Sí (`lldb-dap`) |

> **Web vs. Desktop:** JavaScript, TypeScript, Python y Ruby funcionan tanto en la app web (`app.linguacode.dev`) como en escritorio. Go, Rust, Node.js, Deno, Bun, Ruby del sistema y la observación del sistema de archivos son exclusivos de **Desktop**.

## Elegir el runtime por pestaña

Haz clic en el chip de lenguaje y runtime en la barra de comandos para cambiar de lenguaje o motor en la pestaña actual:

- **JavaScript / TypeScript:** Usa el Worker integrado para respuestas en línea rápidas y `lingua.display(...)`, cambia a **Vista previa navegador** para vistas HTML/DOM con refresco automático, o elige **Node.js**, **Deno** o **Bun** en Desktop cuando necesites APIs del sistema o módulos nativos.
- **Ruby:** En modo `auto`, Lingua usa Ruby del sistema si está disponible y vuelve silenciosamente al runtime WASM incluido cuando no lo encuentra.

## Configuración de Go y Rust (Desktop)

Lingua busca automáticamente en el `PATH` de la app de escritorio y en rutas de instalación habituales (`/usr/local/go/bin`, `~/go/bin`, `~/.cargo/bin`, Homebrew, `/snap/bin`, Program Files).

- **Ruta personalizada de binario:** Si `go` o `rustc` viven en otra carpeta (por ejemplo, un gestor de versiones), abre **Ajustes → Lenguajes** y usa **Elegir binario…** (o **Detectar de nuevo** en la Consola). No necesitas reiniciar Lingua.
- **Versión de Go:** Lingua toma la directiva `go X.Y` de tu binario instalado en lugar de fijar una versión antigua. Para apuntar a otra versión, define `GOTOOLCHAIN` (por ejemplo `go1.24.5`) en **Ajustes → Entorno**.
- **Edición de Rust:** **Ajustes → Lenguajes → Edición de Rust** usa **Auto** por defecto (`2024` en `rustc` 1.85+, `2021` en versiones anteriores). Puedes fijarla en `2021` o `2024` para Run, Debug y Format.
- **Depuradores:** Instala Delve (`go install github.com/go-delve/delve/cmd/dlv@latest`) para Go y un paquete de LLVM con `lldb-dap` (o Xcode Command Line Tools en macOS) para Rust.

## Paquetes y dependencias

- **Caché npm para scratchpads (Desktop JS/TS):** Los scratchpads JS/TS sin guardar — o carpetas sin `package.json` — pueden instalar paquetes npm al vuelo (incluyendo rangos como `zod@~3.23`) desde el panel **Dependencias** o **Ajustes → Lenguajes**. Se instalan con `--ignore-scripts` en un caché aislado sin modificar tu directorio de trabajo, y el `node_modules` de un proyecto siempre tiene prioridad.
- **Paquetes Python:** Instala wheels puros de Python desde el panel Dependencias (respaldado por `micropip` en Pyodide). Instalar paquetes nuevos requiere red; los wheels en caché quedan disponibles offline.
- **Carpetas protegidas:** Las instalaciones nativas y de npm se rechazan dentro de carpetas protegidas del sistema operativo.

## Política de ejecución y auto-log

Configura cuándo corre Scratchpad automáticamente en **Ajustes → Editor → Política de ejecución**:

- **Al escribir** (500 ms de espera — por defecto en JS/TS)
- **Al pausar** (1 s sin escribir — por defecto en Python)
- **Manual** (por defecto en Go, Rust y archivos abiertos desde una carpeta de proyecto)
