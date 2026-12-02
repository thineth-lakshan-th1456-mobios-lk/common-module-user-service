# Technical Design Document: User Search API (`POST /v1/users/search`)

**Document Status:** Finalized for Implementation  
**Target Service:** `user-service` (`common-module-user-service`)  
**Legend:**  
- `[PDF]` — Requirement from MOBIOS standards  
- `[Decision]` — Confirmed architectural/API decision  
- `[Existing]` — Observed fact in current codebase (`user-service` / `auth-service`)  
- `[Proposed]` — Proposed technical design detail  

---

## 1. Purpose and Scope

This document defines the finalized technical design for the **User Search API** in `user-service`.

**In Scope:**
- Single unified `POST /v1/users/search` endpoint for user listing, searching, filtering, sorting, and field selection.
- Removal of the existing unversioned `GET /users` list endpoint (and no `GET /v1/users` list endpoint).
- Authentication via `auth-service` JWKS (REQ-03), token revocation via `auth-service` HTTP introspection backed by PostgreSQL (REQ-06), and `user.read` permission enforcement.
- PostgreSQL schema additions, indexing strategy, error handling, privacy controls, and Jest test plan.

**Out of Scope:** Code implementation, migrations, `auth-service` implementation, and unrelated endpoints (e.g., `GET /v1/users/:userId`, `GET /v1/users/me`, `POST /users/register`, `GET /users/outbox`, `GET /users/health`).

---

## 2. Reference Standards & Intentional Deviations

| Standard | Key Rules Applied |
| :--- | :--- |
| **MOBIOS-ARCH-001** | NestJS + PostgreSQL (no Redis); service owns its DB (no cross-DB queries, AP-02); `user-service` is Tier 1, `auth-service` is Tier 0; local JWT validation + defence in depth (AP-08). |
| **MOBIOS-API-003** | `/v1/users/search` versioning; `_page`, `_count` (20/100, 10k depth cap), `_total`, `_sort` (max 3, `id` tiebreaker); `success`/`error` envelopes with `correlationId`; OpenAPI `/docs`; Jest + containerized Postgres. |
| **MOBIOS-DATA-002** | `User Service` owns profiles (`id` = `INTERNAL`; `name`, `email` = `PERSONAL`); `Identity Service` owns credentials/roles; `snake_case` DB / `camelCase` API; indexed filter/sort columns; no real PII in non-prod. |
| **MOBIOS-COM-004** | Tier 1 -> Tier 0 sync allowed when needed; bounded timeouts (1s connect / 3s read), circuit breaker; `X-Correlation-ID` propagation; `503 DEPENDENCY_UNAVAILABLE` on upstream failure. |

### Intentional Deviations from `MOBIOS-API-003`
1. **Single `POST /v1/users/search` instead of `GET /v1/users` (`§4.2`, `§4.6`):** `[Decision]` Consolidates all user listing, searching, and filtering onto `POST /v1/users/search` and removes `GET /users` completely. *Reason:* Prevents `email`, `name`, and sensitive filter criteria from leaking into gateway/proxy/browser URL logs and avoids maintaining two list endpoints.
2. **JSON body `fields` instead of query `_fields` (`§6.1`, `§9`):** `[Decision]` Field selection is passed in the POST JSON body (`"fields": [...]`) to maintain strict separation between URL pagination/sorting and body search/filtering/projection.
3. **Success envelope key (`§7.2` vs. `§10.2`):** Uses `"success": true` (per §10.2) instead of `"status": "success"` (shown in §7.2's example).
4. **No `Idempotency-Key` required (`§12`):** `POST /v1/users/search` is a read-only search operation, not a state-mutating POST.

---

## 3. Existing Implementation Analysis & Compatibility Impact

### 3.1 `user-service` (`d:\mobios\common-module-user-service`)
- `[Existing]` **Stack:** NestJS 10 (`^10.4.4`), Express, TypeScript `5.5.4`, `pg` (`^8.13.0`) in `src/database/database.service.ts`.
- `[Existing]` **Validation:** Global `ValidationPipe` in `src/main.ts` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).
- `[Existing]` **Existing `GET /users`:** `UsersController.findAll()` calls `UsersService.findAll()`, executing an unauthenticated, unbounded `SELECT id, name, email, credential_id, created_at FROM users ORDER BY created_at DESC`.
- `[Existing]` **Compatibility Impact of Removing `GET /users`:** Codebase search across `user-service` and `auth-service` confirms **no internal service or module calls `GET /users` or `findAll()`**. Only `UsersController.findAll()` references `UsersService.findAll()`. External/admin clients currently calling `GET /users` will receive `404` once removed and must migrate to `POST /v1/users/search`.
- `[Existing]` **Missing Components:** No `@nestjs/swagger` (`/docs`), no Jest (`package.json` has no `test` script), no `@org/*` shared libraries, no global response/error envelope interceptor/filter, and no JWT/permission guards.

