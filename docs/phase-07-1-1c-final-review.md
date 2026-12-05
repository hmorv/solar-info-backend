# Fase 7.1.1c — Revisión final

## Incidencias confirmadas y correcciones

1. **Carrera de ID global de alarma:** con dos instalaciones y la misma PK, ambas transacciones habían establecido instantáneas `REPEATABLE-READ` antes del INSERT. Se reprodujo una respuesta `201` y otra `500` (`ER_CHECKREAD`); una lectura consistente después de `ER_DUP_ENTRY` también podía no ver la fila que acaba de confirmar otra transacción.
   - El controlador trata `ER_DUP_ENTRY` y `ER_CHECKREAD` únicamente al insertar y consulta la PK con `SELECT ... FOR UPDATE`, una lectura actual. Si encuentra la fila devuelve `409 ALARM_ID_CONFLICT` sin sus datos; si no la encuentra, propaga el error original. No se convierte cualquier error SQL en conflicto. La serialización por instalación mantiene la idempotencia de solicitudes equivalentes del mismo propietario.
2. **Exportaciones existentes:** `.gitignore` no afecta a archivos ya rastreados. Git rastrea archivos de entorno y un ZIP anterior. Se inspeccionaron exclusivamente nombres del directorio central del ZIP: contiene dos entradas de entorno y diez de log; no se abrieron ni copiaron sus contenidos. Tratarlo como sensible y no distribuirlo. No se modificaron ni borraron el ZIP o las configuraciones locales.
   - `.gitattributes` marca `export-ignore` para entornos salvo `.env.example`, credenciales Firebase por nombre, claves, logs, ZIP, `node_modules` y todos los SQL/dumps, incluidas migraciones legítimas. Se ampliaron patrones de `.gitignore` y se documentó una exportación mediante lista explícita y `git archive --worktree-attributes`. Los patrones no sustituyen la revisión de archivos permitidos ni limpian archivos rastreados, historial o ZIP existentes.
3. **Contrato y recuperación:** se completaron códigos/respuestas v2 y legacy, incluyendo indisponibilidad de registro, autenticación, esquema y estado legacy. La futura recuperación usa identidad nueva e IDs de alarma nuevos con correspondencia local persistida para reintentos; no se implementó ni reclama instalaciones o alarmas legacy.

## Pruebas añadidas

- Integración HTTP sobre MariaDB real: dos instalaciones con el mismo ID, con barrera en los INSERT después de establecer ambas instantáneas; la perdedora recibe 409 sin datos ajenos. Misma instalación y mismo ID: contenido equivalente devuelve 201/200; contenido distinto devuelve 201/409. Se verifican filas finales, ausencia de duplicados, conexiones cerradas y disponibilidad de bloqueos `FOR UPDATE NOWAIT`.
- Unidad: `ER_DUP_ENTRY` y `ER_CHECKREAD` sin fila de PK conflictiva se propagan, sin respuesta de éxito o conflicto falso.
- Tres pruebas HTTP de rate limiting: registro cuenta éxitos, límites por IP de autenticación y rotación descuentan éxitos, límites por instalación cuentan éxitos y fallos, y el límite global puede bloquear antes del de registro. No se modificaron valores numéricos ni política.

## Resultados definitivos

| Comprobación | Resultado |
|---|---|
| Suite unitaria completa | **101/101**, conserva las 97 pruebas anteriores y añade cuatro |
| Integración, cuatro contenedores independientes MariaDB 11.8.9 | En cada ejecución: migraciones 001–004 **1/1**, alarmas **21/21 subpruebas**; Node contabiliza **22/22** incluyendo la prueba padre |
| Aislamiento observado | `REPEATABLE-READ` |
| Sintaxis JavaScript | **57 archivos** `node --check`, aprobados |
| `git diff --check` | Aprobado |
| Atributos de exportación | Comprobados para ejemplos de entorno, credenciales, claves, logs, ZIP, SQL y dependencias; `.env.example` no se excluye |
| Contenedores temporales | Ninguno de esta revisión permanece |

Las bases eran desechables, separadas, con credenciales sintéticas, sin volumen persistente y puertos publicados en loopback. La integración usa MariaDB real; Firebase se sustituye por pruebas locales. La prueba inicial de la carrera falló con `500`, y tras la primera corrección parcial se identificó `ER_CHECKREAD`; las cuatro ejecuciones de la tabla son posteriores a la corrección completa.

**Referencia histórica:** 7.1.1b obtuvo 84/84 unitarias y cuatro ejecuciones MariaDB con migración 1/1 y alarmas 15/15. La validación previa 7.1.1c obtuvo 97/97 y cuatro ejecuciones con migración 1/1 y alarmas 20/20. Estos resultados no se confunden con los de esta revisión.

## Archivos modificados en esta revisión

- `src/controllers/alarmsController.js`, `src/controllers/alarmsController.test.js`, `src/controllers/alarmsController.integration.test.js`.
- `src/auth/rateLimits.test.js`, `package.json` (solo inclusión de la prueba; sin dependencia nueva).
- `.gitattributes`, `.gitignore`, `README.md`.
- `docs/phase-07-1-1-api-contract.md`, `docs/phase-07-1-1-migration-design.md`, `docs/phase-07-1-1-architecture.md`, `docs/phase-07-1-1-implementation-roadmap.md`, `docs/phase-07-1-1-test-plan.md` y este informe.

## Riesgos y trabajo pendiente

- `ALARM_ID_CONFLICT` permite inferir que un ID global está ocupado, aunque no revela propietario ni datos; no se cambió el modelo de identificadores. Utilizar IDs aleatorios nuevos para la recuperación local.
- Las exclusiones por patrones no identifican todos los nombres posibles ni secretos incrustados. El ZIP anterior y los archivos de entorno ya rastreados siguen requiriendo gestión autorizada; no se ha investigado su contenido ni su posible distribución.
- El cliente Angular/Android, Keystore, persistencia de correspondencias y recuperación siguen pendientes. No reutilizar IDs legacy ni borrar caché original antes de confirmar la recuperación.
- La protección operativa frente a rollback, versión mínima, ingress y restauración está pendiente de 7.1.1g. El estado persistente por sí solo no impide que un binario antiguo o una restauración reabran acceso.
- Los limitadores son por proceso; los intentos fallidos y las solicitudes en curso cuentan según el contrato. No se ofrece limitación distribuida.
- Persiste la ventana entre última comprobación del evaluador y aceptación FCM; no se garantiza exactly-once. Son posibles notificaciones duplicadas durante coexistencia y no se implementó deduplicación.

## Restricciones

Sin modificación de frontend, dependencias nuevas, acceso a producción, migraciones productivas, inicialización del cutoff real, notificaciones Firebase reales, cambio de cron productivo, despliegue o commit. No se inició 7.1.1d. No se leyeron, imprimieron, copiaron ni rotaron credenciales reales; no se eliminaron archivos de configuración locales.
