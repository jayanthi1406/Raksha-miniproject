import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { HttpError } from '../http.js';

export interface AuthenticatedRequest extends Request {
  userId?: string;
}

export function createAuthMiddleware(
  secret: string,
  getSessionVersion?: (userId: string) => Promise<number | undefined>,
) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    const header = req.header('authorization');
    const match = header?.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) {
      next(new HttpError(401, 'AUTH_REQUIRED', 'A valid bearer token is required.'));
      return;
    }
    let payload: jwt.JwtPayload;
    try {
      const verified = jwt.verify(match[1], secret, { issuer: 'raksha-api' });
      if (typeof verified === 'string' || typeof verified.sub !== 'string') throw new Error('Invalid token subject.');
      payload = verified;
    } catch {
      next(new HttpError(401, 'AUTH_INVALID', 'Your session is invalid or expired. Please sign in again.'));
      return;
    }

    const tokenVersion = typeof payload.authVersion === 'number' && Number.isInteger(payload.authVersion)
      ? payload.authVersion
      : 0;
    const userId = payload.sub!;

    if (!getSessionVersion) {
      req.userId = userId;
      next();
      return;
    }

    void getSessionVersion(userId).then((currentVersion) => {
      if (currentVersion === undefined || currentVersion !== tokenVersion) {
        next(new HttpError(401, 'AUTH_INVALID', 'Your session is invalid or expired. Please sign in again.'));
        return;
      }
      req.userId = userId;
      next();
    }, next);
  };
}
