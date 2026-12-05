# Fase 7.1.1b — Revisión de deduplicación de notificaciones

> **Estado posterior:** 7.1.1c añadió autenticación, gates legacy y cutoff persistente en el backend local, pero no implementó deduplicación ni hizo envíos reales. El token FCM sigue sin servir como prueba de propiedad.

**Conclusión:** no implementar deduplicación en esta fase. El evaluador y el emisor actuales procesan cada alarma y notifican por fila; varias filas pueden apuntar al mismo token FCM. No existe una clave de idempotencia persistente compartida entre evaluación, envío y commit.

## Comportamiento actual y posible duplicado

El evaluador invoca `sendAlarmNotification()` por alarma. El mensaje FCM contiene `alarmId`, parámetro, condición, umbral, lectura y lengua; Firebase Admin `send()` devuelve aceptación del mensaje. Si dos alarmas activas equivalentes, asociadas a la misma instalación/token, coinciden en el mismo ciclo, cada fila puede producir un envío. Si instalaciones distintas comparten un token FCM, también pueden producir más de una notificación.

La respuesta aceptada por FCM no prueba presentación ni lectura del mensaje. Si el proceso cae tras la aceptación y antes de guardar `last_state`/`last_triggered_at`, otra evaluación puede reenviar. Una deduplicación en memoria no sobrevive a reinicios ni coordina varias instancias.

## Por qué no se añade ahora

- Token FCM es un destino, no identidad de usuario ni prueba de propiedad; la API legacy permite que el UUID conocido reemplace el token. Agrupar por token antes de auth podría permitir que una fila legacy ajena afectara la notificación de otra.
- Alarmas equivalentes pueden tener IDs, estados previos, umbrales representados o revisiones distintos. Fusionarlas cambia la semántica de rearme y del historial individual.
- Preferencias de notificación, idioma y token pertenecen a la instalación. Una fila puede estar deshabilitada o tener idioma distinto; no hay política aprobada para resolver conflictos entre instalaciones que comparten destino.
- El valor actual del mensaje y la transición de cada alarma pueden diferir, aunque la condición normalizada parezca igual.
- Marcar todas las filas como notificadas antes del envío arriesga pérdida ante fallo; hacerlo después arriesga duplicado si FCM aceptó y el proceso cayó. Una transacción MariaDB no puede incluir de forma atómica la aceptación de FCM.
- `collapse_key`/collapse de Android no es una garantía de deduplicación de notificaciones ya entregadas y no resuelve coordinación entre estado por alarma e idempotencia servidor.
- Una tabla de outbox o ledger podría coordinar reintentos, pero tampoco ofrece exactly-once respecto al servicio externo sin idempotencia de destino. Añadirla sería un cambio de esquema y operación fuera del alcance aprobado.

## Impacto temporal

Puede haber notificaciones duplicadas durante coexistencia legacy/v2 y cuando varias alarmas o instalaciones legítimas comparten destino. Al completar los 90 días desde la publicación de DXSun 2.0 se retirarán las rutas privadas legacy y el evaluador suspenderá las notificaciones legacy, pero esto no garantiza deduplicación entre alarmas o instalaciones autenticadas que compartan token.

No se fusionarán, desactivarán ni eliminarán automáticamente instalaciones o alarmas al migrar o al llegar al cutoff; se conservan alarmas y su `enabled`. No se usará el token FCM como prueba de propiedad. No se enviaron notificaciones reales y no se modificó `pushService`.

## Alternativa para una fase futura

Tras implementar autenticación, autorización y la política de recuperación, medir de forma agregada la frecuencia de colisiones. Si se autoriza dedup:

1. Definir la unidad de deduplicación (instalación autenticada, token, condición efectiva, ciclo de lectura y ventana temporal).
2. Decidir qué alarma representa el mensaje y cómo preservar el estado/rearme de todas las demás.
3. Definir interacción con `enabled`, permisos, idioma, revocación y token rotado.
4. Diseñar una clave idempotente y outbox/ledger transaccional con expiración; tratar entregas repetidas como posibles y no prometer exactly-once.
5. Probar fallos antes/después de aceptación FCM, concurrencia multiworker, token inválido/renovado y cierre de instalación.
6. Obtener aprobación para la migración y el comportamiento UX antes de cambiar el envío.

## Decisión pendiente

No se recomienda bloquear notificaciones legítimas por una heurística basada únicamente en token, UUID, igualdad de umbral o `collapse_key`. La deduplicación permanece fuera de alcance y requiere aprobación específica.
