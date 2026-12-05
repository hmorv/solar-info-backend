# Fase 7.1.1c — Diseño de migración de clientes

**Estado:** diseño de migración cliente; frontend no modificado. No hubo llamadas a Firebase.

> Se mantiene la decisión de descartar el desafío Firebase como prueba de propiedad. La recuperación futura de alarmas será desde caché local, con una instalación/UUID nuevos, validación y retención hasta confirmar cada alta; no se reclama la instalación remota antigua. El backend 7.1.1c ya implementa API v2 y protección legacy; el cliente sigue pendiente. Migraciones 001–004 se probaron solo en MariaDB desechable y no se aplicaron en producción.

## Conclusión prioritaria: no migrar mediante desafío al token FCM actual

La API antigua acepta `installationId` del cliente y permite que `POST /api/push/devices` reemplace el token FCM mediante upsert. Por tanto, el token que el servidor llama “anterior” puede haber sido escrito por alguien que solo conocía el UUID. No hay historial confiable ni procedencia autenticada que demuestre que ese token pertenecía al dispositivo legítimo.

Un nonce aleatorio enviado al token fijado en la base demostraría, en el mejor caso, que alguien controla ese token en el momento del desafío. No demuestra que el token fuera el que registró la instalación original. Si un atacante lo sustituyó antes de congelarlo, podría recibir el nonce y contestar. Congelar el token dentro de una transacción evita cambios durante el reto, no corrige una sustitución previa. FCM token y Firebase Installation ID son destinos de mensajería, no credenciales de propiedad de DXSun.

### Recepción y límites prácticos

- El token puede cambiar: la documentación FCM señala regeneración inicial, restauración en dispositivo nuevo, reinstalación, borrado de datos y compromiso del token como causas de actualización.
- Token ausente o caducado imposibilita el reto; renovar el token en la app nueva no valida el token histórico.
- FCM Admin `send()` devuelve un ID de mensaje cuando acepta el envío, no un acuse síncrono del código DXSun. Los datos de entrega Android son métricas/reportes y pueden retrasarse; no se pueden usar como consumo transaccional del reto.
- FCM diferencia mensajes de notificación y de datos en foreground/background. La documentación local de `@capacitor/push-notifications` indica que, si la app Android está terminada, el plugin no emite `pushNotificationReceived` para mensajes solo de datos; requiere servicio nativo. El handler actual de la app registra listeners JS, pero no implementa callback de reto ni prueba criptográfica.
- Un mensaje con payload de notificación puede aparecer en bandeja cuando la app está en segundo plano, pero no representa una respuesta autenticada. En Android 13+ el permiso `POST_NOTIFICATIONS` denegado bloquea notificaciones visibles; no hace fiable una confirmación de datos ni cambia el problema de procedencia.
- Una app detenida, dispositivo desconectado, Doze, límites de ejecución y tokens caducados hacen que la recepción/contestación pueda retrasarse o no ocurrir. El valor de TTL y reintentos no elimina la denegación de servicio.
- Un sistema de retos tendría que congelar el hash del token, vincular nonce a UUID, credencial candidata y expiración, consumir una sola vez en transacción, limitar intentos y resolver carreras. Aun implementado correctamente, no prueba la posesión histórica porque la API permitió sustituir el token.

**Decisión aprobada:** descartar esta vía para establecer confianza o reclamar alarmas remotas. No crear tabla de challenges. Si se reconsidera en otra fase, limitarla a una ayuda de continuidad explícitamente “best effort”, sin otorgar autoridad sobre el estado remoto antiguo ni afirmarla como prueba de identidad; requiere nueva aprobación.

## Recuperación local aprobada

La app ya conserva `solarAlarms` mediante Capacitor Preferences y usa esa caché como fallback cuando falla la consulta remota. Es una fuente local disponible, aunque puede estar ausente, antigua o restaurada por backup. No es evidencia de propiedad de la instalación en servidor.

### Secuencia

1. En actualización sobre el mismo dispositivo, leer localmente caché de alarmas; no consultar el endpoint legacy usando UUID como credencial.
2. Solo en Android: generar UUID nuevo y 32 bytes aleatorios; guardar la credencial completa en el plugin nativo seguro aprobado, verificando lectura, antes de registrar. No ofrecer autenticación inicial en iOS o web ni usar Preferences/localStorage como fallback.
3. Crear instalación v2. Si el UUID colisiona con fila legacy existente, no reclamarla: generar una identidad nueva.
4. Validar cada alarma cacheada con las reglas compartidas; normalizar y comparar identidades de condición para evitar duplicados. Asegurar la compatibilidad con alarmas históricas, incluida A-index `5.5`; no convertir una fila histórica inválida sin decisión de dominio.
5. Para cada alarma recuperable generar un ID nuevo; nunca reutilizar el ID remoto legacy. Persistir antes del primer envío una correspondencia estable entre la entrada cacheada y ese ID nuevo, junto con el progreso necesario para reintentos tras reinicios o respuestas perdidas. Reintentar con el mismo ID y contenido equivalente; no regenerar el ID en cada intento. Ante conflicto, conservar la caché y comunicarlo; no modificar ni reclamar la alarma remota legacy.
6. Informar número recuperado, duplicados y alarmas omitidas con motivo legible. Si no hay caché, ofrecer recreación manual; no afirmar recuperación íntegra.
7. Conservar caché original en caso de fallo de almacenamiento seguro, red, validación, duplicado o timeout. No vaciarla antes de sincronización confirmada.

### Reinstalación y restauración

