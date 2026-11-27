import { Request, Response, NextFunction } from 'express';
import { sendError, verifySession } from '../utils/http';
import { pool } from '../db/pool';

export interface AuthRequest extends Request {
  user?: { id: string; role: 'ADMIN' | 'VOTER'; email: string; full_name: string };
}

export function requireRole(role: 'ADMIN' | 'VOTER') {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const session = verifySession(req.cookies?.yotor_session);
    if (!session || session.role !== role) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Valid session required');
    }

    const result = await pool.query(
      `SELECT id, role, email, full_name FROM users WHERE id = $1 AND status = 'ACTIVE'`,
      [session.userId]
    );
    if (result.rows.length === 0 || result.rows[0].role !== role) {
      return sendError(res, 403, 'FORBIDDEN', 'Account inactive or insufficient permissions');
    }

    req.user = result.rows[0];
    next();
  };
}