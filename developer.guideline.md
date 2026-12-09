# Project Coding Standards & Developer Guidelines (User Service)

## 📋 Overview
This document defines the architectural patterns, folder structure, and coding standards for **`common-module-user-service`**. Follow these standards strictly when generating, modifying, or reviewing code.

---

## 🏗️ Project Architecture

### Technology Stack
- **Runtime**: Node.js 20 (`node:20-alpine` in Docker) with TypeScript (strict `strictNullChecks`, `noImplicitAny`, `strictBindCallApply`)
- **Framework**: NestJS 10 (`@nestjs/common`, `@nestjs/core`, `@nestjs/microservices`, `@nestjs/swagger`)
- **Database**: PostgreSQL 16 with TypeORM (`@nestjs/typeorm`, `typeorm`, `pg`)
- **Messaging**: RabbitMQ (`amqplib`, `@nestjs/microservices` RMQ transport, DLX/DLQ/Retry queues, Transactional Outbox)
- **Cache / Revocation**: Redis (`ioredis`) via `RevocationService` + `SessionRevokedConsumer`
- **Auth Verification**: Dynamic RS256 JWKS (`JwksService` fetching `AUTH_SERVICE_BASE_URL/.well-known/jwks.json`) + `IntrospectionService`
- **Validation**: `class-validator` + `class-transformer` via global `ValidationPipe`
- **Tooling**: ESLint, Prettier, Jest, Supertest

### Entry Point & Ports
- **Entry point**: `src/main.ts`
- **HTTP Port**: `3000` (`PORT` env var)
- **Swagger Docs**: `GET /docs`
- **RabbitMQ Queue**: `user_queue` (DLX: `user_dlx`, DLQ: `user_dlq`, Retry: `user_retry_queue`)

---

## 📁 Folder Structure (MANDATORY)

**CRITICAL**: Follow this exact layout. Do NOT create arbitrary folders or `src/modules/<feature>/` nesting — this repository is a single dedicated microservice.

```text
common-module-user-service/
├── Dockerfile
├── .dockerignore
├── .env.example
├── .eslintrc.cjs                   # Shared ESLint rules
├── .prettierrc                     # Shared Prettier formatting
├── developer.guideline.md          # This file
├── jest.config.js                  # testRegex: '(src|test)/.*\\.spec\\.ts$'
├── nest-cli.json                   # Copies database/migrations/*.sql to dist/
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── docs/                           # API docs & sample-requests.md
├── test/                           # Integration / E2E specs
└── src/
    ├── main.ts                     # Bootstrap (ValidationPipe, ApiExceptionFilter, Swagger, Correlation ID, RMQ + DLQ)
    ├── app.module.ts               # Root module (TypeORM + UsersModule)
    ├── users.module.ts             # Feature module wiring controllers, services, auth client, outbox, saga
    ├── common/                     # Cross-cutting infrastructure (no domain logic)
    │   ├── auth/                   # AuthClientModule, JwksService, IntrospectionService, RevocationModule, RevocationService
    │   ├── decorators/             # @RequirePermissions, @AllowReactivationToken
    │   ├── errors/                 # ApiErrorException
    │   ├── filters/                # Global ApiExceptionFilter
    │   ├── guards/                 # JwtAuthGuard, PermissionsGuard
    │   └── pipes/                  # Custom validation/parsing pipes (user-search.pipes.ts)
    ├── config/                     # Typed config builders (database.config.ts, account-policy.config.ts)
    ├── database/                   # Persistence plumbing
    │   ├── data-source.ts          # TypeORM DataSource for CLI/migrations
    │   ├── database.service.ts     # QueryRunner wrapper
    │   ├── run-migrations.ts       # TypeORM + tracked *.sql migration runner
    │   ├── entities/               # TypeORM entities + index.ts
    │   └── migrations/             # TypeORM *.ts + incremental *.sql migrations
    ├── messaging/                  # Event-driven RabbitMQ & Outbox/Saga infrastructure
    │   ├── rabbitmq.topology.ts    # DLX / DLQ / Retry queue setup
    │   ├── consumers/              # SessionRevokedConsumer
    │   ├── outbox/                 # OutboxService (transactional outbox relay)
    │   └── saga/                   # SagaTimeoutSweeper
    ├── controllers/                # HTTP & RMQ controllers (users*.controller.ts)
    ├── services/                   # Domain services (users.service.ts, users-lifecycle.service.ts)
    └── dto/                        # class-validator + @nestjs/swagger DTOs
```

---

## 🔐 Environment Variables & Auth Verification

