# Fase 7.1.1c — Hoja de ruta de cierre

**Estado:** backend 7.1.1c implementado localmente; documentación, pruebas finales y componentes cliente/operativos pendientes. No autoriza 7.1.1d.

> El backend local implementa autenticación/API v2, rotación y revocación, protección legacy, cutoff persistente y checks ABA. Las migraciones 001–004 y los tests usan datos/DB desechables; no se aplicaron en producción. No se modificó frontend, no se desarrolló plugin Keystore y no se probó la barrera ingress/rollback. Sin despliegue ni commit.

## Decisiones cerradas y trabajo pendiente

- Convivencia legacy: 90 días desde la publicación de DXSun 2.0; la fecha UTC concreta se calcula al publicarse. Al cutoff se retiran rutas privadas legacy y el evaluador suspende notificaciones legacy, conservando instalaciones, alarmas y `enabled`.
- Registro autenticado inicial solo para Android, con plugin nativo propio basado en Keystore. iOS/web quedan fuera; no hay fallback inseguro.
- Rotación de credencial en dos fases, pendiente de 24 horas, sin expiración automática de la credencial activa y con `last_completed_rotation_id` para confirmar retries. Revocación terminal.
- Migración por desafío FCM descartada; recuperación desde caché local, sin reclamar una instalación antigua por UUID/token.
- ABA para cambios de condición/enabled y delete/recreate ya está protegido por `revision` y `generation_id`; permanece la probabilidad residual de colisión y la ventana Firebase.
- A-index admite decimales no negativos; rayos X nuevos exigen magnitud positiva; se conserva la evaluación de históricos `5.5` y `A0`.
- No se automatizan fusiones, desactivaciones o eliminaciones de instalaciones/alarmas; no se implementa deduplicación en esta fase.

La fecha de cutoff de calendario depende de la futura publicación. El contrato de revocación ya está implementado: limpia `push_token` y desactiva notificaciones, conservando instalación, alarmas y `enabled`. La protección ingress/version-minimum frente a rollback aún requiere definición operativa.

## Estado y trabajo pendiente

### 0. Backend

La API v2, autenticación, allowlists y errores genéricos, rotación de dos fases, revocación terminal, límites, gates legacy y estado persistente de cutoff están implementados. El registro queda deshabilitado por defecto. La confirmación de cutoff de publicación sigue pendiente de publicación real.

### 1. Validación final

Repetir suite unitaria e integración MariaDB real con los últimos cambios; correr `node --check`, migración/cutoff en DB desechable y `git diff --check`. Registrar resultados exactos; frontend no forma parte de la suite backend.

### 2. Cliente Android y recuperación

Implementar el plugin nativo Android basado en Keystore y escritura previa de credencial, sin Preferences/localStorage fallback; definir reglas de backup/transfer, reinstalación, pérdida de credencial y recuperación local de alarmas. La recuperación usa una instalación nueva e IDs nuevos de alarma, con correspondencias estables persistidas para reintentos, sin modificar alarmas remotas legacy. No instalar dependencias ni modificar cliente sin autorización específica.

### 3. Despliegue coordinado

No se ha demostrado compatibilidad de doble esquema. Si se autoriza despliegue, suspender escrituras y evaluador, aplicar migraciones 001–004, verificar estado y activar backend compatible durante mantenimiento. Mantener producción sin cambios hasta autorización aparte.

### 4. Protección de rollback y retirada

El cutoff persistente bloquea en este binario, pero un backend antiguo que ignore la tabla puede reabrir el acceso. Definir minimum backend version/ingress y restauración protegida en 7.1.1g antes de desplegar; no implementado ni probado.

### 5. Limitaciones funcionales

Sin almacenamiento cliente seguro no se debe habilitar registro en una versión distribuida. Migración vía desafío FCM queda descartada. No fusionar, desactivar ni eliminar instalaciones/alarmas automáticamente; durante coexistencia puede haber duplicados. No prometer exactly-once con Firebase.

## Fuera de alcance confirmado

No incluir cuentas, correo/contraseñas, export/import, limpieza automática de instalaciones, App Check/Play Integrity, infraestructura externa, migración Firebase que afirme propiedad histórica, cambios a consultas públicas, ni promesa de entrega exactly-once.
