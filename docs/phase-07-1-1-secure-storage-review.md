# Fase 7.1.1a — Revisión de almacenamiento seguro

**Estado:** análisis; no se instalaron dependencias.

> **Actualización fase 7.1.1b:** Decisión aprobada: la autenticación inicial será solo Android mediante un plugin nativo propio basado en Android Keystore. No se instalaron dependencias ni se desarrolló el plugin en esta fase. Se mantiene la prohibición de fallback a Preferences, localStorage o almacenamiento sin cifrar; la implementación nativa, backup/restore y errores de Keystore siguen pendientes de pruebas instrumentadas.

## Versiones y configuración comprobadas

En el `package-lock.json` accesible del frontend:

| Paquete | Versión resuelta |
|---|---:|
| `@capacitor/core` | 8.4.2 |
| `@capacitor/android` | 8.4.2 |
| `@capacitor/preferences` | 8.0.1 |
| `@capacitor/push-notifications` | 8.1.2 |

En `android/variables.gradle`: `minSdkVersion=24`, `compileSdkVersion=36`, `targetSdkVersion=36`. `android/app/src/main/AndroidManifest.xml` tiene `android:allowBackup="true"`. No se encontraron reglas `fullBackupContent`/`dataExtractionRules`, aparte de recursos de configuración no relacionados.

Capacitor v8 documenta soporte desde Android API 24 (Android 7) y target correspondiente API 36. Firebase FCM requiere Android 7+ con Google Play Services para clientes Android. El API 33+ `POST_NOTIFICATIONS` afecta la publicación visible de notificaciones y debe probarse por separado. Estas conclusiones corresponden a los archivos locales, que incluyen cambios sin commit.

## Estado actual de datos locales

- `installationId` y `solarAlarms` se guardan mediante `@capacitor/preferences`.
- Android Preferences usa SharedPreferences; no cifra secretos. Su documentación declara que no es almacén seguro y que en PWA recurre a `localStorage`.
- Android Auto Backup incluye SharedPreferences por defecto. El manifest permite backups. El ID puede restaurarse y la caché también; ninguno demuestra identidad.
- No guardar credenciales v2 en Capacitor Preferences, localStorage, variables de entorno cliente, datos telemetry, caché ni backup. La falta de almacenamiento seguro debe ser error visible, nunca fallback.

## Opciones comparadas

| Opción | Compatibilidad observada | Implementación / licencia / mantenimiento | Evaluación |
|---|---|---|---|
| `capacitor-secure-storage-plugin@0.14.2` | README publica 0.14.2 para Capacitor 8; metadata npm tiene peer `@capacitor/core >=8.0.0`, compatible con 8.4.2. La versión npm 0.15.0 actual exige Capacitor 9: no usar `latest` en Capacitor 8. | MIT, una persona mantenedora. Android usa AndroidKeyStore y SharedPreferences cifrado. README documenta bug/caso de restore y autoclean de texto cifrado ilegible desde 0.14.2. Requiere exclusión de `cap_sec.xml` del backup. Web almacena en LocalStorage (base64, no cifrado); iOS Keychain persiste tras desinstalar y no sincroniza iCloud por defecto. | Candidato práctico para Android/iOS si se fija versión y se envuelve con guardas de plataforma. No permitir su implementación web. Hacer revisión de código y pruebas de backup antes de aprobación. |
| `@cap-kit/secure-storage@8.1.2` | Plugin explícitamente Capacitor 8, pero su peer requiere `@capacitor/core ^8.6.0`; el proyecto resuelve 8.4.2, así que requiere actualizar Capacitor y sincronizar Android. Exige Node >=24 y pnpm >=12 en metadata. | MIT; repo separado con commits recientes, CI y pruebas/documentación Android. Ofrece Keystore/Keychain, no significa hardware seguro en todos los dispositivos; el paquete expone también API insegura `setInsecure`. | Candidato técnicamente activo, pero no compatible con lock actual sin actualización. No usar API “insecure”; no hay evidencia de auditoría independiente. |
| Plugin nativo Android propio | Capacitor 8 ofrece API nativa Android; min API 24 actual. | Código Kotlin pequeño: clave AES-GCM no exportable en Android Keystore, ciphertext en `noBackupFilesDir`, errores tipados, puente Capacitor y pruebas instrumentadas. Sin nueva dependencia externa; coste futuro de mantenimiento recae en DXSun. | Control más estricto sobre backup, fallback y errores; mayor riesgo de implementación propia y obligación de mantenimiento Android. Adecuado si el equipo puede mantenerlo y auditarlo. |

La metadata y documentación consultadas son actuales al 2026-12-03. Las afirmaciones de los repositorios sobre su seguridad son de sus mantenedores, no auditoría independiente.

