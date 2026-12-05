# Fase 7.1.1b — Revisión del evaluador y resolución ABA

> **Corte temporal:** en 7.1.1b se aplicaron estas protecciones a las rutas existentes. En 7.1.1c se añadieron rutas v2 que reutilizan las reglas y transacciones existentes; evaluación MariaDB adicional se documenta en el informe de 7.1.1c.

## Cambio aplicado

Se incorporaron dos identificadores del servidor a `alarms`:

- `revision BIGINT UNSIGNED NOT NULL DEFAULT 0`: versión monotónica del estado efectivo de condición/activación.
- `generation_id BINARY(16) NOT NULL`: identidad de la fila. Las altas nuevas usan 16 bytes de `crypto.randomBytes`; el backfill histórico convierte `UUID()` de MariaDB a binario. Una fila borrada y recreada con el mismo `id` recibe una generación nueva.

No se expusieron estos campos como entrada del cliente. El alta rechaza `revision` o `generation_id` enviados en el cuerpo.

## Reglas de incremento

`updateAlarm()` obtiene la fila bajo lock y compara la condición normalizada. Incrementa `revision` una sola vez si la condición efectiva cambia, `enabled` cambia o ambas cosas ocurren en el mismo PATCH. No incrementa por:

- equivalencias semánticas como `5.5` frente a `5.50`;
- PATCH sin cambios efectivos;
- cambios de `last_state` o `last_triggered_at` que hace el evaluador;
- metadatos que no alteran evaluación.

Cuando la condición cambia o la alarma se rehabilita, se conservan los reinicios de estado definidos por la lógica previa; no se añade una revisión adicional por el reset.

Los updates de condición, revisión y estado se hacen en la misma transacción. Si falla el update, el incremento también se revierte. En el máximo `BIGINT UNSIGNED`, MariaDB falla bajo modo estricto; no se permite wraparound silencioso.

## Comprobaciones del evaluador

El evaluador conserva la instantánea inicial de `{installation_id, id, generation_id, revision, enabled, condition, threshold, last_state}`. Antes de enviar compara la identidad y revisión actuales con la instantánea. Los updates de rearme y de `last_state`/`last_triggered_at` condicionan por propietario, generación, revisión y estado esperado.

La lectura de revisión usa `supportBigNumbers: true` y `bigNumberStrings: true` localmente para no cambiar el tipo de otras consultas. Las revisiones se comparan como cadenas decimales; no pasan por `Number`, por lo que valores mayores que `2^53 - 1` mantienen exactitud. La salida de alarma a cliente no acepta ni requiere la revisión.

## ABA comprobado

En MariaDB real se probaron:

1. El evaluador observa condición A y revisión `n`.
2. Una edición cambia a B y sube a `n+1`.
3. Otra edición vuelve a A y sube a `n+2`.
4. La evaluación antigua ya no cumple la comprobación de revisión y no puede escribir el estado de la generación/revisión nueva.

El mismo principio se probó para `enabled true → false → true`. También se probó borrar y recrear una alarma con el mismo ID; la generación impide que la escritura pendiente de la fila anterior actualice la fila recreada.

Las carreras concurrentes de incrementos y rollback, espera real de lock del rearme, `BIGINT` > `Number.MAX_SAFE_INTEGER`, y valor máximo unsigned también se probaron en MariaDB.

## Limitaciones explícitas

- No hay envío exactly-once. Firebase puede aceptar un mensaje más de una vez.
- Una condición/revisión puede cambiar después de la última lectura condicional y antes de que Firebase acepte la solicitud. No se mantiene una transacción SQL abierta durante la llamada externa y no se puede retirar un mensaje ya aceptado.
- La generación CSPRNG de 128 bits para altas nuevas evita de forma práctica la confusión tras delete/recreate, pero no es un tombstone y la probabilidad de colisión no es matemáticamente cero. El backfill exige unicidad mediante índice; cualquier duplicado aborta la verificación/migración.
- Los deadlocks/transacciones concurrentes de la lógica preexistente siguen sujetos a los errores SQL y reintentos existentes; estas pruebas no garantizan ausencia global de deadlocks bajo cualquier carga/topología.
- En el cierre de 7.1.1b la modificación aplicaba a la API legacy. Posteriormente, 7.1.1c añadió API v2; sus cambios de alarmas se procesan por los mismos controladores y conservan la revisión/generación.
- La revisión ABA no autentica propietarios ni protege las rutas legacy de acceso no autorizado.

## Umbrales tratados en esta intervención

A-index admite en nuevas entradas valores decimales no negativos; `5.5` puede validarse y evaluarse. X-ray nuevo requiere una cadena de clase `A/B/C/M/X` con magnitud estrictamente positiva. La evaluación de una fila histórica `A0` se mantiene por compatibilidad, aunque no se acepta como nuevo umbral. Esta separación se prueba en reglas, PATCH y evaluador.
