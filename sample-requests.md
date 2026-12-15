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
