---
title: Atajos de teclado
description: Atajos predeterminados para ejecutar código, abrir workspaces, depurar, consultar SQL, modo Vim y el Global Quick Launcher.
order: 11
section: reference
keywords: [atajos, teclado, shortcuts, keybindings, vim, paleta de comandos, quick launcher, depurador, sql, http]
---

Abre el panel interactivo de **Atajos de teclado** en cualquier momento desde la Paleta de Comandos (`Cmd/Ctrl+Shift+P` → `Abrir atajos de teclado`) o **Ajustes → Atajos** para buscar combinaciones, reasignar teclas en línea, cambiar de preset o exportar e importar configuraciones en JSON.

## Ejecución y archivos

| Acción | macOS | Windows / Linux |
| --- | --- | --- |
| Ejecutar o detener archivo / sentencia / solicitud | `Cmd+Enter` | `Ctrl+Enter` |
| Ejecutar archivo completo (con regiones `%%`) | `Cmd+Shift+Enter` | `Ctrl+Shift+Enter` |
| Detener ejecución o consulta SQL activa | `Cmd+.` | `Ctrl+.` |
| Guardar pestaña activa / guardar consulta SQL | `Cmd+S` | `Ctrl+S` |
| Guardar como | `Cmd+Shift+S` | `Ctrl+Shift+S` |
| Abrir archivo | `Cmd+O` | `Ctrl+O` |
| Cerrar pestaña activa | `Cmd+W` | `Ctrl+W` |

## Navegación y paneles

| Acción | macOS | Windows / Linux |
| --- | --- | --- |
| Quick Open (archivos o tablas SQL en pestaña SQL) | `Cmd+P` | `Ctrl+P` |
| Paleta de comandos | `Cmd+Shift+P` | `Ctrl+Shift+P` |
| Comandos recientes | `Cmd+;` | `Ctrl+;` |
| Mostrar u ocultar Explorador / Utilidades / SQL | `Cmd+B` | `Ctrl+B` |
| Mostrar u ocultar el dock de resultados | `Cmd+\` | `Ctrl+\` |
| Buscar en archivos del proyecto | `Cmd+Shift+F` | `Ctrl+Shift+F` |
| Reemplazar en archivos del proyecto | `Cmd+Shift+H` | `Ctrl+Shift+H` |
| Ir a símbolo en el archivo (JS/TS) | `Cmd+Shift+O` | `Ctrl+Shift+O` |
| Ajustes (o enfocar filtro dentro de Ajustes) | `Cmd+,` | `Ctrl+,` |
| Saltar a la línea del error explicado | `Cmd+J` | `Ctrl+J` |
| Cerrar panel u overlay abierto | `Escape` | `Escape` |

> **Pestañas de Ajustes:** Con Ajustes abierto, presiona `Cmd/Ctrl+1` a `0` para saltar directo por General (`1`), Apariencia (`2`), Editor (`3`), Lenguajes (`4`), Entorno (`5`), Privacidad (`6`), Cuenta (`7`), Integraciones (`8`), Atajos (`9`) y Recuperación (`0`).

## Workspaces y herramientas

| Acción | macOS | Windows / Linux |
| --- | --- | --- |
| Utilidades developer (enfoca búsqueda) | `Cmd+K` | `Ctrl+K` |
| Pipelines de utilidades | `Cmd+Shift+G` | `Ctrl+Shift+G` |
| Workspace HTTP | `Cmd+Shift+K` | `Ctrl+Shift+K` |
| Workspace SQL | `Cmd+Option+S` | `Ctrl+Alt+S` |
| Nuevo Notebook (Pro) | `Cmd+Option+N` | `Ctrl+Alt+N` |
| Explorador de Run Capsules | `Cmd+Option+C` | `Ctrl+Alt+C` |
| Ejecuciones recientes | `Cmd+Option+H` | `Ctrl+Alt+H` |
| Comparar ejecuciones (Pro) | `Cmd+Shift+D` | `Ctrl+Shift+D` |
| Modo presentador | `Cmd+Option+P` | `Ctrl+Alt+P` |

## Depurador y Timeline

| Acción | macOS | Windows / Linux |
| --- | --- | --- |
| Poner o quitar breakpoint | `Cmd+Shift+B` | `Ctrl+Shift+B` |
| Continuar | `F5` | `F5` |
| Saltar paso (Step over) | `F10` | `F10` |
| Entrar (Step into) | `F11` | `F11` |
| Salir (Step out) | `Shift+F11` | `Shift+F11` |
| Paso atrás / adelante en Timeline | `←` / `→` | `←` / `→` |
| Saltar llamadas en Timeline | `Shift+←` / `Shift+→` | `Shift+←` / `Shift+→` |

## Global Quick Launcher y modo Vim

- **Global Quick Launcher (Desktop, opcional):** Actívalo en **Ajustes → Atajos** y elige `Cmd/Ctrl+Shift+Space`, `Cmd/Ctrl+Alt+L` o `Cmd/Ctrl+Shift+L` para traer Lingua al frente y abrir la Paleta de Comandos desde cualquier app. En macOS reabre la ventana si la cerraste dejando la app activa.
- **Modo Vim (opcional):** Actívalo en **Ajustes → Editor**. Los atajos de Vim se conectan automáticamente al recargar o volver desde SQL, HTTP o Utilidades.
- **Búsqueda en la terminal de proyecto:** Presiona `Cmd+F` (macOS) o `Ctrl+F` (Windows/Linux) dentro de la terminal integrada para buscar en el historial con regex, coincidencia de mayúsculas y navegación con `Enter`/`Shift+Enter` (`Esc` cierra la búsqueda y devuelve el foco).
- **Salir del foco en terminal integrada:** Presiona `Shift+Esc` dentro de la terminal de proyecto para devolver el foco de teclado a la app sin detener tu shell.
