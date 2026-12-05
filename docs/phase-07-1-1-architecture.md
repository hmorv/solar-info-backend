# Fase 7.1.1c — Arquitectura de autenticación backend

**Estado:** implementación backend en el worktree; sin despliegue ni acceso a producción.
**Fuentes de diseño:** decisiones aprobadas en 7.1.1a/7.1.1b.
**Alcance:** credenciales por instalación, API privada v2, protección legacy, cutoff persistente y ABA.

> La autenticación y las rutas privadas v2 están implementadas en el backend. La migración 004 y su runner existen y se probaron solo en MariaDB desechable. El frontend, el plugin Android Keystore y la recuperación de caché no se modificaron; DXSun 2.0 debe conservar el secreto antes del registro y no usar Preferences/localStorage como fallback. No hubo migración productiva, Firebase real ni despliegue.

## Alcance y método

La implementación se realizó solo en `solar-info-backend`, preservando los cambios preexistentes. Se usaron credenciales aleatorias de prueba y cuatro contenedores MariaDB 11.8.9 desechables; no se leyeron credenciales reales, no se accedió a producción y no se enviaron mensajes Firebase. El frontend permaneció intacto.

La carpeta `android/` está disponible en el frontend. Se verificaron `package-lock.json`, `android/variables.gradle`, `android/app/build.gradle` y `android/app/src/main/AndroidManifest.xml`; no se hallaron reglas Android de exclusión de backup. No se modificó ningún archivo de aplicación o dependencia.

## Estado actual observado

- El frontend existente conserva el UUID y la caché en Capacitor Preferences. Ese almacén no protege secretos; la implementación backend no añade ni presupone un almacenamiento seguro de credenciales.
- `AlarmService` consulta `/api/alarms/:installationId`; el alta envía `installationId` en el cuerpo y el PATCH/DELETE usan el ID de alarma. La caché `solarAlarms` se guarda en Preferences.
- `InstallationService` puede actualizar token FCM, plataforma, idioma y permiso mediante `POST /api/push/devices`. El backend hace upsert según el ID suministrado.
- Las escrituras actuales de `alarms` se concentran en `alarmsController.js` (INSERT, PATCH dinámico y DELETE) y `alarmEvaluator.js` (rearme de `last_state`, y `last_state`/`last_triggered_at` después de un envío aceptado). Las escrituras de `push_devices` son el upsert de registro y la limpieza condicional de token del evaluador. El evaluador solo debe limpiar el token si el valor continúa igual.
- El frontend nativo inicializa `PushNotificationService`; con permiso denegado sincroniza `notificationsEnabled=false`, y con permiso concedido envía el token al evento de registro. La selección de idioma también sincroniza metadatos de instalación. Estos metadatos no autentican la instalación.
- Las rutas v2 derivan el propietario únicamente del bearer autenticado. Las rutas legacy aceptan exclusivamente filas con `auth_state='legacy'` y vuelven a comprobarlo bajo bloqueo transaccional; los identificadores y token FCM no prueban propiedad.
- `GET /api/alarms/limits` es público y debe seguir siéndolo. Las consultas solares e ionosféricas públicas quedan fuera del cambio.
- `alarmRules.js` centraliza normalización, identidad de condición y validación. Los controladores legacy y v2 deben reutilizar esta lógica y las reglas transaccionales existentes.
- `alarmEvaluator.js` contrasta generación y revisión antes del envío y en rearme/escrituras. Las pruebas reales cubren A→B→A, disable→enable y delete/recreate; permanece la ventana entre la última comprobación y aceptación de Firebase.
- `trust proxy` queda desactivado por defecto y solo acepta IPs/CIDRs explícitos. Hay límites globales y específicos por ruta; el store es en memoria por proceso.
- Morgan registra solo ruta saneada, método, estado y metadatos de solicitud; nunca Authorization, query, cuerpo ni token. El manejador de errores registra códigos saneados y request ID, no stack/mensaje SQL.

## Arquitectura recomendada

### Principal y credencial

1. Cada instalación nueva genera un UUID y un secreto independiente de 32 bytes mediante CSPRNG en el cliente.
2. El cliente persiste el secreto en almacenamiento nativo seguro **antes** de hacer cualquier solicitud. Si la escritura segura falla, no registra la instalación y muestra un error recuperable.
3. La credencial opaca es `dxs1.<UUID>.<base64url-secreto>`. El secreto codificado tiene 43 caracteres sin padding. El UUID es identificador, no prueba de propiedad.
4. Se envía solo sobre HTTPS, como bearer en `Authorization`. El servidor valida el formato canónico y calcula HMAC-SHA-256 con una clave de 32 bytes. La entrada incluye el dominio `DXSun installation credential\0`, el byte de versión, los 16 bytes del UUID y los 32 bytes del secreto. MariaDB conserva únicamente el verificador binario y la versión de clave.
5. Se compara el verificador usando `crypto.timingSafeEqual` después de validar longitudes fijas. Los errores de credencial no revelan si el UUID existe, está revocado o falló el verificador.
6. La credencial nunca se acepta desde query strings, URLs, telemetry, logs ni campos que se registren íntegramente.

