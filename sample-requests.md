# Sample API Requests — `user_service`

## REQ-19: Update User Profile

- **Endpoint:** `PATCH /v1/users/me`
- **Base URL:** `http://localhost:3000`
- **Authentication:** Required (`Authorization: Bearer <access_token>`)
- **Required Headers:**

```http
Authorization: Bearer {{accessToken}}
Content-Type: application/json
```

### Sample Full Update Request

```json
{
  "name": "Bhanuka Prabhath",
  "gender": "MALE",
  "dob": "2001-05-15",
  "mobileNumber": "0771234567"
}
```

### Sample Partial Update Request

```json
{
  "name": "Bhanuka"
}
```

### Successful Response (`200 OK`)

```json
{
  "status": "success",
  "message": "User profile updated successfully",
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "Bhanuka Prabhath",
    "email": "bhanukaprabhath@gmail.com",
    "credentialId": "660e8400-e29b-41d4-a716-446655440001",
    "gender": "MALE",
    "dob": "2001-05-15",
    "mobileNumber": "0771234567",
    "status": "ACTIVE",
    "profileCompleted": true,
    "profileCompletedAt": "2026-12-03T11:00:00.000Z",
    "profilePictureName": "avatar.jpg",
    "createdAt": "2026-12-01T10:00:00.000Z",
    "updatedAt": "2026-12-14T09:15:00.000Z"
  }
}
```

### Error Responses

- **`400 Bad Request`**: Empty body `{}`, invalid `gender`/`dob`/`mobileNumber`/`name`, or forbidden/unknown fields (`email`, `phone`, `mobile_number`, `status`, `profile_picture_*`, `id`, `credentialId`).
- **`401 Unauthorized`**: Missing, invalid, expired, or revoked Bearer token.
- **`404 Not Found`**: Authenticated user does not exist (`USER_NOT_FOUND`).
- **`409 Conflict`**: Account status is not `ACTIVE` (`INVALID_ACCOUNT_STATE`).

---

## REQ-20: Delete User Profile Picture

- **Endpoint:** `DELETE /v1/users/me/profile-picture`
- **Base URL:** `http://localhost:3000`
- **Authentication:** Required (`Authorization: Bearer <access_token>`)
- **Headers:**

```http
Authorization: Bearer {{accessToken}}
```

### Request Body

No request body required.

### Successful Response (`200 OK`)

```json
{
  "status": "success",
  "message": "Profile picture deleted successfully",
  "data": null
}
```

> **Idempotency:** Calling `DELETE /v1/users/me/profile-picture` when the user has no profile picture (or repeating the request) returns `200 OK` with `data: null` without calling object storage.

### Error Responses

- **`401 Unauthorized`**: Missing, invalid, expired, or revoked Bearer token.
- **`404 Not Found`**: Authenticated user does not exist (`USER_NOT_FOUND`).
- **`503 Service Unavailable`**: Object storage deletion failed (`STORAGE_UNAVAILABLE`); database metadata is preserved so the request can be retried safely.
- **`500 Internal Server Error`**: Object deleted from storage, but PostgreSQL metadata update failed (`PROFILE_PICTURE_DELETE_FAILED`).


---

## REQ-21: Contact Change and OTP Re-Verification Flows

All four endpoints require `Authorization: Bearer <access_token>` (validated via `JwtAuthGuard` + JWKS + session revocation denylist). Active `email` / `mobileNumber` values are **never** updated until OTP verification succeeds.

### Security & Delivery Behavior

- **OTP Generation & Storage:** 6-digit CSPRNG OTP (`crypto.randomInt`), stored only as an HMAC-SHA256 hash (`CONTACT_CHANGE_OTP_SECRET` / `OTP_HMAC_SECRET`), never plaintext in PostgreSQL or logs.
- **OTP Expiration:** Configurable via `CONTACT_CHANGE_EMAIL_OTP_TTL_SECONDS` / `CONTACT_CHANGE_MOBILE_OTP_TTL_SECONDS` (default: `300` seconds / 5 minutes).
- **Resend Cooldown:** Configurable via `CONTACT_CHANGE_RESEND_COOLDOWN_SECONDS` (default: `60` seconds). Issuing a new OTP invalidates any previous pending OTP for that channel.
- **Maximum Attempts:** Configurable via `CONTACT_CHANGE_MAX_VERIFY_ATTEMPTS` (default: `5`). Exceeding attempts returns `429 OTP_MAX_ATTEMPTS_EXCEEDED`.
- **Auth Synchronization:**

  | Operation | Database update | Auth event |
  |---|---|---|
  | Email change | `user_db` (`users.email`, `email_verified`, `email_verified_at`) | Yes (`auth.account.email_updated.v1`) |
  | Mobile change | `user_db` (`users.mobile_number`, `mobile_verified`, `mobile_verified_at`) | No (handled in `user_service` only; `find_user_by_mobile` RPC queries `user_db`) |

  On verified email change, `user_service` atomically inserts `auth.account.email_updated.v1` (`{ eventId, userId, newEmail, occurredAt, correlationId }`) into `outbox` for RabbitMQ delivery to `auth_service`. Mobile changes do not publish any event to `auth_service`.