### 3.2 `auth-service` (`D:\mobios\common-module-auth-service`)
- `[Existing]` **JWT Signing (`src/auth/token.service.ts`, `src/auth/auth.module.ts`):** Signs `RS256` JWTs (`expiresIn: '15m'`, `issuer: 'auth-service'`, `audience: 'rabbitmq-app'`) with `keys/private.pem`.
- `[Existing]` **JWT Claims:** Payload currently contains **only** `{ sub: userId, email }`. **No `jti`**, **no `kid` header**, and **no `roles`/`permissions` claims**.
- `[Existing]` **REQ-03 (JWKS):** **Not implemented yet.** No `/.well-known/jwks.json` endpoint exists.
- `[Existing]` **REQ-06 (Denylist / Introspection):** **Not implemented yet.** `auth_db` only has `credentials` and `processed_messages`. No revocation table or HTTP introspection endpoint exists.
- `[Existing]` **Roles/Permissions:** **Not implemented yet** in `auth_service`.

---

## 4. Final API Architecture & Responsibility Separation

`[Decision]` One endpoint (`POST /v1/users/search`) with mandatory separation:

| Feature | Transport | Parameter / Property |
| :--- | :--- | :--- |
| Pagination | URL Query | `_page`, `_count`, `_total` |
| Sorting | URL Query | `_sort` |
| Keyword & Email/PII Search | POST JSON Body | `search` |
| Structured Filtering | POST JSON Body | `filters` |
| Field Selection | POST JSON Body | `fields` |

---

## 5. Endpoint Definition & Request Headers

- **Method & Path:** `POST /v1/users/search`
- **Required Permission:** `user.read`
- **Request Headers:**
  - `Authorization: Bearer <jwt>` (Required)
  - `Content-Type: application/json` (Required)
  - `X-Correlation-ID: <uuid-or-trace-id>` (Required; propagated to logs and error responses)

---

## 6. Pagination Design (URL Query)

`[PDF]` `MOBIOS-API-003` §6.1, §7:
- `_page`: Positive integer (`>= 1`), default `1`.
- `_count`: Positive integer (`>= 1`), default `20`. Values `> 100` are **silently capped at `100`**.
- `_total`: `accurate` (default) or `none`.
  - `_total=accurate`: executes `COUNT(*)` and returns `total` and `pages` (`Math.ceil(total / count)`).
  - `_total=none`: skips `COUNT(*)`; `total` and `pages` are **omitted** from `pagination`.
- **Depth Limit:** If `_page * effectiveCount > 10000`, immediately reject with `400 Bad Request` (`PAGINATION_LIMIT_EXCEEDED`), advising narrower filters or cursor mode.
- **Unknown Query Params:** Any query parameter other than `_page`, `_count`, `_total`, `_sort` MUST be rejected with `400 UNKNOWN_QUERY_PARAMETER`.

---

## 7. Sorting Design (URL Query)

`[PDF]` `MOBIOS-API-003` §8 + `[Decision]`:
- **Parameter:** `_sort` (comma-separated, max **3** fields; `-` prefix = `DESC`, no prefix = `ASC`).
- **Default Sort:** `-createdAt` (mapped to `u.created_at DESC, u.id ASC`).
- **Tiebreaker:** Always append `u.id ASC` if `id` is not already in the requested sort fields.
- **Allowlist (`camelCase` -> static `snake_case` SQL map):**
  - `id` -> `u.id` (`[Existing]`)
  - `name` -> `u.name` (`[Existing]`)
  - `createdAt` -> `u.created_at` (`[Existing]`)
  - `status` -> `u.status` (`[Proposed]` — enabled with `status` column migration)
- **SQL Injection Prevention:** Parsed tokens are validated against a static `Map<string, string>`. User strings are never interpolated into SQL. Invalid fields or >3 fields return `400 INVALID_SORT_FIELD` with allowed fields in `error.details`.

---

## 8. Search Design (POST JSON Body Only)

