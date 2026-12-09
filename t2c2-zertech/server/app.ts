import express, { Router, type Request, type RequestHandler, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { AppDatabase } from './database/database.js';
import { initializeDatabase, openDatabase, queryOne, transaction } from './database/database.js';
import { analyzeFraudInput, type FraudInputType } from './services/fraudAnalyzer.js';
import { createAuthMiddleware, type AuthenticatedRequest } from './security/auth.js';
import { errorHandler, HttpError, parseBody } from './http.js';

const registerSchema = z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), password: z.string().min(8).max(128) });
const loginSchema = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) });
const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  phone: z.string().trim().min(7).max(30).refine((value) => {
    const digits = value.replace(/\D/g, '');
    return /^[+\d().\-\s]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
  }, 'Enter a valid phone number.'),
  relationship: z.string().trim().min(1).max(60).default('Guardian'),
});
const alertSchema = z.object({
  alert_type: z.enum(['SOS', 'TEST_ALERT']), status: z.enum(['COUNTDOWN_STARTED', 'PREPARED']),
  message: z.string().trim().max(240).default(''), parent_alert_id: z.number().int().positive().optional(),
}).superRefine((value, ctx) => {
  if (value.status === 'COUNTDOWN_STARTED' && value.parent_alert_id !== undefined) ctx.addIssue({ code: 'custom', message: 'A countdown start cannot have a parent alert.' });
  if (value.status === 'PREPARED' && value.parent_alert_id === undefined) ctx.addIssue({ code: 'custom', message: 'A prepared action must reference its countdown event.' });
});
const fraudSchema = z.object({ input_type: z.enum(['SMS', 'URL', 'CALLER']), input: z.string().trim().min(1).max(5000) });
const chatSchema = z.object({ messages: z.array(z.object({ role: z.enum(['user', 'model']), text: z.string().min(1).max(4000) })).min(1).max(20) });

export interface CreateAppOptions {
  db?: AppDatabase; jwtSecret?: string; geminiApiKey?: string; corsOrigins?: string[];
  authRateLimit?: number; viteMiddleware?: RequestHandler;
  passwordResetRateLimit?: number;
  sendPasswordResetEmail?: (email: string, resetUrl: string) => Promise<void>;
}

type Row = Record<string, any>;
const asyncRoute = (handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void handler(req, res, next).catch(next); };

function normalizePhone(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  return `${trimmed.startsWith('+') ? '+' : ''}${digits}`;
}

function safeUser(user: Row) { return { id: user.id, name: user.name, email: user.email, created_at: user.created_at }; }
function positiveId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_ID', 'Id must be a positive integer.');
  return id;
}
function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === '23505';
}

const passwordResetRequestSchema = z.object({ email: z.string().trim().email().max(254) });
const passwordResetConfirmSchema = z.object({
  token: z.string().min(40).max(100),
  newPassword: z.string().min(8).max(128),
  confirmPassword: z.string().min(8).max(128),
}).refine((body) => body.newPassword === body.confirmPassword, 'Passwords do not match.');

const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const PASSWORD_RESET_MESSAGE = 'If the address matches an account and email delivery is configured, reset instructions will arrive by email.';

function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function passwordResetUrl(req: Request, token: string): string {
  const configuredOrigin = process.env.APP_URL || (process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : `${req.protocol}://${req.get('host')}`);
  const origin = new URL(configuredOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) ||
      (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')) {
    throw new Error('Password reset requires a secure application URL.');
  }
  return `${origin.origin}/#/reset-password?token=${encodeURIComponent(token)}`;
}

async function sendPasswordResetEmail(email: string, resetUrl: string): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) throw new Error('Password recovery email is not configured.');

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [email],
      subject: 'Reset your RAKSHA password',
      text: `Use this single-use link within 30 minutes to reset your RAKSHA password:\n\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`,
    }),
  });
  if (!response.ok) throw new Error('Password recovery email could not be sent.');
}