Android suele borrar datos de app al desinstalar, pero Auto Backup puede restaurar preferencias en instalación nueva o en otro dispositivo. El manifest actual permite backup y no se encontraron reglas de exclusión. Ni un `installationId` restaurado ni una caché restaurada demuestran continuidad de dispositivo. El secreto nunca se restaura desde backup: excluir explícitamente su almacenamiento tanto de cloud backup como de device transfer. Si Keystore no puede descifrar el valor restaurado, fallar cerrado y crear nueva identidad solo después de informar que la credencial anterior no es recuperable.

### Notificaciones duplicadas y registros legacy

Una instalación nueva no puede reclamar ni desactivar con seguridad la antigua por UUID o token FCM. Puede quedar una fila/token antiguo enviando las mismas alarmas mientras la nueva instalación recupera su caché; durante la coexistencia legacy/v2 pueden existir notificaciones duplicadas. No realizar apagado automático remoto basándose en el UUID/token ni fusionar, desactivar o eliminar instalaciones/alarmas automáticamente. Mostrar al usuario el posible duplicado y pedir acción consciente donde sea posible.

Al completar 90 días desde la publicación de DXSun 2.0, el estado persistido bloquea rutas privadas legacy y el evaluador excluye instalaciones legacy. Se conservan instalaciones, alarmas y sus valores `enabled`; no se borran, fusionan ni desactivan automáticamente. La suspensión puede dejar alertas sin enviar para instalaciones que no actualizaron. El momento UTC concreto aún debe fijarse al publicar DXSun 2.0 mediante `scripts/legacy-retirement.js initialize`; el comando no se ha ejecutado.

Las filas legacy no se borran, no se convierten por UUID/token y no se reclaman automáticamente. Una credencial perdida es irrecuperable sin cuenta/recovery; el usuario puede crear instalación y alarmas nuevas desde caché, pero no demostrar autoridad sobre las remotas.

## Carrera entre legacy y migración

La implementación usa bloqueo transaccional de la fila `push_devices` como punto de serialización:

- Cada operación legacy resuelve inicialmente su instalación, inicia transacción, bloquea `push_devices FOR UPDATE`, comprueba `auth_state='legacy'` y, bajo ese bloqueo, lee/modifica alarmas o token.
- El registro/migración autenticado bloquea la misma fila antes de cambiar estado y verificador.
- Mantener orden de locks instalación → alarma en legacy, v2 y cambios de estado; comprobar rollback y deadlock bajo concurrencia.
- El registro autenticado y la primera alta crean fila y estado en una transacción. El upsert legacy debe dejar de tocar una fila protegida.
- Lecturas legacy también deben obtener una vista linealizada con el bloqueo/estado, no limitarse a middleware que consulta fuera de transacción.

Una operación legacy ya linealizada antes del commit de autenticación puede terminar de enviar su respuesta después del commit. No es una operación que leyó datos después de la activación; documentar esta ventana. Rechazar cualquier operación que linealice después.

## Retirada legacy aprobada: 90 días tras publicación

La ventana es de 90 días desde la publicación de DXSun 2.0. El cutoff persistente se calcula en MariaDB a partir del timestamp de publicación efectivo; hasta que el comando administrativo se ejecute no existe una fecha de calendario fijada.

Endpoints legacy a proteger: `GET /api/alarms/:installationId`, `POST /api/alarms`, `PATCH /api/alarms/:id`, `DELETE /api/alarms/:id`, `POST /api/push/devices` y cualquier alias/versiones anteriores que se descubran en un barrido de rutas. La ruta pública `/api/alarms/limits` permanece. Consultas solares/ionosféricas permanecen públicas.

Antes del cutoff se debe medir versiones activas sin registrar credenciales ni tokens, notificar usuarios y validar la nueva API. Tras cutoff, las rutas privadas legacy responden `410 LEGACY_API_DISABLED` y el evaluador excluye instalaciones legacy; se conservan instalación, alarmas y `enabled`. Las puertas existen en el backend local, no se han desplegado.

No se usa `LEGACY_API_CUTOFF_UTC`. La migración 004 persiste publicación, cutoff y retirada temprana en `dxsun_system_state`; `initialize` es write-once para el valor recibido, calcula 90 días con MariaDB UTC y rechaza otra fecha. La lógica de rutas y evaluador bloquea si el cutoff venció o existe retirada temprana. La fecha real de publicación no está fijada hasta la publicación efectiva y el comando administrativo no se ejecutó.

Esta persistencia evita que un cambio de variable de entorno amplíe el plazo, pero no demuestra por sí sola irreversibilidad: un operador con permisos de base de datos podría alterar/restaurar la fila y un binario anterior puede ignorarla. Antes de despliegue, establecer mínimo de versión/ingress que rechace versiones sin el gate y verificar el cutoff en toda restauración antes de abrir tráfico. Esa protección operativa corresponde a 7.1.1g y aún no está implementada ni probada. No afirmar protección absoluta contra rollback.

## Referencias oficiales

- [FCM token Android](https://firebase.google.com/docs/cloud-messaging/android/get-started): actualización de token en reinstalación, restauración, limpieza de datos/compromiso.
- [Recepción FCM Android](https://firebase.google.com/docs/cloud-messaging/android/receive-messages), [envío Admin](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk) y [métricas de entrega](https://firebase.google.com/docs/cloud-messaging/understand-delivery).
- [Capacitor Push Notifications v8](https://capacitorjs.com/docs/v8/apis/push-notifications), incluido comportamiento de data-only con app terminada.
- [Android permiso de notificaciones](https://developer.android.com/develop/ui/compose/notifications/notification-permission) y [Auto Backup](https://developer.android.com/identity/data/autobackup).
- Código local examinado: `src/controllers/pushController.js`, `src/routes/push.js`, `src/controllers/alarmsController.js`, `src/services/alarmEvaluator.js`; caché en frontend `src/app/alarms/services/alarm.service.ts`.
