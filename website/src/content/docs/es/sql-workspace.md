---
title: Workspace SQL
description: Consulta DuckDB local, monta carpetas Parquet y CSV, une bases remotas con remote(), revisa vistas de Instant SQL y genera gráficos.
order: 3
section: workspaces
keywords: [sql, duckdb, parquet, csv, postgres, mysql, sqlite, clickhouse, turso, neon, d1, ssh, instant sql, gráficos, remote]
---

Abre el workspace SQL con `Cmd/Ctrl+Alt+S` (o desde **Nuevo → SQL** en Start). Cada instalación incluye **Local · DuckDB** dentro de la app con extensiones JSON, ICU y Parquet integradas: no necesitas un servidor externo para explorar datos locales.

## DuckDB local e importación de archivos

El Explorador de la izquierda muestra los esquemas, tablas, vistas y macros locales con su conteo de filas y tipos de columna.

- **Importar archivos:** Haz clic en **Importar datos** o arrastra archivos `.csv`, `.parquet` o `.json` a cualquier parte de la ventana de Lingua (hasta 20 archivos en cola en un solo arrastre).
- **Reemplazar o agregar de forma segura:** Crea una tabla nueva, reemplaza una tabla local de forma atómica en una transacción o agrega filas con validación de tipos por columna.
- **Montaje de carpetas sin copiar (Desktop):** Monta la carpeta del proyecto abierto o elige un directorio de solo lectura para consultar archivos directamente sin importarlos:

```sql
SELECT region, count(*) AS orders, sum(revenue) AS total
FROM 'data/*.parquet'
GROUP BY 1
ORDER BY total DESC;
```

- **Archivos `.duckdb` locales (Desktop):** Agrega un archivo `.duckdb` como conexión (`duckdb:/ruta` o desde el selector de archivos) para explorar esquemas, vistas y secuencias en modo solo lectura, con escrituras confirmadas cuando las necesites.
- **Persistencia:** Por defecto, DuckDB local vive en memoria durante la sesión. Activa la persistencia en **Ajustes → Editor → SQL workspace** para conservar las tablas locales entre reinicios.

## Instant SQL y vistas previas de CTE

En **Local · DuckDB**, **Instant SQL** muestrea la consulta `SELECT` o el CTE bajo el cursor (~250 ms tras hacer una pausa) y muestra hasta 100 filas de vista previa con tipos de columna y duración.

- **Navegación por CTE:** Coloca el cursor dentro de cualquier CTE de una cadena `WITH` para previsualizar solo ese paso; haz clic en las migas de pan para saltar entre CTEs.
- **Desglose de expresiones:** Las columnas calculadas muestran un encabezado subrayado / insignia `∑` que revela el porcentaje de `NULL` y diagnósticos de división por cero (`±∞ / NaN`) sobre la muestra.
- **Seguridad:** Instant SQL nunca ejecuta escrituras (`INSERT`, `UPDATE`, `DELETE`, DDL), URLs remotas ni macros definidos por el usuario. Puedes desactivarlo en **Ajustes → Editor → SQL workspace → Instant SQL** o desde el botón del encabezado del editor.

## Conexiones a bases de datos

Cambia el chip de conexión en la barra de comandos para ejecutar consultas contra motores externos.

| Motor | Desktop | Web | Notas |
| --- | --- | --- | --- |
| Local DuckDB | Sí | Sí | Incluido en la app; extensiones JSON, ICU y Parquet integradas |
| PostgreSQL / MySQL / SQL Server / ClickHouse | Sí | No | Soporta TLS (`verify-full` por defecto) y túneles SSH con jump hosts |
| SQLite / archivos `.duckdb` | Sí | No | Selector de archivo local; bloquea carpetas protegidas del sistema |
| Turso (libSQL) / Neon | Sí | Sí (solo sesión) | Transporte HTTPS; funciona donde el puerto 5432 está bloqueado |
| Cloudflare D1 | Sí | No | Conecta mediante Account ID, Database ID y API token |

- **Límite en Free:** Free permite hasta **3 conexiones guardadas** (Local DuckDB nunca cuenta) más conexiones de sesión ilimitadas (**Abrir sin guardar**). Los planes pagos desbloquean conexiones guardadas ilimitadas.
- **Protección para producción:** Marca una conexión como `prod` para abrirla en **Solo lectura** por defecto, mostrar una banda roja y exigir confirmación escribiendo el nombre de la conexión antes de cualquier escritura, con estimación de filas desde una sesión de catálogo separada.
- **Importar configuraciones existentes:** **Administrar conexiones → Importar** lee hosts y estructura (nunca contraseñas) desde TablePlus, DBeaver, DataGrip, archivos `.env` del proyecto o un JSON exportado de Lingua. En Desktop las contraseñas se cifran en el llavero del sistema o se piden una vez por sesión.

## Consultas entre fuentes con `remote()`

En **Local · DuckDB**, puedes unir una conexión guardada o de sesión directamente con tablas locales, CSVs o carpetas Parquet montadas usando `remote('<conexión>', '<SELECT ...>')`:

```sql
SELECT l.sku, l.forecast, r.on_hand
FROM 'inventory/*.parquet' AS l
JOIN remote('warehouse-pg', 'SELECT sku, on_hand FROM stock WHERE active = true') AS r
  ON l.sku = r.sku;
```

Las consultas se ejecutan en modo solo lectura sobre la conexión destino y transmiten lotes a DuckDB local sin exponer credenciales a DuckDB ni guardar filas remotas en el almacenamiento local.

## Gráficos, perfil de columnas, edición de filas y exportación

- **Pestañas Tabla, JSON, Perfil y Gráfico:** Inspecciona resultados en una grilla virtualizada, JSON formateado, tabla compacta de **Perfil** (1 fila por columna con barras de `Null %`) o **Gráfico** sin código (Barras, Línea o Dispersión con exportación SVG/PNG).
- **Editar filas:** Abre cualquier tabla base desde el Explorador para preparar cambios en celdas, filas nuevas o eliminaciones. Revisa la transacción generada con **Revisar SQL** antes de confirmar con **Commit**.
- **Exportación y puentes:** Exporta resultados cargados o completos a CSV, TSV, JSON, NDJSON, Markdown, SQL `INSERT`, XLSX o Parquet. Usa **Copiar a Local como tabla** para materializar una consulta remota en DuckDB (con **Actualizar** en un clic) o **Enviar a pestaña de Python** para trabajar hasta 1,000 filas como diccionarios.

## Atajos en la pestaña SQL

- `Cmd/Ctrl+Enter` — ejecutar la sentencia bajo el cursor
- `Cmd/Ctrl+Alt+Enter` — ejecutar el SQL seleccionado
- `Cmd/Ctrl+Shift+Enter` — ejecutar todas las sentencias en orden
- `Cmd/Ctrl+.` — cancelar una consulta en curso
- `Cmd/Ctrl+P` — saltar a tablas, vistas y consultas guardadas
- `Cmd/Ctrl+S` — guardar una consulta temporal en una carpeta