### 1. Request Email Change (`POST /v1/users/me/email`)

```http
POST /v1/users/me/email
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "email": "new.user@example.com"
}
```

**Success Response (`200 OK`):**
```json
{
  "status": "success",
  "message": "Email change OTP sent successfully",
  "data": {
    "channel": "email",
    "pendingEmail": "new.user@example.com",
    "expiresAt": "2026-12-15T06:45:00.000Z",
    "resendCooldownSeconds": 60
  }
}
```

**Duplicate Email Response (`409 Conflict`):**
```json
{
  "status": "failed",
  "message": "Email is already associated with another account",
  "error": {
    "code": "EMAIL_ALREADY_EXISTS",
    "details": [],
    "correlationId": "..."
  }
}
```

### 2. Verify Email Change OTP (`POST /v1/users/me/email/verify`)

```http
POST /v1/users/me/email/verify
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "otp": "123456"
}
```

**Success Response (`200 OK`):**
```json
{
  "status": "success",
  "message": "Email updated and verified successfully",
  "data": {
    "email": "new.user@example.com",
    "emailVerified": true,
    "emailVerifiedAt": "2026-12-15T06:41:12.000Z"
  }
}
```

**Invalid OTP Response (`400 Bad Request`):**
```json
{
  "status": "failed",
  "message": "Invalid email verification OTP",
  "error": {
    "code": "INVALID_OTP",
    "details": [],
    "correlationId": "..."
  }
}
```

### 3. Request Mobile Number Change (`POST /v1/users/me/mobile`)

```http
POST /v1/users/me/mobile
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "mobileNumber": "+94771234567"
}
```

**Success Response (`200 OK`):**
```json
{
  "status": "success",
  "message": "Mobile number change OTP sent successfully",
  "data": {
    "channel": "mobile",
    "pendingMobileNumber": "+94771234567",
    "expiresAt": "2026-12-15T06:45:00.000Z",
    "resendCooldownSeconds": 60
  }
}
```

**Invalid Mobile Format (`400 Bad Request`):**
```json
{
  "status": "failed",
  "message": "mobileNumber must be in E.164 format (e.g. +94771234567)",
  "error": {
    "code": "VALIDATION_ERROR",
    "details": [
      {
        "code": "VALIDATION_ERROR",
        "message": "mobileNumber must be in E.164 format (e.g. +94771234567)"
      }
    ],
    "correlationId": "..."
  }
}
```

**Duplicate Mobile Response (`409 Conflict`):**
```json
{
  "status": "failed",
  "message": "Mobile number is already associated with another account",
  "error": {
    "code": "MOBILE_NUMBER_ALREADY_EXISTS",
    "details": [],
    "correlationId": "..."
  }
}
```

### 4. Verify Mobile Number Change OTP (`POST /v1/users/me/mobile/verify`)

```http
POST /v1/users/me/mobile/verify
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "otp": "123456"
}
```

**Success Response (`200 OK`):**
```json
{
  "status": "success",
  "message": "Mobile number updated and verified successfully",
  "data": {
    "mobileNumber": "+94771234567",
    "mobileVerified": true,
    "mobileVerifiedAt": "2026-12-15T06:42:05.000Z"
  }
}
```


---

## REQ-16: Reusable Multi-Address Support & Address Book API

### Validation & Configuration Rules

