# REQ-16 Profile Completion — Postman Manual Testing Guide

**Services:**
- `user_service`: `http://localhost:3000` (OpenAPI JSON: `http://localhost:3000/docs-json`, Swagger UI: `http://localhost:3000/docs`)
- `auth_service`: `http://localhost:3001`

---

## 1. Required API Endpoints

### Public Endpoints

| Method | Full URL | Purpose | Headers / Query / Body | Expected Success | Expected Errors |
|---|---|---|---|---|---|
| `GET` | `http://localhost:3000/users/health` | User Service health check | None | `200` `{"status":"ok","service":"user-service"}` | `500` |
| `GET` | `http://localhost:3001/auth/health` | Auth Service health check | None | `200` `{"status":"ok","service":"auth-service"}` | `500` |
| `POST` | `http://localhost:3000/users/register` | Create local test user (`provider='local'`) | Body: `{"name","email","password"}` | `201` `{success:true, user:{id,name,email,credentialId,createdAt}}` | `400`, `409`, `503` |
| `POST` | `http://localhost:3001/auth/login` | Password login (`localAccessToken`) | Body: `{"email","password"}` | `201` `{success:true, accessToken, user:{userId,credentialId,email}}` | `401` |
| `GET` | `http://localhost:3001/auth/google` | Start Google OAuth browser redirect | Browser GET (requires `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET`) | `302` redirect to Google | `500` if Google OAuth env missing |
| `GET` | `http://localhost:3001/auth/google/callback` | Google OAuth callback | Query: `?code=...&state=...` | `200` `{success:true, accessToken, user:{userId,credentialId,email}}` | `400`, `401`, `503` |
| `POST` | `http://localhost:3001/auth/logout` | Revoke access token (`revoked_tokens` + `user_sessions`) | `Authorization: Bearer <token>` or body `{"token"}` | `200` `{success:true, message:"Token revoked successfully"}` | `401` |
| `POST` | `http://localhost:3000/api/v1/users/profile/complete` | **REQ-16 Profile Completion** | `Authorization: Bearer <access_token>`, optional `X-Correlation-ID`; Body: `{"gender","dob","email","mobile_number"}` | `200` `{success:true, message:"Profile completed successfully", data:{userId,email,gender,dob,mobile_number,profile_completed:true,profile_completed_at}}` | `400`, `401`, `403`, `404`, `409`, `503` |
| `POST` | `http://localhost:3000/v1/users/:userId/deactivate` | Deactivate account (for lifecycle state testing) | `Authorization: Bearer <access_token>`; Body: `{"reasonCode":"USER_REQUESTED"}` | `202` `{success:true, data:{userId, status:"PENDING_DEACTIVATION"}}` | `400`, `401`, `403`, `404`, `409` |
| `POST` | `http://localhost:3001/auth/reactivation-token` | Issue single-use reactivation token | Body: `{"email","password"}` | `200` `{success:true, reactivationToken, ...}` | `401`, `409` |
| `POST` | `http://localhost:3000/v1/users/:userId/reactivate` | Reactivate `DEACTIVATED` account | `Authorization: Bearer <reactivationToken>`; Body: `{"reasonCode":"USER_REQUESTED"}` | `202` `{success:true, data:{userId, status:"PENDING_REACTIVATION"}}` | `400`, `401`, `403`, `404`, `409` |
| `DELETE` | `http://localhost:3000/v1/users/:userId` | Soft/Hard delete account (per `ACCOUNT_DELETE_POLICY`) | `Authorization: Bearer <access_token>`; Body: `{"reasonCode":"USER_REQUESTED"}` | `202` `{success:true, data:{userId, status:"PENDING_DELETION"}}` | `400`, `401`, `403`, `404`, `409` |

### Internal Service-to-Service Endpoints (`InternalServiceGuard`)

