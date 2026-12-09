import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DataType, newDb } from 'pg-mem';
import { Client } from 'pg';
import { createApp } from '../app.js';
import { createPoolConfig, initializeDatabase, type AppDatabase } from '../database/database.js';

let db: AppDatabase;
let server: Server;
let baseUrl = '';
let userToken = '';
let otherToken = '';

interface ApiResponse { status: number; data: any }
async function request(route: string, options: { method?: string; token?: string; body?: unknown } = {}): Promise<ApiResponse> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${route}`, {
    method: options.method || 'GET', headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = response.status === 204 ? null : await response.json();
  return { status: response.status, data };
}

before(async () => {
  const memoryDb = newDb({ autoCreateForeignKeyIndices: true });
  memoryDb.public.registerFunction({ name: 'btrim', args: [DataType.text], returns: DataType.text, implementation: (value: string) => value.trim() });
  memoryDb.public.registerFunction({ name: 'char_length', args: [DataType.text], returns: DataType.integer, implementation: (value: string) => value.length });
  const adapter = memoryDb.adapters.createPg();
  db = new adapter.Pool() as unknown as AppDatabase;
  await initializeDatabase(db);
  const { app } = createApp({ db, jwtSecret: 'test-only-secret-at-least-32-characters', geminiApiKey: '', authRateLimit: 100 });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await db.end();
});

test('production PostgreSQL config accepts a Neon pooled URL with strict TLS', () => {
  const config = createPoolConfig(
    'postgresql://neondb_owner:p%40ssword@ep-example-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require',
    { NODE_ENV: 'production' },
  );
  const parsedClient = new Client(config) as unknown as {
    connectionParameters: {
      ssl?: unknown;
      host: string;
      user: string;
      password: string;
      application_name?: string;
    };
  };

  assert.ok(parsedClient.connectionParameters.ssl);
  assert.equal(parsedClient.connectionParameters.host, 'ep-example-pooler.ap-southeast-1.aws.neon.tech');
  assert.equal(parsedClient.connectionParameters.user, 'neondb_owner');
  assert.equal(parsedClient.connectionParameters.password, 'p@ssword');
  assert.doesNotMatch(config.connectionString ?? '', /sslmode=require/i);
});

test('production PostgreSQL config removes stale credential overrides', () => {
  const config = createPoolConfig(
    'postgresql://neondb_owner:p%40ssword@ep-example-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require&user=stale-user&password=stale-password',
    { NODE_ENV: 'production' },
  );
  const parsedClient = new Client(config) as unknown as {
    connectionParameters: { user: string; password: string };
  };

  assert.equal(parsedClient.connectionParameters.user, 'neondb_owner');
  assert.equal(parsedClient.connectionParameters.password, 'p@ssword');
  assert.doesNotMatch(config.connectionString ?? '', /[?&]user=/i);
  assert.doesNotMatch(config.connectionString ?? '', /[?&]password=/i);
});

test('production PostgreSQL config enforces strict TLS if deployment omits or weakens sslmode', () => {
  const base =
    'postgresql://neondb_owner:test-password@' +
    'ep-example-pooler.ap-southeast-1.aws.neon.tech/neondb';

  for (const query of [
    '?sslmode=verify-full&channel_binding=require',
    '?sslmode=require&channel_binding=require',
    '?channel_binding=require',
  ]) {
    const config = createPoolConfig(base + query, { NODE_ENV: 'production' });
    const normalized = new URL(config.connectionString ?? '');
    const parsedClient = new Client(config) as unknown as {
      connectionParameters: { ssl?: unknown };
    };

    assert.equal(normalized.searchParams.get('sslmode'), 'verify-full');
    assert.equal(normalized.searchParams.get('channel_binding'), 'require');
    assert.ok(parsedClient.connectionParameters.ssl);
  }
});

test('production PostgreSQL config rejects non-Neon and unpooled database hosts', () => {
  assert.throws(
    () => createPoolConfig(
      'postgresql://user:password@db.example.com/neondb?sslmode=verify-full',
      { NODE_ENV: 'production' },
    ),
    /Neon pooled PostgreSQL endpoint/,
  );

  assert.throws(
    () => createPoolConfig(
      'postgresql://neondb_owner:password@ep-example.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
      { NODE_ENV: 'production' },
    ),
    /Neon pooled PostgreSQL endpoint/,
  );
});

test('PostgreSQL config rejects malformed and incomplete credentials', () => {
  assert.throws(
    () => createPoolConfig('not-a-valid-database-url', { NODE_ENV: 'production' }),
    /valid PostgreSQL URL/,
  );

  assert.throws(
    () => createPoolConfig(
      'postgresql://neondb_owner@ep-example-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
      { NODE_ENV: 'production' },
    ),
    /valid PostgreSQL connection credentials/,
  );
});

test('failed database initialization can be retried successfully', async () => {
  const memoryDb = newDb({ autoCreateForeignKeyIndices: true });
  memoryDb.public.registerFunction({ name: 'btrim', args: [DataType.text], returns: DataType.text, implementation: (value: string) => value.trim() });
  memoryDb.public.registerFunction({ name: 'char_length', args: [DataType.text], returns: DataType.integer, implementation: (value: string) => value.length });
  const adapter = memoryDb.adapters.createPg();
  const pool = new adapter.Pool();
  let connectAttempts = 0;
  const retryableDb = {
    connect: async () => {
      connectAttempts += 1;
      if (connectAttempts === 1) throw Object.assign(new Error('temporary test connection failure'), { code: 'ECONNRESET' });
      return pool.connect();
    },
  } as unknown as AppDatabase;

  try {
    await assert.rejects(initializeDatabase(retryableDb), /temporary test connection failure/);
    await initializeDatabase(retryableDb);
    assert.equal(connectAttempts, 2);
    const migration = await pool.query('SELECT version FROM schema_migrations');
    assert.equal(migration.rows[0].version, 1);
  } finally {
    await pool.end();
  }
});

test('health endpoint reports API and PostgreSQL database readiness', async () => {
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'ok');
  assert.equal(health.data.database, 'ok');
});

test('protected database diagnostic runs SELECT 1 and returns masked Neon metadata', async () => {
  const token = randomBytes(32).toString('hex');
  const fakePassword = 'diagnostic-only-password';
  const fakeJwt = 'diagnostic-only-jwt-secret';
  const previousEnv = {
    token: process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN,
    databaseUrl: process.env.DATABASE_URL,
    jwt: process.env.JWT_SECRET,
  };
  const calls: string[] = [];
  const diagnosticDb = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql !== 'SELECT 1') throw new Error('Diagnostic executed an unexpected query.');
      return { rows: [{ '?column?': 1 }] };
    },
  } as unknown as AppDatabase;
  const { app } = createApp({ db: diagnosticDb, jwtSecret: 'test-only-secret-at-least-32-characters' });
  const diagnosticServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => diagnosticServer.once('listening', resolve));
  const diagnosticUrl = `http://127.0.0.1:${(diagnosticServer.address() as AddressInfo).port}/api/diagnostics/database`;

  process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN = token;
  process.env.DATABASE_URL =
    `postgresql://neondb_owner:${encodeURIComponent(fakePassword)}` +
    '@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb' +
    '?sslmode=verify-full&channel_binding=require';
  process.env.JWT_SECRET = fakeJwt;
  try {
    delete process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN;
    const disabled = await fetch(diagnosticUrl);
    assert.equal(disabled.status, 404);
    process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN = token;

    const unauthorized = await fetch(diagnosticUrl, {
      headers: { 'x-raksha-diagnostic-token': 'wrong-token' },
    });
    assert.equal(unauthorized.status, 401);

    const response = await fetch(diagnosticUrl, {
      headers: { 'x-raksha-diagnostic-token': token },
    });
    assert.equal(response.status, 200);
    const result = await response.json() as Record<string, unknown>;
    assert.equal(result.databaseUrlPresent, true);
    assert.equal(result.configurationParsed, true);
    assert.equal(result.hostname, 'ep-test-pooler.ap-southeast-1.aws.neon.tech');
    assert.equal(result.port, 5432);
    assert.equal(result.databaseName, 'neondb');
    assert.equal(result.maskedUsername, 'neo…ner');
    assert.equal(result.usernamePresent, true);
    assert.equal(result.passwordPresent, true);
    assert.equal(result.hostIsNeon, true);
    assert.equal(result.pooledConnection, true);
    assert.equal(result.sslMode, 'verify-full');
    assert.equal(result.connection, 'ok');

    const responseText = JSON.stringify(result);
    for (const sensitiveValue of [token, fakePassword, fakeJwt, 'neondb_owner']) {
      assert.equal(responseText.includes(sensitiveValue), false);
    }
    assert.deepEqual(calls, ['SELECT 1']);
  } finally {
    if (previousEnv.token === undefined) delete process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN;
    else process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN = previousEnv.token;
    if (previousEnv.databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousEnv.databaseUrl;
    if (previousEnv.jwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousEnv.jwt;
    await new Promise<void>((resolve, reject) =>
      diagnosticServer.close((error) => error ? reject(error) : resolve())
    );
  }
});

