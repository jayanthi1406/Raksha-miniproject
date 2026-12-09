import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
const resetEmails: Array<{ email: string; url: string }> = [];
let memoryDb: ReturnType<typeof newDb>;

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
  memoryDb = newDb({ autoCreateForeignKeyIndices: true });
  memoryDb.public.registerFunction({ name: 'btrim', args: [DataType.text], returns: DataType.text, implementation: (value: string) => value.trim() });
  memoryDb.public.registerFunction({ name: 'char_length', args: [DataType.text], returns: DataType.integer, implementation: (value: string) => value.length });
  const adapter = memoryDb.adapters.createPg();
  db = new adapter.Pool() as unknown as AppDatabase;
  await initializeDatabase(db);
  const { app } = createApp({
    db,
    jwtSecret: 'test-only-secret-at-least-32-characters',
    geminiApiKey: '',
    authRateLimit: 100,
    passwordResetRateLimit: 100,
    sendPasswordResetEmail: async (email, url) => { resetEmails.push({ email, url }); },
  });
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
    query: (...args: Parameters<AppDatabase['query']>) => pool.query(...args),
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

test('additive recovery migration preserves existing users and password hashes', async () => {
  const migrationDb = newDb({ autoCreateForeignKeyIndices: true });
  migrationDb.public.registerFunction({ name: 'btrim', args: [DataType.text], returns: DataType.text, implementation: (value: string) => value.trim() });
  migrationDb.public.registerFunction({ name: 'char_length', args: [DataType.text], returns: DataType.integer, implementation: (value: string) => value.length });
  const migrationAdapter = migrationDb.adapters.createPg();
  const migrationPool = new migrationAdapter.Pool() as unknown as AppDatabase;
  const priorHash = '$2b$12$test-only-preserved-password-hash';
  try {
    const initialSchema = await readFile(new URL('../database/migrations/001_initial.sql', import.meta.url), 'utf8');
    await migrationPool.query(initialSchema);
    await migrationPool.query('INSERT INTO schema_migrations (version) VALUES (1)');
    await migrationPool.query(
      'INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)',
      ['migration-preserve-user', 'Migration User', 'migration-user@example.com', priorHash],
    );
    await initializeDatabase(migrationPool);
    const preserved = await migrationPool.query(
      'SELECT password_hash, auth_version FROM users WHERE id = $1',
      ['migration-preserve-user'],
    );
    assert.equal(preserved.rows[0].password_hash, priorHash);
    assert.equal(preserved.rows[0].auth_version, 0);
    const versions = await migrationPool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(versions.rows.map((row) => row.version), [1, 2]);
    const resetTable = await migrationPool.query('SELECT count(*)::int AS count FROM password_reset_tokens');
    assert.equal(resetTable.rows[0].count, 0);
  } finally {
    await migrationPool.end();
  }
});

test('health endpoint reports API and PostgreSQL database readiness', async () => {
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'ok');
  assert.equal(health.data.database, 'ok');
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

test('password recovery hides account existence, stores only hashed expiring tokens, and revokes old sessions', async () => {
  resetEmails.length = 0;
  const registered = await request('/api/auth/password-reset/request', {
    method: 'POST', body: { email: 'USER@example.com' },
  });
  const unregistered = await request('/api/auth/password-reset/request', {
    method: 'POST', body: { email: 'not-registered@example.com' },
  });
  assert.equal(registered.status, 202);
  assert.equal(unregistered.status, 202);
  assert.deepEqual(registered.data, unregistered.data);
  assert.match(registered.data.message, /email delivery is configured/i);
  assert.equal(resetEmails.length, 1);
  assert.equal(resetEmails[0].email, 'user@example.com');

  const resetUrl = new URL(resetEmails[0].url);
  const token = new URLSearchParams(resetUrl.hash.split('?')[1]).get('token');
  assert.ok(token);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const storedToken = await db.query('SELECT token_hash, expires_at, used_at FROM password_reset_tokens WHERE user_id = $1', [(await db.query('SELECT id FROM users WHERE email = $1', ['user@example.com'])).rows[0].id]);
  assert.equal(storedToken.rows.length, 1);
  assert.equal(storedToken.rows[0].token_hash, tokenHash);
  assert.notEqual(storedToken.rows[0].token_hash, token);
  assert.ok(Date.parse(storedToken.rows[0].expires_at) > Date.now());
  assert.equal(storedToken.rows[0].used_at, null);

  const invalid = await request('/api/auth/password-reset/confirm', {
    method: 'POST', body: { token: `${token}wrong`, newPassword: 'new-password-9', confirmPassword: 'new-password-9' },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_RESET_TOKEN');

  const expiredToken = 'expired-reset-token-'.padEnd(43, 'x');
  const expiredHash = createHash('sha256').update(expiredToken).digest('hex');
  const userId = (await db.query('SELECT id FROM users WHERE email = $1', ['user@example.com'])).rows[0].id;
  await db.query('INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [expiredHash, userId, new Date(Date.now() - 1000).toISOString()]);
  const expired = await request('/api/auth/password-reset/confirm', {
    method: 'POST', body: { token: expiredToken, newPassword: 'new-password-9', confirmPassword: 'new-password-9' },
  });
  assert.equal(expired.status, 400);
  assert.equal(expired.data.error.code, 'INVALID_RESET_TOKEN');

  const reset = await request('/api/auth/password-reset/confirm', {
    method: 'POST', body: { token, newPassword: 'new-password-9', confirmPassword: 'new-password-9' },
  });
  assert.equal(reset.status, 200);
  assert.equal((await request('/api/auth/me', { token: userToken })).status, 401);
  assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'correct-horse-7' } })).status, 401);
  const newLogin = await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'new-password-9' } });
  assert.equal(newLogin.status, 200);
  userToken = newLogin.data.token;

  const reused = await request('/api/auth/password-reset/confirm', {
    method: 'POST', body: { token, newPassword: 'another-password-10', confirmPassword: 'another-password-10' },
  });
  assert.equal(reused.status, 400);
  assert.equal(reused.data.error.code, 'INVALID_RESET_TOKEN');
});