`[Decision]` + `[Existing]` Schema Check:
- **Supported fields:** `search.name` and `search.email`.
- **`username` investigation:** `[Existing]` Neither `user_db.users` nor `auth_db.credentials` has a `username` column. `username` is **excluded** and rejected if supplied (`forbidNonWhitelisted`).
- **Validation & Normalization:**
  - `search.name`: string, trimmed, max length `100`, non-empty if provided.
  - `search.email`: valid email format (`@IsEmail()`), trimmed, lowercased, max length `254`.
  - Empty `search: {}` is rejected with `400 VALIDATION_ERROR`.
- **Matching Strategy:**
  - `search.name`: case-insensitive partial match (`u.name ILIKE $n ESCAPE '\'`) with `%term%` (wildcards `%` and `_` escaped).
  - `search.email`: case-insensitive exact normalized match (`u.email = $n`) or `ILIKE` if partial email search is required (exact match uses `uq_users_email` directly and minimizes PII enumeration).
- **Privacy & Security:** Parameterized `$1, $2` bindings only. Request bodies containing `search` / `email` MUST NOT be logged (`[PDF]` `MOBIOS-DATA-002` §9). Credentials, password hashes, and tokens are never queried.

---

## 9. Filtering Design (POST JSON Body Only)

### 9.1 Schema Reality Check
- `[Existing]` Columns in `users`: `id`, `name`, `email`, `credential_id`, `created_at`.
- `[Proposed]` Columns added via migration: `status` (`ACTIVE`, `PENDING`, `SUSPENDED`), `updated_at`, `version`, `deleted_at`.

### 9.2 Filter Structure & Operators
```json
{
  "filters": {
    "status": ["ACTIVE", "PENDING"],
    "name": { "contains": "oh" },
    "email": { "exact": "john@example.com" },
    "createdAt": { "from": "2026-01-01T00:00:00Z", "to": "2026-02-01T00:00:00Z" },
    "updatedAt": { "from": "2026-01-01T00:00:00Z" },
    "deletedAt": { "isMissing": true }
  }
}
```
- **Logical Combination:** Multiple keys in `filters` combine with `AND`. Array values (e.g., `status: ["ACTIVE", "PENDING"]`) combine with `OR` (`= ANY($n)`).
- **Text Filter Object:** `{ "startsWith": "..." }` (`ILIKE 'val%'`), `{ "exact": "..." }` (`LOWER(col) = LOWER($n)`), or `{ "contains": "..." }` (`ILIKE '%val%'`).
- **Date Range Object (`createdAt`, `updatedAt`):** `{ "from"?: ISO8601, "to"?: ISO8601, "eq"?: ISO8601 }` (`from` -> `>=`, `to` -> `<`; `from <= to` validated).
- **Null Check (`deletedAt`):** `{ "isMissing": true | false }` (`IS NULL` / `IS NOT NULL`).
- **Validation Errors:** Unknown filter keys -> `400 INVALID_FILTER_FIELD`; unsupported operators -> `400 INVALID_FILTER_OPERATOR`; invalid types/dates/empty objects -> `400 VALIDATION_ERROR`.

### 9.3 Role Filtering Restriction
`[PDF]` `MOBIOS-ARCH-001` (AP-02, §5.4) & `MOBIOS-DATA-002` (§3.2):
- Roles and permissions are owned by **Identity Service (`auth-service`)**, not `user-service`. Direct SQL queries to `auth_db` are prohibited.
- `[Decision]` **Role filtering is explicitly excluded from `POST /v1/users/search`.**

---

## 10. Field Selection Design (POST JSON Body)

`[Decision]` JSON property `fields` (optional `string[]`; defaults to `["id", "name", "email", "status", "createdAt", "updatedAt"]` if omitted):
- **Allowlist:** `id`, `name`, `email`, `status`, `createdAt`, `updatedAt`.
- **Excluded:** `credential_id` (internal cross-service ref), `password_hash`, tokens, `deleted_at`.
- **Validation:** Empty array `[]` or unknown field -> `400 INVALID_FIELD` (listing allowed fields in `error.details`).
- **Classification (`[PDF]` `MOBIOS-DATA-002` §4.4):** `id`, `status`, `createdAt`, `updatedAt` = `INTERNAL`; `name`, `email` = `PERSONAL` (returned only to authorized `user.read` callers; mapped from `snake_case` DB columns in a dedicated response mapper).

---

## 11. Authentication & Authorization Flow (REQ-03 & REQ-06)

`[Decision]` No Redis is used. Token verification uses `auth-service` JWKS, and revocation checking uses an `auth-service` HTTP introspection endpoint backed by `auth-service` PostgreSQL (`auth_db`).

