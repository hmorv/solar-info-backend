# Fase 7.1.1c — Modelo de amenazas y controles implementados

**Estado:** matriz revisada sobre la implementación local; no es una auditoría de producción. Probabilidad e impacto son estimaciones cualitativas, no métricas operativas.

> Backend implementado y probado en MariaDB desechable. El frontend y su plugin Keystore no se modificaron; los riesgos de persistencia/backup del cliente siguen abiertos. No hubo acceso a producción ni mensajes Firebase reales. La fecha UTC de publicación debe fijarse mediante el comando administrativo aprobado.

## Activos y límites de confianza

**Activos:** alarmas y umbrales; credenciales bearer por instalación; verificador HMAC y claves de servidor; token FCM; idioma y permiso; disponibilidad de API/MariaDB; estado del evaluador.

**Límites:** cliente Capacitor potencialmente manipulado; API pública; reverse proxy; backend; MariaDB; Firebase/FCM; Android Keystore y almacenamiento local; versiones antiguas de la app durante el plazo de coexistencia.

**Suposiciones:** TLS válido; backend y clave de entorno no comprometidos; MariaDB InnoDB; despliegue de servidor con configuración del proxy conocida. No se supone que un UUID, token FCM, ID de alarma o instalación Firebase pruebe propiedad.

## Matriz

| Amenaza | Prob. | Impacto | Mitigación implementada o planificada | Riesgo residual |
|---|---|---|---|---|
| Lectura o modificación de alarmas ajenas | Media | Alto | Middleware HMAC, propietario interno no enumerable, consultas acotadas al principal; allowlist rechaza `installationId`; integración MariaDB prueba aislamiento. | Medio: robo de bearer o compromiso del proceso cliente. |
| Apropiación de instalaciones legacy | Media | Alto | UUID/token no reclaman filas; rutas legacy transaccionan y bloquean la fila; registro v2 ocupado devuelve conflicto genérico; cutoff se fija en tabla persistente. | Medio: clientes antiguos pueden operar solo mientras su fila siga legacy y antes del cutoff; no se demuestra propiedad remota histórica. |
| Sustitución de token FCM | Baja para filas protegidas | Alto | V2 exige bearer; legacy solo modifica filas `legacy`; revocación limpia token y deshabilita notificaciones. Carrera legacy/v2 probada con MariaDB real. | Medio: token comprometido fuera de DXSun; no hay acuse efectivo de entrega de FCM. |
| Robo de credencial | Media | Alto | 256 bits aleatorios, HMAC con clave separada, comparación en tiempo constante, no logs, rotación y revocación backend. | Alto hasta completar almacenamiento Keystore del cliente; malware/root puede usar una credencial activa. |
| Filtración de MariaDB | Media | Alto | Solo HMAC/verificadores, claves fuera de DB; check constraints y migración aditiva. | Medio: tokens FCM, metadatos y alarmas siguen en DB; compromiso conjunto de app y clave HMAC escala el impacto. |
| Filtración de logs | Baja en backend | Alto | Morgan omite Authorization, query y cuerpo; path saneado; error logger registra solo request ID/código. | Medio: proxy, hosting, APM o logs del cliente pueden tener políticas distintas y requieren revisión. |
| Registro masivo | Media | Medio/alto | Kill switch, formato acotado y límites configurables por IP; límite global. | Alto/distribuido: rate limit en memoria por proceso, sin App Check/store compartido ni prueba de cliente. |
| Replay o concurrencia de rotación | Media | Alto | Operación de dos fases, pendiente de 24 h, `rotation_id`, lock de instalación, `last_completed_rotation_id` y confirmación transaccional; el pendiente no autoriza rutas privadas ordinarias. | Medio: caídas/reintentos requieren cliente que conserve de forma segura ambas credenciales hasta la confirmación. |
| Abuso de endpoints antiguos | Media | Alto | El backend lee cutoff persistido; rutas privadas legacy responden 410 tras fecha y filtran filas autenticadas/revocadas antes del cutoff; `GET /api/alarms/limits` sigue público. | Medio: un binario legacy antiguo que ignore la tabla puede reabrir rutas si ingress/rollback no lo bloquea. |
| Carrera entre migración y legacy | Baja tras pruebas | Alto | Bloqueos transaccionales de instalación y revalidación; registro upsert no destructivo; reintento único ante deadlock. Cuatro ejecuciones MariaDB incluyen una carrera legacy/v2. | Bajo/medio: cargas mayores pueden repetir deadlocks; tras agotar el retry, el error se propaga. |
| Manipulación de cabeceras proxy | Baja con config correcta | Medio/alto | `trust proxy=false` por defecto; solo IP/CIDR explícitos; validar proxy de borde y rate limit desde la topología real. | Medio: configuración operativa aún no desplegada ni probada frente al ingress real. |
| Pérdida de credencial durante renovación | Media | Alto | Rotación de dos fases, candidato pendiente 24 h, `last_completed_rotation_id`, retry de confirmación con bearer nuevo. | Alto hasta cliente con almacenamiento seguro; si se pierden ambos secretos no hay recuperación de cuenta. |
| Rollback inseguro | Media | Crítico | Cutoff y retirada almacenados en `dxsun_system_state`, inicialización write-once y preflight fail-closed. | Alto si se restaura un binario antiguo que ignore la tabla o una copia sin el estado; política ingress/versión mínima no forma parte del código probado. |
| ABA de condición/enabled | Baja tras fase 7.1.1b | Alto | `revision` aumenta ante cambios efectivos y `generation_id` protege delete/recreate; el evaluador compara ambos antes del envío y en escrituras condicionales. | Medio: aceptación Firebase después de la última comparación y probabilidad residual de colisión de generación; no exactly-once. |
| Mensaje Firebase no recibido | Media | Medio | Tratar respuesta Admin como aceptación, no entrega; observabilidad agregada y UX no promete entrega; conservar reintentos según política. | Medio: offline, permisos, límites de SO, app detenida, token caducado o entrega tardía. |

