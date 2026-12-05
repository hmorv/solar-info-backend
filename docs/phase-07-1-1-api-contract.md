# Fase 7.1.1c — Contrato API v2

**Estado:** contrato implementado en el backend local; no desplegado.

> Implementación 7.1.1c: las rutas privadas v2, autenticación, registro, rotación/revocación y gates legacy existen en el backend. El frontend/Android seguro aún no está implementado, por lo que registro v2 está desactivado por defecto. No hubo despliegue. `revision` y `generation_id` son exclusivamente de servidor y no forman parte del contrato de entrada.

## Convenciones

- Todas las rutas privadas v2 requieren TLS y `Authorization: Bearer dxs1.<uuid>.<secret>`. El registro inicial acepta una credencial generada por el cliente y persistida de forma segura antes de llamar.
- La autenticación inicial y el registro solo se ofrecen en Android. `ios` y `web` quedan fuera del alcance inicial.
- Cada body v2 tiene una allowlist estricta. Propiedades desconocidas —incluidos `installationId`, `ownerId`, propietario, estado de autenticación, `revision` y `generation_id`— se rechazan con `400 INVALID_REQUEST`; no se ignoran ni se usan para autorizar. El propietario se obtiene únicamente del principal autenticado. `GET /installations/me` no acepta ID de instalación; las operaciones de alarma acotan la consulta al principal y al ID de alarma.
- No incluir credenciales, tokens FCM ni secretos en URL, query, telemetry, errores o logs. Excluir Authorization y campos secretos de logging en proxies y observabilidad.
- Los errores incluyen `{"code":"...","error":"..."}`. Algunos añaden `requestId` o, para el límite de alarmas, `limit` y `count`. No devolver SQL ni stack. Credencial malformada/no coincidente, instalación inexistente y revocada producen la misma respuesta `401 INVALID_CREDENTIAL`; no se revela si el UUID existe ni su estado.
- UUID y secreto se validan estrictamente; secreto decodificado exactamente de 32 bytes; formatos no canónicos rechazados.

## Instalaciones

### `POST /api/v2/installations`

Registro autenticado idempotente. El cliente genera y persiste el bearer antes de llamar.

**Cuerpo**

```json
{
  "platform": "android",
  "language": "es",
  "notificationsEnabled": true,
  "pushToken": "token FCM actual o null"
}
```

`platform` debe ser `android`; `ios` y `web` se rechazan. Idioma: uno de los 13 códigos soportados; permiso: booleano. `pushToken` es opcional, de longitud acotada y secreto de direccionamiento. No se permite `installationId` en el body: el UUID se deriva de la credencial. Cualquier campo no listado se rechaza con `400 INVALID_REQUEST`.

**Resultados:** `201` en creación; `200` al repetir la misma credencial activa, ambos con `{"installationId":"...","status":"authenticated"}`. Si el UUID está ocupado por cualquier fila que no pueda autenticarse con esa credencial —legacy, revocada o con otro verificador— se devuelve el mismo `409 INSTALLATION_CONFLICT`, sin indicar el motivo; el cliente genera otro UUID. Nunca se devuelve el secreto ni el verificador.

### `GET /api/v2/installations/me`

Devuelve solo la instalación del principal autenticado:

```json
{
  "installationId": "uuid",
  "status": "authenticated",
  "platform": "android",
  "language": "es",
  "notificationsEnabled": true,
  "createdAt": "...",
  "authenticatedAt": "...",
  "credentialRotatedAt": null
}
```

No devuelve token FCM, verificador, credencial ni datos de otras instalaciones.

### `PATCH /api/v2/installations/me`

Campos opcionales permitidos: `language`, `notificationsEnabled`, `pushToken`. Cambiar solo el token no crea una instalación y requiere la credencial actual. No acepta `installationId`, `authState`, `enabled`, ni campos arbitrarios. Cambio de token y metadatos se aplica en una transacción. Respuesta `200` con `{"installationId":"...","updated":true}`, sin revelar el token.

### `POST /api/v2/installations/me/rotate`

Rotación recuperable en dos fases, aprobada. La credencial activa no caduca automáticamente. El pendiente caduca 24 horas después de prepararse.

```json
{
  "rotationId": "uuid aleatorio del cliente",
  "newCredential": "dxs1.<mismo uuid>.<nuevo secreto aleatorio>"
}
```

El cliente guarda la nueva credencial en almacenamiento seguro antes de enviar.