function logAuthDiagnostic(
  action: 'registration' | 'login',
  outcome: 'created' | 'user_not_found' | 'password_mismatch' | 'success',
): void {
  let databaseHost: string | null = null;
  try {
    const url = new URL(process.env.DATABASE_URL || '');
    if (['postgres:', 'postgresql:'].includes(url.protocol)) {
      const hostname = url.hostname.toLowerCase();
      if (hostname.length <= 253 && /^[a-z0-9.-]+$/.test(hostname)) {
        databaseHost = hostname;
      }
    }
  } catch {
    // The diagnostic records no connection-string details when parsing fails.
  }

  const vercelEnvironment = process.env.VERCEL_ENV;
  const deploymentEnvironment = vercelEnvironment === 'production' || vercelEnvironment === 'preview'
    ? vercelEnvironment
    : process.env.NODE_ENV === 'test' ? 'test' : 'unknown';

  console.info('RAKSHA temporary auth diagnostic', {
    action,
    outcome,
    databaseHost,
    deploymentEnvironment,
  });
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.set('trust proxy', 1);
  const configuredSecret = options.jwtSecret ?? process.env.JWT_SECRET;
  if (!configuredSecret && process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET must be configured in production.');
  if (configuredSecret && configuredSecret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');
  const jwtSecret = configuredSecret || randomBytes(32).toString('hex');
  if (!configuredSecret && process.env.NODE_ENV !== 'test') console.warn('JWT_SECRET is not configured; using an ephemeral development-only secret. Sessions will expire when the server restarts.');
  const origins = options.corsOrigins ?? [
    ...(process.env.APP_URL ? [process.env.APP_URL] : []),
    ...(process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean) : []),
    'http://localhost:3000', 'http://127.0.0.1:3000', 'capacitor://localhost', 'https://localhost',
  ];
  const aiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const ai = aiKey ? new GoogleGenAI({ apiKey: aiKey }) : null;
  const database = options.db ?? openDatabase();
  const requireAuth = createAuthMiddleware(jwtSecret, async (userId) => {
    const user = await queryOne<Row>(database, 'SELECT auth_version FROM users WHERE id = $1', [userId]);
    return user ? Number(user.auth_version) : undefined;
  });
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use((req, res, next) => {
    const requestHost = req.get('host')?.toLowerCase();
    cors({
      origin(origin, callback) {
        if (!origin || origins.includes(origin)) return callback(null, true);
        try { if (requestHost && new URL(origin).host.toLowerCase() === requestHost) return callback(null, true); } catch { /* reject invalid origins */ }
        return callback(new HttpError(403, 'ORIGIN_NOT_ALLOWED', 'This origin is not allowed.'));
      }, methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'], maxAge: 600,
    })(req, res, next);
  });
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/health', asyncRoute(async (_req, res) => {
    let stage: 'initializeDatabase' | 'healthQuery' = 'initializeDatabase';
    try {
      await initializeDatabase(database);
      stage = 'healthQuery';
      await database.query('SELECT 1');
      res.json({ status: 'ok', database: 'ok', time: new Date().toISOString() });
    } catch (error) {
      const details = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
      console.error('Database health check failed', {
        stage,
        errorName: typeof details.name === 'string' ? details.name : 'UnknownError',
        errorCode: typeof details.code === 'string' ? details.code : undefined,
      });
      res.status(503).json({ status: 'error', database: 'error', time: new Date().toISOString() });
    }
  }));
  app.use('/api', (req, _res, next) => {
    if (req.path === '/health') return next();
    void initializeDatabase(database).then(() => next(), next);
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: options.authRateLimit ?? 10, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Please try again later.' } }),
  });
  const passwordResetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: options.passwordResetRateLimit ?? 5,
    standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many password reset requests. Please try again later.' } }),
  });
  const chatLimiter = rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
  const fraudLimiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });

  const authRouter = Router();
  authRouter.post('/register', authLimiter, asyncRoute(async (req, res) => {
    const body = parseBody(registerSchema, req.body);
    const user = { id: randomUUID(), name: body.name, email: body.email.toLowerCase(), password_hash: await bcrypt.hash(body.password, 12) };
    try {
      const created = await queryOne<Row>(database,
        'INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, name, email, created_at, auth_version',
        [user.id, user.name, user.email, user.password_hash]);
      const token = jwt.sign({ authVersion: created?.auth_version ?? 0 }, jwtSecret, { subject: user.id, issuer: 'raksha-api', expiresIn: '1h' });
      if (!created) throw new Error('Account insert did not return the created row.');
      logAuthDiagnostic('registration', 'created');
      res.status(201).json({ token, expires_in: 3600, user: safeUser(created) });
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      throw error;
    }
  }));
  authRouter.post('/login', authLimiter, asyncRoute(async (req, res) => {
    const body = parseBody(loginSchema, req.body);
    const user = await queryOne<Row>(database, 'SELECT id, name, email, password_hash, created_at, auth_version FROM users WHERE email = $1', [body.email.toLowerCase()]);
    if (!user) {
      logAuthDiagnostic('login', 'user_not_found');
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    if (!await bcrypt.compare(body.password, user.password_hash)) {
      logAuthDiagnostic('login', 'password_mismatch');
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    logAuthDiagnostic('login', 'success');
    const token = jwt.sign({ authVersion: user.auth_version ?? 0 }, jwtSecret, { subject: user.id, issuer: 'raksha-api', expiresIn: '1h' });
    res.json({ token, expires_in: 3600, user: safeUser(user) });
  }));

  authRouter.post('/password-reset/request', passwordResetLimiter, asyncRoute(async (req, res) => {
    const body = parseBody(passwordResetRequestSchema, req.body);
    const user = await queryOne<Row>(database, 'SELECT id, email FROM users WHERE email = $1', [body.email.toLowerCase()]);

    if (user) {
      const rawToken = randomBytes(32).toString('base64url');
      const tokenHash = hashResetToken(rawToken);
      await transaction(database, async (client) => {
        await client.query(
          'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
          [user.id],
        );
        await client.query(
          'INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
          [tokenHash, user.id, new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString()],
        );
      });

      try {
        const resetUrl = passwordResetUrl(req, rawToken);
        await (options.sendPasswordResetEmail ?? sendPasswordResetEmail)(user.email, resetUrl);
      } catch {
        // Keep account existence and provider details out of the API response and logs.
        await database.query(
          'UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL',
          [tokenHash],
        );
      }
    }

    res.status(202).json({ message: PASSWORD_RESET_MESSAGE });
  }));

  authRouter.post('/password-reset/confirm', passwordResetLimiter, asyncRoute(async (req, res) => {
    const body = parseBody(passwordResetConfirmSchema, req.body);
    const tokenHash = hashResetToken(body.token);
    const passwordHash = await bcrypt.hash(body.newPassword, 12);
    const reset = await transaction(database, async (client) => {
      const tokenResult = await client.query<Row>(
        `SELECT user_id FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [tokenHash]);
      const token = tokenResult.rows[0];
      if (!token) return false;

      const update = await client.query(
        'UPDATE users SET password_hash = $1, auth_version = auth_version + 1 WHERE id = $2',
        [passwordHash, token.user_id],
      );
      if (update.rowCount !== 1) return false;
      await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1', [tokenHash]);
      await client.query(
        'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND token_hash <> $2 AND used_at IS NULL',
        [token.user_id, tokenHash],
      );
      return true;
    });

    if (!reset) throw new HttpError(400, 'INVALID_RESET_TOKEN', 'This password reset link is invalid or expired. Request a new link.');
    res.json({ message: 'Password reset successful. Please sign in with your new password.' });
  }));

  authRouter.get('/me', requireAuth, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const user = await queryOne<Row>(database, 'SELECT id, name, email, created_at FROM users WHERE id = $1', [req.userId]);
    if (!user) throw new HttpError(401, 'AUTH_INVALID', 'Your account is no longer available. Please sign in again.');
    res.json({ user: safeUser(user) });
  }));
  app.use('/api/auth', authRouter);

  const privateApi = Router();
  privateApi.use(requireAuth);
  privateApi.get('/contacts', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const { rows } = await database.query('SELECT id, name, phone, relationship, created_at, updated_at FROM emergency_contacts WHERE user_id = $1 ORDER BY id DESC', [req.userId]);
    res.json({ contacts: rows });
  }));
  privateApi.post('/contacts', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const body = parseBody(contactSchema, req.body);
    const contact = await queryOne<Row>(database,
      'INSERT INTO emergency_contacts (user_id, name, phone, relationship) VALUES ($1, $2, $3, $4) RETURNING id, name, phone, relationship, created_at, updated_at',
      [req.userId, body.name, normalizePhone(body.phone), body.relationship]);
    res.status(201).json({ contact });
  }));
  privateApi.put('/contacts/:id', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const id = positiveId(req.params.id);
    const body = parseBody(contactSchema, req.body);
    const contact = await queryOne<Row>(database,
      `UPDATE emergency_contacts SET name = $1, phone = $2, relationship = $3, updated_at = now() WHERE id = $4 AND user_id = $5 RETURNING id, name, phone, relationship, created_at, updated_at`,
      [body.name, normalizePhone(body.phone), body.relationship, id, req.userId]);
    if (!contact) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'Contact not found.');
    res.json({ contact });
  }));
  privateApi.delete('/contacts/:id', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const result = await database.query('DELETE FROM emergency_contacts WHERE id = $1 AND user_id = $2', [positiveId(req.params.id), req.userId]);
    if (!result.rowCount) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'Contact not found.');
    res.status(204).end();
  }));

  privateApi.post('/alerts', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const body = parseBody(alertSchema, req.body);
    let alert: Row | undefined;
    try {
      if (body.parent_alert_id !== undefined) {
        alert = await transaction(database, async (client) => {
          const parent = await queryOne<Row>(client as unknown as AppDatabase,
            'SELECT id, user_id, alert_type, status, parent_alert_id FROM alert_history WHERE id = $1 FOR UPDATE', [body.parent_alert_id]);
          if (!parent || parent.user_id !== req.userId || parent.alert_type !== body.alert_type || parent.status !== 'COUNTDOWN_STARTED' || parent.parent_alert_id !== null) {
            throw new HttpError(404, 'ALERT_NOT_FOUND', 'Countdown event not found.');
          }
          const finalized = await queryOne<Row>(client as unknown as AppDatabase,
            "SELECT id FROM alert_history WHERE parent_alert_id = $1 AND status IN ('PREPARED', 'CANCELLED') LIMIT 1", [parent.id]);
          if (finalized) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
          return queryOne<Row>(client as unknown as AppDatabase,
            'INSERT INTO alert_history (user_id, parent_alert_id, alert_type, status, message) VALUES ($1, $2, $3, $4, $5) RETURNING id, parent_alert_id, alert_type, status, message, created_at',
            [req.userId, body.parent_alert_id, body.alert_type, body.status, body.message]);
        });
      } else {
        alert = await queryOne<Row>(database,
          'INSERT INTO alert_history (user_id, parent_alert_id, alert_type, status, message) VALUES ($1, NULL, $2, $3, $4) RETURNING id, parent_alert_id, alert_type, status, message, created_at',
          [req.userId, body.alert_type, body.status, body.message]);
      }
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
      throw error;
    }
    res.status(201).json({ alert });
  }));
  privateApi.get('/alerts', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const { rows } = await database.query('SELECT id, parent_alert_id, alert_type, status, message, created_at FROM alert_history WHERE user_id = $1 ORDER BY id DESC LIMIT 100', [req.userId]);
    res.json({ alerts: rows });
  }));
  privateApi.post('/alerts/:id/cancel', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const id = positiveId(req.params.id);
    try {
      const alert = await transaction(database, async (client) => {
        const parent = await queryOne<Row>(client as unknown as AppDatabase,
          'SELECT id, alert_type, status FROM alert_history WHERE id = $1 AND user_id = $2 AND parent_alert_id IS NULL FOR UPDATE', [id, req.userId]);
        if (!parent) throw new HttpError(404, 'ALERT_NOT_FOUND', 'Alert not found.');
        if (parent.status !== 'COUNTDOWN_STARTED') throw new HttpError(409, 'ALERT_NOT_CANCELLABLE', 'This alert is no longer in its countdown period.');
        const finalized = await queryOne<Row>(client as unknown as AppDatabase,
          "SELECT id FROM alert_history WHERE parent_alert_id = $1 AND status IN ('PREPARED', 'CANCELLED') LIMIT 1", [id]);
        if (finalized) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
        return queryOne<Row>(client as unknown as AppDatabase,
          'INSERT INTO alert_history (user_id, parent_alert_id, alert_type, status, message) VALUES ($1, $2, $3, $4, $5) RETURNING id, parent_alert_id, alert_type, status, message, created_at',
          [req.userId, id, parent.alert_type, 'CANCELLED', 'Countdown cancelled by user.']);
      });
      res.status(201).json({ alert });
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, 'ALERT_ALREADY_FINALIZED', 'This countdown already has a final event.');
      throw error;
    }
  }));

  privateApi.post('/fraud/scans', fraudLimiter, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const body = parseBody(fraudSchema, req.body);
    const analysis = analyzeFraudInput(body.input_type as FraudInputType, body.input);
    const summary = `${analysis.title}: ${analysis.explanation}`.slice(0, 500);
    const scan = await queryOne<Row>(database,
      `INSERT INTO fraud_scan_history (user_id, input_type, risk_level, risk_score, result_summary, triggers_json, explanation, recommendation)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, input_type, risk_level, risk_score, result_summary, triggers_json, explanation, recommendation, created_at`,
      [req.userId, body.input_type, analysis.risk_level, analysis.risk_score, summary, JSON.stringify(analysis.triggers), analysis.explanation, analysis.recommendation]);
    res.status(201).json({ scan: { ...scan, triggers: JSON.parse(scan!.triggers_json) as string[] } });
  }));
  privateApi.get('/fraud/scans', asyncRoute(async (req: AuthenticatedRequest, res) => {
    const { rows } = await database.query('SELECT id, input_type, risk_level, risk_score, result_summary, created_at FROM fraud_scan_history WHERE user_id = $1 ORDER BY id DESC LIMIT 100', [req.userId]);
    res.json({ scans: rows });
  }));

  app.use('/api', privateApi);
  app.post('/api/chat', requireAuth, chatLimiter, asyncRoute(async (req, res) => {
    const body = parseBody(chatSchema, req.body);
    if (!ai) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'AI advice is temporarily unavailable.');
    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: body.messages.map((message) => ({ role: message.role, parts: [{ text: message.text }] })),
      config: { systemInstruction: 'You are a concise personal safety and digital fraud information assistant. Give general guidance, acknowledge uncertainty, and direct immediate emergencies to local emergency services. Do not claim that RAKSHA can dispatch help.', temperature: 0.5 },
    });
    res.json({ text: response.text ?? '' });
  }));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'The requested API endpoint was not found.')));
  if (options.viteMiddleware) app.use(options.viteMiddleware);
  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'The requested endpoint was not found.')));
  app.use(errorHandler);
  return { app, db: database, jwtSecret };
}
