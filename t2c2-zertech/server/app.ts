import express, { Router, type RequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { AppDatabase } from './database/database.js';
import { openDatabase } from './database/database.js';
import { analyzeFraudInput, type FraudInputType } from './services/fraudAnalyzer.js';
import { createAuthMiddleware, type AuthenticatedRequest } from './security/auth.js';
import { errorHandler, HttpError, parseBody } from './http.js';

const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
});
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});
const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  phone: z.string().trim().min(7).max(30).refine((value) => {
    const digits = value.replace(/\D/g, '');
    return /^[+\d().\-\s]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
  }, 'Enter a valid phone number.'),
  relationship: z.string().trim().min(1).max(60).default('Guardian'),
});
const alertSchema = z.object({
  alert_type: z.enum(['SOS', 'TEST_ALERT']),
  status: z.enum(['COUNTDOWN_STARTED', 'PREPARED']),
  message: z.string().trim().max(240).default(''),
  parent_alert_id: z.number().int().positive().optional(),
}).superRefine((value, ctx) => {
  if (value.status === 'COUNTDOWN_STARTED' && value.parent_alert_id !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'A countdown start cannot have a parent alert.' });
  }
  if (value.status === 'PREPARED' && value.parent_alert_id === undefined) {
    ctx.addIssue({ code: 'custom', message: 'A prepared action must reference its countdown event.' });
  }
});
const fraudSchema = z.object({
  input_type: z.enum(['SMS', 'URL', 'CALLER']),
  input: z.string().trim().min(1).max(5000),
});
const chatSchema = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'model']), text: z.string().min(1).max(4000) })).min(1).max(20),
});

export interface CreateAppOptions {
  db?: AppDatabase;
  dbPath?: string;
  jwtSecret?: string;
  geminiApiKey?: string;
  corsOrigins?: string[];
  authRateLimit?: number;
  viteMiddleware?: RequestHandler;
}

function normalizePhone(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  return `${trimmed.startsWith('+') ? '+' : ''}${digits}`;
}