La clave HMAC se configura con `DXSUN_HMAC_ACTIVE_VERSION` y `DXSUN_HMAC_KEYS`; no se comparte con clientes ni se almacena en MariaDB. El registro queda deshabilitado por defecto. Si la configuración es inválida, el proceso arranca con autenticación privada deshabilitada y registra solo un código saneado; no imprime la clave ni el valor de entorno. Se deben conservar versiones anteriores para credenciales que aún las usan.

La rotación de clave de servidor es distinta de la rotación de credencial del cliente. El endpoint de registro vuelve a calcular el verificador con la versión activa después de validar la credencial existente; las demás rutas no hacen re-HMAC. Se deben conservar las claves antiguas mientras existan instalaciones que no hayan vuelto a registrarse con su credencial. No se almacena el secreto del cliente.

Se recomienda secreto generado por el cliente, en vez de uno generado por el servidor: el cliente puede guardar la credencial antes de transmitirla y reintentar un registro cuyo resultado se perdió. Si el servidor crea el secreto y la respuesta se pierde, el cliente no puede recuperarlo sin mantenerlo en claro en el servidor o emitir otra instalación.

### Registro, renovación y revocación

- `POST /api/v2/installations` es idempotente para la misma credencial: una repetición valida el mismo verificador y devuelve la instalación existente sin duplicar registros. Una UUID que ya pertenezca a una fila legacy no se reclama ni se convierte; se responde conflicto y el cliente crea una identidad nueva.
- La renovación aprobada es en dos fases con `rotationId`; el candidato se persiste en Android antes de transmitirlo. El pendiente expira a las 24 horas, la credencial activa no caduca automáticamente, y `last_completed_rotation_id` permite reintentar la confirmación después de perder la respuesta.
- La revocación es terminal: elimina verificadores activos y pendientes, limpia `push_token`, establece `notifications_enabled=0`, conserva instalación y alarmas y no cambia `enabled`. La primera revocación autorizada responde 204; un reintento con la credencial invalidada recibe el 401 genérico.
- Si se pierde la clave del cliente, no hay recuperación de cuenta por diseño. Se crea una instalación nueva y se recupera lo posible desde la caché local; la credencial antigua no se puede reconstruir ni revocar desde el cliente.

### API v2 y lógica común

La autenticación construye un principal de servidor con el ID derivado de la credencial. La propiedad nunca procede del cuerpo o de la ruta del cliente. El nuevo router llama a la misma capa de dominio que legacy para validación, normalización, límite de alarmas, duplicados, PATCH y transacciones; no replica esas reglas.

El middleware por sí solo no basta para resolver carreras legacy/migración. Las operaciones legacy comprueban `auth_state='legacy'` dentro de la transacción mientras mantienen el bloqueo de `push_devices`; el registro v2 y legacy usan upsert no destructivo y vuelven a leer el estado bajo bloqueo. Un deadlock de registro se reintenta una vez; si no se recupera, el error se propaga. No se modifica una fila autenticada o revocada desde legacy.

Se conservan los límites por ruta configurables: por defecto, registro 20/15 min/IP para todas las solicitudes, autenticación 100/15 min/IP para respuestas fallidas, rotación 5/hora/IP para respuestas fallidas y 5/hora/instalación para todas, y escrituras 60/min/instalación para todas. El límite global existente es 60/min/IP para todas las solicitudes a `/api`. Los contadores son en memoria por proceso; sin store compartido ni App Check no evitan registros distribuidos. El registro tiene kill switch `DXSUN_AUTH_REGISTRATION_ENABLED=false`. Véase el detalle de concurrencia y `skipSuccessfulRequests` en el contrato.

### Contención y retirada legacy aprobadas

La ventana de convivencia dura 90 días desde la publicación de DXSun 2.0. Su instante exacto en UTC se fijará a partir del momento efectivo de publicación; hasta entonces no hay una fecha de calendario. Durante esa ventana:

- Legacy puede operar solo sobre filas que siguen en estado `legacy`.
- Cualquier ID autenticado o revocado queda bloqueado también en `POST /api/push/devices`.
- Ningún error de autorización o red activa un fallback a rutas sin autenticación.
- El registro legacy no puede convertir una fila protegida en legacy ni reemplazar su token.

Al llegar al plazo se retiran las rutas privadas legacy de alarmas y registro/actualización de dispositivos, y se suspende la evaluación/notificación de instalaciones legacy. Se conservan instalación, alarmas y su estado `enabled`; no se borran, fusionan, desactivan ni reclaman automáticamente. Una instalación antigua no se reclama mediante UUID ni token FCM. La ruta pública de límites y las consultas solares/ionosféricas no forman parte de la retirada.