## Riesgo probado frente a diseño

Las mitigaciones descritas son controles de esta implementación local, no controles desplegados. Las pruebas cubren rutas v2, conflicto legacy/v2, reintentos de rotación, revocación y cutoff persistido con datos sintéticos. No se verificó configuración de producción, TLS, proxy, permisos de MariaDB ni una política real de rollback/ingress.

## Controles de logs y proxy

Morgan omite `Authorization`, query, cuerpo, referer y user-agent; el path se reduce a rutas estáticas o `:id`. El manejador registra request ID y un código validado, no stack/mensaje. Se debe revisar también proxy, process manager, APM y alertas. FCM tokens son credenciales de direccionamiento y no deben aparecer en logs.

`trust proxy` queda desactivado si `DXSUN_TRUSTED_PROXIES` está vacío; el parser acepta direcciones o CIDR explícitos. El rate limiter no es control de autorización. Los límites de ruta usan el store en memoria predeterminado y no son globales entre procesos.

## Referencias

- [Firebase App Check](https://firebase.google.com/docs/app-check) distingue attestation de app de autenticación de usuario; DXSun no introduce cuentas ni App Check en esta fase.
- [Express: detrás de proxies](https://expressjs.com/en/guide/behind-proxies/).
- [Android Keystore](https://developer.android.com/privacy-and-security/keystore) protege la extracción de material de clave, pero un proceso comprometido puede pedir operaciones al Keystore.
- [FCM: recepción Android](https://firebase.google.com/docs/cloud-messaging/android/receive-messages) y [entrega](https://firebase.google.com/docs/cloud-messaging/understand-delivery); las métricas pueden demorarse y no sustituyen acuse síncrono de la aplicación.
- Controles observados en el repositorio: `src/server.js`, `src/controllers/alarmsController.js`, `src/controllers/pushController.js` y `src/services/alarmEvaluator.js`.
