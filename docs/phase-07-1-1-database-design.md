# Fase 7.1.1c — Diseño de MariaDB y esquema implementado

**Estado:** migraciones aditivas implementadas y probadas solo en entornos desechables. No se consultó producción ni se usó un dump productivo.

> El esquema comprende cuatro migraciones: las tres de autenticación/revisión/generación y `004_legacy_retirement_state.sql`. Las once columnas de `push_devices`, `last_completed_rotation_id`, CHECK, `revision`, `generation_id`, índice único, estado singleton `dxsun_system_state` y ledger/checksums se probaron en MariaDB 11.8.9 desechable. Ningún DDL productivo fue ejecutado.

## Base observada y límites

`scripts/add_push_alerts.sql` describe `push_devices` con PK `installation_id CHAR(36)`, `push_token`, plataforma, idioma, permiso y fechas; `alarms` referencia instalación por FK y mantiene condición, estado y fechas. El backend usa InnoDB/mysql2. Los informes de 7.1 documentan MariaDB 11.8.9 en contenedor desechable y aislamiento REPEATABLE-READ; esa versión no prueba la versión ni tamaño de producción. No se leyó una fuente de esquema de producción.

## Esquema aditivo implementado y probado localmente

### `push_devices`

Las once columnas añadidas por `001_installation_auth_fields.sql`, sin reescribir filas históricas:

| Columna | Tipo implementado | Uso |
|---|---|---|
| `auth_state` | `VARCHAR(16) NOT NULL DEFAULT 'legacy'` | Estado de autenticación. |
| `credential_verifier` | `BINARY(32) NULL` | Verificador HMAC-SHA-256; no es el secreto bearer. |
| `credential_key_version` | `SMALLINT UNSIGNED NULL` | Versión de clave HMAC. |
| `authenticated_at` | `DATETIME(6) NULL` | Fecha de alta autenticada. |
| `credential_rotated_at` | `DATETIME(6) NULL` | Última rotación completada. |
| `revoked_at` | `DATETIME(6) NULL` | Fecha de revocación. |
| `pending_verifier` | `BINARY(32) NULL` | Verificador durante rotación en dos fases. |
| `pending_key_version` | `SMALLINT UNSIGNED NULL` | Versión de clave del pendiente. |
| `pending_rotation_id` | `BINARY(16) NULL` | ID de operación pendiente. |
| `pending_expires_at` | `DATETIME(6) NULL` | Caducidad del pendiente (decisión aprobada: 24 h). |
| `last_completed_rotation_id` | `BINARY(16) NULL` | Reintento idempotente de confirmación completada. |

La fila existente de instalación sirve como punto común de bloqueo y estado legacy; mantener estos campos juntos evita que autorización y bloqueo de carrera se repartan entre tablas. La columna de verificador es un resumen criptográfico, no un secreto bearer. La autenticación y transición de estado las garantiza la aplicación, no el CHECK.

La restricción `chk_push_devices_auth_state` fue aplicada y verificada. Exige una de las combinaciones de columna para `legacy`, `authenticated` o `revoked`; exige que los cuatro campos de rotación pendiente estén todos nulos o todos presentes para `authenticated`, y que `last_completed_rotation_id` sea nulo en `legacy`. El ledger y el runner comparan la definición real con el SQL de migración.

**Garantías de MariaDB:** tipos, nulabilidad, default, pertenencia a las combinaciones de columnas del CHECK, unicidad de la PK y restricciones de índices. **Garantías dependientes de la aplicación implementada:** que solo se creen verificadores HMAC válidos; comparación en tiempo constante; comprobar expiración del pendiente; usar `last_completed_rotation_id` en retries; serializar cambios con `SELECT ... FOR UPDATE`; impedir transiciones `revoked → legacy/authenticated`; impedir que legacy cambie filas protegidas; y eliminar credenciales al revocar. Un CHECK valida el estado de una fila, no el historial de transiciones.

Invariantes de aplicación aprobadas:

- Históricas migradas inicialmente como `legacy` con campos de credencial nulos.
- `authenticated` requiere verificador y versión presentes.
- `revoked` nunca vuelve a `legacy`/`authenticated`; borrar verificador y pendiente al revocar, conservar la fila revocada y sus fechas.
- Una fila auth no se elimina mediante API; no hay limpieza automática.
- Credencial v2 nueva con UUID existente legacy no transiciona esa fila. El usuario debe crear UUID nuevo.

### `alarms` y evaluación

`revision BIGINT UNSIGNED NOT NULL DEFAULT 0`, `generation_id BINARY(16) NOT NULL` y el índice único `uq_alarms_generation_id(generation_id)` se añadieron mediante `002_alarm_revision_generation.sql`. El backfill asignó `UUID()` convertido a binario a filas históricas, preservando `updated_at`; altas nuevas generan 16 bytes con CSPRNG. No se agregó columna de sesión ni se migraron datos a otro esquema. La generación distingue delete/recreate sin tabla tombstone; una colisión CSPRNG de 128 bits es extremadamente improbable, pero no imposible.

No se necesita índice nuevo para buscar instalación ni alarma (ya hay PK/FK/índice de instalación). El evaluador consulta alarmas `enabled` y filtra instalaciones legacy por cutoff/estado; revisar `EXPLAIN` con distribución representativa antes de producción, sin añadir índice sin evidencia.

## Revisión monotónica

El `UPDATE` de alarma implementado computa bajo lock si condición efectiva o `enabled` cambian. Si ambos cambian en el mismo PATCH, incrementa una vez por operación:

```sql
revision = revision + 1
```

No incrementar por valor representado equivalentemente (`5.5`/`5.50`), no-op, `last_state`, `last_triggered_at` o metadatos. Resetear `last_state` conforme a reglas de negocio al cambiar condición o rehabilitar; no confundir ese reset con una revisión extra.

El evaluador implementado:

1. Lee y retiene la generación y revisión de la primera instantánea; trata BIGINT como cadena decimal exacta.
2. Antes de Firebase, relee y solo continúa si propietario, `generation_id`, `revision`, `enabled`, condición y `last_state` corresponden a la instantánea.
3. Antes del envío, comprueba además la instalación, estado de autenticación/cutoff, permiso y token; tras Firebase, actualiza `last_state`/fecha con `WHERE installation_id = ? AND id = ? AND generation_id = ? AND revision = ?` y estado/condición esperados.
4. El rearme también condiciona su escritura por propietario, generación, revisión y estado original.

Un UPDATE de condición/enabled pasa de A a B y después a A con revisiones `n`, `n+1`, `n+2`; una ejecución antigua con `n` se descarta. Igual para disable/reenable.

### Precisión BIGINT

MariaDB `BIGINT UNSIGNED` abarca `0..18446744073709551615`; JavaScript `Number` deja de representar enteros exactamente tras `2^53-1`. El mysql2 instalado es `^3.14.1`; el evaluador configura `supportBigNumbers: true` y `bigNumberStrings: true` en sus lecturas. No convertir revisión a `Number` ni enviarla en JSON como número. Las pruebas reales verifican exactitud sobre `Number.MAX_SAFE_INTEGER` y fallo ante el máximo unsigned con modo estricto.

La revisión no debe envolverse silenciosamente. El agotamiento es físicamente remoto, pero el overflow debe fallar y alertarse. `BIGINT UNSIGNED` SQL no aumenta el tamaño en JS.

## Ledger, orden y rollout

El runner crea `dxsun_schema_migrations(version, checksum, applied_at)`, registra cada archivo con SHA-256 y rechaza cambios de un checksum ya aplicado. Serializa ejecuciones con `GET_LOCK('dxsun-schema-migrations', 30)`, verifica las definiciones finales y libera el lock en `finally`.

### Estado persistente de retirada legacy

