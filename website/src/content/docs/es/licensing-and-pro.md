---
title: Licencias y Pro
description: Compara Free, Mensual, Pro, Team, prueba de 14 días y Educación, activa tokens verificados offline y entiende FSL-1.1-MIT.
order: 7
section: guide
keywords: [precios, licencia, pro, free, mensual, team, prueba, educación, polar, ed25519, token offline, fsl, mit, reembolso]
---

Lingua se descarga y usa gratis sin cuenta ni clave de licencia. Los planes pagos desbloquean pestañas ilimitadas, ejecución de Go y Rust, notebooks, IA con tu propia clave e historial completo de ejecuciones.

## Comparación de planes

| Capacidad | Free | Mensual ($5/mes) | Pro (pago único) | Team ($7/asiento/mes) |
| --- | --- | --- | --- | --- |
| Pestañas abiertas a la vez | 3 | Ilimitadas | Ilimitadas | Ilimitadas |
| Snippets guardados | 5 | Ilimitados | Ilimitados | Ilimitados |
| Conexiones DB guardadas (Desktop) | 3 (Local ilimitado) | Ilimitadas | Ilimitadas | Ilimitadas |
| Lenguajes | JS, TS, Python, Ruby | Los 6 (+ Go y Rust) | Los 6 (+ Go y Rust) | Los 6 (+ Go y Rust) |
| Workspaces SQL y HTTP, 31 utilidades | Incluido | Incluido | Incluido | Incluido |
| Pipelines de utilidades | Primeros 3 pasos | Ilimitados + guardados | Ilimitados + guardados | Ilimitados + guardados |
| Execution Timeline | Últimos 20 pasos | Hasta 5,000 pasos | Hasta 5,000 pasos | Hasta 5,000 pasos |
| Notebooks, IA BYOK, historial completo | — | Incluido | Incluido | Incluido |
| Facturación y actualizaciones | Gratis siempre | Cancela cuando quieras | Perpetua + 12 meses de updates | Suscripción (no perpetua) · 1 clave compartida (3 dispositivos/asiento) + facturas |

> **Precio vigente de Pro:** Revisa [Precios](/es/pricing) para ver el precio actual de Pro (incluidas ofertas Early Adopter) y el checkout directo por Polar. Pro es una licencia perpetua: al terminar los 12 meses de actualizaciones incluidas, tu versión y tu acceso Pro nunca vencen.

## Prueba gratuita de 14 días y Educación

- **Prueba Pro de 14 días:** Sin tarjeta de crédito. Abre **Ajustes → Cuenta → Licencia → Prueba Lingua Pro gratis por 14 días**, ingresa tu correo y haz clic en **Iniciar prueba gratis**. Iniciar la prueba requiere conexión una sola vez; después, el token funciona sin conexión. Una prueba por correo y dispositivo.
- **Educación (Pro gratis por 1 año, renovable):** Estudiantes y docentes con un dominio académico admitido (`.edu`, `.ac.uk`, `.edu.mx`, `.edu.au`, `.edu.ca`, `.edu.br`, `.ac.in`) pueden solicitar una licencia Pro renovable desde **Ajustes → Cuenta → Licencia → Licencia educativa**.

## Cómo funciona la verificación offline de licencias

Cada plan pago emite un **token firmado con Ed25519** que se verifica localmente contra una clave pública embebida en la aplicación:

- El arranque nunca espera a un servidor de licencias.
- Para activar manualmente, ve a **Ajustes → Cuenta → Licencia → Pegar un token de licencia** y haz clic en **Aplicar**.
- Los tokens Pro cubren hasta **3 dispositivos**. Al cambiar de equipo, desactiva una máquina anterior desde **Ajustes → Cuenta → Licencia** para liberar el cupo al instante.
- Las suscripciones Team emiten **una clave compartida de equipo** al correo de compra con **3 dispositivos por asiento pagado** (hasta 1,000 en total) mientras la suscripción esté activa (no perpetua). Cualquier persona con la clave compartida puede desactivar un cupo de dispositivo en **Ajustes → Cuenta → Licencia**; para reemplazar la clave cuando alguien sale del equipo, escribe a `hello@linguacode.dev`.
- Los pagos, recibos y reembolsos se procesan con **Polar**. Puedes solicitar reembolso dentro de los 14 días posteriores a la compra (un reembolso total desactiva la licencia emitida).

## Licencia source-available (FSL-1.1-MIT)

El código fuente de Lingua en [GitHub](https://github.com/johnny4young/lingua) se publica bajo **FSL-1.1-MIT** (Functional Source License, versión 1.1, MIT Future License):

- Puedes leer, ejecutar, modificar y redistribuir el código para uso personal, educativo, interno en tu empresa o evaluación.
- Se prohíbe crear productos o servicios comerciales que compitan directamente sustituyendo a Lingua durante la ventana Fair Source de dos años.
- Dos años después de cada release, esa versión pasa automáticamente a **MIT**.

Consulta los términos completos en la página de [Licencias](/es/licensing) o escribe a `hello@linguacode.dev` para dudas de educación o equipos.
