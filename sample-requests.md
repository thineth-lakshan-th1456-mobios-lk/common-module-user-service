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