1. **Preparar:** el cliente genera y persiste el secreto nuevo antes de transmitirlo. Envía el bearer activo anterior y `{ "rotationId": "...", "newCredential": "dxs1.<mismo uuid>.<secreto nuevo>" }`. En una transacción el servidor bloquea la instalación y guarda `pending_verifier`, `pending_key_version`, `pending_rotation_id` y `pending_expires_at = ahora + 24 h`. El bearer activo sigue autorizando rutas ordinarias; la credencial pendiente solo puede confirmar esta misma rotación. Un retry con el mismo bearer, ID y candidato devuelve `{"status":"pending"}`. Una operación distinta mientras hay pendiente devuelve `409 ROTATION_IN_PROGRESS`; mismo ID con candidato distinto devuelve `409 ROTATION_CONFLICT`.
2. **Confirmar:** se presenta el nuevo bearer y `{ "rotationId": "..." }` al mismo endpoint. La ruta especial verifica el verificador pendiente y, bajo el lock de instalación, comprueba ID/caducidad. En una transacción promueve el pendiente a credencial activa, actualiza `credential_rotated_at`, guarda `last_completed_rotation_id` y limpia los campos pendientes. Devuelve `{"status":"completed"}`. La credencial anterior queda invalidada en el commit; la nueva pasa a autorizar rutas privadas ordinarias.
3. **Respuesta de preparación perdida:** el cliente reintenta con el bearer anterior y el mismo ID/candidato; el servidor devuelve el mismo estado pendiente. Si hay dos preparaciones concurrentes iguales, una crea el estado y la otra lo reconoce; una distinta no lo sobrescribe.
4. **Respuesta de confirmación perdida:** el cliente ya tenía persistida la credencial nueva. Reintenta con el nuevo bearer y el mismo `rotationId`; si coincide con `last_completed_rotation_id` y la credencial activa, el servidor devuelve `completed` sin rotar otra vez. Dos confirmaciones concurrentes con el nuevo bearer se serializan: la primera confirma y la siguiente se resuelve por `last_completed_rotation_id`. Un retry con el bearer anterior tras el commit recibe el `401 INVALID_CREDENTIAL` genérico.
5. **Expiración:** al cumplirse 24 horas, la credencial activa anterior sigue válida y no caduca. Una petición autenticada con el bearer anterior expira/limpia el pendiente bajo lock y devuelve `409 ROTATION_EXPIRED`; después puede iniciarse otra rotación. El pendiente expirado no autoriza ni confirma. La expiración se comprueba también durante la confirmación; una confirmación concurrente con la expiración se decide bajo el mismo lock.

No se cambia UUID durante la rotación. El secreto activo no tiene expiración automática. `last_completed_rotation_id` se usa para la repetición recuperable de confirmaciones; no convierte la credencial anterior en válida.

### `POST /api/v2/installations/me/revoke`

Revocación terminal, autenticada y sin body. La primera transición válida elimina `credential_verifier`, `credential_key_version` y todos los campos pendientes/verificadores, escribe `auth_state='revoked'` y `revoked_at`, limpia `push_token` y establece `notifications_enabled=0`. Conserva la fila de instalación y todas las alarmas sin cambiar `enabled`. Devuelve `204`. La revocación no puede reactivarse ni volver a legacy.

El efecto es idempotente, pero la respuesta de un retry no tiene que ser idéntica: la credencial usada en la primera llamada queda invalidada; una llamada posterior con ella recibe el mismo `401 INVALID_CREDENTIAL` que cualquier credencial inválida. No se distingue el estado revocado a terceros. Sin la credencial activa no se puede revocar usando solo UUID o token FCM.

## Alarmas

### `GET /api/v2/alarms`

Devuelve un array de alarmas solo del principal con `id`, `installationId`, `parameter`, `condition`, `value`, `enabled`, `lastState`, `lastTriggeredAt`, `createdAt` y `updatedAt`. No admite `installationId` como filtro de propietario.

### `POST /api/v2/alarms`

```json
{
  "id": "uuid del cliente para reintentos",
  "parameter": "kindex",
  "condition": "greater",
  "value": "5",
  "enabled": true
}
```

El ID no establece propiedad. Los límites, validación, normalización y detección de duplicados usan la lógica común de `alarmRules.js` y el controlador existente. Alta nueva: `201` con `{id, parameter, condition, value, enabled}`; repetir el ID de la misma instalación con condición equivalente y mismo `enabled`: `200` con esos campos; ID ocupado por otra instalación o con contenido distinto: `409 ALARM_ID_CONFLICT` genérico. Crear condición equivalente con otro ID: `409 DUPLICATE_ALARM`. Se conserva el límite actual: `409 ALARM_LIMIT_REACHED` con `limit` y `count`. Las respuestas de conflicto permiten inferir que un ID está ocupado, aunque no revelan propietario ni contenido; usar IDs aleatorios nuevos y no considerarlos secretos.

