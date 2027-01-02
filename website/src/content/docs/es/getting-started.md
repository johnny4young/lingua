---
title: Primeros pasos
description: Instala Lingua, ejecuta un primer snippet y conoce qué lenguajes necesitan toolchains locales.
order: 1
section: start
keywords: [instalar, descargar, primer snippet, toolchains, offline, go, rust, python, ruby]
---

Lingua es un runner de código multilenguaje pensado primero para escritorio.
JavaScript, TypeScript, Python y Ruby vienen incluidos en una ventana con
Monaco. Para ejecutar Go y Rust necesitas sus toolchains locales por separado.

## Descargar

Ve a [linguacode.dev/releases](/es/releases) y descarga el build para tu plataforma. Cada release incluye:

- macOS — instaladores dmg para Apple Silicon e Intel; los zip del updater permanecen adjuntos como metadatos.
- Windows — instaladores `.exe` NSIS para x64 y arm64. Los builds preliminares pueden no estar firmados y mostrar SmartScreen.
- Linux — un AppImage x86_64.

Si quieres verificar con más cuidado, compara la descarga contra `SHA256SUMS.txt`:

```bash
shasum -a 256 -c SHA256SUMS.txt
```

## Tu primer snippet

Abre Lingua. La primera vez se abre `welcome.js`, un archivo JavaScript corto. Reemplázalo con esto:

```js
const x = 1 + 2; console.log(x);
```

Presiona `Cmd/Ctrl+Enter`. Las respuestas se alinean en la columna junto a cada línea y la salida llega a la Consola bajo el editor.

Cierra todas las pestañas y Start ocupa el lugar del editor: un prompt de una línea que responde una línea de JavaScript cuando haces una pausa, las pestañas de tu última sesión con la respuesta que dejó cada una, un archivo scratch en cualquier lenguaje y las plantillas.

Si quieres provocar un error, recuperarte y entregar un archivo revisado,
sigue el [recorrido de ejecución reproducible](/es/docs/reproducible-run).
Este primer ejemplo no necesita solicitudes de red.

## Cambiar lenguaje

Haz clic en el chip de lenguaje de la barra de comandos y elige otro lenguaje. La pestaña se reemplaza con un starter snippet real y ejecutable para ese lenguaje. JavaScript, TypeScript, Python y Ruby funcionan en cada instalación: sus runtimes vienen dentro de Lingua.

Go y Rust delegan en las toolchains que ya tienes en tu máquina. Si `go version` o `rustc --version` funciona en tu terminal, Lingua las detectará automáticamente.

## Toolchains nativas

JavaScript, TypeScript, Python y Ruby vienen incluidos con Lingua. Los modos nativos
de desktop usan la toolchain instalada en tu máquina:

- **Go:** instala la versión estable actual desde [go.dev/dl](https://go.dev/dl/) y confirma que `go version` funciona. Para el modo Debug, ejecuta también `go install github.com/go-delve/delve/cmd/dlv@latest` y confirma que `dlv version` funciona.
- **Rust:** instala Rust desde [rustup.rs](https://rustup.rs/) y confirma que `rustc --version` funciona. Para el modo Debug, instala un paquete de LLVM que incluya `lldb-dap`; en macOS, Xcode o sus herramientas de línea de comandos deben permitir que `xcrun --find lldb-dap` funcione.
- **Node.js:** instala una versión LTS activa desde [nodejs.org](https://nodejs.org/en/download) y confirma que `node --version` funciona.
- **Deno:** instala desde la [guía oficial de Deno](https://docs.deno.com/runtime/getting_started/installation/) y confirma que `deno --version` funciona.
- **Bun:** instala desde la [guía oficial de Bun](https://bun.sh/docs/installation) y confirma que `bun --version` funciona.
- **Ruby:** instala una versión compatible desde [ruby-lang.org](https://www.ruby-lang.org/es/documentation/installation/) y confirma que `ruby --version` funciona. El modo automático de Ruby puede seguir usando el runtime WASM incluido cuando Ruby no está disponible en el sistema.

Después de instalar Go o Rust, usa **Detectar de nuevo** en la consola. Lingua
también busca en las carpetas de instalación habituales y, si el binario está
en otro lugar, **Elegir binario…** le indica dónde están `go` o `rustc`. Para
Node.js, Deno, Bun y Ruby del sistema, selecciona **Volver a comprobar**; si
todavía no se detecta, revisa que el binario esté disponible en el `PATH` que
reciben las aplicaciones de desktop. No necesitas reiniciar la aplicación.

## Atajos útiles

Unos pocos atajos para que Lingua desaparezca del camino:

- `Cmd/Ctrl+P` — ir a un archivo (Quick Open).
- `Cmd/Ctrl+Shift+P` — paleta de comandos.
- `Cmd/Ctrl+Enter` — ejecutar pestaña actual.
- `Cmd/Ctrl+,` — ajustes.
- `Cmd/Ctrl+\` — mostrar u ocultar el panel de resultados.
- `Cmd/Ctrl+K` — abrir las utilidades para desarrolladores.

Vim mode es opt-in: actívalo en Settings → Editor.

## Qué funciona sin conexión

Después de instalarla, la app de escritorio puede ejecutar snippets locales
con los runtimes incluidos de JavaScript, TypeScript, Python y Ruby sin hacer
solicitudes de red. Go y Rust usan toolchains locales aparte; instalarlas o
descargar dependencias del proyecto puede requerir conexión. En el navegador
necesitas una primera carga en línea y los recursos necesarios en caché para
trabajar luego sin conexión. Funciones como las solicitudes HTTP y la IA remota
contactan servicios externos de forma intencional. La telemetría está
desactivada por defecto; puedes activarla desde Configuración.

## Siguientes pasos

- [Descargas](/es/releases) — artefactos para cada plataforma y checksums.
- [Precios](/es/pricing) — los cuatro tiers y qué desbloquea cada uno.
- [Privacidad](/es/privacy) — qué recopilamos y qué no.
- [Código en GitHub](https://github.com/johnny4young/lingua) — issues, discusiones y archivo LICENSE.
