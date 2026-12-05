# Fase 7.1.1b — Diseño y resultado de migración de base de datos

> **Corte temporal:** este resultado cubre las migraciones 001–003 probadas en 7.1.1b. En 7.1.1c se añadió `004_legacy_retirement_state.sql` para el estado persistente del cutoff; las cuatro migraciones se probaron en DB desechable y ninguna se aplicó en producción.

## Resultado

El diseño aditivo fue implementado y probado solo sobre fixtures sintéticos y contenedores desechables MariaDB 11.8.9. No se consultó producción, no se usó un dump productivo y no se ejecutó DDL productivo.

## Migraciones

### `001_installation_auth_fields.sql`

Agrega a `push_devices`:

- `auth_state VARCHAR(16) NOT NULL DEFAULT 'legacy'`
- `credential_verifier BINARY(32)` y `credential_key_version SMALLINT UNSIGNED`
- `authenticated_at`, `credential_rotated_at`, `revoked_at` como `DATETIME(6)`
- `pending_verifier`, `pending_key_version`, `pending_rotation_id`, `pending_expires_at`
- `last_completed_rotation_id`

La migración no crea credenciales, autentica instalaciones, cambia tokens ni convierte filas legacy. No hay secretos de cliente almacenados en claro.

### `002_alarm_revision_generation.sql`

Agrega `revision BIGINT UNSIGNED NOT NULL DEFAULT 0` y `generation_id BINARY(16)`. Las filas previas reciben el UUID producido por MariaDB `UUID()`, convertido a 16 bytes con `UNHEX(REPLACE(UUID(), '-', ''))`; se preserva `updated_at`. Tras backfill, `generation_id` se vuelve `NOT NULL` y se crea `uq_alarms_generation_id`. Las altas nuevas generan la generación con `crypto.randomBytes(16)` en el servidor.

La generación evita que un snapshot antiguo de una alarma borrada se confunda normalmente con una nueva alarma que reutilice el mismo ID. El índice asegura unicidad entre filas vivas; no hay tombstones. La colisión aleatoria de 128 bits es extremadamente improbable, pero no matemáticamente imposible.

### `003_push_device_auth_state_check.sql`

Agrega `chk_push_devices_auth_state`, que restringe combinaciones incoherentes para `legacy`, `authenticated` y `revoked`. El runner verifica que la definición existente coincida con el SQL de migración antes de considerarla aplicada.

## Runner y recuperación ante interrupción

`scripts/migrations/run.js`:

1. Verifica que `push_devices` y `alarms` existen en InnoDB y que contienen las columnas base esperadas.
2. En modo CLI exige que `DXSUN_MIGRATION_CONFIRM_DATABASE` coincida exactamente con `DB_NAME`; también verifica la base seleccionada por la conexión.
3. Usa `dxsun_schema_migrations` para registrar versión, checksum SHA-256 y hora de aplicación.
4. Serializa procesos con `GET_LOCK('dxsun-schema-migrations', 30)`.
5. Antes de registrar cada versión, verifica tipos, nulabilidad, default, precisión, unsigned, constraint y generación/índice.
6. Rechaza cambios en un SQL cuyo checksum ya fue aplicado.
7. Libera el lock en `finally`; el CLI siempre cierra la conexión.

El DDL de MariaDB no es transaccional como un conjunto. La recuperación depende de sentencias aditivas/idempotentes, backfill limitado a `generation_id IS NULL`, comprobación del estado real y registro de checksum solo después de validar la migración. No se debe omitir verificación o editar manualmente el ledger para “arreglar” una instalación parcial.

## Compatibilidad y coste

Las migraciones declaran `ALGORITHM=INSTANT` para agregar columnas y algoritmo/lock explícitos en el índice/modificación final. Esto pasó en MariaDB 11.8.9 sobre el esquema mínimo de prueba. No prueba que la versión o distribución de tablas de producción admita el mismo algoritmo ni que el metadata lock sea breve. Antes de producción deben revisarse versión exacta, engine, tamaño de tabla, índices/constraints existentes y comportamiento sobre un clon de esquema representativo, sin dump completo si no está autorizado.

No se añadieron claves foráneas nuevas. El índice de generación es único. No se añadió índice adicional para el evaluador o estado de autenticación.

## Resultado de pruebas de migración

Cuatro ejecuciones independientes validaron:

- migración desde esquema legado sintético con filas/fechas existentes;
- preservación de alarmas, tokens sintéticos y timestamps históricos;
- columnas, defaults, tipos, unsigned, constraints e índice;
- reejecución idempotente;
- recuperación después de una aplicación parcial simulada;
- ausencia de NULL/duplicados en `generation_id`;
- check constraint contra estados incoherentes;
- checksum y serialización del runner;
- cierre de conexiones/lock al terminar.

Cada ejecución de `migration.integration.test.js`: **1/1 aprobada**. Las pruebas no sustituyen un ensayo de producción.

## Procedimiento de despliegue que requiere autorización

No ejecutar sin autorización específica:

1. Obtener backup verificable y plan de recuperación; ensayar restauración en un entorno separado.
2. Identificar versión/engine/esquema exactos usando consultas de metadatos aprobadas; no usar dumps completos no autorizados.
3. Coordinar una ventana de mantenimiento: suspender escrituras y detener collector/cron/evaluador y workers, drenando operaciones en curso.
4. Aplicar las migraciones en orden, verificar esquema/datos/checksums; activar solo el backend compatible y luego reanudar servicios.
5. Detenerse ante diferencias, errores, lock inesperado o alteración de filas. No existe compatibilidad demostrada de doble esquema.

El backend nuevo requiere las columnas nuevas; el anterior omite `generation_id` al insertar y no incrementa `revision`. Consultar la inspección estática y el procedimiento de cinco pasos en `phase-07-1-1b-deployment-rollback.md`.

Este procedimiento no se ejecutó.

## Rollback seguro

No revertir estas migraciones destructivamente. Conservar columnas, constraints y filas. Ante fallo, preferir detener escrituras y desplegar una versión compatible con `auth_state`, revisión y puertas. No degradar una fila `authenticated` o `revoked` a `legacy`, no quitar el gate y no borrar alarmas. Si no existe binario compatible, hacer forward-fix o mantener el servicio detenido. Eliminar columnas es otra migración futura con aprobación y prueba de retención/rollback.
