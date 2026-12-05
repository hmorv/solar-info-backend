# Phase 7.1 — Alarm backend security review

## Finding

| # | Severity | Affected endpoints | Vulnerability | Confidence |
|---|---|---|---|---:|
| 1 | 🟡 MEDIUM | `POST /api/alarms`, `GET /api/alarms/:installationId`, `PATCH /api/alarms/:id`, `DELETE /api/alarms/:id`, `POST /api/push/devices` | No installation authentication or authorization. Caller-provided installation/alarm IDs are treated as authority; registration can replace the token belonging to the supplied installation ID. | 8/10 |
| 2 | 🟠 HIGH | Collector DB configuration (`src/fetch_and_store_extended.js`) | The original collector source contained a database password literal. The source now uses the existing environment-based DB configuration module. No environment credential was changed or rotated; any credential present in repository history must be rotated by its authorized owner. | 9/10 |

### Impact and evidence

The routes are mounted without authentication middleware. Alarm reads are scoped
only by the supplied installation ID; PATCH and DELETE are scoped only by alarm
ID. Device registration accepts an installation ID and push token and upserts
that pair. UUIDs are identifiers, not credentials. A person who learns an
installation ID may read or alter alarm settings or replace the notification
destination. Exploitation depends on discovering a target identifier; it is not
an authentication boundary.

The backend previously included installation identifiers in request logs. This
phase removes the telemetry installation-ID field and masks alarm IDs in paths
from the request log, reducing incidental disclosure without changing client
headers or response contracts. This does not solve endpoint authorization.

Other reviewed controls:

- The API has a global 60-request/minute rate limit and an explicit 100 KB JSON
  body limit.
- SQL values in the reviewed alarm and device queries are parameterized.
- Dynamic PATCH SQL uses only fixed, server-owned column names.
- Push tokens are not returned by device registration or alarm reads.
- `trust proxy` is globally enabled; forwarded IP headers must be sanitized by
  the deployment proxy for IP-based throttling to be meaningful.

No authentication change is implemented in Phase 7.1, by explicit scope
restriction, and no existing route was made incompatible.

The collector credential finding is mitigated in the current source tree only.
This phase did not manually inspect `.env` files, reveal or modify any
configured credential value, or contact a database. The normal application
configuration module may load environment variables when imported. If the
removed literal was ever committed to a repository accessible beyond its
intended operators, treat it as exposed and rotate it in an independently
approved credential-maintenance operation.

## Recommended compatible migration

1. **Credential issuance for new installs.** Add a versioned registration
   endpoint that creates a server-issued installation identifier and a
   cryptographically random 32-byte installation secret. Return the secret
   once over TLS. Keep the installation ID as an identifier only.
2. **Secure storage and verification.** The Android client stores the secret
   only in Android Keystore-backed secure storage and sends it in an
   `Authorization` header, never in URLs or telemetry. The backend stores a
   slow, one-way verifier (for example, HMAC-SHA-256 with a server-held pepper
   or a password-hashing KDF appropriate to the chosen secret design), not the
   raw secret. Never log the credential or authorization header.
3. **Authenticated ownership.** Authentication middleware derives the
   installation principal from the verifier. Ignore caller-supplied IDs for
   ownership decisions. Scope GET, PATCH, DELETE, alarm creation, token
   registration, rotation, and revocation to that principal. PATCH/DELETE must
   match both alarm ID and authenticated installation ID.
4. **Existing-client compatibility and migration.** Keep current endpoints
   operating unchanged while published clients remain supported. An ID-only
   first-claim flow is unsafe: a party who knows the legacy ID could claim the
   installation before its owner. Without an existing independent proof or
   account, secure ownership transfer cannot be established from the ID alone.
   The safest migration is to enroll a new server-issued installation and
   recreate alarms from the client's local configuration, then register its
   current FCM token. If alarm transfer is required, define a separate
   out-of-band proof/recovery process before implementation.
5. **Staged enforcement.** Release a new client that can enroll and authenticate;
   initially accept both old and new clients, marking legacy requests as
   unauthenticated and rate-limited. Monitor migration counts without logging
   IDs or secrets. After an announced compatibility window, require credentials
   on all mutation routes, then read routes, and finally retire legacy
   endpoints. Existing legacy installations cannot be safely migrated by
   trusting their UUID alone.
6. **Rotation and revocation.** Support authenticated credential rotation,
   revoke the prior verifier after successful rotation, and provide server-side
   revocation. Reinstallation should create a new installation unless the user
   can recover ownership through a separately designed secure process.
   FCM-token renewal is independent of installation authentication and must
   require proof of the same installation principal.
7. **Operational controls.** Restrict trusted proxy configuration, retain
   request-body limits and rate limits, redact identifiers/credentials from
   logs, use TLS, monitor registration and authorization failures, and document
   a legacy endpoint retirement date.

### Risks and priorities

- **Priority 1:** installation credential issuance and principal-scoped access
  before introducing accountless alarm ownership to new clients.
- **Priority 1:** avoid an unsafe legacy-ID claim; this creates a race for
  installations already published.
- **Priority 2:** secure Android storage, rotation, revocation, and
  reinstallation behavior.
- **Priority 2:** staged compatibility window and explicit retirement plan for
  old endpoints.
- **Priority 3:** verify reverse-proxy trust and log retention/redaction.

This is a design proposal only. No authentication, account system, token
rotation, credential storage, or endpoint retirement was implemented.

The potential credential exposure has a separate operator-only rotation
procedure in
[`phase-07-1-credential-rotation-procedure.md`](./phase-07-1-credential-rotation-procedure.md).
It was not executed in this phase; no configured credential was read or
changed.