function safeUser(user: { id: string; name: string; email: string; created_at: string }) {
  return { id: user.id, name: user.name, email: user.email, created_at: user.created_at };
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  // Render terminates TLS and forwards requests through one trusted proxy hop.
  app.set('trust proxy', 1);
  const configuredSecret = options.jwtSecret ?? process.env.JWT_SECRET;
  if (!configuredSecret && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be configured in production.');
  }
  if (configuredSecret && configuredSecret.length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters.');
  }
  const jwtSecret = configuredSecret || randomBytes(32).toString('hex');
  if (!configuredSecret && process.env.NODE_ENV !== 'test') {
    console.warn('JWT_SECRET is not configured; using an ephemeral development-only secret. Sessions will expire when the server restarts.');
  }

  const origins = options.corsOrigins ?? [
    ...(process.env.APP_URL ? [process.env.APP_URL] : []),
    ...(process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean) : []),
    'http://localhost:3000', 'http://127.0.0.1:3000', 'capacitor://localhost', 'https://localhost',
  ];
  const aiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const ai = aiKey ? new GoogleGenAI({ apiKey: aiKey }) : null;
  const db = options.db ?? openDatabase(options.dbPath);
  const requireAuth = createAuthMiddleware(jwtSecret);
  const database = db;

  // Inline scripts and CDN assets are part of the existing site, so CSP is deferred until those assets are self-hosted.
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use((req, res, next) => {
    const requestHost = req.get('host')?.toLowerCase();
    cors({
      origin(origin, callback) {
        if (!origin || origins.includes(origin)) return callback(null, true);
        try {
          if (requestHost && new URL(origin).host.toLowerCase() === requestHost) return callback(null, true);
        } catch {
          // Invalid origins are rejected below.
        }
        return callback(new HttpError(403, 'ORIGIN_NOT_ALLOWED', 'This origin is not allowed.'));
      },
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 600,
    })(req, res, next);
  });
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/health', (_req, res) => {
    try {
      database.prepare('SELECT 1').get();
      res.json({ status: 'ok', database: 'ok', time: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'error', database: 'error', time: new Date().toISOString() });
    }
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: options.authRateLimit ?? 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Please try again later.' } }),
  });
  const chatLimiter = rateLimit({ windowMs: 60 * 1000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
  const fraudLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });

  const authRouter = Router();
  authRouter.post('/register', authLimiter, (req, res, next) => {
    try {
      const body = parseBody(registerSchema, req.body);
      const email = body.email.toLowerCase();
      const existing = database.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) throw new HttpError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      const user = { id: randomUUID(), name: body.name, email, password_hash: bcrypt.hashSync(body.password, 12) };
      database.prepare('INSERT INTO users (id, name, email, password_hash) VALUES (@id, @name, @email, @password_hash)').run(user);
      const created = database.prepare('SELECT id, name, email, created_at FROM users WHERE id = ?').get(user.id) as { id: string; name: string; email: string; created_at: string };
      const token = jwt.sign({}, jwtSecret, { subject: user.id, issuer: 'raksha-api', expiresIn: '1h' });
      res.status(201).json({ token, expires_in: 3600, user: safeUser(created) });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        next(new HttpError(409, 'EMAIL_EXISTS', 'An account with this email already exists.'));
      } else next(error);
    }
  });
  authRouter.post('/login', authLimiter, (req, res, next) => {
    try {
      const body = parseBody(loginSchema, req.body);
      const email = body.email.toLowerCase();
      const user = database.prepare('SELECT id, name, email, password_hash, created_at FROM users WHERE email = ?').get(email) as
        { id: string; name: string; email: string; password_hash: string; created_at: string } | undefined;
      if (!user || !bcrypt.compareSync(body.password, user.password_hash)) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
      }
      const token = jwt.sign({}, jwtSecret, { subject: user.id, issuer: 'raksha-api', expiresIn: '1h' });
      res.json({ token, expires_in: 3600, user: safeUser(user) });
    } catch (error) { next(error); }
  });
  authRouter.get('/me', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const user = database.prepare('SELECT id, name, email, created_at FROM users WHERE id = ?').get(req.userId) as
        { id: string; name: string; email: string; created_at: string } | undefined;
      if (!user) throw new HttpError(401, 'AUTH_INVALID', 'Your account is no longer available. Please sign in again.');
      res.json({ user: safeUser(user) });
    } catch (error) { next(error); }
  });
  app.use('/api/auth', authRouter);

  const privateApi = Router();
  privateApi.use(requireAuth);

  privateApi.get('/contacts', (req: AuthenticatedRequest, res) => {
    const contacts = database.prepare('SELECT id, name, phone, relationship, created_at, updated_at FROM emergency_contacts WHERE user_id = ? ORDER BY id DESC').all(req.userId);
    res.json({ contacts });
  });
  privateApi.post('/contacts', (req: AuthenticatedRequest, res, next) => {
    try {
      const body = parseBody(contactSchema, req.body);
      const result = database.prepare('INSERT INTO emergency_contacts (user_id, name, phone, relationship) VALUES (?, ?, ?, ?)')
        .run(req.userId, body.name, normalizePhone(body.phone), body.relationship);
      const contact = database.prepare('SELECT id, name, phone, relationship, created_at, updated_at FROM emergency_contacts WHERE id = ? AND user_id = ?')
        .get(result.lastInsertRowid, req.userId);
      res.status(201).json({ contact });
    } catch (error) { next(error); }
  });
  privateApi.put('/contacts/:id', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_ID', 'Contact id must be a positive integer.');
      const body = parseBody(contactSchema, req.body);
      const result = database.prepare(`UPDATE emergency_contacts SET name = ?, phone = ?, relationship = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND user_id = ?`)
        .run(body.name, normalizePhone(body.phone), body.relationship, id, req.userId);
      if (result.changes === 0) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'Contact not found.');
      const contact = database.prepare('SELECT id, name, phone, relationship, created_at, updated_at FROM emergency_contacts WHERE id = ? AND user_id = ?').get(id, req.userId);
      res.json({ contact });
    } catch (error) { next(error); }
  });
  privateApi.delete('/contacts/:id', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_ID', 'Contact id must be a positive integer.');
      const result = database.prepare('DELETE FROM emergency_contacts WHERE id = ? AND user_id = ?').run(id, req.userId);
      if (result.changes === 0) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'Contact not found.');
      res.status(204).end();
    } catch (error) { next(error); }
  });

  privateApi.post('/alerts', (req: AuthenticatedRequest, res, next) => {
    try {
      const body = parseBody(alertSchema, req.body);
      const insert = database.transaction(() => {
        if (body.parent_alert_id !== undefined) {
          const parent = database.prepare('SELECT id, user_id, alert_type, status, parent_alert_id FROM alert_history WHERE id = ?').get(body.parent_alert_id) as
            { id: number; user_id: string; alert_type: string; status: string; parent_alert_id: number | null } | undefined;
          if (!parent || parent.user_id !== req.userId || parent.alert_type !== body.alert_type || parent.status !== 'COUNTDOWN_STARTED' || parent.parent_alert_id !== null) {
            throw new HttpError(404, 'ALERT_NOT_FOUND', 'Countdown event not found.');
          }
          const finalized = database.prepare("SELECT id FROM alert_history WHERE parent_alert_id = ? AND status IN ('PREPARED', 'CANCELLED') LIMIT 1").get(parent.id);
          if (finalized) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
        }
        return database.prepare('INSERT INTO alert_history (user_id, parent_alert_id, alert_type, status, message) VALUES (?, ?, ?, ?, ?)')
          .run(req.userId, body.parent_alert_id ?? null, body.alert_type, body.status, body.message);
      });
      const result = insert();
      const alert = database.prepare('SELECT id, parent_alert_id, alert_type, status, message, created_at FROM alert_history WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, req.userId);
      res.status(201).json({ alert });
    } catch (error) { next(error); }
  });
  privateApi.get('/alerts', (req: AuthenticatedRequest, res) => {
    const alerts = database.prepare('SELECT id, parent_alert_id, alert_type, status, message, created_at FROM alert_history WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.userId);
    res.json({ alerts });
  });
  privateApi.post('/alerts/:id/cancel', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_ID', 'Alert id must be a positive integer.');
      const cancel = database.transaction(() => {
        const parent = database.prepare('SELECT id, alert_type, status FROM alert_history WHERE id = ? AND user_id = ? AND parent_alert_id IS NULL').get(id, req.userId) as
          { id: number; alert_type: 'SOS' | 'TEST_ALERT'; status: string } | undefined;
        if (!parent) throw new HttpError(404, 'ALERT_NOT_FOUND', 'Alert not found.');
        if (parent.status !== 'COUNTDOWN_STARTED') throw new HttpError(409, 'ALERT_NOT_CANCELLABLE', 'This alert is no longer in its countdown period.');
        const finalized = database.prepare("SELECT id FROM alert_history WHERE parent_alert_id = ? AND status IN ('PREPARED', 'CANCELLED') LIMIT 1").get(id);
        if (finalized) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
        return database.prepare('INSERT INTO alert_history (user_id, parent_alert_id, alert_type, status, message) VALUES (?, ?, ?, ?, ?)')
          .run(req.userId, id, parent.alert_type, 'CANCELLED', 'Countdown cancelled by user.');
      });
      const result = cancel();
      const alert = database.prepare('SELECT id, parent_alert_id, alert_type, status, message, created_at FROM alert_history WHERE id = ?').get(result.lastInsertRowid);
      res.status(201).json({ alert });
    } catch (error) { next(error); }
  });

  privateApi.post('/fraud/scans', fraudLimiter, (req: AuthenticatedRequest, res, next) => {
    try {
      const body = parseBody(fraudSchema, req.body);
      const analysis = analyzeFraudInput(body.input_type as FraudInputType, body.input);
      const summary = `${analysis.title}: ${analysis.explanation}`.slice(0, 500);
      const result = database.prepare(`INSERT INTO fraud_scan_history (user_id, input_type, risk_level, risk_score, result_summary, triggers_json, explanation, recommendation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(req.userId, body.input_type, analysis.risk_level, analysis.risk_score, summary,
          JSON.stringify(analysis.triggers), analysis.explanation, analysis.recommendation);
      const scan = database.prepare('SELECT id, input_type, risk_level, risk_score, result_summary, triggers_json, explanation, recommendation, created_at FROM fraud_scan_history WHERE id = ? AND user_id = ?')
        .get(result.lastInsertRowid, req.userId) as {
          id: number; input_type: string; risk_level: string; risk_score: number; result_summary: string;
          triggers_json: string; explanation: string; recommendation: string; created_at: string;
        };
      res.status(201).json({ scan: { ...scan, triggers: JSON.parse(scan.triggers_json) as string[] } });
    } catch (error) { next(error); }
  });
  privateApi.get('/fraud/scans', (req: AuthenticatedRequest, res) => {
    const scans = database.prepare('SELECT id, input_type, risk_level, risk_score, result_summary, created_at FROM fraud_scan_history WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.userId);
    res.json({ scans });
  });

  app.use('/api', privateApi);
  app.post('/api/chat', requireAuth, chatLimiter, async (req, res, next) => {
    try {
      const body = parseBody(chatSchema, req.body);
      if (!ai) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'AI advice is temporarily unavailable.');
      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: body.messages.map((message) => ({
          role: message.role,
          parts: [{ text: message.text }],
        })),
        config: {
          systemInstruction: 'You are a concise personal safety and digital fraud information assistant. Give general guidance, acknowledge uncertainty, and direct immediate emergencies to local emergency services. Do not claim that RAKSHA can dispatch help.',
          temperature: 0.5,
        },
      });
      res.json({ text: response.text ?? '' });
    } catch (error) { next(error); }
  });

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'The requested API endpoint was not found.')));
  if (options.viteMiddleware) app.use(options.viteMiddleware);

  if (process.env.NODE_ENV === 'production') {
    const distDirectory = path.resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
    app.use(express.static(distDirectory));
    app.get('*', (_req, res) => res.sendFile(path.join(distDirectory, 'index.html')));
  }

  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'The requested endpoint was not found.')));
  app.use(errorHandler);
  return { app, db, jwtSecret };
}
