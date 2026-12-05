# Fase 7.1.1a — Plan de pruebas

**Estado:** plan ampliado; fases 7.1.1b y parte de 7.1.1c ejecutadas con datos sintéticos y contenedores desechables. Este documento distingue resultados ya obtenidos de validación final pendiente.

> **Corte temporal 7.1.1b:** se obtuvieron 84/84 pruebas unitarias y cuatro ejecuciones MariaDB 11.8.9, REPEATABLE-READ, migración 1/1 y suite de alarmas 15/15 en cada una. En 7.1.1c se añadieron tests de autenticación/API, rotación, revocación, carreras legacy/v2 y cutoff, además de migración 004. Los resultados nuevos deben leerse en el informe de 7.1.1c. Plugin Android y recuperación cliente siguen pendientes. A-index nuevo acepta decimal no negativo; X-ray nuevo debe ser positivo; `5.5` histórico continúa siendo evaluable.

## Baseline que se debe preservar

La referencia de cierre 7.1 indica 73 pruebas unitarias aprobadas y pruebas de integración MariaDB existentes. Mantener todas; no sustituir las pruebas de integración real con mocks. El plan de implementación debe repetir suite completa, dirigida, integración, sintaxis y `git diff --check`, registrando resultados separados. Ninguna prueba debe acceder a producción ni enviar mensajes Firebase reales.

## Unidad y contrato

- Parser de credencial: versión/UUID/base64url inválidos, longitud incorrecta, padding no canónico, secreto de 32 bytes; no excepción ni respuestas con distintos mensajes que enumeren UUID.
- HMAC por UUID, separación de dominio, versión activa/anterior; igualdad en tiempo constante en producción. Verificar resultado funcional; las pruebas estadísticas de timing no prueban constant-time.
- Alta idempotente: misma credencial repetida; mismo ID con otro secreto; UUID que ya existe como legacy; UUID revocado; almacenamiento cliente falla antes del POST.
- Rotación: candidato guardado antes de enviar; retry de misma rotación; conflicto de rotaciones; respuesta perdida simulada; confirmación por credencial nueva; expiración y revocación.
- Permisos: cuerpo/URL no puede sustituir el principal; propietario proviene solo de middleware; GET/PATCH/DELETE por ID ajeno responden 404.
- Errores estables, límites de tamaño, estados HTTP y rate limits. Escanear logs capturados para secreto, token FCM, credencial completa, Authorization, SQL bind values y cuerpos.
- Token FCM: solo cambio autenticado; no devolver token en GET; revocación lo limpia.
- Configuración `trust proxy`: IP no falsificable desde cliente directo; funciona tras reverse proxy autorizado; prueba según topología.

## Reglas y PATCH histórico

- Reutilizar `alarmRules.js` para canonicalización, límite, duplicado y evaluación.
- PATCH inválido explícito no se sustituye por el valor anterior.
- Alarma histórica inválida se puede deshabilitar sin cambiar condición y borrar; modificación real de condición exige condición/umbral válido.
- Representaciones equivalentes no rearman ni cambian revisión.
- Regresión ejecutada: A-index nuevo acepta valores decimales no negativos y la alarma histórica `5.5` se evalúa con lecturas representativas; la evaluación histórica de X-ray `A0` también se mantiene aunque no sea válido como umbral nuevo.

## Integración MariaDB desechable

Usar imagen MariaDB aislada (baseline previo 11.8.9), esquema mínimo derivado del SQL del repo, sin credenciales productivas ni dump. Varias conexiones independientes y comprobación del estado real después de cada carrera:

1. Dos altas simultáneas con una sola plaza: solo una obtiene plaza; la otra recibe límite.
2. Altas de condiciones equivalentes simultáneas: una sola fila lógica.
3. Creación/edición concurrentes que producirían duplicado.
4. Dos alarmas editadas concurrentemente a la misma condición.
5. Instalaciones distintas no bloquean indebidamente.
6. Delete contra create/edit simultáneo.
7. Error después de locks/escrituras causa rollback íntegro.
8. Conexiones y locks liberados incluso tras error; no deadlocks sin gestionar.
9. Migración/registro autenticado contra POST legacy, PATCH, DELETE, lectura y cambio de token; asegurar serialización y gate para instalación protegida.
10. Rotación/revocación concurrente con lectura/escritura y retry idempotente.
11. Alarma evaluada mientras condición cambia A→B→A y enabled false→true: snapshot viejo no reescribe estado; revisión nueva persiste.
12. Representación equivalente no incrementa revisión; cambios efectivos sí; updates de `last_state` no.
13. Revisiones como strings exactos por encima de `2^53-1` y comportamiento estricto en el límite.
14. Delete/recreate mismo ID: verificado en MariaDB real mediante `generation_id`; el snapshot del evaluador viejo no puede escribir sobre la nueva generación. La probabilidad residual de colisión CSPRNG de 128 bits permanece, sin garantía matemática absoluta.