- **Authentication (Public `/v1/users/me/addresses*`):** Requires `Authorization: Bearer <access_token>` (JWKS + revocation denylist). The caller must be `ACTIVE`; `userId` is always resolved from `req.user.sub`.
- **Authentication (Internal `/v1/users/:userId/addresses*`):** Protected by `InternalServiceGuard` (`x-service-token` header matching `INTROSPECTION_SERVICE_TOKEN`). Public Bearer JWTs cannot access internal endpoints.
- **Contact Phone (`contactPhone`):** Required E.164 format (`/^\+[1-9]\d{6,14}$/`, e.g., `+94771234567`).
- **Country Code (`countryCode`):** Required 2-letter uppercase ISO 3166-1 alpha-2 code (`/^[A-Z]{2}$/`, e.g., `LK`).
- **Coordinates (`latitude`, `longitude`):** Optional numbers; `latitude` in `[-90, 90]`, `longitude` in `[-180, 180]`.
- **Address Types (`addressType`):** `SHIPPING`, `BILLING`, or `BOTH` (default `BOTH`).
- **Maximum Addresses (`USER_MAX_ADDRESSES`):** Configurable positive integer (default `10`). Creating beyond the limit returns `400 MAX_ADDRESSES_EXCEEDED`.
- **Default Address Rules:** The first address automatically becomes default (`isDefault: true`). Deleting or unsetting the default automatically promotes the most recently created remaining address.

---

### 1. List My Addresses (`GET /v1/users/me/addresses`)

- **Auth:** `Authorization: Bearer <access_token>`
- **Query Params:** `addressType` (optional: `SHIPPING | BILLING | BOTH`)

```bash
curl -X GET "http://localhost:3000/v1/users/me/addresses?addressType=SHIPPING" \
  -H "Authorization: Bearer <access_token>"
```

**Success (`200 OK`):**
```json
{
  "status": "success",
  "message": "User addresses retrieved successfully",
  "data": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "userId": "22222222-2222-4222-8222-222222222222",
      "label": "Home",
      "addressType": "BOTH",
      "recipientName": "Bhanuka Prabhath",
      "contactPhone": "+94771234567",
      "line1": "No. 25, Main Street",
      "line2": "Near the town",
      "city": "Welimada",
      "state": "Uva Province",
      "postalCode": "90200",
      "countryCode": "LK",
      "latitude": 6.9061,
      "longitude": 80.9072,
      "isDefault": true,
      "createdAt": "2026-12-16T04:00:00.000Z",
      "updatedAt": "2026-12-16T04:00:00.000Z"
    }
  ]
}
```

**Empty Address List (`200 OK`):**
```json
{
  "status": "success",
  "message": "User addresses retrieved successfully",
  "data": []
}
```

---

### 2. Get Single Address (`GET /v1/users/me/addresses/:addressId`)

- **Auth:** `Authorization: Bearer <access_token>`
- **Path Params:** `addressId` (UUID)

```bash
curl -X GET "http://localhost:3000/v1/users/me/addresses/11111111-1111-4111-8111-111111111111" \
  -H "Authorization: Bearer <access_token>"
```

**Invalid UUID (`400 Bad Request`):**
```json
{
  "status": "failed",
  "message": "Validation failed (uuid is expected)",
  "error": {
    "code": "BAD_REQUEST",
    "details": [],
    "correlationId": "..."
  }
}
```

**Not Found / Owned by Another User (`404 Not Found`):**
```json
{
  "status": "failed",
  "message": "Address was not found",
  "error": {
    "code": "ADDRESS_NOT_FOUND",
    "details": [],
    "correlationId": "..."
  }
}
```

---

### 3. Create Address (`POST /v1/users/me/addresses`)

- **Auth:** `Authorization: Bearer <access_token>`

#### Example A: First Address (`BOTH` — auto-default even if `isDefault` is omitted/false)
```bash
curl -X POST "http://localhost:3000/v1/users/me/addresses" \
  -H "Authorization: Bearer <access_token>" \
  -H "Content-Type: application/json" \
  -d '{
    "label": "Home",
    "addressType": "BOTH",
    "recipientName": "Bhanuka Prabhath",
    "contactPhone": "+94771234567",
    "line1": "No. 25, Main Street",
    "line2": "Near the town",
    "city": "Welimada",
    "state": "Uva Province",
    "postalCode": "90200",
    "countryCode": "LK",
    "latitude": 6.9061,
    "longitude": 80.9072,
    "isDefault": false
  }'
```

#### Example B: Additional `SHIPPING` Address (`isDefault: false` preserves existing default)
```json
{
  "label": "Office",
  "addressType": "SHIPPING",
  "recipientName": "Bhanuka Prabhath",
  "contactPhone": "+94771234568",
  "line1": "Level 4, Lotus Road",
  "city": "Colombo",
  "state": "Western Province",
  "postalCode": "00100",
  "countryCode": "LK",
  "isDefault": false
}
```

#### Example C: `BILLING` Address (`isDefault: true` switches default)
```json
{
  "label": "Billing HQ",
  "addressType": "BILLING",
  "recipientName": "Bhanuka Prabhath",
  "contactPhone": "+94771234569",
  "line1": "10 Galle Road",
  "city": "Colombo",
  "countryCode": "LK",
  "isDefault": true
}
```

