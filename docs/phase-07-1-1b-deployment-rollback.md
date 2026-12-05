# Fase 7.1.1b — Procedimiento de despliegue y rollback

**Estado:** runbook de preparación; no ejecutado. Cualquier ejecución requiere autorización específica y un destino no productivo primero.

> **Corte temporal:** el análisis de compatibilidad original se hizo al cierre de 7.1.1b. La 7.1.1c añadió la migración 004 y backend de gates/cutoff, pero no cambió la conclusión de compatibilidad: sigue requiriéndose mantenimiento coordinado. El procedimiento permanece sin ejecutar.

## Límites

No se accedió a producción ni a un dump productivo. Las migraciones se ensayaron contra fixtures sintéticos MariaDB 11.8.9. Ese resultado no acredita compatibilidad del esquema, versión, tamaño, DDL o locks del entorno real.

## Precondiciones para un futuro despliegue autorizado

1. Autorizar por separado base, ventana, responsable, versión del backend y duración máxima del lock.
2. Hacer backup consistente y verificar restauración en un entorno aislado.
3. Confirmar versión exacta de MariaDB, InnoDB, esquema/tipos/índices/constraints y tamaño aproximado mediante inspección de metadatos aprobada; no extraer datos personales ni un dump completo.
4. Probar el SQL exacto y el runner en un clon representativo. Confirmar que `ALGORITHM=INSTANT`, `ALGORITHM=INPLACE` y `LOCK=NONE` son soportados sin fallback a operación larga.
5. Coordinar API, collector/cron y todos los workers; no se ha demostrado compatibilidad de doble esquema.
6. Definir alerta y abort criteria para metadata lock, latencia, errores, discrepancia de esquema y contención del named lock.

## Compatibilidad estática observada

La inspección comparó el backend actual de trabajo con la versión anterior de `HEAD`; no se ejecutó ningún binario antiguo contra la base migrada.

- **Backend nuevo contra esquema anterior:** no compatible. El controlador incluye `generation_id` en INSERT, el PATCH puede ejecutar `revision = revision + 1`, y el evaluador selecciona/condiciona por `generation_id` y `revision`. Si faltan las columnas, estas operaciones fallan por columna desconocida.
- **Backend anterior contra esquema nuevo:** no se puede afirmar compatible. El controlador anterior omite `generation_id`; la migración la convierte en `NOT NULL` sin default. En modo estricto el INSERT falla; con conversiones no estrictas el resultado implícito no constituye una generación válida y el índice único puede impedir inserciones posteriores. El backend anterior tampoco incrementa `revision` al cambiar condición o `enabled`.
- **Evaluador anterior con esquema nuevo:** sus consultas y escrituras omiten generación/revisión; puede escribir `last_state` sin detectar ABA ni la recreación de la fila. El default de revisión no hace segura esa ejecución.
- **Escrituras durante backfill:** `generation_id` se añade nullable, luego se rellena en las filas nulas y finalmente se hace `NOT NULL`. Una inserción legacy concurrente puede dejar un NULL entre backfill y alter final; cambios concurrentes también pueden esperar por locks. Un fallo detiene la migración, pero no equivale a una actualización sin interrupción.

Por tanto, no existe evidencia de un backend compatible con ambos esquemas y no debe hacerse un rolling deploy ni dejar el evaluador viejo activo durante el backfill. No se implementó un backend puente.

## Aplicación futura coordinada en ventana de mantenimiento

Solo después de las aprobaciones anteriores, seguir este orden:

1. Suspender escrituras y detener todos los procesos que puedan evaluar alarmas, incluidos collector, cron y workers; drenar transacciones y llamadas en curso antes de DDL.
2. Aplicar las cuatro migraciones en orden con el runner y el nombre de base confirmado.
3. Verificar ledger/checksums, 11 columnas de auth, CHECK, defaults, índices, cero generaciones nulas/duplicadas y conservación de instalaciones, alarmas, `enabled` y timestamps.
4. Activar únicamente el backend compatible con el esquema nuevo en todas las instancias; ejecutar health check y smoke tests dentro de mantenimiento.
5. Reactivar API/escrituras y después collector/evaluador/cron; monitorizar errores y locks. No reanudar ningún binario anterior.

Este procedimiento no se ejecutó.

## Criterios de aborto

Detenerse sin continuar si el esquema base difiere, falla una verificación, un checksum no coincide, MariaDB rechaza el algoritmo explícito, el lock no se libera, aparecen filas incompletas/duplicadas, hay error/timeout no explicado o se requiere modificar manualmente el ledger.

## Rollback

El rollback de aplicación debe usar una versión compatible con el estado nuevo y con las puertas de seguridad. No quitar columnas/constraints/índices, no revertir estados `authenticated`/`revoked`, no borrar filas ni alarmas, no reactivar rutas legacy y no reducir la revisión.

Si no existe versión compatible, detener escrituras y hacer forward-fix. La restauración de backup solo se aprueba si se analizan previamente las escrituras posteriores al backup y sus consecuencias; no es un rollback inocuo. No ejecutar `DROP`, downgrade destructivo o restauración productiva automáticamente.

## Retirada legacy: código local añadido posteriormente

La ventana de 90 días empieza al publicar DXSun 2.0 y se persiste mediante migración 004; el comando que fija la fecha no se ha ejecutado. El backend local bloquea rutas legacy y excluye instalaciones legacy del evaluador tras cutoff, conservando instalación, alarmas y `enabled`. Una fila persistente no evita por sí sola el rollback a un binario que la ignore ni una restauración de DB anterior. La protección de versión mínima/ingress y los procedimientos de restauración siguen pendientes. Nada se desplegó.