No usar mocks para afirmar garantías de aislamiento o lock. El emisor Firebase se sustituye por un stub de prueba que retiene el control, no por una llamada real; las transacciones y estado son MariaDB real.

## Evaluador y concurrencia

- Snapshot ya viejo se invalida antes del envío mediante revisión.
- Modificación mientras el emisor stub espera: no escribir `last_state` con revisión vieja.
- Cambio + vuelta a condición inicial conserva revisión distinta.
- Deshabilitar y rehabilitar conserva revisión distinta.
- Falla de Firebase no marca como disparada; invalid token limpia solo si el token sigue igual.
- Dos evaluadores simultáneos pueden enviar duplicado antes de actualización post-send; probar/documentar esta ventana y no prometer exactly-once.
- Prueba con token/permiso ausente y alarmas históricas sin envío.

## Android

- API 24 mínimo, target 36; probar además API 33+ `POST_NOTIFICATIONS` permitido/denegado.
- Instalar/actualizar/reiniciar/reinstalar/restaurar en mismo y otro dispositivo; backup cloud y device-to-device no restauran secreto.
- Keystore no disponible, error, corrupción o datos huérfanos: error visible; nunca Preferences/localStorage fallback.
- Cliente genera una vez, persiste antes de registro, y reintenta misma credencial tras timeout; el logcat no muestra secretos.
- Pruebas foreground/background/killed/Doze/permisos de handlers de data-only solo con harness local o emulador y mensajes ficticios no enviados a Firebase.

## Seguridad, regresión y operación

- Abuso de registro a través de distintos IPs y límites de instancia; validar la limitación de rate limit en memoria si hay múltiples procesos.
- Cutoff legacy antes, en y después del UTC derivado de publicación; probar que configuración/rollback no reabre rutas y que el evaluador deja de enviar sin borrar, fusionar o alterar `enabled`.
- Rollback de aplicación compatible conserva gate, alarmas y verificador; nunca reabre legacy.
- Preservar el baseline de 73 y las pruebas añadidas: suite backend actual 84/84, más integración MariaDB real, sintaxis y `git diff --check`.
- Datos de prueba se limpian al concluir; el entorno es aislado y desechable.

## Resultados ya obtenidos en 7.1.1b

- Unit tests backend: **84/84**.
- Cuatro ejecuciones MariaDB independientes, 11.8.9, REPEATABLE-READ; cada una migración **1/1** y alarmas **15/15**.
- Sintaxis de los JavaScript modificados y `git diff --check`: aprobados.
- Se ejecutó accidentalmente `npm test` en la raíz frontend. Fallaron pruebas de `AlarmService` con `TypeError: Invalid base URL`; no se determinó la causa. No se modificó ningún archivo frontend en fase 7.1.1b.

## Resultados de validación 7.1.1c

- Suite unitaria backend: **97/97**.
- Cuatro ejecuciones independientes en MariaDB 11.8.9 desechable y puerto loopback, aislamiento **REPEATABLE-READ**: cada una con migración **1/1** y suite de alarmas **20/20** (registro idempotente/conflicto, carrera legacy/v2, ownership, rotación, revocación, expiración, cutoff, transacciones y ABA).
- Sintaxis: `node --check` aprobado para **56** archivos JavaScript de `src` y `scripts`.
- `git diff --check` aprobado; los 25 documentos Markdown no contienen trailing whitespace.
- No quedaron contenedores de integración activos.
- No se ejecutaron pruebas Android, no se enviaron notificaciones Firebase, no se accedió a producción y no se aplicaron migraciones productivas.

El detalle y limitaciones están en `phase-07-1-1c-implementation-report.md`.

### Cierre definitivo de 7.1.1c

La revisión final añade pruebas de carreras de ID global, propagación de errores no relacionados con PK y rate limiting. La suite pasa **101/101**, conservando las 97 anteriores. Cuatro ejecuciones independientes de MariaDB 11.8.9, `REPEATABLE-READ`, pasan cada una migraciones **1/1** y alarmas **21/21 subpruebas** (22/22 contando el padre). Sintaxis de 57 archivos JavaScript y `git diff --check` aprobados. Véase `phase-07-1-1c-final-review.md`.

## Referencias de baseline

- `docs/phase-07-1-final-validation.md`, `docs/phase-07-1-consolidation-report.md`, `src/controllers/alarmsController.integration.test.js`, `src/services/alarmEvaluator.test.js`.
- [Capacitor Android v8](https://capacitorjs.com/docs/v8/android), [FCM Android receive](https://firebase.google.com/docs/cloud-messaging/android/receive-messages), [Android Auto Backup](https://developer.android.com/identity/data/autobackup).
