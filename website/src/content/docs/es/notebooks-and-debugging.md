---
title: Notebooks, depuración y proyectos
description: Combina celdas de JS, TS, Python y SQL en notebooks, depura paso a paso con breakpoints o Timeline y trabaja sobre proyectos locales.
order: 5
section: workspaces
keywords: [notebook, linguanb, ipynb, debugger, depurador, breakpoints, delve, lldb-dap, timeline, regiones, terminal, tests, proyectos]
---

Más allá de los scratchpads de un solo archivo, Lingua soporta notebooks multilenguaje, depuración interactiva, reproducción paso a paso y flujos completos sobre carpetas de proyecto.

## Notebooks multilenguaje (Pro)

Abre un notebook con `Cmd/Ctrl+Alt+N` o arrastra un archivo `.linguanb` o `.ipynb` de Jupyter sobre la ventana.

- **Celdas mixtas:** Combina celdas de **JavaScript**, **TypeScript**, **Python**, **SQL** (`Local · DuckDB`) y **Markdown** en un mismo documento.
- **Respuestas en línea y gráficos:** Las celdas de código muestran resultados junto a cada línea; las celdas SQL muestran resultados y un botón integrado de **Gráfico**.
- **Variables SQL entre celdas:** Enlaza una celda SQL con `as <variable>` para pasar hasta 1,000 filas directamente a celdas posteriores de JavaScript, TypeScript o Python, con chips **Disponible:** listos para insertar.
- **Control de celdas desactualizadas:** Al editar una celda ya ejecutada, las celdas dependientes se marcan como desactualizadas sin volver a ejecutarse solas. Usa **Actualizar** en la barra para reiniciar kernels y reejecutar la cadena de forma limpia.
- **Controles separados por alcance:** Las acciones de celda activa (**Ejecutar celda**, **Ejecutar arriba**, **Ejecutar desde aquí**) están en la barra de comandos; las de documento (**Ejecutar todo**, **Reiniciar kernel**, **Limpiar salidas**, **Exportar**) en la barra del notebook.

## Depurador interactivo

Haz clic en el margen junto al número de línea (o presiona `Cmd/Ctrl+Shift+B`) para agregar o quitar un breakpoint.

- **Lenguajes compatibles:** JavaScript, TypeScript, Python, Go (requiere `dlv`) y Rust (requiere `lldb-dap`).
- **Breakpoints condicionales y logpoints:** En JavaScript y TypeScript, haz `Alt/Option+clic` en el margen para alternar entre breakpoint normal, condicional y logpoint.
- **Inicio sin breakpoints:** Si inicias **Debug** sin breakpoints puestos, la ejecución se detiene automáticamente en la primera sentencia ejecutable en los cinco lenguajes.
- **Atajos de depuración:** `F5` Continuar, `F10` Saltar paso (Step over), `F11` Entrar (Step into), `Shift+F11` Salir (Step out).
- **Inspección en línea:** Mientras estás en pausa, las variables y cambios desde la pausa anterior aparecen junto a cada línea, mientras la pestaña **Debugger** muestra **Locals**, **Watch**, **Call stack** y **Breakpoints**.

## Execution Timeline y Run Regions

- **Execution Timeline:** Elige **Grabar ejecución** en el menú Run (JS/TS Worker y Python) para recorrer hacia atrás y hacia adelante cada sentencia ejecutada en la pestaña **Timeline** (`←`/`→` paso a paso, `Shift+←`/`→` saltar llamadas) sin volver a ejecutar el código. Free conserva los últimos 20 pasos; Pro hasta 5,000 pasos.
- **Run Regions:** Divide un archivo JS/TS con `// %% nombre` o Python con `# %% nombre`. `Cmd/Ctrl+Enter` ejecuta hasta la región del cursor; `Cmd/Ctrl+Shift+Enter` ejecuta el archivo completo.

## Proyectos locales, pruebas y terminal

Abre una carpeta desde el Explorador (`Cmd/Ctrl+B`) o Quick Open (`Cmd/Ctrl+P`). Los archivos abiertos desde un proyecto inician en modo **Run** manual para que ningún módulo se ejecute solo al abrirlo.

- **Búsqueda y reemplazo en proyecto:** `Cmd/Ctrl+Shift+F` busca con ripgrep respetando `.gitignore` (puedes activar **Incluir archivos ignorados por Git** en Ajustes → Editor). `Cmd/Ctrl+Shift+H` previsualiza y aplica reemplazos literales o regex verificando hashes de archivo para no sobrescribir cambios externos.
- **Ejecutor de pruebas (Desktop):** La pestaña **Tests** detecta Vitest, Jest, Pytest, Go y Cargo. Las aserciones aprobadas y fallidas aparecen en la columna de respuestas del editor y, al seleccionar una prueba fallida en JS/TS, muestra el cambio sin committear en Git relacionado.
- **Terminal integrada de proyecto (Desktop):** Abre **Terminal** en el dock y haz clic en **Iniciar terminal** para lanzar tu shell en la raíz del proyecto. Las sesiones siguen vivas al cambiar de pestaña del dock, abren enlaces con `Cmd/Ctrl+clic` (incluidos hipervínculos OSC 8) y usan aceleración WebGL2 con respaldo automático en DOM.
- **Sincronización `.lingua/` para Git:** Exporta e importa consultas SQL (`.lingua/sql/*.sql`) y solicitudes HTTP (`.lingua/http/*.json`) compartibles con secretos removidos antes de escribir al disco.

> **Límite de confianza:** Las pruebas de proyecto y la terminal integrada corren con los permisos de tu usuario del sistema operativo — no están en un sandbox. Ejecuta solo proyectos y comandos en los que confíes.
