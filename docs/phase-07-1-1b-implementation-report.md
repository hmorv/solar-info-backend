# Fase 7.1.1b — Informe de implementación

**Estado:** implementación y validación completadas en entorno local y desechable. Sin autenticación, cambios de cliente, migraciones productivas, despliegue ni commit.

> **Corte temporal:** este informe registra el estado al cierre de 7.1.1b. La fase posterior 7.1.1c implementó autenticación/API v2, gates legacy y cutoff persistente en el backend local, y añadió la migración 004, probada solo en MariaDB desechable. El frontend y el plugin Keystore continúan sin cambios; no hubo despliegue ni migración productiva.

## Alcance ejecutado

- Migraciones aditivas y repetibles para preparar autenticación futura por instalación.
- Revisión monotónica y generación aleatoria de alarmas, con protecciones ABA en el evaluador.
- Validación de `PATCH` ante valores explícitamente inválidos y condiciones históricas.
- Umbrales de A-index decimales no negativos, rayos X con magnitud estrictamente positiva y preservación de la evaluación histórica de `A0`.
- Pruebas unitarias e integración MariaDB real con datos sintéticos.
- Actualización de los ocho documentos aprobados de diseño y creación de los seis informes `phase-07-1-1b-*`.

## Decisiones aprobadas reflejadas

- La credencial HMAC por instalación sigue pendiente; su primera plataforma será Android.
- Android usará un plugin nativo propio basado en Keystore. No se permite fallback inseguro a Preferences/localStorage.
- La recuperación de alarmas será desde la caché local, no mediante un desafío Firebase ni reclamando la instalación antigua por UUID.
- La ventana legacy será de 90 días desde la publicación de DXSun 2.0. Al vencer se retirarán las rutas antiguas y el evaluador dejará de enviar a instalaciones legacy; se conservarán filas y alarmas. No se implementó esta retirada en esta fase.
- La rotación de credencial en dos fases y la revocación terminal están aprobadas; sus endpoints siguen pendientes de implementación.
- No se añadió infraestructura de deduplicación ni se modificó el envío a Firebase.

## Cambios realizados

### Esquema y runner

Nuevos archivos:

- `scripts/migrations/001_installation_auth_fields.sql`
- `scripts/migrations/002_alarm_revision_generation.sql`
- `scripts/migrations/003_push_device_auth_state_check.sql`
- `scripts/migrations/run.js`
- `scripts/migrations/migration.integration.test.js`
- `scripts/migrations/run-integration.js`

`push_devices` obtiene campos aditivos para estado, verificador HMAC, versión de clave, fechas de autenticación/rotación/revocación y rotación pendiente/completada. `alarms` obtiene `revision BIGINT UNSIGNED NOT NULL DEFAULT 0` y `generation_id BINARY(16) NOT NULL`, rellenado para filas históricas y protegido por índice único.

El runner requiere InnoDB, confirma que `DXSUN_MIGRATION_CONFIRM_DATABASE` coincide exactamente con `DB_NAME`, usa un lock nombrado, conserva checksum SHA-256, valida tipos/constraints/índices/datos y libera el lock y la conexión. Un fallo entre DDL deja un estado reejecutable: cada sentencia es idempotente o se comprueba antes de continuar. No usarlo en producción sin autorización y ensayo específico del esquema/versiones reales.

### Alarmas y evaluación

- `createAlarm()` genera `generation_id` en servidor y rechaza `generation_id`/`revision` enviados por cliente.
- `updateAlarm()` valida cualquier valor presentado, incluso cuando sería equivalente; no oculta valores inválidos usando el valor anterior.
- Deshabilitar una alarma histórica inválida sin cambiar su condición y eliminarla siguen permitidos.
- Cambios efectivos de condición y/o `enabled` incrementan `revision` una sola vez por operación. Representaciones equivalentes, no-ops y actualizaciones de estado del evaluador no la incrementan.
- El evaluador conserva `BIGINT` como cadena exacta, verifica generación/revisión antes del envío y condiciona el rearme y la escritura posterior por propietario, generación, revisión y estado esperado.
- Se mantiene evaluación de umbrales históricos A-index `5.5` y X-ray `A0`; los umbrales X-ray nuevos deben ser positivos.

### Archivos de aplicación y pruebas

Se actualizaron `src/controllers/alarmsController.js`, `src/services/alarmRules.js`, `src/services/alarmEvaluator.js` y `src/config/mysql.js`, además de sus pruebas. `package.json` incorpora el comando de integración fase 7.1.1b. No se añadieron dependencias.

## Validación observada

- Suite unitaria backend: **84/84 aprobadas**.
- Cuatro ejecuciones independientes en contenedores desechables **MariaDB 11.8.9-MariaDB-ubu2404**, aislamiento **REPEATABLE-READ**.
- En cada ejecución: migración **1/1** y suite de alarmas **15/15**.
- Se validó estado MariaDB real en cada caso, incluyendo concurrencia, rollback, liberación de locks, cambios ABA, generación tras recreación y precisión de revisión superior a `Number.MAX_SAFE_INTEGER`.
- Duración aproximada por ejecución: migraciones 0,65–0,72 s; suite de alarmas 2,01–2,09 s.
- Los contenedores usaron publicación solo en loopback, esquema `dxsun_test_*`, usuario no root, credenciales sintéticas y sin volumen persistente. Al terminar no quedó ningún contenedor de prueba activo.
- Se ejecutó accidentalmente `npm test` desde la raíz frontend. Las pruebas de `AlarmService` para alta, eliminación y toggle fallaron con `TypeError: Invalid base URL`. No se investigó la causa porque frontend estaba fuera de alcance y no se modificó ningún archivo frontend.

Los detalles reproducibles están en `phase-07-1-1b-integration-results.md`. Los informes específicos describen el esquema, ABA, operación de despliegue/rollback y deduplicación.

## Garantías y límites

- Las filas históricas reciben el valor de `UUID()` de MariaDB en el backfill; las alarmas nuevas usan CSPRNG de 128 bits. `generation_id` distingue recreaciones, con probabilidad residual de colisión para nuevas filas; no es una garantía matemática absoluta ni un tombstone.
- La revisión detecta cambios efectivos intermedios A→B→A y disable→enable mientras la fila existe.
- Una modificación puede ocurrir después de la última comparación y antes de que Firebase acepte el mensaje. La revisión evita sobrescribir estado nuevo, pero no cancela ese mensaje ni ofrece exactly-once.
- El evaluador aún puede enviar duplicados cuando dos alarmas generan mensajes equivalentes. No se introdujo deduplicación en esta fase.
- Al cierre de 7.1.1b las rutas legacy seguían sin autenticación; esta intervención entonces no mitigaba la apropiación de instalaciones ni el cambio de token. La protección se implementó en 7.1.1c, sin despliegue.
- El DDL real no se contrastó con esquema productivo ni con tamaño, versión o topología de producción.

## Fuera de alcance y siguiente revisión

No se implementaron credenciales, API v2, gates legacy/cutoff, cliente Android, plugin Keystore, recuperación de caché, desafíos Firebase, deduplicación ni cambios de notificaciones. No hubo acceso a producción, migración productiva, Firebase real, rotación de credenciales, despliegue ni commit.

La fase 7.1.1c requiere revisión/aprobación aparte antes de implementar los componentes de autenticación, protección legacy, Android y recuperación. Esta fase no avanza a 7.1.1c.