`004_legacy_retirement_state.sql` crea `dxsun_system_state` con singleton `singleton_id=1`, `published_at`, `legacy_cutoff_at`, `legacy_retired_at` y `updated_at`. CHECKs imponen singleton y consistencia básica entre publicación y cutoff; no pueden imponer la monotonicidad histórica. El runner siembra la fila, valida columnas/constraints y registra checksum. `scripts/legacy-retirement.js` fija publicación/cutoff una sola vez (90 días calculados en MariaDB UTC) o fija retirada temprana terminal. Rutas legacy y evaluador consumen esta fila.

La persistencia protege contra cambios ordinarios de configuración, pero no contra restaurar una copia anterior de DB o desplegar un binario que ignore la tabla. Para producción hace falta proteger el rollback/ingress y validar el marcador durante restauraciones; esas garantías operativas aún no existen.

La lógica legacy/v2 toma `push_devices FOR UPDATE`, comprueba `auth_state` bajo transacción y mantiene el orden instalación → alarmas. Los CHECK e índices no sustituyen autorización ni impiden por sí solos downgrade de estado.

**Compatibilidad de despliegue observada:** el backend nuevo no funciona contra el esquema anterior porque el controlador inserta `generation_id`, el PATCH escribe `revision`, y el evaluador selecciona/condiciona por ambas columnas. El backend anterior tampoco es compatible con el nuevo esquema: omite `generation_id` en INSERT (columna nueva NOT NULL sin default) y no incrementa `revision`; su evaluador no compara ni condiciona por generación/revisión. No existe compatibilidad demostrada de doble esquema.

La actualización requiere mantenimiento coordinado: pausar escrituras y collector/evaluador, aplicar las migraciones, verificar esquema/datos, activar solo el backend compatible y reanudar servicios. Véase `phase-07-1-1b-deployment-rollback.md`.

## Migración, coste y rollback

Las cuatro migraciones aditivas se probaron en MariaDB 11.8.9 desechable y declaran algoritmos explícitos cuando corresponde. No se garantiza que la misma combinación de columnas/defaults/CHECK sea instantánea en el servidor real. Confirmar versión exacta, tamaño, formato de tabla, metadata locks y estrategia de backup antes de cualquier despliegue. Ensayar el DDL exacto sobre un entorno representativo; no permitir fallback silencioso a reconstrucción larga.

No se ejecutó DDL productivo. Las pruebas en fixtures verificaron que las migraciones no cambian ni eliminan alarmas, tokens o instalaciones y preservan timestamps existentes.

**Rollback seguro:** preferir rollback de aplicación a versión compatible con `auth_state`, revisión y puertas. No quitar columnas, no reabrir legacy, no convertir `authenticated`/`revoked` a legacy y no borrar filas. Si no existe binario compatible, detener endpoints de escritura y operar forward-fix. Retirar columnas más adelante exige otra fase y prueba de retención/rollback.

## Scripts de migración (solo entornos aprobados)

Los scripts versionados son `scripts/migrations/001_installation_auth_fields.sql`, `002_alarm_revision_generation.sql`, `003_push_device_auth_state_check.sql` y `004_legacy_retirement_state.sql`. El runner impide aplicar un checksum distinto y verifica el esquema final. Su existencia no autoriza ejecutar DDL de producción; consultar `phase-07-1-1b-deployment-rollback.md`.

## Fuentes

- Esquema local: `scripts/add_push_alerts.sql`; pruebas reales de integración: `src/controllers/alarmsController.integration.test.js`.
- [MariaDB BIGINT](https://mariadb.com/docs/server/reference/data-types/numeric-data-types/bigint) y [InnoDB INSTANT DDL](https://mariadb.com/docs/server/server-usage/storage-engines/innodb/innodb-online-ddl/innodb-online-ddl-operations-with-the-instant-alter-algorithm).
- [mysql2: parámetros tipados/BIGINT](https://sidorares.github.io/node-mysql2/docs/documentation/typed-parameters).
- [Node crypto](https://nodejs.org/api/crypto.html) para HMAC, CSPRNG y comparación.
- Diseño legacy/API: [contrato](phase-07-1-1-api-contract.md), [migración](phase-07-1-1-migration-design.md).