Ejemplo válido adicional con A-index decimal:

```json
{
  "id": "uuid-del-cliente",
  "parameter": "aindex",
  "condition": "greater",
  "value": "5.5",
  "enabled": true
}
```

### `PATCH /api/v2/alarms/:id`

Permite únicamente `parameter`, `condition`, `value`, `enabled`. Devuelve `200 {"id":"...","updated":true}`. Todas las operaciones se acotan al `installationId` derivado del principal; una alarma ajena/inexistente devuelve el mismo `404 ALARM_NOT_FOUND`. Se conservan reglas PATCH actuales: entrada explícitamente inválida no se ignora ni se sustituye por valor anterior; deshabilitar o borrar un umbral histórico inválido sigue permitido sin cambiarlo; una condición nueva requiere umbral válido; equivalencias válidas no rearman ni incrementan `revision`.

### `DELETE /api/v2/alarms/:id`

Elimina únicamente dentro del propietario autenticado. `204` en éxito; `404 ALARM_NOT_FOUND` si ajena o ausente.

### Rutas públicas

- `GET /api/alarms/limits` se mantiene pública e idéntica.
- GET solares e ionosféricas públicas se conservan.
- Ninguna otra ruta de alarmas o dispositivos es pública tras el plazo legacy.
- Durante coexistencia, una ruta legacy que encuentre una instalación inexistente, autenticada o revocada puede responder `404 RESOURCE_NOT_FOUND`; PATCH/DELETE también pueden responder `404 ALARM_NOT_FOUND` si la alarma no existe. Tras cutoff, solicitudes legacy válidas que alcanzan el gate reciben `410 LEGACY_API_DISABLED`; validación previa, limitación o búsqueda inicial pueden producir otros errores.

## Códigos estables

| HTTP | Código | Uso |
|---|---|---|
| 400 | `INVALID_REQUEST` | JSON/forma incorrectos o campo no permitido, incluidos campos de propietario enviados por el cliente. |
| 400 | `INVALID_PLATFORM` | El registro solo acepta `platform: "android"`. |
| 400 | `INVALID_LANGUAGE` | Idioma no soportado o tipo inválido. |
| 400 | `INVALID_NOTIFICATIONS_ENABLED` | `notificationsEnabled` no es booleano. |
| 400 | `INVALID_PUSH_TOKEN` | Token no nulo vacío, con espacios exteriores, de tipo incorrecto o de más de 512 caracteres. |
| 400 | `INVALID_ALARM` | El contenido permitido no incluye los datos necesarios para construir una alarma, por ejemplo un campo requerido. |
| 400 | `INVALID_ALARM_ID` | ID de alarma con formato incorrecto. |
| 400 | `INVALID_INSTALLATION_ID` | ID inválido en rutas legacy; el UUID v2 procede de la credencial canónica. |
| 400 | `INVALID_PARAMETER` | Parámetro no soportado. |
| 400 | `INVALID_CONDITION` | Condición no admitida. |
| 400 | `INVALID_THRESHOLD` | Umbral inválido para una condición nueva o modificada. |
| 400 | `INVALID_ENABLED` | `enabled` no es booleano. |
| 400 | `NO_FIELDS_TO_UPDATE` | PATCH vacío. |
| 401 | `AUTH_REQUIRED` | Falta Authorization. |
| 401 | `INVALID_CREDENTIAL` | Credencial malformada, versión no soportada, incorrecta, UUID inexistente o revocado; misma respuesta genérica en todos esos casos. |
| 404 | `ALARM_NOT_FOUND` | Alarma ausente o de otro propietario. |
| 404 | `RESOURCE_NOT_FOUND` | En rutas legacy durante convivencia, instalación ausente o protegida; mismo resultado para no enumerar su estado. |
| 404 | `NOT_FOUND` | Ruta o método no encontrado. |
| 409 | `INSTALLATION_CONFLICT` | UUID no disponible para esa credencial; no revelar si está ocupado por instalación legacy, revocada u otra credencial. |
| 409 | `ALARM_ID_CONFLICT` | ID repetido con contenido distinto. |
| 409 | `DUPLICATE_ALARM` | Condición equivalente existente. |
| 409 | `ALARM_LIMIT_REACHED` | Límite por instalación alcanzado. |
| 409 | `ROTATION_IN_PROGRESS` | Hay otra rotación pendiente. |
| 409 | `ROTATION_CONFLICT` | `rotationId` ya existe con candidato diferente. |
| 409 | `ROTATION_EXPIRED` | Pendiente caducado; el bearer anterior sigue siendo actual. |
| 410 | `LEGACY_API_DISABLED` | Fecha de retirada alcanzada o retirada anticipada persistida. |
| 413 | `REQUEST_TOO_LARGE` | JSON superior al límite del servidor (100 KB). |
| 429 | `RATE_LIMITED` | Límite global o específico superado. |
| 500 | `INTERNAL_ERROR` | Error genérico sin detalle sensible. |
| 503 | `AUTH_UNAVAILABLE` | Keyring no disponible; la autenticación privada no puede comprobar la credencial. |
| 503 | `REGISTRATION_DISABLED` | Alta v2 deshabilitada por configuración, no indica que la credencial sea inválida. |
| 503 | `PRIVATE_SCHEMA_UNAVAILABLE` | Preflight privado todavía pendiente o fallido; todas las rutas v2 fallan cerradas. |
| 503 | `LEGACY_STATE_UNAVAILABLE` | Estado persistente legacy no se puede leer o falta la fila; el acceso legacy falla cerrado. |