test('database diagnostic sanitizes PostgreSQL authentication errors', async () => {
  const token = randomBytes(32).toString('hex');
  const previousEnv = {
    token: process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN,
    databaseUrl: process.env.DATABASE_URL,
  };
  const failingDb = {
    query: async () => {
      throw Object.assign(new Error('contains a password and connection details'), { code: '28P01' });
    },
  } as unknown as AppDatabase;
  const { app } = createApp({ db: failingDb, jwtSecret: 'test-only-secret-at-least-32-characters' });
  const diagnosticServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => diagnosticServer.once('listening', resolve));
  const diagnosticUrl = `http://127.0.0.1:${(diagnosticServer.address() as AddressInfo).port}/api/diagnostics/database`;
  process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN = token;
  process.env.DATABASE_URL =
    'postgresql://neondb_owner:mock-password@' +
    'ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full';
  try {
    const response = await fetch(diagnosticUrl, {
      headers: { 'x-raksha-diagnostic-token': token },
    });
    assert.equal(response.status, 503);
    const result = await response.json() as Record<string, unknown>;
    assert.equal(result.connection, 'error');
    assert.equal(result.errorCode, '28P01');
    assert.equal('message' in result, false);
    assert.equal(JSON.stringify(result).includes(token), false);
  } finally {
    if (previousEnv.token === undefined) delete process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN;
    else process.env.RAKSHA_DB_DIAGNOSTIC_TOKEN = previousEnv.token;
    if (previousEnv.databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousEnv.databaseUrl;
    await new Promise<void>((resolve, reject) =>
      diagnosticServer.close((error) => error ? reject(error) : resolve())
    );
  }
});

