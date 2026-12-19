import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { findUserById, type User } from './db.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: User;
  }
}

export function signSession(userId: number): string {
  return jwt.sign({}, config.jwtSecret, { subject: String(userId), expiresIn: config.sessionTtl });
}

export const requireAuth: RequestHandler = (req, res, next) => {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const { sub } = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    const user = findUserById(Number(sub));
    if (!user) throw new Error('user not found');
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
};
