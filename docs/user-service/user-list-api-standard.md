# User Search API — Standard Usage Guide

**Endpoint:** `POST /v1/users/search`  
**Required Headers:** `Authorization: Bearer <jwt>`, `Content-Type: application/json`, `X-Correlation-ID: <id>`  
**Required Permission:** `user.read`  
**Standard:** `MOBIOS-API-003` (with intentional `POST`-only search separation)

---

## 1. Responsibility Separation

| Feature | Where Sent | Parameter / Property |
| :--- | :--- | :--- |
| **Pagination** | URL Query | `_page`, `_count`, `_total` |
| **Sorting** | URL Query | `_sort` |
| **Keyword & Email Search** | POST JSON Body | `search` |
| **Structured Filtering** | POST JSON Body | `filters` |
| **Field Selection** | POST JSON Body | `fields` |

---

## 2. Pagination & Sorting (URL Query)

### Pagination
| Parameter | Default | Rules |
| :--- | :--- | :--- |
| `_page` | `1` | Positive integer (`>= 1`) |
| `_count` | `20` | Positive integer; values `> 100` are silently capped at `100` |
| `_total` | `accurate` | `accurate` (includes `total` & `pages`) or `none` (omits `total` & `pages`) |

- **Unknown query params:** Any parameter other than `_page`, `_count`, `_total`, `_sort` returns `400 UNKNOWN_QUERY_PARAMETER`.

### Sorting (`_sort`)
- Comma-separated `camelCase` fields, max **3** fields. Prefix `-` for descending.
- **Default:** `-createdAt` (with `id` always appended as a deterministic tiebreaker).
- **Allowed fields:** `id`, `name`, `createdAt`, `status` *(once `status` column is added)*.
- **Invalid field or >3 fields:** `400 INVALID_SORT_FIELD` (allowed fields listed in `error.details`).

---

## 3. Search, Filtering & Field Selection (POST JSON Body)

### Search (`body.search`)
- Supports `name` (case-insensitive partial match) and `email` (validated, lowercased).
- `username` is **not** supported (does not exist in schema).
- Empty `search: {}` returns `400 VALIDATION_ERROR`.

### Filtering (`body.filters`)
Multiple keys combine with `AND`; arrays combine with `OR`.

| Field | Supported Structure | Example |
| :--- | :--- | :--- |
| `status` | String array (`OR`) | `"status": ["ACTIVE", "PENDING"]` |
| `name` | `{ "startsWith" \| "exact" \| "contains": "..." }` | `"name": { "contains": "oh" }` |
| `email` | `{ "exact" \| "contains": "..." }` | `"email": { "exact": "john@example.com" }` |
| `createdAt`, `updatedAt` | `{ "from"?: ISO8601, "to"?: ISO8601, "eq"?: ISO8601 }` | `"createdAt": { "from": "2026-01-01T00:00:00Z", "to": "2026-02-01T00:00:00Z" }` |
| `deletedAt` | `{ "isMissing": true \| false }` | `"deletedAt": { "isMissing": true }` |

- **Role filtering is excluded** (roles are owned by Identity Service).
- Unknown fields return `400 INVALID_FILTER_FIELD`; unsupported operators return `400 INVALID_FILTER_OPERATOR`.

### Field Selection (`body.fields`)
- **Allowed fields:** `id`, `name`, `email`, `status`, `createdAt`, `updatedAt`.
- Invalid fields or `[]` return `400 INVALID_FIELD`.

---

## 4. Example Request & Response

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

---

## 5. Standard Error Codes

All errors return `{ "success": false, "message": "...", "error": { "code": "...", "details": [], "correlationId": "..." } }`:

| HTTP | Error Code | Cause |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Invalid `_page`, `_count`, or request body |
| `400` | `PAGINATION_LIMIT_EXCEEDED` | `_page * effectiveCount > 10000` |
| `400` | `UNKNOWN_QUERY_PARAMETER` | Unrecognized query parameter |
| `400` | `INVALID_FILTER_FIELD` / `INVALID_FILTER_OPERATOR` | Disallowed filter field or operator |
| `400` | `INVALID_SORT_FIELD` | Disallowed sort field or >3 sort fields |
| `400` | `INVALID_FIELD` | Disallowed field in `fields` |
| `401` | `AUTH_TOKEN_MISSING` / `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` / `AUTH_TOKEN_REVOKED` | Authentication failure |
| `403` | `AUTH_FORBIDDEN` | Caller lacks `user.read` permission |
| `503` | `DEPENDENCY_UNAVAILABLE` | JWKS or denylist service unavailable |