test('API CORS allows same-origin and Capacitor HTTPS while rejecting unknown origins', async () => {
  const sameOrigin = await fetch(`${baseUrl}/api/health`, { headers: { Origin: baseUrl } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get('access-control-allow-origin'), baseUrl);
  const allowed = await fetch(`${baseUrl}/api/health`, { headers: { Origin: 'https://localhost' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://localhost');
  const denied = await fetch(`${baseUrl}/api/health`, { headers: { Origin: 'https://untrusted.example' } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'ORIGIN_NOT_ALLOWED');
});

test('registration normalizes email, hashes with bcrypt, and rejects duplicates', async () => {
  const invalid = await request('/api/auth/register', { method: 'POST', body: { name: 'A', email: 'bad', password: 'short' } });
  assert.equal(invalid.status, 400);
  const registered = await request('/api/auth/register', { method: 'POST', body: { name: 'Test User', email: ' User@Example.com ', password: 'correct-horse-7' } });
  assert.equal(registered.status, 201);
  userToken = registered.data.token;
  assert.equal(registered.data.user.email, 'user@example.com');
  assert.equal('password_hash' in registered.data.user, false);
  const stored = await db.query('SELECT password_hash FROM users WHERE email = $1', ['user@example.com']);
  assert.match(stored.rows[0].password_hash, /^\$2[aby]\$12\$/);
  const duplicate = await request('/api/auth/register', { method: 'POST', body: { name: 'Another User', email: 'USER@example.com', password: 'correct-horse-8' } });
  assert.equal(duplicate.status, 409);
});

test('login, invalid login, and authenticated session retain the existing contract', async () => {
  assert.equal((await request('/api/auth/me')).status, 401);
  const invalid = await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'wrong-password' } });
  assert.equal(invalid.status, 401);
  const login = await request('/api/auth/login', { method: 'POST', body: { email: 'USER@example.com', password: 'correct-horse-7' } });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  const me = await request('/api/auth/me', { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'user@example.com');
  assert.equal('password_hash' in me.data.user, false);
});

test('contacts support CRUD and enforce user ownership', async () => {
  const created = await request('/api/contacts', { method: 'POST', token: userToken, body: { name: 'Guardian One', phone: '+91 (98765) 43210', relationship: 'Sibling' } });
  assert.equal(created.status, 201);
  const contactId = created.data.contact.id;
  assert.equal(created.data.contact.phone, '+919876543210');
  const other = await request('/api/auth/register', { method: 'POST', body: { name: 'Other User', email: 'other@example.com', password: 'different-pass-9' } });
  otherToken = other.data.token;
  assert.equal((await request('/api/contacts', { token: otherToken })).data.contacts.length, 0);
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'PUT', token: otherToken, body: { name: 'Hijack', phone: '9876543210' } })).status, 404);
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'DELETE', token: otherToken })).status, 404);
  const updated = await request(`/api/contacts/${contactId}`, { method: 'PUT', token: userToken, body: { name: 'Guardian Updated', phone: '9876543211', relationship: 'Friend' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.contact.name, 'Guardian Updated');
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'DELETE', token: userToken })).status, 204);
  assert.equal((await request('/api/contacts', { token: userToken })).data.contacts.length, 0);
});

