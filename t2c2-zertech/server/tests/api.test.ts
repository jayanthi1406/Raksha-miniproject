import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../app.js';
import { openDatabase } from '../database/database.js';

let tempDirectory = '';
let dbPath = '';
let db: ReturnType<typeof openDatabase>;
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
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'raksha-api-test-'));
  dbPath = path.join(tempDirectory, 'test.sqlite');
  db = openDatabase(dbPath);
  const { app } = createApp({ db, jwtSecret: 'test-only-secret-at-least-32-characters', geminiApiKey: '', authRateLimit: 100 });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  db.close();
  for (const name of fs.readdirSync(tempDirectory)) {
    if (/^(test|persistent)\.sqlite(?:-(?:wal|shm))?$/.test(name)) fs.rmSync(path.join(tempDirectory, name), { force: true });
  }
  fs.rmdirSync(tempDirectory);
});

test('database migrations initialize idempotently and persist data after reopen', () => {
  const persistentPath = path.join(tempDirectory, 'persistent.sqlite');
  let persistentDb = openDatabase(persistentPath);
  assert.equal(persistentDb.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(persistentDb.pragma('journal_mode', { simple: true }), 'wal');
  for (const table of ['users', 'emergency_contacts', 'alert_history', 'fraud_scan_history']) {
    const found = persistentDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    assert.ok(found, `${table} table exists`);
  }
  const user = { id: 'persistent-user', name: 'Persist User', email: 'persist@example.com', password_hash: 'test-hash' };
  persistentDb.prepare('INSERT INTO users (id, name, email, password_hash) VALUES (@id, @name, @email, @password_hash)').run(user);
  persistentDb.close();
  persistentDb = openDatabase(persistentPath);
  assert.equal((persistentDb.prepare('SELECT email FROM users WHERE id = ?').get(user.id) as { email: string }).email, user.email);
  persistentDb.close();
});

test('health endpoint reports the API and SQLite database as ready', async () => {
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'ok');
  assert.equal(health.data.database, 'ok');
});

test('health endpoint returns 503 when SQLite cannot be queried', async () => {
  const unavailableDb = openDatabase(':memory:');
  const { app } = createApp({ db: unavailableDb, jwtSecret: 'health-check-test-secret-at-least-32-chars', geminiApiKey: '' });
  unavailableDb.close();
  const healthServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => healthServer.once('listening', resolve));
  try {
    const address = healthServer.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).database, 'error');
  } finally {
    await new Promise<void>((resolve, reject) => healthServer.close((error) => error ? reject(error) : resolve()));
  }
});

test('API CORS allows Capacitor HTTPS origin and rejects an unknown origin', async () => {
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

test('registration validates input, normalizes email, hashes password, and rejects duplicates', async () => {
  const invalid = await request('/api/auth/register', { method: 'POST', body: { name: 'A', email: 'bad', password: 'short' } });
  assert.equal(invalid.status, 400);
  const registered = await request('/api/auth/register', { method: 'POST', body: { name: 'Test User', email: ' User@Example.com ', password: 'correct-horse-7' } });
  assert.equal(registered.status, 201);
  userToken = registered.data.token;
  assert.equal(registered.data.user.email, 'user@example.com');
  assert.equal('password_hash' in registered.data.user, false);
  const stored = db.prepare('SELECT password_hash FROM users WHERE email = ?').get('user@example.com') as { password_hash: string };
  assert.notEqual(stored.password_hash, 'correct-horse-7');
  assert.equal(stored.password_hash.length, 60);
  const duplicate = await request('/api/auth/register', { method: 'POST', body: { name: 'Another User', email: 'USER@example.com', password: 'correct-horse-8' } });
  assert.equal(duplicate.status, 409);
});

test('login succeeds only with the matching password and auth middleware protects /me', async () => {
  const missing = await request('/api/auth/me');
  assert.equal(missing.status, 401);
  const invalid = await request('/api/auth/login', { method: 'POST', body: { email: 'user@example.com', password: 'wrong-password' } });
  assert.equal(invalid.status, 401);
  const login = await request('/api/auth/login', { method: 'POST', body: { email: 'USER@example.com', password: 'correct-horse-7' } });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  const me = await request('/api/auth/me', { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'user@example.com');
  assert.equal('password_hash' in me.data.user, false);
  const invalidToken = await request('/api/auth/me', { token: 'not-a-jwt' });
  assert.equal(invalidToken.status, 401);
});

test('emergency contact CRUD persists and isolates records by owner', async () => {
  const created = await request('/api/contacts', { method: 'POST', token: userToken, body: { name: 'Guardian One', phone: '+91 (98765) 43210', relationship: 'Sibling' } });
  assert.equal(created.status, 201);
  const contactId = created.data.contact.id as number;
  assert.equal(created.data.contact.phone, '+919876543210');
  const other = await request('/api/auth/register', { method: 'POST', body: { name: 'Other User', email: 'other@example.com', password: 'different-pass-9' } });
  otherToken = other.data.token;
  assert.equal((await request('/api/contacts', { token: otherToken })).data.contacts.length, 0);
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'PUT', token: otherToken, body: { name: 'Hijack', phone: '9876543210', relationship: 'Other' } })).status, 404);
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'DELETE', token: otherToken })).status, 404);
  const updated = await request(`/api/contacts/${contactId}`, { method: 'PUT', token: userToken, body: { name: 'Guardian Updated', phone: '9876543211', relationship: 'Friend' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.contact.name, 'Guardian Updated');
  assert.equal((await request(`/api/contacts/${contactId}`, { method: 'DELETE', token: userToken })).status, 204);
  assert.equal((await request('/api/contacts', { token: userToken })).data.contacts.length, 0);
});

