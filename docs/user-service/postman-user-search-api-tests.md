# Postman Testing Guide: User Search API (`POST /v1/users/search`)

## Prerequisites (Run Once Before Searching)

1. **Register a user** (if not already registered):
   - **Method & URL:** `POST http://localhost:3000/users/register`
   - **Body (`raw` → `JSON`):**
     ```json
     {
       "name": "Bhanuka",
       "email": "bhanukaprabhath0@gmail.com",
       "password": "Password123!"
     }
     ```
   - Copy `user.id` from the response.

2. **Grant `user.read` permission** (in `auth-service`):
   - **Method & URL:** `POST http://localhost:3001/auth/permissions/grant`
   - **Headers:**
     - `Content-Type: application/json`
     - `x-service-token: <INTROSPECTION_SERVICE_TOKEN>`
   - **Body (`raw` → `JSON`):**
     ```json
     {
       "userId": "<user.id>",
       "permission": "user.read"
     }
     ```

3. **Login to get `accessToken`:**
   - **Method & URL:** `POST http://localhost:3001/auth/login`
   - **Body (`raw` → `JSON`):**
     ```json
     {
       "email": "bhanukaprabhath0@gmail.com",
       "password": "Password123!"
     }
     ```
   - Copy `accessToken` from the `201 Created` response.

---

## Common Settings for Every Search Test

- **Method:** `POST`
- **Authorization Tab:** `Bearer Token` → paste `<accessToken>`
- **Headers:**
  - `Content-Type: application/json`
  - `X-Correlation-ID`: **Optional** (set e.g. `{{$guid}}` or omit it — `user-service` automatically generates a UUID v4 and returns it in the `X-Correlation-ID` response header)

---

## Functional & Feature Tests (Sample 23-User Dataset)

### 1. Pagination — Page 2 with 5 Users per Page
- **URL:** `http://localhost:3000/v1/users/search?_page=2&_count=5&_total=accurate`
- **Body:**
```json
{}
```
*(Returns users 6–10 with `"page": 2, "count": 5, "total": 23, "pages": 5`.)*

---

### 2. Pagination — Page Size Cap (`>100`) & No-Total Mode (`_total=none`)
- **URL:** `http://localhost:3000/v1/users/search?_page=1&_count=150&_total=none`
- **Body:**
```json
{}
```
*(Caps `count` to `100` and omits `total` and `pages` from `pagination`.)*

---

### 3. Sorting — Alphabetical Ascending (`_sort=name`)
- **URL:** `http://localhost:3000/v1/users/search?_page=1&_count=20&_sort=name`
- **Body:**
```json
{}
```
*(Sorts A → Z by `name`, with `id ASC` tiebreaker.)*

---

### 4. Sorting — Multi-Field (`_sort=status,-createdAt,name`)
- **URL:** `http://localhost:3000/v1/users/search?_page=1&_count=20&_sort=status,-createdAt,name`
- **Body:**
```json
{}
```

---

### 5. Keyword Search — Partial Name (`search.name`)
- **URL:** `http://localhost:3000/v1/users/search?_page=1&_count=20&_sort=name`
- **Body:**
```json
{
  "search": {
    "name": "sha"
  }
}
```
*(Matches `nirasha` and `shanuka` case-insensitively.)*

---

### 6. Email Search — Exact Normalized Match (`search.email`)
- **URL:** `http://localhost:3000/v1/users/search`
- **Body:**
```json
{
  "search": {
    "email": "  KAVISHKA@gmail.com "
  }
}
```
*(Normalizes spaces/uppercase and returns `kavishka`.)*

---

### 7. Filter `name` (`startsWith`) + Field Selection (`fields`)
- **URL:** `http://localhost:3000/v1/users/search?_sort=name`
- **Body:**
```json
{
  "filters": {
    "name": {
      "startsWith": "sa"
    }
  },
  "fields": ["id", "name", "email"]
}
```
*(Returns `sandun`, `sangeeth`, `sathira` with only `id`, `name`, and `email`.)*

---

### 8. Filter `name` (`exact` Case-Insensitive)
- **URL:** `http://localhost:3000/v1/users/search`
- **Body:**
```json
{
  "filters": {
    "name": {
      "exact": "vidul"
    }
  }
}
```
*(Matches `"Vidul"`.)*

---

### 9. Filter by `createdAt` Time Window
- **URL:** `http://localhost:3000/v1/users/search?_sort=createdAt`
- **Body:**
```json
{
  "filters": {
    "createdAt": {
      "from": "2026-12-02T08:38:00Z",
      "to": "2026-12-02T08:40:30Z"
    }
  }
}
```
*(Returns only users created between `08:38:00Z` and `08:40:30Z`: `hesari` through `kavishka`.)*

---

### 10. Combined Pagination + Sorting + Search + Filters + Field Selection
- **URL:** `http://localhost:3000/v1/users/search?_page=1&_count=5&_total=accurate&_sort=-createdAt,name`
- **Body:**
```json
{
  "search": {
    "name": "a"
  },
  "filters": {
    "status": ["ACTIVE", "PENDING"],
    "email": { "contains": "@gmail.com" },
    "createdAt": {
      "from": "2026-12-02T08:30:00Z",
      "to": "2026-12-02T09:00:00Z"
    },
    "deletedAt": { "isMissing": true }
  },
  "fields": ["id", "name", "status", "createdAt"]
}
```

---

### 11. Quick Error / Guardrail Tests (`400 Bad Request`)

| Test | URL | Body | Expected `error.code` |
| :--- | :--- | :--- | :--- |
| **Depth > 10,000** | `http://localhost:3000/v1/users/search?_page=101&_count=100` | `{}` | `PAGINATION_LIMIT_EXCEEDED` |
| **Unknown query param** | `http://localhost:3000/v1/users/search?email=test@gmail.com` | `{}` | `UNKNOWN_QUERY_PARAMETER` |
| **Invalid sort field** | `http://localhost:3000/v1/users/search?_sort=password` | `{}` | `INVALID_SORT_FIELD` |
| **Invalid filter field** | `http://localhost:3000/v1/users/search` | `{"filters":{"role":"ADMIN"}}` | `INVALID_FILTER_FIELD` |
| **Invalid `fields`** | `http://localhost:3000/v1/users/search` | `{"fields":["credentialId"]}` | `INVALID_FIELD` |

---

### 12. Quick Security & Logout Checks

| Test | Request | Expected Status & `error.code` |
| :--- | :--- | :--- |
| **Missing token** | `POST http://localhost:3000/v1/users/search` (no `Authorization` header, body `{}`) | `401 AUTH_TOKEN_MISSING` |
| **Missing `user.read`** | Same call with a token for a user without `user.read` | `403 AUTH_FORBIDDEN` |
| **Logout (revoke token)** | `POST http://localhost:3001/auth/logout` with `Authorization: Bearer <accessToken>` | `200 OK` |
| **Reuse revoked token** | `POST http://localhost:3000/v1/users/search` with the logged-out token | `401 AUTH_TOKEN_REVOKED` |
| **Legacy list removed** | `GET http://localhost:3000/users` | `404 Not Found` |
