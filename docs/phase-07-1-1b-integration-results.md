# Fase 7.1.1b — Resultados de pruebas

> **Corte temporal:** los resultados siguientes corresponden exclusivamente a la validación 7.1.1b (84 unitarias, migración 1/1 y alarmas 15/15 por cada una de cuatro ejecuciones). Las ampliaciones de 7.1.1c se registran por separado y no reemplazan estos resultados históricos.

## Entorno seguro

- Docker: MariaDB oficial `11.8.9`, versión observada `11.8.9-MariaDB-ubu2404`.
- Aislamiento observado por conexión: `REPEATABLE-READ`.
- Cuatro contenedores independientes, cada uno sin volumen persistente.
- Puertos TCP publicados solo en `127.0.0.1`, base aislada `dxsun_test_*`, usuario de integración no root y credenciales aleatorias de prueba.
- Los contenedores se eliminaron al finalizar; no se dejó una base de pruebas activa.
- No se usaron credenciales ni datos de producción, no se usó un dump productivo y no se envió nada a Firebase real.

## Suite unitaria backend

`npm.cmd test` en `C:\repos\solar-info-backend`: **84/84 aprobadas**, salida de Node Test Runner con código 0. Se conservó la suite existente y se añadieron casos focalizados para validación/normalización, A-index decimal, X-ray, PATCH histórico y snapshots del evaluador.

La referencia de cierre de fase 7.1 era 73 pruebas; las pruebas adicionales son las nuevas regresiones de esta fase.

## Integración MariaDB: cuatro ejecuciones

Comando: `npm.cmd run test:integration:711b`.

| Ejecución | Versión / aislamiento | Migración | Alarmas | Duración migración | Duración alarmas |
|---|---|---:|---:|---:|---:|
| 1 | 11.8.9 / REPEATABLE-READ | 1/1 | 15/15 | 0,67 s | 2,03 s |
| 2 | 11.8.9 / REPEATABLE-READ | 1/1 | 15/15 | 0,69 s | 2,08 s |
| 3 | 11.8.9 / REPEATABLE-READ | 1/1 | 15/15 | 0,72 s | 2,08 s |
| 4 | 11.8.9 / REPEATABLE-READ | 1/1 | 15/15 | 0,65 s | 2,01 s |

Cada suite incluyó catorce subpruebas reales de controlador/evaluador y una prueba de migraciones. No se sustituyeron transacciones concurrentes por mocks; el emisor FCM se simuló en las pruebas que comprueban persistencia del evaluador, y no hubo llamadas externas.

## Casos verificados

- Creación simultánea cuando solo queda una plaza.
- Creación simultánea de condiciones equivalentes.
- Creación concurrente con cambio de condición y dos ediciones hacia una misma condición.
- Aislamiento de locks entre instalaciones.
- Eliminación concurrente con creación/edición.
- Rollback ante error, liberación de conexiones/locks y disponibilidad posterior.
- Incrementos de revisión serializados y rollback de incremento.
- Fallo controlado al alcanzar el máximo de `BIGINT UNSIGNED`.
- Rechazo de escrituras obsoletas ante ABA de condición y enabled; no confusión al recrear el mismo ID.
- Espera real de lock durante rearme con revisión condicional.
- Revisión exacta por encima de `Number.MAX_SAFE_INTEGER`.
- No se limpia un token FCM nuevo si falla el envío a un token anterior.
- Migración desde esquema legado, preservación de filas/timestamps, backfill, constraints, checksum, reejecución y recuperación simulada tras estado parcial.

Las comprobaciones de estado final consultaron MariaDB después de las operaciones; los resultados de carreras se verificaron con conexiones independientes.

## Otros checks y límites

Los archivos JavaScript de código y pruebas, runner y scripts de migración pasaron `node --check`; `git diff --check` también pasó. Las cuatro pruebas no verifican esquema/tamaño de producción, latencia bajo carga real ni el comportamiento de otras versiones de MariaDB.

El cron no se alteró ni se probó en Linux durante esta fase. No hubo pruebas Android, llamadas FCM reales, autenticación, rutas legacy protegidas, acceso a producción ni despliegue.

## Ejecución frontend accidental

Por un directorio de trabajo incorrecto se ejecutó una vez `npm test` desde la raíz `solar-info`. El resultado falló en las pruebas de `AlarmService` para alta, eliminación y toggle con `TypeError: Invalid base URL`. No se investigó ni se atribuye la causa a un cambio concreto. No se modificó ningún archivo frontend en la fase 7.1.1b; esta ejecución no forma parte de la validación backend.