## Recomendación

La decisión aprobada para DXSun es desarrollar un plugin nativo Android propio, basado en Android Keystore; los plugins de terceros anteriores son alternativas evaluadas, no seleccionadas. La autenticación inicial queda limitada a Android.

1. Crear abstracción única `CredentialStorage` para get/set/remove. En Android, invocar almacenamiento nativo y propagar fallos; no implementar fallback web ni escribir el secreto en Preferences.
2. Exigir escritura y lectura verificada del secreto antes de `POST /installations`; nunca crear UUID efímero ante error. El secreto se genera con CSPRNG, se guarda antes de transmitir y solo se conserva en memoria el tiempo mínimo.
3. Excluir material de credencial/ciphertext de backups Android, incluyendo reglas de cloud backup y device transfer. El manifest actual permite backup y no tiene exclusiones; las copias existentes podrían conservar datos antiguos.
4. Preferir ciphertext en `noBackupFilesDir` y AES-GCM con clave no exportable de Android Keystore. No prometer StrongBox: solo está disponible en dispositivos compatibles. La indisponibilidad de Keystore o error de descifrado se presenta al usuario; nunca usar Preferences como fallback.

### Backup, reinstalación y restauración

Android Keystore mantiene el material de clave no exportable; el dispositivo puede ofrecer hardware seguro, pero no siempre. Los blobs cifrados no deben migrar a otro dispositivo ni restaurarse sin la clave. En reinstalación, los datos de app suelen desaparecer; en restauración de backup, SharedPreferences puede volver. La app trata ausencia/ilegibilidad como identidad perdida: no recupera secret de backup, no reclama el antiguo UUID y no daña la caché de alarmas.

Si un plugin borra ciphertext irrecuperable y devuelve “no existe”, generar una identidad **nueva**, informar que la anterior no se recupera y dejar que la recuperación local de alarmas corra aparte. La fila/auth vieja puede permanecer activa hasta su revocación por canal confiable o el cutoff; sin credencial no se promete revocación de usuario.

Para plugin propio: generar clave AES por instalación mediante `AndroidKeyStore`, cifrado AES-GCM con nonce fresco y formato versionado; guardar ciphertext exclusivamente en `noBackupFilesDir`, no en Preferences. Tratar invalidación, corrupción, `KeyPermanentlyInvalidatedException`, fallos de lectura y device lock como errores distintos. No registrar valor ni excepción que contenga secreto.

### iOS y web fuera del alcance inicial

La autenticación inicial no se ofrecerá en iOS. El repo reconoce `ios`, pero su proyecto nativo no se auditó aquí. Cualquier soporte posterior deberá definir Keychain, reinstalación y sincronización mediante aprobación aparte.

En web no existe equivalente directo al Keystore nativo. La implementación actual de Preferences usa LocalStorage en PWA; no habrá autenticación persistente web en la primera versión. No bajar a Preferences/localStorage como fallback.

## Pruebas necesarias antes de seleccionar

- Android API 24 y actual API 36: alta, reinicio, renovación, revocación, error de Keystore y almacenamiento lleno.
- Inspección de logs: jamás aparece secreto, verificador, token FCM ni cuerpo sensible.
- Auto Backup y device transfer: comprobar que el secreto no se restaura; verificar que no queda ciphertext huérfano sin mensajes silenciosos.
- Actualización de versiones; instalación limpia; reinstalación; restauración en otro dispositivo.
- Probar en dispositivo con hardware-backed Keystore y uno sin capacidad StrongBox.
- Android 13+ con permisos aceptados/denegados separado del almacén seguro.
- Android privado/Doze y proceso terminado para FCM, sin enviar mensajes reales en esta fase.

## Fuentes

- [Capacitor Android v8](https://capacitorjs.com/docs/v8/android), [target SDK v8](https://capacitorjs.com/docs/v8/android/setting-target-sdk), [Preferences v8](https://capacitorjs.com/docs/v8/apis/preferences).
- [Capacitor Secure Storage Plugin](https://github.com/martinkasa/capacitor-secure-storage-plugin) y [versión npm 0.14.2](https://registry.npmjs.org/capacitor-secure-storage-plugin/0.14.2).
- [CapKit Secure Storage](https://github.com/cap-kit/capacitor-plugins/tree/main/packages/secure-storage) y [metadata 8.1.2](https://registry.npmjs.org/@cap-kit/secure-storage/latest).
- [Android Keystore](https://developer.android.com/privacy-and-security/keystore), [Auto Backup](https://developer.android.com/identity/data/autobackup) y [permiso de notificaciones](https://developer.android.com/develop/ui/compose/notifications/notification-permission).
