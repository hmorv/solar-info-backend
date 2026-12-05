# Fase 7.1.1b — Consolidación documental

**Estado:** consolidación documental completada. No se modificaron código, migraciones ni pruebas; no se ejecutaron servicios, migraciones ni despliegues. No se accedió a producción ni a Firebase.

> **Corte temporal:** este informe describe la intervención documental al cierre de 7.1.1b. Después, 7.1.1c implementó autenticación/API v2, gates legacy y cutoff persistente en el backend local, con migración 004 validada en MariaDB desechable. No se aplicaron migraciones en producción ni se modificó frontend.

## Contradicciones encontradas y corregidas

- **Contrato API v2:** algunos apartados mezclaban ignorar campos de propietario con rechazar campos desconocidos; había dos filas `INVALID_REQUEST`; un error específico podía revelar que una instalación legacy estaba protegida; faltaba precisar Android como única plataforma inicial y los errores genéricos de autenticación/registro.
- **Ejemplos y validación de alarmas:** se armonizaron los ejemplos para que K-index use un umbral entero y se añadió A-index decimal `5.5`. Se conservan las reglas de PATCH y las restricciones para altas nuevas ya aprobadas.
- **Rotación y revocación:** se precisaron las dos fases, la expiración de 24 horas solo para la operación pendiente, la ausencia de expiración automática de la credencial activa, `last_completed_rotation_id`, la invalidación de la credencial anterior y los reintentos tras pérdida de respuesta. Se hizo explícito que la revocación terminal conserva instalación, alarmas y `enabled`, elimina verificadores y devuelve `204` en la primera revocación válida; los reintentos pueden recibir el `401` genérico.
- **Esquema MariaDB:** se reemplazaron descripciones que presentaban como propuesta lo ya implementado. Se documentan las once columnas de `push_devices`, `last_completed_rotation_id`, el `CHECK`, `revision`, `generation_id`, el índice único, `dxsun_schema_migrations`, checksums y bloqueo del runner. Se distingue qué impone MariaDB y qué quedó a cargo de la lógica de autenticación, implementada posteriormente en 7.1.1c.
- **Retirada legacy:** se armonizó el plazo aprobado de 90 días desde la publicación de DXSun 2.0, la fecha UTC derivada de esa publicación, la retirada de rutas privadas y de evaluación legacy, y la conservación de instalaciones, alarmas y `enabled`. Se aclaró que una variable de entorno modificable no hace irreversible el cutoff; la tabla persistente se añadió en 7.1.1c, pero la barrera ingress/rollback sigue pendiente.
- **Compatibilidad de despliegue:** se retiró la suposición de que bastaría desplegar primero un backend compatible con ambos esquemas. La inspección estática no demuestra compatibilidad de doble esquema; se documentó el mantenimiento coordinado necesario.
- **ABA y resultados:** se actualizó la protección de delete/recreate con `generation_id`, eliminando la dependencia de tombstones para ese caso. Se consolidaron los resultados de pruebas de fase y la ejecución accidental de `npm test` en frontend, sin atribuir una causa no investigada.
- **Migración y duplicación:** se mantiene descartado el desafío Firebase como prueba de propiedad histórica. Se aclara que puede haber notificaciones duplicadas durante la coexistencia, que el token FCM no prueba propiedad y que no se fusionan, desactivan ni eliminan instalaciones/alarmas automáticamente.

## Documentos corregidos

Se revisaron íntegramente los ocho documentos de diseño y los seis informes `phase-07-1-1b-*`; las correcciones sustantivas quedaron en:

- Diseños: `phase-07-1-1-architecture.md`, `phase-07-1-1-threat-model.md`, `phase-07-1-1-api-contract.md`, `phase-07-1-1-migration-design.md`, `phase-07-1-1-secure-storage-review.md`, `phase-07-1-1-database-design.md`, `phase-07-1-1-test-plan.md` y `phase-07-1-1-implementation-roadmap.md`.
- Informes: `phase-07-1-1b-aba-resolution.md`, `phase-07-1-1b-database-migration.md`, `phase-07-1-1b-deployment-rollback.md`, `phase-07-1-1b-integration-results.md`, `phase-07-1-1b-implementation-report.md` y `phase-07-1-1b-notification-deduplication-review.md`.

## Decisiones consolidadas

