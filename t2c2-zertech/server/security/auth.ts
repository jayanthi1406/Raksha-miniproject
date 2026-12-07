import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { HttpError } from '../http.js';

export interface AuthenticatedRequest extends Request {
  userId?: string;
}

export function createAuthMiddleware(secret: string) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    const header = req.header('authorization');
    const match = header?.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) {
      next(new HttpError(401, 'AUTH_REQUIRED', 'A valid bearer token is required.'));
      return;
    }
    try {
      const payload = jwt.verify(match[1], secret, { issuer: 'raksha-api' });
      if (typeof payload === 'string' || typeof payload.sub !== 'string') throw new Error('Invalid token subject.');
      req.userId = payload.sub;
      next();
    } catch {
      next(new HttpError(401, 'AUTH_INVALID', 'Your session is invalid or expired. Please sign in again.'));
    }
  };
}
