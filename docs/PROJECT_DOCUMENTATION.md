# User Service (`user-service`) — Technical Documentation

## 1. Project Purpose & Main Functionality

`user-service` is a NestJS HTTP microservice responsible for user registration and user management. It coordinates with an external `auth-service` over RabbitMQ to create user credentials while keeping local user data consistent in PostgreSQL.

**Core capabilities:**
- **User Registration (Saga Pattern):** Sends a synchronous RabbitMQ RPC (`create_credentials`) to `auth-service`, then saves the user profile in PostgreSQL.
- **Failure Compensation (Transactional Outbox Pattern):** If saving the user to PostgreSQL fails after credentials were created, a `delete_credentials` compensation event is recorded in the `outbox` table and relayed asynchronously to RabbitMQ.
- **User & Outbox Inspection:** Exposes HTTP endpoints to list registered users and inspect outbox events.
- **Health Check:** Provides a lightweight health endpoint for service monitoring.

---

## 2. Architecture & Folder Structure

The project follows a modular NestJS architecture organized by domain (`users`) and infrastructure (`database`).

```text
common-module-user-service/
├── Dockerfile                  # Multi-stage Docker build (Node 20 Alpine)
├── .dockerignore               # Files excluded from Docker build context
├── nest-cli.json               # NestJS CLI configuration (sourceRoot: src)
├── package.json                # Dependencies and npm scripts
├── tsconfig.json               # TypeScript compiler configuration
└── src/
    ├── main.ts                 # App bootstrap, global ValidationPipe, HTTP listener
    ├── app.module.ts           # Root NestJS module
    ├── database/
    │   └── database.service.ts # PostgreSQL pool, schema setup, transaction helper
    └── users/
        ├── users.module.ts     # Feature module & RabbitMQ client registration
        ├── users.controller.ts # HTTP route handlers (/users/*)
        ├── users.service.ts    # Registration Saga, DB queries, outbox fallback
        ├── outbox.service.ts   # Background poller relaying outbox events to RabbitMQ
        └── dto/
            └── register-user.dto.ts # Input validation rules for registration
```

---

## 3. Technologies, Frameworks & Tools

| Category | Technology / Package | Purpose |
| :--- | :--- | :--- |
| **Runtime & Language** | Node.js 20, TypeScript (`^5.5.4`) | Application runtime and static typing |
| **Framework** | NestJS (`^10.4.4`), Express (`@nestjs/platform-express`) | HTTP server, dependency injection, modular structure |
| **Messaging** | `@nestjs/microservices`, `amqplib` (`^0.10.4`), `amqp-connection-manager` (`^4.1.14`) | RabbitMQ RPC and event publishing |
| **Database** | PostgreSQL, `pg` (`^8.13.0`) | Relational persistence via connection pooling and raw SQL |
| **Validation** | `class-validator` (`^0.14.1`), `class-transformer` (`^0.5.1`) | DTO validation and payload transformation |
| **Async Utilities** | `rxjs` (`^7.8.1`) | Observable-to-Promise conversion and RPC timeouts |
| **Containerization** | Docker (`node:20-alpine`) | Production container image build |

---

## 4. Main Modules & Services

- **`AppModule` (`src/app.module.ts`):** Root application module that imports `UsersModule`.
- **`UsersModule` (`src/users/users.module.ts`):** Configures the `AUTH_SERVICE` RabbitMQ client (`auth_queue`) and wires `UsersController`, `UsersService`, `DatabaseService`, and `OutboxService`.
- **`UsersController` (`src/users/users.controller.ts`):** Exposes HTTP routes under `/users` and delegates work to `UsersService`.
- **`UsersService` (`src/users/users.service.ts`):**
  - Connects to `AUTH_SERVICE` on startup (defers gracefully if RabbitMQ is not yet reachable).
  - Implements the registration flow: calls `create_credentials` via RabbitMQ RPC, persists the user in PostgreSQL, or writes a `delete_credentials` event to `outbox` if local persistence fails.
  - Queries `users` and `outbox` tables for inspection.
- **`OutboxService` (`src/users/outbox.service.ts`):**
  - Runs a background interval every **2 seconds** to poll `PENDING` events from the `outbox` table.
  - Publishes each event to RabbitMQ (`authClient.emit`) and marks it `PROCESSED`, or increments `attempts` and records `last_error` on failure.
- **`DatabaseService` (`src/database/database.service.ts`):**
  - Manages the `pg` connection `Pool`.
  - Automatically creates the `users` and `outbox` tables on module initialization if they do not exist.
  - Provides `query()` and `withTransaction()` (`BEGIN` / `COMMIT` / `ROLLBACK`) helpers.

---

## 5. Database Structure & Relationships

The service connects to PostgreSQL (`user_db` by default) and automatically initializes two tables on startup:

### `users`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Generated user ID |
| `name` | `TEXT` | `NOT NULL` | Trimmed user name |
| `email` | `TEXT` | `UNIQUE`, `NOT NULL` | Normalized (trimmed, lowercase) email |
| `credential_id` | `UUID` | `NOT NULL` | ID of the credential created in `auth-service` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL`, `DEFAULT NOW()` | Creation timestamp |

### `outbox`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Generated outbox event ID |
| `event_type` | `TEXT` | `NOT NULL` | Event pattern name (e.g., `delete_credentials`) |
| `payload` | `JSONB` | `NOT NULL` | Event payload (`credentialId`, `email`, `idempotencyKey`, `simulateAuthPoison`) |
| `status` | `TEXT` | `NOT NULL`, `DEFAULT 'PENDING'` | Processing state (`PENDING` or `PROCESSED`) |
| `attempts` | `INT` | `NOT NULL`, `DEFAULT 0` | Number of publish attempts |
| `last_error` | `TEXT` | Nullable | Error message from the most recent failed attempt |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL`, `DEFAULT NOW()` | Creation timestamp |
| `processed_at` | `TIMESTAMPTZ` | Nullable | Timestamp when published to RabbitMQ |

**Relationships:** There are no SQL foreign key constraints between `users` and `outbox`. `users.credential_id` is a logical reference to a credential owned by the external `auth-service`. When user insertion fails, `outbox.payload` stores the `credentialId` and `email` needed to roll back that credential.

---

## 6. How the Project Works & Component Communication

```text
Client ──HTTP──▶ UsersController ──▶ UsersService ──RPC (create_credentials)──▶ RabbitMQ (auth_queue) ──▶ auth-service
                                          │
                                          ├── Success: INSERT INTO users (PostgreSQL)
                                          │
                                          └── DB Failure: INSERT INTO outbox ('PENDING')
                                                               │
                                                               ▼ (Polled every 2s)
                                                         OutboxService ──emit (delete_credentials)──▶ RabbitMQ (auth_queue)
```

1. **Global Input Validation:** `src/main.ts` configures a global `ValidationPipe` with `whitelist: true`, `forbidNonWhitelisted: true`, and `transform: true`. Requests with missing, invalid, or unexpected fields are rejected automatically.
2. **Registration Flow (`POST /users/register`):**
   - `UsersService.register()` generates a UUID for `userId` and normalizes `email`.
   - It sends a `create_credentials` RPC to `auth_queue` with a **10-second timeout** and an `idempotencyKey` (`create:<userId>`).
   - If RabbitMQ communication fails or times out, it throws `503 Service Unavailable`.
   - If `auth-service` rejects the request (e.g., duplicate email or missing `credentialId`), it throws `409 Conflict`.
   - It then inserts the user into PostgreSQL inside `db.withTransaction()`. (Passing `simulateUserFailure: true` intentionally throws an error here to test rollback.)
   - If the database insert fails, `UsersService` inserts a `PENDING` `delete_credentials` event into `outbox` (with `idempotencyKey: delete:<outboxId>`) and returns `500 Internal Server Error` containing the `outboxEventId` and `credentialId`.
3. **Outbox Relay:**
   - Every 2 seconds, `OutboxService` locks up to 10 `PENDING` rows (`FOR UPDATE SKIP LOCKED`), emits each event to `auth_queue`, and updates the row to `PROCESSED`.
   - `auth_queue` is configured as `durable: true` with `persistent: true` and dead-lettering (`x-dead-letter-exchange: auth_dlx`, `x-dead-letter-routing-key: auth_dlq`).

---

## 7. Installation, Configuration & Running

### Prerequisites
- **Node.js** (v20 recommended) and **npm**
- **PostgreSQL** instance
- **RabbitMQ** broker (plus a running `auth-service` listening on `auth_queue` for registration requests)

### Environment Variables
All variables have built-in defaults if omitted:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP port the service listens on |
| `DATABASE_URL` | `postgresql://app:app@localhost:5432/user_db` | PostgreSQL connection string |
| `RABBITMQ_URL` | `amqp://guest:guest@localhost:5672` | RabbitMQ AMQP connection URL |

### Run Locally
```bash
# 1. Install dependencies
npm install

# 2. Start in development mode (watch)
npm run start:dev

# Or build and run in production mode
npm run build
npm run start:prod
```

### Run with Docker
```bash
# Build the image
docker build -t user-service .

# Run the container
docker run -p 3000:3000 \
  -e DATABASE_URL=postgresql://app:app@host.docker.internal:5432/user_db \
  -e RABBITMQ_URL=amqp://guest:guest@host.docker.internal:5672 \
  user-service
```

---

## 8. API Endpoints

Base path: `/users`

| Method | Endpoint | Purpose | Request Body / Notes |
| :--- | :--- | :--- | :--- |
| `POST` | `/users/register` | Registers a new user and creates credentials in `auth-service` | JSON: `name` (required string), `email` (required email), `password` (string, min 6 chars), `simulateUserFailure` (optional boolean), `simulateAuthPoison` (optional boolean) |
| `GET` | `/users` | Lists all registered users ordered by `created_at DESC` | Returns array of `{ id, name, email, credential_id, created_at }` |
| `GET` | `/users/outbox` | Lists up to 50 recent outbox events ordered by `created_at DESC` | Useful for inspecting `PENDING` / `PROCESSED` compensation events |
| `GET` | `/users/health` | Service health check | Returns `{ "status": "ok", "service": "user-service" }` |