- El registro autenticado inicial se limita a Android; iOS y web quedan fuera del alcance inicial. El cliente genera y persiste la credencial antes del registro.
- Los bodies v2 usan allowlists estrictas: campos desconocidos, incluidos propietario e identificadores de autenticación, se rechazan con `400 INVALID_REQUEST`; el propietario se deriva solo del principal autenticado.
- Credencial inválida, UUID inexistente y credencial revocada comparten `401 INVALID_CREDENTIAL`. El registro ocupado devuelve `409 INSTALLATION_CONFLICT` sin explicar el motivo. Durante la coexistencia, instalaciones ausentes y protegidas tienen el mismo resultado legacy genérico.
- La rotación es en dos fases; el pendiente caduca a las 24 horas, la credencial activa no caduca automáticamente y la confirmación puede reintentarse con `last_completed_rotation_id`. La credencial anterior queda invalidada tras confirmar.
- La revocación es terminal e idempotente en efecto. El primer request válido devuelve `204`; un retry con la credencial invalidada puede recibir el mismo `401 INVALID_CREDENTIAL` que cualquier credencial inválida. Se conservan la fila, las alarmas y `enabled`, y se eliminan verificadores activos y pendientes.
- El desafío Firebase al token previamente registrado se descarta como prueba de identidad histórica; la recuperación aprobada es desde caché local hacia una instalación nueva. El token FCM no prueba propiedad.
- `revision` detecta cambios efectivos intermedios; `generation_id` protege delete/recreate mediante identidad de fila. Persiste una probabilidad residual de colisión CSPRNG y una ventana entre la última comprobación del evaluador y la aceptación del mensaje por Firebase; no se garantiza exactly-once.
- La deduplicación no se implementa en esta intervención. No se fusionan ni alteran automáticamente instalaciones o alarmas.
- El cutoff se calcula a 90 días desde la publicación de DXSun 2.0. Su fecha UTC concreta depende de dicha publicación; la barrera irreversible no puede ser solo un valor de entorno mutable.

## Compatibilidad de despliegue observada

La inspección comparó estáticamente el backend actual con el código anterior; no ejecutó versiones contra una base migrada:

- El backend nuevo requiere `generation_id` y `revision`, por lo que no funciona contra el esquema anterior.
- El backend anterior omite `generation_id` en inserciones, no incrementa `revision` y su evaluador no compara ni condiciona por generación/revisión. No puede afirmarse que sea compatible con el esquema nuevo.
- Inserciones legacy durante el backfill pueden dejar generaciones nulas antes de aplicar `NOT NULL`; escrituras concurrentes también pueden esperar por locks.
- No existe compatibilidad demostrada de doble esquema ni debe hacerse un rolling deploy con el evaluador anterior activo.

Procedimiento futuro requerido, sujeto a autorización: (1) suspender escrituras y detener el evaluador/collector; (2) aplicar migraciones; (3) verificar esquema y datos; (4) activar el backend compatible; (5) reactivar servicios. Este procedimiento no se ejecutó.

## Resultados de fase registrados

Los documentos de validación conservan los resultados obtenidos durante 7.1.1b: **84/84** pruebas unitarias backend; cuatro ejecuciones MariaDB independientes, cada una con migración **1/1** y suite de alarmas **15/15**; sintaxis y `git diff --check` aprobados. También registran la ejecución accidental de `npm test` en el frontend, el error `TypeError: Invalid base URL`, que su causa no se investigó y que no se modificó ningún archivo frontend.

La presente consolidación fue estática/documental: no volvió a ejecutar esas pruebas ni las migraciones.

## Pendientes registrados al cierre de 7.1.1b

- Implementar y probar autenticación v2, gates legacy transaccionales y retirada monotónica; ninguno está desplegado.
- Precisar antes de implementar el efecto de revocación sobre `push_token` y `notifications_enabled`.
- Aprobar y probar el mecanismo persistente de cutoff y protección ante rollback/restauración; no implementarlo en esta intervención.
- La fecha UTC del cutoff solo podrá fijarse tras la publicación efectiva de DXSun 2.0.
- Realizar pruebas de Android/Keystore, recuperación de caché, seguridad y regresión de autenticación con datos sintéticos.
- El procedimiento de despliegue coordinado es un análisis estático, no una prueba con producción ni un despliegue ensayado en un esquema representativo.

En la consolidación original no se implementó autenticación ni se cambió código, migraciones o pruebas; no se modificó frontend, no se ejecutaron migraciones, no se accedió a producción, no se enviaron notificaciones, no se rotaron credenciales, no se desplegó ni se hizo commit. Esta nota conserva el estado histórico de aquella intervención; la implementación local posterior se documenta en el informe de 7.1.1c.