test('alert creation, preparation, cancellation, and owner-specific history are recorded', async () => {
  const started = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'COUNTDOWN_STARTED', message: 'Countdown started.' } });
  assert.equal(started.status, 201);
  const id = started.data.alert.id as number;
  const cancelled = await request(`/api/alerts/${id}/cancel`, { method: 'POST', token: userToken, body: {} });
  assert.equal(cancelled.status, 201);
  assert.equal(cancelled.data.alert.status, 'CANCELLED');
  const duplicateCancel = await request(`/api/alerts/${id}/cancel`, { method: 'POST', token: userToken, body: {} });
  assert.equal(duplicateCancel.status, 409);
  const started2 = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'COUNTDOWN_STARTED', message: 'Countdown started.' } });
  const prepared = await request('/api/alerts', { method: 'POST', token: userToken, body: { alert_type: 'SOS', status: 'PREPARED', parent_alert_id: started2.data.alert.id, message: 'Dialer action offered; no SMS sent.' } });
  assert.equal(prepared.status, 201);
  assert.equal(prepared.data.alert.status, 'PREPARED');
  assert.equal((await request(`/api/alerts/${started2.data.alert.id}/cancel`, { method: 'POST', token: userToken, body: {} })).status, 409);
  assert.equal((await request(`/api/alerts/${started2.data.alert.id}/cancel`, { method: 'POST', token: otherToken, body: {} })).status, 404);
  const history = await request('/api/alerts', { token: userToken });
  assert.equal(history.data.alerts.length, 4);
  assert.equal((await request('/api/alerts', { token: otherToken })).data.alerts.length, 0);
});

test('fraud scans use server rule logic and retain summaries without storing input text', async () => {
  const sample = 'URGENT: Your bank account will be blocked tonight. Click http://sbi-kyc-update.top/login to update KYC.';
  const created = await request('/api/fraud/scans', { method: 'POST', token: userToken, body: { input_type: 'SMS', input: sample } });
  assert.equal(created.status, 201);
  assert.equal(created.data.scan.risk_level, 'HIGH_RISK');
  assert.ok(created.data.scan.triggers.length > 0);
  assert.equal(JSON.stringify(created.data).includes(sample), false);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM fraud_scan_history WHERE result_summary LIKE ?").get('%URGENT:%') as { count: number }).count, 0);
  const history = await request('/api/fraud/scans', { token: userToken });
  assert.equal(history.data.scans.length, 1);
  assert.equal((await request('/api/fraud/scans', { token: otherToken })).data.scans.length, 0);
  const invalid = await request('/api/fraud/scans', { method: 'POST', token: userToken, body: { input_type: 'SMS', input: '' } });
  assert.equal(invalid.status, 400);
});

test('malformed JSON and validation errors return consistent client errors', async () => {
  const malformed = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
  const invalidContact = await request('/api/contacts', { method: 'POST', token: userToken, body: { name: '<x>', phone: '123' } });
  assert.equal(invalidContact.status, 400);
});

test('account and contact records survive an API server restart', async () => {
  const created = await request('/api/contacts', {
    method: 'POST', token: userToken,
    body: { name: 'Restart Guardian', phone: '9876543212', relationship: 'Friend' },
  });
  assert.equal(created.status, 201);

  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  db.close();
  db = openDatabase(dbPath);
  const { app } = createApp({ db, jwtSecret: 'test-only-secret-at-least-32-characters', geminiApiKey: '', authRateLimit: 100 });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const login = await request('/api/auth/login', {
    method: 'POST', body: { email: 'user@example.com', password: 'correct-horse-7' },
  });
  assert.equal(login.status, 200);
  const contacts = await request('/api/contacts', { token: login.data.token });
  assert.equal(contacts.status, 200);
  assert.equal(contacts.data.contacts[0].name, 'Restart Guardian');
});
