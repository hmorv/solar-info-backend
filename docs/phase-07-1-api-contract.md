# Phase 7.1 — Alarm API contract

Existing routes and success payloads remain compatible. The new
`GET /api/alarms/limits` route is registered before `/:installationId`.

## Public limit

`GET /api/alarms/limits`

```json
{
  "maxAlarmsPerInstallation": 20
}
```

The value is read from `MAX_ALARMS_PER_DEVICE` (default 20). No other
environment configuration is exposed.

## Create

`POST /api/alarms`

```json
{
  "id": "alarm-uuid",
  "installationId": "installation-uuid",
  "parameter": "kIndex",
  "condition": "greater",
  "value": "5",
  "enabled": true
}
```

`enabled` defaults to `true`. Supported parameters are `solarflux`, `aindex`,
`kindex`, `xray`, `sunspots`, `heliumline`, `protonflux`, `electronflux`,
`aurora`, `normalization`, `latdegree`, `solarwind`, and `magneticfield`.
Accepted parameter spelling remains case-insensitive and ignores hyphens,
underscores, and spaces. The request's parameter name is retained in the
successful response.

`greater` means greater than or equal to; `less` means less than or equal to.
Threshold ranges are documented in the backend report. Values are returned as
strings, preserving the existing response field and JSON shape.

Success: HTTP 201, same fields as the request with normalized `value`.

## Read

`GET /api/alarms/:installationId`

Success remains an array (including an empty array), never a wrapper object:

```json
[
  {
    "id": "alarm-uuid",
    "installationId": "installation-uuid",
    "parameter": "kIndex",
    "condition": "greater",
    "value": "5",
    "enabled": true,
    "lastState": false,
    "lastTriggeredAt": null,
    "createdAt": "database timestamp",
    "updatedAt": "database timestamp"
  }
]
```

## Update and delete

`PATCH /api/alarms/:id` accepts any non-empty subset of `parameter`,
`condition`, `value`, and `enabled`. Its success response remains
`{"id":"alarm-uuid","updated":true}`.

`DELETE /api/alarms/:id` retains HTTP 204 with an empty body.

## Conflict and validation responses

All errors retain the `error` field. New stable codes are additive.

At the configured cap:

```json
{
  "error": "Maximum number of alarms reached",
  "code": "ALARM_LIMIT_REACHED",
  "limit": 20,
  "count": 20
}
```

Equivalent existing condition:

```json
{
  "error": "An equivalent alarm already exists",
  "code": "DUPLICATE_ALARM"
}
```

Other codes include `INVALID_ALARM`, `INVALID_ALARM_ID`,
`INVALID_INSTALLATION_ID`, `INVALID_PARAMETER`, `INVALID_CONDITION`,
`INVALID_THRESHOLD`, `INVALID_ENABLED`, `NO_FIELDS_TO_UPDATE`,
`INSTALLATION_NOT_FOUND`, `ALARM_NOT_FOUND`, and `INTERNAL_ERROR`.
Validation errors return HTTP 400, missing resources HTTP 404, conflicts HTTP
409, and unexpected server errors HTTP 500.

## Duplicate identity

Identity is installation + normalized parameter + operator + normalized
threshold, independent of enabled state. Numeric forms such as `5`, `5.0`, and
`5.00` are equivalent. X-ray forms are compared as irradiance; for example,
`M10` and `X1` are equivalent. An edit excludes the alarm being edited.
Existing duplicates remain readable and deletable; a PATCH that does not
change the condition is not rejected solely because a duplicate already
exists.

## Evaluation behavior

Current readings may produce `MATCH`, `NO_MATCH`, or `UNKNOWN`. UNKNOWN does
not send or change stored alarm state. A successful FCM acceptance records the
active state and timestamp; a failed send remains eligible for retry; NO_MATCH
rearms only a previously active alarm. State writes are conditional on the
alarm still being enabled and unchanged.

These endpoints remain unauthenticated in this phase. Installation IDs do not
prove ownership; see the security review.
