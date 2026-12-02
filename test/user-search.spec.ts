import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import * as request from 'supertest';
import { AuthClientModule } from '../src/auth/auth-client.module';
import { DatabaseService } from '../src/database/database.service';
import { OutboxService } from '../src/users/outbox.service';
import { UsersSearchController } from '../src/users/users-search.controller';
import { UsersController } from '../src/users/users.controller';
import { UsersService } from '../src/users/users.service';

interface MockUserRow {
  id: string;
  name: string;
  email: string;
  credential_id: string;
  status: 'ACTIVE' | 'PENDING' | 'SUSPENDED';
  created_at: Date;
  updated_at: Date;
  version: number;
  deleted_at: Date | null;
}

describe('User Search API (POST /v1/users/search)', () => {
  let app: INestApplication;
  let capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
  let mockUsers: MockUserRow[] = [];

  const primaryKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const rotatedKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const rogueKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  function toJwk(publicPem: string, kid: string) {
    const jwk = createPublicKey(publicPem).export({ format: 'jwk' }) as {
      kty: string;
      n?: string;
      e?: string;
    };
    return { ...jwk, use: 'sig', alg: 'RS256', kid };
  }

  let activeJwksKeys = [toJwk(primaryKeys.publicKey, 'kid-primary')];
  let jwksUnavailable = false;
  let introspectionUnavailable = false;
  const revokedJtis = new Set<string>();

  const originalFetch = global.fetch;

  function signToken(options: {
    sub?: string;
    email?: string;
    permissions?: string[];
    jti?: string;
    kid?: string;
    privateKey?: string;
    expiresIn?: string | number;
    issuer?: string;
    audience?: string;
  } = {}) {
    return jwt.sign(
      {
        sub: options.sub ?? randomUUID(),
        email: options.email ?? 'caller@example.com',
        jti: options.jti ?? randomUUID(),
        permissions: options.permissions ?? ['user.read'],
      },
      options.privateKey ?? primaryKeys.privateKey,
      {
        algorithm: 'RS256',
        keyid: options.kid ?? 'kid-primary',
        expiresIn: (options.expiresIn ?? '15m') as jwt.SignOptions['expiresIn'],
        issuer: options.issuer ?? 'auth-service',
        audience: options.audience ?? 'rabbitmq-app',
      },
    );
  }

  function applyWhereAndSort(sql: string, params: unknown[]) {
    let rows = [...mockUsers];

    // Simple deterministic evaluator mirroring parameterized SQL clauses for unit/API tests
    let pIdx = 0;
    const whereMatch = sql.match(/WHERE\s+([\s\S]*?)(?:ORDER BY|$)/i);
    if (whereMatch) {
      const conditions = whereMatch[1].split(/\s+AND\s+/i);
      for (const cond of conditions) {
        const c = cond.trim();
        if (c.startsWith('u.name ILIKE')) {
          const pattern = String(params[pIdx++]);
          const clean = pattern.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1').toLowerCase();
          if (pattern.startsWith('%') && pattern.endsWith('%')) {
            rows = rows.filter((r) => r.name.toLowerCase().includes(clean));
          } else {
            rows = rows.filter((r) => r.name.toLowerCase().startsWith(clean));
          }
        } else if (c.startsWith('LOWER(u.name) = LOWER')) {
          const val = String(params[pIdx++]).toLowerCase();
          rows = rows.filter((r) => r.name.toLowerCase() === val);
        } else if (c.startsWith('u.email =')) {
          const val = String(params[pIdx++]);
          rows = rows.filter((r) => r.email === val);
        } else if (c.startsWith('u.email ILIKE')) {
          const pattern = String(params[pIdx++]);
          const clean = pattern.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1').toLowerCase();
          rows = rows.filter((r) => r.email.toLowerCase().includes(clean));
        } else if (c.startsWith('u.status = ANY')) {
          const allowed = params[pIdx++] as string[];
          rows = rows.filter((r) => allowed.includes(r.status));
        } else if (c.startsWith('u.created_at =')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.created_at.getTime() === ts);
        } else if (c.startsWith('u.created_at >=')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.created_at.getTime() >= ts);
        } else if (c.startsWith('u.created_at <=')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.created_at.getTime() <= ts);
        } else if (c.startsWith('u.updated_at =')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.updated_at.getTime() === ts);
        } else if (c.startsWith('u.updated_at >=')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.updated_at.getTime() >= ts);
        } else if (c.startsWith('u.updated_at <=')) {
          const ts = Date.parse(String(params[pIdx++]));
          rows = rows.filter((r) => r.updated_at.getTime() <= ts);
        } else if (c === 'u.deleted_at IS NULL') {
          rows = rows.filter((r) => r.deleted_at === null);
        } else if (c === 'u.deleted_at IS NOT NULL') {
          rows = rows.filter((r) => r.deleted_at !== null);
        }
      }
    }

    const orderMatch = sql.match(/ORDER BY\s+([\s\S]*?)\s+LIMIT/i);
    if (orderMatch) {
      const sortSpecs = orderMatch[1].split(',').map((s) => s.trim().split(/\s+/));
      rows.sort((a, b) => {
        for (const [col, dir] of sortSpecs) {
          const mult = dir === 'DESC' ? -1 : 1;
          let cmp = 0;
          if (col === 'u.id') cmp = a.id.localeCompare(b.id);
          else if (col === 'u.name') cmp = a.name.localeCompare(b.name);
          else if (col === 'u.status') cmp = a.status.localeCompare(b.status);
          else if (col === 'u.created_at') {
            cmp = a.created_at.getTime() - b.created_at.getTime();
          }
          if (cmp !== 0) return cmp * mult;
        }
        return 0;
      });
    }

    return { rows, paramCountAfterWhere: pIdx };
  }

  const mockDbService = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      capturedQueries.push({ sql, params });

      if (sql.includes('SELECT COUNT(*)::int AS total')) {
        const { rows } = applyWhereAndSort(sql, params);
        return { rows: [{ total: rows.length }], rowCount: 1 };
      }

      if (sql.includes('FROM users u')) {
        const { rows, paramCountAfterWhere } = applyWhereAndSort(sql, params);
        const limit = Number(params[paramCountAfterWhere]);
        const offset = Number(params[paramCountAfterWhere + 1]);
        const sliced = rows.slice(offset, offset + limit);
        return { rows: sliced, rowCount: sliced.length };
      }

      return { rows: [], rowCount: 0 };
    }),
    withTransaction: jest.fn(),
  };

  beforeAll(async () => {
    process.env.AUTH_SERVICE_BASE_URL = 'http://auth.mock.local';
    process.env.INTROSPECTION_SERVICE_TOKEN = 'test-introspection-secret';
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'rabbitmq-app';

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        if (jwksUnavailable) {
          throw new Error('ECONNREFUSED');
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ keys: activeJwksKeys }),
        } as Response;
      }

      if (url.endsWith('/auth/tokens/introspect')) {
        if (introspectionUnavailable) {
          throw new Error('ETIMEDOUT');
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers['x-service-token'] !== 'test-introspection-secret') {
          return {
            ok: false,
            status: 401,
            json: async () => ({ active: false }),
          } as Response;
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
        const decoded = jwt.decode(body.token ?? '') as Record<string, unknown> | null;
        const jti = typeof decoded?.jti === 'string' ? decoded.jti : '';
        if (!decoded || revokedJtis.has(jti)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ active: false }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            active: true,
            sub: decoded.sub,
            email: decoded.email,
            jti,
            permissions: decoded.permissions ?? [],
          }),
        } as Response;
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({
      imports: [AuthClientModule],
      controllers: [UsersController, UsersSearchController],
      providers: [
        UsersService,
        { provide: DatabaseService, useValue: mockDbService },
        { provide: OutboxService, useValue: {} },
        { provide: 'AUTH_SERVICE', useValue: { connect: jest.fn(), close: jest.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    capturedQueries = [];
    jwksUnavailable = false;
    introspectionUnavailable = false;
    revokedJtis.clear();
    activeJwksKeys = [toJwk(primaryKeys.publicKey, 'kid-primary')];

    mockUsers = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Alice Anderson',
        email: 'alice@example.com',
        credential_id: 'cred-1',
        status: 'ACTIVE',
        created_at: new Date('2026-01-10T10:00:00.000Z'),
        updated_at: new Date('2026-01-11T10:00:00.000Z'),
        version: 1,
        deleted_at: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        name: 'John Doe',
        email: 'john@example.com',
        credential_id: 'cred-2',
        status: 'PENDING',
        created_at: new Date('2026-01-15T10:00:00.000Z'),
        updated_at: new Date('2026-01-16T10:00:00.000Z'),
        version: 1,
        deleted_at: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000003',
        name: 'Bob Brown',
        email: 'bob@example.com',
        credential_id: 'cred-3',
        status: 'SUSPENDED',
        created_at: new Date('2026-01-15T10:00:00.000Z'),
        updated_at: new Date('2026-01-20T10:00:00.000Z'),
        version: 2,
        deleted_at: new Date('2026-01-25T10:00:00.000Z'),
      },
    ];
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await app.close();
  });

  it('removes legacy GET /users endpoint while preserving GET /users/health', async () => {
    await request(app.getHttpServer()).get('/users').expect(404);
    await request(app.getHttpServer())
      .get('/users/health')
      .expect(200)
      .expect({ status: 'ok', service: 'user-service' });
  });

  describe('Security & Correlation ID', () => {
    it('rejects missing, invalid, expired, and revoked JWTs with 401 and standard envelope', async () => {
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('X-Correlation-ID', 'corr-missing')
        .send({})
        .expect(401)
        .expect((res) => {
          expect(res.body.success).toBe(false);
          expect(res.body.error.code).toBe('AUTH_TOKEN_MISSING');
          expect(res.body.error.correlationId).toBe('corr-missing');
        });

      const forged = signToken({ privateKey: rogueKeys.privateKey });
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${forged}`)
        .set('X-Correlation-ID', 'corr-forged')
        .send({})
        .expect(401)
        .expect((res) => {
          expect(res.body.error.code).toBe('AUTH_TOKEN_INVALID');
        });

      const expired = signToken({ expiresIn: '-10s' });
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${expired}`)
        .set('X-Correlation-ID', 'corr-exp')
        .send({})
        .expect(401)
        .expect((res) => {
          expect(res.body.error.code).toBe('AUTH_TOKEN_EXPIRED');
        });

      const revokedJti = randomUUID();
      revokedJtis.add(revokedJti);
      const revokedToken = signToken({ jti: revokedJti });
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${revokedToken}`)
        .set('X-Correlation-ID', 'corr-rev')
        .send({})
        .expect(401)
        .expect((res) => {
          expect(res.body.error.code).toBe('AUTH_TOKEN_REVOKED');
        });
    });

    it('rejects valid JWT without user.read permission with 403 AUTH_FORBIDDEN', async () => {
      const token = signToken({ permissions: [] });
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-noperm')
        .send({})
        .expect(403)
        .expect((res) => {
          expect(res.body.success).toBe(false);
          expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
        });
    });

    it('uses provided X-Correlation-ID and auto-generates UUID when missing, empty, or whitespace-only', async () => {
      const token = signToken({ permissions: ['user.read'] });
      const uuidV4Regex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const searchSpy = jest.spyOn(app.get(UsersService), 'searchUsers');

      try {
        const providedRes = await request(app.getHttpServer())
          .post('/v1/users/search')
          .set('Authorization', `Bearer ${token}`)
          .set('X-Correlation-ID', '  custom-corr-123  ')
          .send({})
          .expect(200);
        expect(providedRes.headers['x-correlation-id']).toBe('custom-corr-123');
        expect(searchSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          'custom-corr-123',
        );

        const missingRes = await request(app.getHttpServer())
          .post('/v1/users/search')
          .set('Authorization', `Bearer ${token}`)
          .send({})
          .expect(200);
        const generatedMissing = missingRes.headers['x-correlation-id'];
        expect(generatedMissing).toMatch(uuidV4Regex);
        expect(searchSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          generatedMissing,
        );

        const emptyRes = await request(app.getHttpServer())
          .post('/v1/users/search')
          .set('Authorization', `Bearer ${token}`)
          .set('X-Correlation-ID', '')
          .send({})
          .expect(200);
        const generatedEmpty = emptyRes.headers['x-correlation-id'];
        expect(generatedEmpty).toMatch(uuidV4Regex);
        expect(searchSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          generatedEmpty,
        );

        const whitespaceRes = await request(app.getHttpServer())
          .post('/v1/users/search')
          .set('Authorization', `Bearer ${token}`)
          .set('X-Correlation-ID', '   \t ')
          .send({})
          .expect(200);
        const generatedWhitespace = whitespaceRes.headers['x-correlation-id'];
        expect(generatedWhitespace).toMatch(uuidV4Regex);
        expect(searchSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          generatedWhitespace,
        );
      } finally {
        searchSpy.mockRestore();
      }
    });

    it('fails closed with 503 DEPENDENCY_UNAVAILABLE when introspection or JWKS is unavailable', async () => {
      const token = signToken({ permissions: ['user.read'] });

      introspectionUnavailable = true;
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-503-intro')
        .send({})
        .expect(503)
        .expect((res) => {
          expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
        });

      introspectionUnavailable = false;
      jwksUnavailable = true;
      const rotatedToken = signToken({
        kid: 'kid-rotated',
        privateKey: rotatedKeys.privateKey,
        permissions: ['user.read'],
      });
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${rotatedToken}`)
        .set('X-Correlation-ID', 'corr-503-jwks')
        .send({})
        .expect(503)
        .expect((res) => {
          expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
        });

      // Key rotation succeeds once JWKS recovers with the new kid
      jwksUnavailable = false;
      activeJwksKeys = [
        toJwk(primaryKeys.publicKey, 'kid-primary'),
        toJwk(rotatedKeys.publicKey, 'kid-rotated'),
      ];
      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${rotatedToken}`)
        .set('X-Correlation-ID', 'corr-rot-ok')
        .send({})
        .expect(200);
    });
  });

  describe('Pagination, Sorting, Search, Filtering, Field Selection', () => {
    it('supports default pagination, custom page/count, capping >100, and _total=none', async () => {
      const token = signToken({ permissions: ['user.read'] });

      const defRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-pg-1')
        .send({})
        .expect(200);

      expect(defRes.headers['x-correlation-id']).toBe('corr-pg-1');
      expect(defRes.body.success).toBe(true);
      expect(defRes.body.pagination).toEqual({
        page: 1,
        count: 20,
        total: 3,
        pages: 1,
      });
      expect(defRes.body.data).toHaveLength(3);
      expect(defRes.body.data[0].credential_id).toBeUndefined();

      capturedQueries = [];

      const cappedRes = await request(app.getHttpServer())
        .post('/v1/users/search?_page=2&_count=250&_total=none')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-pg-2')
        .send({})
        .expect(200);

      expect(cappedRes.body.pagination).toEqual({ page: 2, count: 100 });
      expect(cappedRes.body.pagination.total).toBeUndefined();
      expect(cappedRes.body.data).toEqual([]);
      expect(
        capturedQueries.some((q) => q.sql.includes('COUNT(*)')),
      ).toBe(false);

      const exactMaxRes = await request(app.getHttpServer())
        .post('/v1/users/search?_page=100&_count=100&_total=none')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-pg-max')
        .send({})
        .expect(200);
      expect(exactMaxRes.body.pagination).toEqual({ page: 100, count: 100 });
    });

    it('rejects pagination depth >10000, invalid page/count, and unknown query params', async () => {
      const token = signToken({ permissions: ['user.read'] });

      await request(app.getHttpServer())
        .post('/v1/users/search?_page=101&_count=100')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-depth')
        .send({})
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('PAGINATION_LIMIT_EXCEEDED');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search?_page=0')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-badpage')
        .send({})
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('VALIDATION_ERROR');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search?email=john@example.com')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-unk')
        .send({})
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('UNKNOWN_QUERY_PARAMETER');
        });
    });

    it('supports sorting (ASC/DESC, multi-field, id tiebreaker) and blocks invalid sort / SQL injection', async () => {
      const token = signToken({ permissions: ['user.read'] });

      const res = await request(app.getHttpServer())
        .post('/v1/users/search?_sort=-createdAt,name')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-sort')
        .send({})
        .expect(200);

      expect(res.body.data.map((u: { name: string }) => u.name)).toEqual([
        'Bob Brown',
        'John Doe',
        'Alice Anderson',
      ]);
      const dataQuery = capturedQueries.find((q) => q.sql.includes('ORDER BY'));
      expect(dataQuery?.sql).toContain(
        'ORDER BY u.created_at DESC, u.name ASC, u.id ASC',
      );

      await request(app.getHttpServer())
        .post('/v1/users/search?_sort=name,status,createdAt,id')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-sort-4')
        .send({})
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_SORT_FIELD');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search?_sort=name;DROP%20TABLE%20users')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-sort-sqli')
        .send({})
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_SORT_FIELD');
        });
    });

    it('supports search by name & email and rejects invalid/empty search', async () => {
      const token = signToken({ permissions: ['user.read'] });

      const res = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-search')
        .send({ search: { name: 'john', email: '  JOHN@Example.com ' } })
        .expect(200);

      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].email).toBe('john@example.com');

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-search-empty')
        .send({ search: {} })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('VALIDATION_ERROR');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-search-email')
        .send({ search: { email: 'not-an-email' } })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('VALIDATION_ERROR');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-search-len')
        .send({ search: { name: 'a'.repeat(101) } })
        .expect(400);
    });

    it('supports all structured filters and rejects invalid filter fields/operators', async () => {
      const token = signToken({ permissions: ['user.read'] });

      const statusRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-1')
        .send({
          filters: {
            status: ['ACTIVE', 'PENDING'],
            createdAt: {
              from: '2026-01-01T00:00:00Z',
              to: '2026-01-20T00:00:00Z',
            },
            deletedAt: { isMissing: true },
          },
        })
        .expect(200);
      expect(statusRes.body.data).toHaveLength(2);

      const deletedRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-2')
        .send({
          filters: {
            name: { contains: 'ob' },
            email: { exact: 'bob@example.com' },
            deletedAt: { isMissing: false },
          },
        })
        .expect(200);
      expect(deletedRes.body.data).toHaveLength(1);
      expect(deletedRes.body.data[0].id).toBe(
        '00000000-0000-4000-8000-000000000003',
      );

      const startsWithAndEmailContainsRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-3')
        .send({
          filters: {
            name: { startsWith: 'Ali' },
            email: { contains: 'alice@' },
            createdAt: { eq: '2026-01-10T10:00:00.000Z' },
            updatedAt: {
              from: '2026-01-11T00:00:00Z',
              to: '2026-01-12T00:00:00Z',
            },
          },
        })
        .expect(200);
      expect(startsWithAndEmailContainsRes.body.data).toHaveLength(1);
      expect(startsWithAndEmailContainsRes.body.data[0].name).toBe('Alice Anderson');

      const exactNameAndUpdatedEqRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-4')
        .send({
          filters: {
            name: { exact: 'john doe' },
            updatedAt: { eq: '2026-01-16T10:00:00.000Z' },
          },
        })
        .expect(200);
      expect(exactNameAndUpdatedEqRes.body.data).toHaveLength(1);
      expect(exactNameAndUpdatedEqRes.body.data[0].name).toBe('John Doe');

      capturedQueries = [];
      const sqliRes = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-sqli')
        .send({
          search: { name: "'; DROP TABLE users; --" },
        })
        .expect(200);
      expect(sqliRes.body.data).toEqual([]);
      expect(capturedQueries[0].sql).not.toContain('DROP TABLE');
      expect(capturedQueries[0].params[0]).toBe("%'; DROP TABLE users; --%");

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-badfield')
        .send({ filters: { role: 'ADMIN' } })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_FILTER_FIELD');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-filt-badop')
        .send({ filters: { name: { regex: '.*' } } })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_FILTER_OPERATOR');
        });
    });

    it('supports field selection allowlist and rejects invalid/empty fields', async () => {
      const token = signToken({ permissions: ['user.read'] });

      const res = await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-fields')
        .send({ fields: ['id', 'name'] })
        .expect(200);

      expect(Object.keys(res.body.data[0]).sort()).toEqual(['id', 'name']);

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-fields-bad')
        .send({ fields: ['credentialId'] })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_FIELD');
        });

      await request(app.getHttpServer())
        .post('/v1/users/search')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-fields-empty')
        .send({ fields: [] })
        .expect(400)
        .expect((res) => {
          expect(res.body.error.code).toBe('INVALID_FIELD');
        });
    });
  });
});