test('password reset requests are rate limited', async () => {
  const { app } = createApp({
    db,
    jwtSecret: 'test-only-secret-at-least-32-characters',
    passwordResetRateLimit: 2,
    sendPasswordResetEmail: async () => {},
  });
  const limitedServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => limitedServer.once('listening', resolve));
  const address = limitedServer.address() as AddressInfo;
  const sendRequest = () => fetch(`http://127.0.0.1:${address.port}/api/auth/password-reset/request`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'unknown@example.com' }),
  });
  try {
    assert.equal((await sendRequest()).status, 202);
    assert.equal((await sendRequest()).status, 202);
    const blocked = await sendRequest();
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).error.code, 'RATE_LIMITED');
  } finally {
    await new Promise<void>((resolve, reject) => limitedServer.close((error) => error ? reject(error) : resolve()));
  }
});

test('temporary auth diagnostics distinguish failure reasons without logging credentials', async () => {
  const originalInfo = console.info;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalVercelEnv = process.env.VERCEL_ENV;
  const logEntries: unknown[][] = [];
  const diagnosticConsole = console as unknown as { info: (...args: unknown[]) => void };
  const diagnosticEmail = 'temporary-audit-user@example.com';
  const diagnosticPassword = 'temporary-audit-password';
  const queryToken = 'temporary-query-token';
  const databaseUrl = `postgresql://diagnostic-user:diagnostic-password@ep-diagnostic-pooler.neon.tech/diagnostic-db?token=${queryToken}`;

  diagnosticConsole.info = (...args) => { logEntries.push(args); };
  process.env.DATABASE_URL = databaseUrl;
  process.env.VERCEL_ENV = 'production';
  try {
    const registered = await request('/api/auth/register', {
      method: 'POST',
      body: { name: 'Temporary Audit User', email: diagnosticEmail, password: diagnosticPassword },
    });
    assert.equal(registered.status, 201);

    const missing = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'missing-audit-user@example.com', password: diagnosticPassword },
    });
    assert.equal(missing.status, 401);

    const mismatch = await request('/api/auth/login', {
      method: 'POST',
      body: { email: diagnosticEmail, password: 'different-audit-password' },
    });
    assert.equal(mismatch.status, 401);

    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email: diagnosticEmail, password: diagnosticPassword },
    });
    assert.equal(login.status, 200);

    const stored = await db.query('SELECT password_hash FROM users WHERE email = $1', [diagnosticEmail]);
    const logText = JSON.stringify(logEntries);
    const outcomes = logEntries.map((entry) => (entry[1] as { outcome?: string }).outcome);
    assert.deepEqual(outcomes, ['created', 'user_not_found', 'password_mismatch', 'success']);
    assert.ok(logText.includes('ep-diagnostic-pooler.neon.tech'));
    assert.ok(logText.includes('production'));
    for (const sensitiveValue of [
      diagnosticEmail,
      diagnosticPassword,
      'missing-audit-user@example.com',
      'different-audit-password',
      queryToken,
      'diagnostic-user',
      'diagnostic-password',
      'diagnostic-db',
      stored.rows[0].password_hash,
      registered.data.token,
      login.data.token,
    ]) {
      assert.equal(logText.includes(sensitiveValue), false);
    }
  } finally {
    diagnosticConsole.info = originalInfo;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
  }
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
  const login = await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'new-password-9' } });
  assert.equal(login.status, 200);
  const contacts = await request('/api/contacts', { token: login.data.token });
  assert.equal(contacts.status, 200);
  assert.equal(contacts.data.contacts[0].name, 'Restart Guardian');
});