El cuerpo de `503 REGISTRATION_DISABLED` es `{"error":"Installation registration is unavailable","code":"REGISTRATION_DISABLED"}`; el de `503 AUTH_UNAVAILABLE`, `{"error":"Private authentication is unavailable","code":"AUTH_UNAVAILABLE"}`. Para estado legacy no disponible: `{"error":"Legacy access state is unavailable","code":"LEGACY_STATE_UNAVAILABLE","requestId":"..."}`. `PRIVATE_SCHEMA_UNAVAILABLE` devuelve `{"error":"Private API schema is unavailable","code":"PRIVATE_SCHEMA_UNAVAILABLE"}`. `INTERNAL_ERROR` también incluye `requestId`. El registro deshabilitado se comprueba antes del keyring y bearer, pero después de validar query/body en el router y del preflight. El cliente Angular futuro debe tratar 503 como indisponibilidad, conservar credencial y caché y no recurrir a legacy.

### Límites reales

| Limitador | Clave y default | Qué contabiliza |
|---|---|---|
| Global `/api` | IP, 60/min | Todas las solicitudes, incluidas públicas, legacy, v2 y fallidas; precede a los demás. `/health` queda fuera. |
| Registro v2 | IP, 20/15 min | Todas las solicitudes que alcanzan el router de registro, incluso exitosas y rechazadas. |
| Autenticación v2 | IP, 100/15 min | Solo respuestas finales no exitosas (HTTP ≥400 o conexión interrumpida) en rutas privadas distintas del registro; `skipSuccessfulRequests` descuenta las respuestas <400 al finalizar. Incluye errores de validación o negocio posteriores a la autenticación. |
| Intentos de rotación | IP, 5/hora | Solo respuestas finales no exitosas de la ruta de rotación: `skipSuccessfulRequests` descuenta las exitosas. No es un límite de todas las rotaciones por IP. |
| Rotación | Instalación autenticada, 5/hora | Todas las solicitudes de rotación que superan autenticación, incluso fallidas o reintentos; actúa además del límite IP. |
| Escrituras v2 | Instalación autenticada, 60/min | Todas las solicitudes que alcanzan el limitador de PATCH de instalación, revocación y POST/PATCH/DELETE de alarmas; incluye respuestas fallidas posteriores. No incluye registro ni rotación. |

Las solicitudes en curso cuentan provisionalmente antes de descontar éxitos, por lo que la concurrencia puede provocar 429 incluso con `skipSuccessfulRequests`. Los limitadores IP comparten la IP determinada por Express y su configuración `trust proxy`; la autenticación y rotación IP son limitadores distintos, ambos aplicados a rotación. El límite global por minuto puede bloquear antes que los específicos. Los stores son en memoria por proceso y no ofrecen cuota distribuida. No se modificaron los valores numéricos aprobados.

## Reutilización y compatibilidad

Las rutas v2 llaman a la lógica existente de alarmas y a `alarmRules.js`; no mantienen reglas distintas de normalización, duplicados o transacciones. Legacy obtiene propietario de la ruta/cuerpo solo después de comprobar `auth_state='legacy'` bajo bloqueo. V2 obtiene propietario del bearer. La fase 7.1.1b acepta A-index decimal no negativo y conserva la evaluación histórica `5.5`; v2 reutiliza esas reglas. En v2 los campos de propietario se rechazan por allowlist, y ninguna ruta obtiene el owner del body.