1. **Docker Compose `.env` Isolation**: In Compose, `user_service` loads and mounts `common-module/user-service/.env` at `/app/.env`. Keep service-specific environment complexity in that file.
2. **Centralize configuration in `src/config/`** (e.g., `database.config.ts`, `account-policy.config.ts`).
3. **No Static Public Keys**: `user-service` verifies JWTs via `JwtAuthGuard` (`src/common/guards/jwt-auth.guard.ts`), which fetches public keys from `AUTH_SERVICE_BASE_URL/.well-known/jwks.json` using `JwksService` and checks revocation via Redis (`RevocationService`). Never re-add static `keys/public.pem` boot dependencies.

---

## ✅ DTOs, Validation & Swagger (MANDATORY)

- Place all request/response DTOs in `src/dto/`.
- Decorate every DTO field with `class-validator` decorators and `@ApiProperty()` / `@ApiPropertyOptional()` from `@nestjs/swagger`.
- Global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` is enabled in `src/main.ts`.

---

## 🚨 Error Handling & Responses (MANDATORY — MOBIOS-API-003)

- **URL Versioning**: All API routes MUST be prefixed with `/v1/...` (e.g. `@Controller('v1/users')`). Operational endpoints (`/health`, `/health/live`, `/health/ready`) remain unversioned.
- **Automatic Response Wrapping**: Global `ResponseEnvelopeInterceptor` (`src/common/interceptors/response-envelope.interceptor.ts`) automatically wraps all HTTP controller return values into `{ "status": "success", "message": "...", "data": ..., "pagination"?: ..., "meta"?: ... }`.
  - Use `@ResponseMessage('...')` on controller methods to customize `message`.
  - Use `@SkipResponseEnvelope()` only on protocol endpoints that require raw payloads.
- **Centralized Messages & Errors**: Define standard codes/messages in `src/common/constants/response-messages.ts` and throw errors with `throwApiError(RESPONSE_MESSAGES.X)` or `ApiErrorException(status, code, message, details)`.
- Global `ApiExceptionFilter` (`src/common/filters/api-exception.filter.ts`) formats all HTTP errors as `{ "status": "failed", "message": "...", "error": { "code": "...", "details": [], "correlationId": "..." } }` and sets `X-Correlation-ID`.

---

## 🗄️ Database & Migrations (MANDATORY)

1. **Entities**: Define all TypeORM entities (`UserEntity`, `OutboxEntity`, `ProcessedMessageEntity`, `AccountSagaEntity`) in `src/database/entities/` and export them from `src/database/entities/index.ts`.
2. **Repositories**: Use `@InjectRepository(Entity)` and `DataSource.transaction(async (manager) => ...)` for domain CRUD. Reserve `QueryBuilder` or `manager.query(...)` for infrastructure (`run-migrations.ts`, `OutboxService` `FOR UPDATE SKIP LOCKED`, `pg_trgm` search).
3. **Migrations**: `src/database/run-migrations.ts` executes TypeORM migrations followed by sorted `*.sql` files in `src/database/migrations/` (tracked in `sql_migrations`).

---

## 📨 Event-Driven Messaging, Outbox & Sagas (MANDATORY)

1. **Transactional Outbox (`src/messaging/outbox/outbox.service.ts`)**:
   - Insert outbox rows inside the **same DB transaction** as user/saga state updates.
2. **Idempotent Consumers & DLQ**:
   - Deduplicate RMQ messages via `processed_messages`.
   - `ack` on success; `nack(msg, false, false)` on poison payloads to route to `user_dlq`.
3. **Saga Timeout Sweeper (`src/messaging/saga/saga-timeout.sweeper.ts`)**:
   - Periodically checks expired in-flight `account_sagas` rows and triggers compensation/ops escalation.

---

## 📝 Naming Conventions & Code Style

- **Files**: `kebab-case` with role suffix (`*.controller.ts`, `*.service.ts`, `*.dto.ts`, `*.entity.ts`, `*.guard.ts`, `*.pipes.ts`, `*.spec.ts`).
- **Formatting & Linting**: Run `npm run format` and `npm run lint` before committing.

---

## 🧪 Testing & API Verification (MANDATORY)

### Automated Checks
```sh
npm run format
npm run lint
npm run build
npx jest --watchman=false src/
```

### Endpoint Verification (`curl` & Docs)
- Always verify new or modified HTTP endpoints against the running service (`http://localhost:3000`):
  ```sh
  curl -sS "http://localhost:3000/users/health" | python3 -m json.tool
  ```
- Inspect interactive OpenAPI docs at `http://localhost:3000/docs`.
- Document sample request bodies in `sample-requests.md` when adding endpoints that accept JSON bodies.