| Method | Full URL | Purpose | Required Header | Request Body | Expected Success |
|---|---|---|---|---|---|
| `POST` | `http://localhost:3001/auth/tokens/introspect` | Verify token active status, `provider`, and `emailVerified` | `x-service-token: {{serviceToken}}` | `{"token":"<jwt>"}` | `200` `{active:true, sub, email, permissions, provider, emailVerified, ...}` or `{active:false}` |
| `POST` | `http://localhost:3001/auth/permissions/grant` | Grant admin RBAC permission (optional for admin tests) | `x-service-token: {{serviceToken}}` | `{"userId":"<uuid>","permission":"user.reactivate"}` | `200` `{success:true}` |

---

## 2. Postman Environment Setup

Import [REQ16_Profile_Completion.postman_environment.json](file:///D:/mobios/common-module-user-service/docs/postman/REQ16_Profile_Completion.postman_environment.json) and [REQ16_Profile_Completion.postman_collection.json](file:///D:/mobios/common-module-user-service/docs/postman/REQ16_Profile_Completion.postman_collection.json).

### How to Obtain Each Token (No Fake Tokens)
1. **`localAccessToken`:** Run `Register Local Test User` (`POST /users/register`), then `Login Local User` (`POST /auth/login`). Postman's test script saves `localAccessToken` and `localUserId`.
2. **`googleAccessToken` / `secondGoogleAccessToken`:**
   - **With real Google OAuth configured (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`):**
     1. Register the Google email first (`POST /users/register` — `auth_service` `googleLogin` requires an existing registered user in `auth_db` and `user_db`), and in `auth_db` set `provider = 'google'` (`UPDATE credentials SET provider = 'google' WHERE email = '<your_google_email>';`).
     2. Open `http://localhost:3001/auth/google` in your browser, complete Google sign-in, and copy `accessToken` from the `/auth/google/callback` JSON response into `googleAccessToken` (and `googleEmail` / `googleUserId`).
   - **Local Dev Shortcut (without Google OAuth credentials):**
     1. Register a fresh user via `POST /users/register`.
     2. In `auth_db`, mark that test user as a verified Google user:
        `UPDATE credentials SET provider = 'google', email_verified = TRUE WHERE email = '<email>';`
     3. Call `POST /auth/login` with that email/password to obtain an RS256 `accessToken`, and paste it into `googleAccessToken`.
3. **`revokedAccessToken`:** Copy a valid `accessToken` into `revokedAccessToken` and run `Logout Token` (`POST /auth/logout`).
4. **`expiredAccessToken`:** Wait 15 minutes (`JWT_ACCESS_EXPIRES_IN = '15m'`) after obtaining a token, and save that expired JWT into `expiredAccessToken`.

---

## 3. Manual Test Cases (`POST http://localhost:3000/api/v1/users/profile/complete`)

Standard Headers (except TC-03):
- `Authorization: Bearer <token>`
- `Content-Type: application/json`

| Case | Preconditions | Token | JSON Body | Expected Status & Error Code | How to Verify |
|---|---|---|---|---|---|
| **TC-01 Valid Google OAuth** | Active Google user (`provider='google'`, `email_verified=true`, `profile_completed=false`) | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"1996-08-24","email":"{{googleEmail}}","mobile_number":"{{testMobileNumber}}"}` | `200 OK` | `data.profile_completed === true`, `data.userId === {{googleUserId}}`, `user_db.users` row updated |
| **TC-02 Local User Rejected** | Active password user (`provider='local'`) | `{{localAccessToken}}` | `{"gender":"MALE","dob":"1995-05-15","email":"{{localEmail}}","mobile_number":"+94771110001"}` | `403` `OAUTH_PROVIDER_NOT_ELIGIBLE` | `users.profile_completed` stays `false` |
| **TC-03 Missing Auth Header** | None | *(omit `Authorization`)* | Valid payload | `401` `AUTH_TOKEN_MISSING` | Rejected by `JwtAuthGuard` |
| **TC-04 Invalid / Expired Token** | None / 15m-old JWT | `invalid.jwt.token` or `{{expiredAccessToken}}` | Valid payload | `401` `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` | Rejected by `JwtAuthGuard` |
| **TC-05 Revoked Token** | Token logged out via `POST /auth/logout` | `{{revokedAccessToken}}` | Valid payload | `401` `AUTH_TOKEN_REVOKED` | `/auth/tokens/introspect` returns `{active:false}` |
| **TC-06 Unverified OAuth Email** | `auth_db`: `provider='google', email_verified=false` | `{{googleAccessToken}}` | `{"gender":"MALE","dob":"1995-05-15","email":"{{googleEmail}}","mobile_number":"+94771110003"}` | `403` `EMAIL_NOT_VERIFIED` | `users.profile_completed` stays `false` |
| **TC-07 Different Email** | Active verified Google user | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"1996-08-24","email":"different.unverified@example.test","mobile_number":"{{testMobileNumber}}"}` | `409` `EMAIL_CHANGE_VERIFICATION_REQUIRED` | `users.email` & `credentials.email` unchanged |
| **TC-08 Duplicate Email** | Second active verified Google user | `{{secondGoogleAccessToken}}` | `{"gender":"MALE","dob":"1994-01-20","email":"{{localEmail}}","mobile_number":"{{secondMobileNumber}}"}` | `409` `EMAIL_ALREADY_EXISTS` | Rejected before DB update |
| **TC-09 Duplicate Mobile** | TC-01 already claimed `{{testMobileNumber}}`; use second Google user | `{{secondGoogleAccessToken}}` | `{"gender":"MALE","dob":"1994-01-20","email":"{{secondGoogleEmail}}","mobile_number":"{{testMobileNumber}}"}` | `409` `MOBILE_NUMBER_ALREADY_EXISTS` | `uq_users_mobile_number` / service prevents duplicate |
| **TC-10 Invalid Gender** | Verified Google user | `{{googleAccessToken}}` | `{"gender":"INVALID_VALUE","dob":"1996-08-24","email":"{{googleEmail}}","mobile_number":"{{testMobileNumber}}"}` | `400` `VALIDATION_ERROR` | Allowed: `MALE`, `FEMALE`, `OTHER`, `PREFER_NOT_TO_SAY` |
| **TC-11 Invalid DOB** | Verified Google user | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"2000-02-30","email":"{{googleEmail}}","mobile_number":"{{testMobileNumber}}"}` | `400` `VALIDATION_ERROR` | Calendar validation rejects Feb 30 |
| **TC-12 Future DOB** | Verified Google user | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"2999-01-01","email":"{{googleEmail}}","mobile_number":"{{testMobileNumber}}"}` | `400` `VALIDATION_ERROR` | `dob` cannot be in the future |
| **TC-13 Invalid Email Format** | Verified Google user | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"1996-08-24","email":"not-an-email","mobile_number":"{{testMobileNumber}}"}` | `400` `VALIDATION_ERROR` | `@IsEmail()` rejects payload |
| **TC-14 Invalid Mobile Format** | Verified Google user | `{{googleAccessToken}}` | `{"gender":"FEMALE","dob":"1996-08-24","email":"{{googleEmail}}","mobile_number":"0771234567"}` | `400` `VALIDATION_ERROR` | Requires E.164 format (`/^\+[1-9]\d{6,14}$/`) |
| **TC-15 Spoofed `provider` / `email_verified`** | Any valid token | `{{localAccessToken}}` / `{{googleAccessToken}}` | Add `"provider":"google"` or `"email_verified":true` to body | `400` `VALIDATION_ERROR` | `forbidNonWhitelisted: true` rejects extra fields |
| **TC-16 Extra `userId` in Body** | Valid Google token | `{{googleAccessToken}}` | Add `"userId":"{{localUserId}}"` to body | `400` `VALIDATION_ERROR` | `forbidNonWhitelisted: true` rejects `userId` |
| **TC-17 Repeat Completion** | TC-01 already succeeded (`profile_completed=true`) | `{{googleAccessToken}}` | Same valid payload as TC-01 | `409` `PROFILE_ALREADY_COMPLETED` | Idempotent replay blocked after completion |
| **TC-18 Non-ACTIVE Account** | Account deactivated (`POST .../deactivate`) OR `user_db.users.status` set to `PENDING`/`SUSPENDED` | `{{googleAccessToken}}` | Valid payload | `401` `AUTH_TOKEN_REVOKED` (after deactivation) or `409` `INVALID_ACCOUNT_STATE` (for `PENDING`/`SUSPENDED`) | Profile remains uncompleted |
| **TC-19 Concurrent Requests** | Fresh verified Google user (`profile_completed=false`) | `{{googleAccessToken}}` | Use Postman Collection Runner (2 parallel runs / same request or 2 users claiming `{{testMobileNumber}}`) | One `200`, one `409` (`PROFILE_ALREADY_COMPLETED` or `MOBILE_NUMBER_ALREADY_EXISTS`) | DB `FOR UPDATE` + `uq_users_mobile_number` prevent race duplicates |

---

## 4. Postman Collection & Environment Files

- Collection: [REQ16_Profile_Completion.postman_collection.json](file:///D:/mobios/common-module-user-service/docs/postman/REQ16_Profile_Completion.postman_collection.json)
- Environment: [REQ16_Profile_Completion.postman_environment.json](file:///D:/mobios/common-module-user-service/docs/postman/REQ16_Profile_Completion.postman_environment.json)

---

## 5. Automated Test Commands & Previously Observed Verification

*(Per your instruction `"do not test you ,give me only the api ,i will test these manually"`, no tests were executed in this documentation-only turn. Below are the exact commands and the results already observed after our final code edit in the previous turn.)*

- **Builds:**
  - `npm --prefix D:\mobios\common-module-user-service run build` -> `0`
  - `npm --prefix D:\mobios\common-module-auth-service run build` -> `0`
- **User Service Unit + Live PG (`RUN_PG_TESTS=true`):**
  - Command: `npx jest --verbose --runInBand --forceExit --testPathIgnorePatterns=req15-cross-service-e2e`
  - Observed result: `5/5` suites, `30/30` tests passed (`0` failed, `0` skipped, `100.296 s`).
- **Auth Service Unit + Live PG (`RUN_PG_TESTS=true`):**
  - Command: `npx jest --verbose --runInBand`
  - Observed result: `1/1` suite (`test/req16-provider-introspection.spec.ts`), `2/2` tests passed (`0` failed, `0` skipped, `51.014 s`).
- **Cross-Service Live E2E (`RUN_LIVE_E2E=true`):**
  - Command: `npx jest test/req15-cross-service-e2e.spec.ts --verbose --runInBand --forceExit`
  - Observed result: `1/1` suite, `2/2` tests passed (`0` failed, `0` skipped, `25.108 s`).
- **Coverage Notes:** Real Google OAuth redirect/callback requires valid `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`; Apple and Facebook OAuth flows are not implemented in `auth_service`.

---

## 6. Immediate vs. Setup-Dependent Manual Tests

- **Can run immediately with `POST /users/register` + `POST /auth/login`:**
  - Health checks (`/users/health`, `/auth/health`), TC-02 (local user `403`), TC-03 (missing header `401`), TC-04a (invalid token `401`), TC-05 (revoked token `401` after `/auth/logout`), TC-15a (spoofed `provider` `400`).
- **Require DB test setup (`provider='google'`) or Google OAuth credentials:**
  - TC-01, TC-06 (`email_verified=false`), TC-07, TC-08, TC-09, TC-10–TC-14, TC-15b, TC-16, TC-17, TC-18 (`PENDING`/`SUSPENDED` in `user_db` or `/deactivate`), and TC-19 (concurrent requests).
- **Cannot be performed end-to-end without new OAuth integrations:**
  - Live Apple and Facebook OAuth sign-ins (`auth_service` currently implements only Google OAuth).