**Success (`201 Created`):**
```json
{
  "status": "success",
  "message": "User address created successfully",
  "data": {
    "id": "11111111-1111-4111-8111-111111111111",
    "userId": "22222222-2222-4222-8222-222222222222",
    "label": "Home",
    "addressType": "BOTH",
    "recipientName": "Bhanuka Prabhath",
    "contactPhone": "+94771234567",
    "line1": "No. 25, Main Street",
    "line2": "Near the town",
    "city": "Welimada",
    "state": "Uva Province",
    "postalCode": "90200",
    "countryCode": "LK",
    "latitude": 6.9061,
    "longitude": 80.9072,
    "isDefault": true,
    "createdAt": "2026-12-16T04:00:00.000Z",
    "updatedAt": "2026-12-16T04:00:00.000Z"
  }
}
```

**Validation Errors (`400 Bad Request`):**
- Invalid phone: `"contactPhone must be in E.164 format (e.g. +94771234567)"`
- Invalid country code: `"countryCode must be a 2-letter uppercase ISO 3166-1 alpha-2 code (e.g. LK)"`
- Max addresses reached: `"code": "MAX_ADDRESSES_EXCEEDED"`

---

### 4. Update Address (`PATCH /v1/users/me/addresses/:addressId`)

- **Auth:** `Authorization: Bearer <access_token>`
- **Path Params:** `addressId` (UUID)
- **Note:** Empty `{}` payload returns `400 Bad Request`.

```bash
curl -X PATCH "http://localhost:3000/v1/users/me/addresses/11111111-1111-4111-8111-111111111111" \
  -H "Authorization: Bearer <access_token>" \
  -H "Content-Type: application/json" \
  -d '{
    "label": "Updated Office",
    "city": "Kandy"
  }'
```

**Success (`200 OK`):** Returns updated `UserAddressResponseDto` in `data`.

---

### 5. Set Default Address (`PATCH /v1/users/me/addresses/:addressId/default`)

- **Auth:** `Authorization: Bearer <access_token>`
- **Path Params:** `addressId` (UUID)

```bash
curl -X PATCH "http://localhost:3000/v1/users/me/addresses/33333333-3333-4333-8333-333333333333/default" \
  -H "Authorization: Bearer <access_token>"
```

**Success (`200 OK`):** Returns `UserAddressResponseDto` with `"isDefault": true` (idempotent).

---

### 6. Delete Address (`DELETE /v1/users/me/addresses/:addressId`)

- **Auth:** `Authorization: Bearer <access_token>`
- **Path Params:** `addressId` (UUID)
- Deleting a non-default address preserves the current default. Deleting the default address automatically promotes the most recently created remaining address.

```bash
curl -X DELETE "http://localhost:3000/v1/users/me/addresses/11111111-1111-4111-8111-111111111111" \
  -H "Authorization: Bearer <access_token>"
```

**Success (`200 OK`):**
```json
{
  "status": "success",
  "message": "User address deleted successfully",
  "data": null
}
```

---

### 7. Internal: List User Addresses (`GET /v1/users/:userId/addresses`)

- **Auth:** `x-service-token: <INTROSPECTION_SERVICE_TOKEN>`
- **Path Params:** `userId` (UUID)
- **Query Params:** `addressType` (optional: `SHIPPING | BILLING | BOTH`)

```bash
curl -X GET "http://localhost:3000/v1/users/22222222-2222-4222-8222-222222222222/addresses?addressType=SHIPPING" \
  -H "x-service-token: <INTROSPECTION_SERVICE_TOKEN>"
```

**Missing/Invalid Service Token (`401 Unauthorized`):**
```json
{
  "status": "failed",
  "message": "Missing x-service-token header",
  "error": {
    "code": "AUTH_TOKEN_MISSING",
    "details": [],
    "correlationId": "..."
  }
}
```

---

### 8. Internal: Get Single User Address (`GET /v1/users/:userId/addresses/:addressId`)

- **Auth:** `x-service-token: <INTROSPECTION_SERVICE_TOKEN>`
- **Path Params:** `userId` (UUID), `addressId` (UUID)

```bash
curl -X GET "http://localhost:3000/v1/users/22222222-2222-4222-8222-222222222222/addresses/11111111-1111-4111-8111-111111111111" \
  -H "x-service-token: <INTROSPECTION_SERVICE_TOKEN>"
```

**Success (`200 OK`):** Returns `UserAddressResponseDto` in `data`.