test('alert creation, cancellation, finalization, and ownership use persistent events', async () => {
  const started = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'COUNTDOWN_STARTED', message: 'Countdown started.' } });
  const cancelled = await request(`/api/alerts/${started.data.alert.id}/cancel`, { method: 'POST', token: userToken, body: {} });
  assert.equal(cancelled.status, 201);
  assert.equal(cancelled.data.alert.status, 'CANCELLED');
  assert.equal((await request(`/api/alerts/${started.data.alert.id}/cancel`, { method: 'POST', token: userToken, body: {} })).status, 409);
  const started2 = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'COUNTDOWN_STARTED' } });
  const prepared = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'PREPARED', parent_alert_id: started2.data.alert.id } });
  assert.equal(prepared.status, 201);
  assert.equal((await request(`/api/alerts/${started2.data.alert.id}/cancel`, { method: 'POST', token: userToken, body: {} })).status, 409);
  assert.equal((await request(`/api/alerts/${started2.data.alert.id}/cancel`, { method: 'POST', token: otherToken, body: {} })).status, 404);
  assert.equal((await request('/api/alerts', { token: userToken })).data.alerts.length, 4);
  assert.equal((await request('/api/alerts', { token: otherToken })).data.alerts.length, 0);
});

test('concurrent cancellation and finalization can commit only one final alert event', async () => {
  const started = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'TEST_ALERT', status: 'COUNTDOWN_STARTED' } });
  const id = started.data.alert.id;
  const [cancelled, prepared] = await Promise.all([
    request(`/api/alerts/${id}/cancel`, { method: 'POST', token: userToken, body: {} }),
    request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'TEST_ALERT', status: 'PREPARED', parent_alert_id: id } }),
  ]);
  assert.deepEqual([cancelled.status, prepared.status].sort(), [201, 409]);
  const finalEvents = await db.query("SELECT id FROM alert_history WHERE parent_alert_id = $1 AND status IN ('PREPARED', 'CANCELLED')", [id]);
  assert.equal(finalEvents.rows.length, 1);
});

test('fraud scan history persists per owner without retaining the scanned text', async () => {
  const sample = 'URGENT: Your bank account will be blocked tonight. Click http://sbi-kyc-update.top/login to update KYC.';
  const created = await request('/api/fraud/scans', { method: 'POST', token: userToken, body: { input_type: 'SMS', input: sample } });
  assert.equal(created.status, 201);
  assert.equal(created.data.scan.risk_level, 'HIGH_RISK');
  assert.ok(created.data.scan.triggers.length > 0);
  assert.equal(JSON.stringify(created.data).includes(sample), false);
  const stored = await db.query('SELECT count(*)::int AS count FROM fraud_scan_history WHERE result_summary LIKE $1', ['%URGENT:%']);
  assert.equal(stored.rows[0].count, 0);
  assert.equal((await request('/api/fraud/scans', { token: userToken })).data.scans.length, 1);
  assert.equal((await request('/api/fraud/scans', { token: otherToken })).data.scans.length, 0);
});

test('data persists across API app instances using the same database pool', async () => {
  const created = await request('/api/contacts', { method: 'POST', token: userToken, body: { name: 'Restart Guardian', phone: '9876543212', relationship: 'Friend' } });
  assert.equal(created.status, 201);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  const { app } = createApp({ db, jwtSecret: 'test-only-secret-at-least-32-characters', geminiApiKey: '', authRateLimit: 100 });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'correct-horse-7' } });
  assert.equal(login.status, 200);
  const contacts = await request('/api/contacts', { token: login.data.token });
  assert.equal(contacts.status, 200);
  assert.equal(contacts.data.contacts[0].name, 'Restart Guardian');
});