La migración 004 crea `dxsun_system_state` con fecha de publicación/cutoff persistida y una fila singleton; `scripts/legacy-retirement.js initialize` la fija una sola vez (90 días calculados en MariaDB UTC), y rechaza una segunda fecha distinta. `retire-early` registra una retirada terminal anticipada. Las rutas legacy y el evaluador consultan el estado persistido y fallan cerrados si no existe.

La fecha no se deriva de un flag que pueda ampliarse. Sin embargo, un binario antiguo que ignore la tabla todavía podría reabrir rutas tras rollback. La protección operativa frente a rollback está pendiente de 7.1.1g: requiere mínimo de versión de backend y una regla de ingress/deployment que siga bloqueando las rutas legacy. No se ha modificado infraestructura ni se ha probado esa barrera. La recuperación de base de datos debe verificar el cutoff antes de exponer tráfico.

### Migración y recuperación

Queda descartada la migración basada en un desafío Firebase al token “anterior”. La API actual permite que quien conoce el UUID sustituya ese token, por lo que un desafío solo prueba control del token que quedó almacenado en el instante del envío, no la identidad histórica de la instalación.

La alternativa aprobada, todavía pendiente de implementar, es crear una instalación nueva autenticada solo en Android y ofrecer recuperación de alarmas desde la caché local existente, sin transición de una instalación legacy. Las alarmas recuperadas reciben IDs nuevos, con correspondencia local estable persistida antes del envío para reintentos. Se validarán parámetros y umbrales con las reglas compartidas y se comunicarán pérdidas. La caché original permanecerá intacta hasta confirmar la recuperación. No se reclama ni se modifica la instalación o alarmas remotas antiguas usando solo su UUID o token FCM.

## ABA del evaluador

La fase 7.1.1b implementó `alarms.revision BIGINT UNSIGNED NOT NULL DEFAULT 0` y `generation_id BINARY(16)`. La revisión incrementa una vez por operación cuando cambia la condición efectiva o `enabled`; no cambia por equivalencias, no-ops, `last_state` o `last_triggered_at`.

El evaluador conserva la revisión de su primera lectura, la compara inmediatamente antes del envío y condiciona el rearme/las escrituras por generación y revisión. Una vuelta A→B→A o disable→enable ya no pasa la comparación antigua; la generación también evita confundir normalmente una fila borrada y recreada con el mismo ID.

La comprobación no puede ser atómica con el servicio Firebase: una modificación posterior a la última lectura pero anterior a la aceptación del mensaje puede producir un envío obsoleto. La revisión evita sobrescribir estado nuevo, pero no puede cancelar ese envío ni ofrecer entrega exactamente una vez. Las generaciones nuevas usan CSPRNG de 128 bits; el backfill histórico usa `UUID()` de MariaDB y un índice único. No existe tombstone; para altas CSPRNG la posibilidad de colisión no es matemáticamente cero. Véanse [resolución ABA](phase-07-1-1b-aba-resolution.md) y [diseño de base de datos](phase-07-1-1-database-design.md).

## Estado de decisiones e implementación

- Backend: parser/HMAC, middleware, errores genéricos, alta idempotente, PATCH de metadatos, rotación en dos fases, revocación terminal, API privada v2, rate limits, preflight de esquema, protección legacy, cutoff persistente y retry acotado de deadlock implementados.
- MariaDB: migraciones 001–004 y ledger/checksums probados en contenedores desechables; no aplicadas en producción.
- Evaluador: `revision`/`generation_id`, filtros de estado/permisos/token y escrituras condicionales ABA probadas con MariaDB real.
- Cliente: almacenamiento Keystore, persistencia previa, recuperación de caché, backup/restore y migración de clientes siguen pendientes; no se modificó frontend.
- Operación: fijar publicación real con el comando explícito de `scripts/legacy-retirement.js`; establecer protección ingress/rollback antes de producción.

## Referencias principales

- [Firebase: FCM en Android](https://firebase.google.com/docs/cloud-messaging/android/get-started), [recepción de mensajes](https://firebase.google.com/docs/cloud-messaging/android/receive-messages), [envío con Admin SDK](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk) y [entrega](https://firebase.google.com/docs/cloud-messaging/understand-delivery).
- [Android Keystore](https://developer.android.com/privacy-and-security/keystore), [Auto Backup](https://developer.android.com/identity/data/autobackup), [permiso de notificaciones](https://developer.android.com/develop/ui/compose/notifications/notification-permission).
- [Capacitor 8 Android](https://capacitorjs.com/docs/v8/android), [target SDK](https://capacitorjs.com/docs/v8/android/setting-target-sdk), [Push Notifications](https://capacitorjs.com/docs/v8/apis/push-notifications) y [Preferences](https://capacitorjs.com/docs/v8/apis/preferences).
- [Firebase App Check](https://firebase.google.com/docs/app-check); attestation de app no sustituye a la autorización de una instalación.
- Repositorio y esquema local: `src/controllers/alarmsController.js`, `src/controllers/pushController.js`, `src/services/alarmEvaluator.js`, `src/services/alarmRules.js`, `src/server.js` y `scripts/add_push_alerts.sql` del backend.