```text
Client ──(POST /v1/users/search + Bearer JWT + X-Correlation-ID)──▶ user-service
  1. JwtAuthGuard extracts Bearer token (missing -> 401 AUTH_TOKEN_MISSING)
  2. Verify RS256 signature via cached JWKS (auth-service /.well-known/jwks.json)
     - Validate iss='auth-service', aud='rabbitmq-app', exp (expired -> 401 AUTH_TOKEN_EXPIRED)
     - Refetch JWKS on unknown kid; cache TTL e.g. 1h
  3. Check token revocation (REQ-06) via auth-service HTTP introspection endpoint
     - auth-service checks revocation table in auth_db (by jti)
     - Bounded timeouts: 1s connect / 3s read + circuit breaker (MOBIOS-COM-004 §4.2)
     - Revoked -> 401 AUTH_TOKEN_REVOKED; unreachable/timeout -> 503 DEPENDENCY_UNAVAILABLE (fail-closed)
  4. PermissionsGuard checks 'user.read' in JWT permissions claim (missing -> 403 AUTH_FORBIDDEN)
  5. Execute parameterized PostgreSQL search query ──▶ user_db
```

**`auth-service` Prerequisites (Blockers before implementation):**
1. **REQ-03 (JWKS):** Expose `GET /.well-known/jwks.json` and include `kid` in JWT headers.
2. **REQ-06 (HTTP Introspection + PostgreSQL):** Include `jti` (UUID) in JWTs, store revoked tokens in an `auth_db` PostgreSQL table, and expose an HTTP introspection endpoint (e.g., `POST /auth/tokens/introspect`).
3. **Permissions:** Emit `permissions: ["user.read", ...]` in the JWT payload.

---

## 12. Database & Indexing Strategy

**Current `users` Table (`[Existing]`):** `id` (PK), `name`, `email` (UNIQUE), `credential_id`, `created_at`.  
**Proposed Migration Additions (`[Proposed]` — not applied now):**
- Columns: `status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PENDING','SUSPENDED'))`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `version INT NOT NULL DEFAULT 1`, `deleted_at TIMESTAMPTZ`.
- Indexes (only for actual search/filter/sort paths):
  1. `idx_users_created_at_id ON users (created_at DESC, id ASC)` — default sort + `createdAt` range.
  2. `idx_users_status_created_at ON users (status, created_at DESC, id ASC)` — `status` filter + default sort.
  3. `CREATE EXTENSION IF NOT EXISTS pg_trgm;` + `idx_users_name_trgm ON users USING GIN (name gin_trgm_ops)` — `name` `ILIKE '%...%'` (`search.name`, `filters.name.contains`).
  4. `idx_users_name_lower ON users (LOWER(name) text_pattern_ops)` — `startsWith` / `exact` on `name`.
  5. `idx_users_active_not_deleted ON users (id) WHERE deleted_at IS NULL` — supports `deletedAt.isMissing`.
- **Query Execution:** Dynamic parameterized `WHERE` builder (`$1..$k`), `LIMIT` + `OFFSET`, and parallel `COUNT(*)` (skipped when `_total=none`).

---

## 13. Request and Response Examples

### Request
```http
POST /v1/users/search?_page=1&_count=20&_sort=-createdAt
Authorization: Bearer <jwt>
Content-Type: application/json
X-Correlation-ID: 8b2e3a10-4c9d-4e7a-9b12-112233445566

{
  "search": {
    "name": "John",
    "email": "john@example.com"
  },
  "filters": {
    "status": ["ACTIVE", "PENDING"],
    "createdAt": {
      "from": "2026-01-01T00:00:00Z",
      "to": "2026-02-01T00:00:00Z"
    }
  },
  "fields": ["id", "name", "email", "status", "createdAt"]
}
```

### Success Response (`200 OK`)
```json
{
  "success": true,
  "message": "Users retrieved successfully",
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "John Doe",
      "email": "john@example.com",
      "status": "ACTIVE",
      "createdAt": "2026-01-15T10:20:00Z"
    }
  ],
  "pagination": {
    "page": 1,
    "count": 20,
    "total": 1,
    "pages": 1
  }
}
```
*(When `_total=none`, `pagination` returns `{ "page": 1, "count": 20 }`.)*

---

## 14. Error Handling

Standard `MOBIOS-API-003` §11.1 envelope:
```json
{
  "success": false,
  "message": "Invalid sort field requested.",
  "error": {
    "code": "INVALID_SORT_FIELD",
    "details": [{ "field": "_sort", "code": "INVALID_SORT_FIELD", "message": "Allowed fields: id, name, status, createdAt" }],
    "correlationId": "8b2e3a10-4c9d-4e7a-9b12-112233445566"
  }
}
```

