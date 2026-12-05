# Fase 7.1.1c — Informe de implementación backend

**Estado:** backend implementado y validado localmente; sin despliegue, acceso a producción ni cambios frontend.

## Alcance

Se implementó en `solar-info-backend` autenticación por instalación, API privada v2, rotación/revocación de credenciales, controles de transición legacy/v2, cutoff persistente y comprobaciones de generación/revisión para el evaluador. Se conservaron las protecciones existentes de alarmas y se añadieron pruebas unitarias e integración HTTP/MariaDB.

No se modificó el frontend ni se implementó el plugin Android Keystore o la recuperación desde caché. El cliente no puede usar de forma segura las rutas privadas hasta implementar almacenamiento de credenciales. El registro queda deshabilitado por defecto (`DXSUN_AUTH_REGISTRATION_ENABLED=false`).

## Cambios principales

- Credenciales `dxs1.<uuid>.<secreto>` con secreto aleatorio de 32 bytes, parser canónico, HMAC-SHA-256 con separación de dominio, keyring versionado y comparación de verificador en tiempo constante. Nunca se persiste el secreto bearer.
- Middleware bearer y contexto autenticado interno. Credenciales incorrectas, instalaciones inexistentes y revocadas comparten `401 INVALID_CREDENTIAL`. Las rutas v2 derivan el owner exclusivamente de ese contexto y rechazan campos no permitidos.
- Rutas v2 de registro/perfil/actualización/rotación/revocación y alarmas. Las reglas de alarmas se reutilizan; `GET /api/alarms/limits` permanece público.
- Rotación de dos fases, pendiente de 24 horas, sin expiración automática de la credencial activa y confirmación recuperable con `last_completed_rotation_id`. Revocación terminal borra verificadores activos/pendientes, limpia token FCM, deshabilita notificaciones y conserva instalación, alarmas y `enabled`.
- Las rutas legacy vuelven a comprobar estado bajo bloqueo transaccional; no pueden modificar instalaciones autenticadas/revocadas. El registro concurrente no reclama una UUID ocupada y devuelve conflicto genérico. Un deadlock del registro se reintenta una vez.
- Configuración de trust proxy desactivada por defecto, CIDRs/IPs explícitos, límites por ruta y logging de ruta saneada/códigos de error sin Authorization, query, cuerpo ni token.
- Migración aditiva 004 crea `dxsun_system_state`, fija publicación/cutoff de forma write-once y permite retirada temprana terminal. Rutas y evaluador bloquean legacy cuando se alcanza el cutoff o existe retirada temprana.
- El evaluador condiciona las comprobaciones y escrituras por instalación, `generation_id` y `revision`, además de estado/token/permisos. Protege cambios A→B→A, disable→enable y recreación del mismo ID, con una ventana residual entre última comprobación y aceptación de Firebase.

## Validación

Validación repetida después de los cambios finales:

| Comprobación | Resultado |
|---|---:|
| Suite unitaria backend (`npm.cmd test`) | **97/97** |
| Integración de migraciones en MariaDB 11.8.9 desechable | **1/1 en cada una de cuatro ejecuciones** |
| Integración de alarmas/autenticación en MariaDB 11.8.9 | **20/20 subpruebas en cada una de cuatro ejecuciones** |
| Aislamiento observado | `REPEATABLE-READ` |
| `node --check` en `src` y `scripts` | **56 archivos aprobados** |
| `git diff --check` | Aprobado |
| Whitespace final en Markdown | 25 documentos limpios |
| Contenedores temporales al finalizar | Ninguno activo |

El entorno de integración usó cuatro contenedores efímeros independientes con credenciales aleatorias de prueba, esquemas `dxsun_test_*` y puertos publicados solo en loopback. Cada suite confirmó el estado final real de MariaDB; no sustituyó la base por mocks. La primera puesta en marcha del harness trató el ping del servidor transitorio como readiness y falló antes de probar código; se corrigió para esperar al usuario de integración y las cuatro ejecuciones completas posteriores pasaron.

Los resultados históricos de 7.1.1b se conservan aparte: 84/84 pruebas unitarias y cuatro ejecuciones MariaDB con migración 1/1 y suite de alarmas 15/15 por ejecución.

## Límites y riesgos residuales

- No se aplicaron migraciones en producción. La fecha real de publicación/cutoff no se inicializó; el comando `scripts/legacy-retirement.js initialize` no se ejecutó.
- La fila persistente de cutoff no protege por sí sola frente a un binario antiguo que ignore la tabla ni a la restauración de una copia de DB anterior. Falta definir/probar mínimo de versión, barrera ingress y procedimiento de restauración.
- No existe compatibilidad demostrada entre backend nuevo y esquema anterior ni entre backend anterior y esquema nuevo. Un futuro rollout requiere mantenimiento coordinado: pausar escrituras y evaluador, aplicar migraciones, verificar y activar backend compatible antes de reanudar.
- No se realizaron pruebas Android/Keystore ni integración del cliente, por lo que las credenciales privadas no deben activarse para clientes distribuidos.
- No se enviaron notificaciones Firebase reales. La respuesta de aceptación no prueba entrega; no hay garantía exactly-once. Puede haber duplicados durante coexistencia legacy/v2 y entre alarmas/instalaciones; no se implementó deduplicación.
- La ventana residual entre la comprobación del evaluador y la aceptación del mensaje por Firebase permanece, así como la probabilidad matemática no nula de colisión de `generation_id`.
- Los rate limits usan store en memoria por proceso y no detienen un registro distribuido.

## Restricciones respetadas

Sin acceso a producción o credenciales reales, sin migración productiva, Firebase real, rotación de credenciales, cambios frontend, modificación del cron, despliegue ni commit. No se inició 7.1.1d.