| Scenario | HTTP | Code |
| :--- | :--- | :--- |
| Missing Bearer JWT | `401` | `AUTH_TOKEN_MISSING` |
| Invalid JWT signature/claims | `401` | `AUTH_TOKEN_INVALID` |
| Expired JWT | `401` | `AUTH_TOKEN_EXPIRED` |
| Revoked JWT (`jti` in `auth_db` denylist) | `401` | `AUTH_TOKEN_REVOKED` |
| Missing `user.read` permission | `403` | `AUTH_FORBIDDEN` |
| Invalid body / pagination / email / date | `400` | `VALIDATION_ERROR` |
| Unknown query param | `400` | `UNKNOWN_QUERY_PARAMETER` |
| Invalid filter field / operator | `400` | `INVALID_FILTER_FIELD` / `INVALID_FILTER_OPERATOR` |
| Invalid `_sort` field or >3 fields | `400` | `INVALID_SORT_FIELD` |
| Invalid `fields` item or empty array | `400` | `INVALID_FIELD` |
| `_page * _count > 10000` | `400` | `PAGINATION_LIMIT_EXCEEDED` |
| JWKS / Introspection unreachable | `503` | `DEPENDENCY_UNAVAILABLE` |
| PostgreSQL failure | `500` | `INTERNAL_SERVER_ERROR` |

---

## 15. Data Classification, Privacy & Performance

- **Privacy:** `name` and `email` (`PERSONAL`) stay in the POST body (never in URLs/logs). Request logging redacts `Authorization` headers and `search`/`filters.email` body fields. No real production PII in dev/test (`MOBIOS-DATA-002` §10).
- **Performance:** `_count` capped at `100`; `_page * _count` capped at `10,000`; `_total=none` skips `COUNT(*)`; JWKS cached in memory; `pg_trgm` and composite B-tree indexes avoid sequential scans; HTTP introspection uses bounded timeouts (1s connect / 3s read) and a circuit breaker.

---

## 16. Jest Testing Strategy

Add Jest (`jest`, `@nestjs/testing`, `supertest`, containerized PostgreSQL) to cover:
- **Pagination:** default (`1`, `20`), custom `_page`/`_count`, `_count=100`, `_count=150` capped to `100`, empty `[]`, last page, `_total=none` (omits `total`/`pages`), invalid `_page`/`_count` (`400`), `_page=101&_count=100` (`400 PAGINATION_LIMIT_EXCEEDED`).
- **Sorting:** ASC, DESC, 3-field sort, default `-createdAt`, `id` tiebreaker stability, invalid field (`400 INVALID_SORT_FIELD`), >3 fields (`400`), SQL injection payloads.
- **Search:** `search.name`, `search.email`, case-insensitive, partial name match, no match, invalid email (`400`), empty `search: {}` (`400`), max length (>100 / >254), verify PII not logged.
- **Filtering:** single `status`, `status` array (OR), `createdAt` `from`/`to` range, combined AND conditions, `exact`, `contains`, `deletedAt.isMissing`, invalid field (`400 INVALID_FILTER_FIELD`), invalid operator (`400 INVALID_FILTER_OPERATOR`).
- **Field Selection:** subset of `fields`, invalid field (`400 INVALID_FIELD`), `credential_id` never returned.
- **Security:** missing/invalid/expired/revoked JWT (`401`), missing `user.read` (`403`), authorized caller (`200`), JWKS/introspection unavailable (`503`).

---

## 17. Implementation Phases & Blockers

**Phases:**
1. **Complete `auth-service` prerequisites (Blocker):** Add JWKS `/.well-known/jwks.json`, `kid` header, `jti` + `permissions` claims, PostgreSQL revocation table, and HTTP introspection endpoint.
2. **Add `user-service` DB migration:** Add `status`, `updated_at`, `version`, `deleted_at`, and indexes.
3. **Add platform plumbing:** Global envelope interceptor, exception filter + `X-Correlation-ID`, `@nestjs/swagger` (`/docs`), and Jest.
4. **Implement auth guards:** `JwtAuthGuard` (JWKS + HTTP introspection) and `PermissionsGuard` (`user.read`).
5. **Implement `POST /v1/users/search` & remove `GET /users`:** Remove `UsersController.findAll()` / `UsersService.findAll()`, add DTOs, parameterized query builder, mapper, and unit/integration tests.
