import http from 'http';
import dotenv from 'dotenv';
dotenv.config();

import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { WebSocketServer } from 'ws';
import { authRouter } from './modules/auth';
import { electionsRouter } from './modules/elections';
import { votersRouter } from './modules/voters';
import { manualVotesRouter } from './modules/manualVotes';
import { reportsRouter } from './modules/reports';
import { requireTrustedOrigin, sendError, verifySession } from './utils/http';
import { pool } from './db/pool';
import { setWss } from './ws/registry';
import { startScheduler } from './services/electionState';

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(
  cors({
    origin: (process.env.FRONTEND_ORIGIN || 'http://localhost:3000').split(',').map((s) => s.trim()),
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api/v1', requireTrustedOrigin);

app.get('/api/v1/health', (_req, res) => {
  res.json({ data: { status: 'ok', serverTime: new Date().toISOString() } });
});

app.get('/api/v1/auth/me', async (req, res) => {
  const session = verifySession(req.cookies?.yotor_session);
  if (!session) return res.status(200).json({ data: null });

  const result = await pool.query(
    `SELECT id, full_name AS "fullName", email, role FROM users WHERE id = $1 AND status = 'ACTIVE'`,
    [session.userId]
  );
  return res.json({ data: result.rows[0] || null });
});

app.use('/api/v1/auth', authRouter);
app.use('/api/v1', electionsRouter);
app.use('/api/v1', votersRouter);
app.use('/api/v1', manualVotesRouter);
app.use('/api/v1', reportsRouter);

// Uniform error envelope (spec section 9). Never leak stack traces or SQL details.
app.use((_req: Request, res: Response) => sendError(res, 404, 'NOT_FOUND', 'Route not found'));
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const e = err as { type?: string; status?: number; code?: string };
  if (e?.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Malformed JSON body');
  if (e?.code === '22P02') return sendError(res, 400, 'INVALID_ID', 'Malformed identifier');
  if (e?.type === 'entity.too.large') return sendError(res, 413, 'TOO_LARGE', 'Request body too large');
  console.error('Unhandled error', err);
  return sendError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error');
});

const server = http.createServer(app);
export const wss = new WebSocketServer({ server, path: '/ws' });
setWss(wss);

wss.on('connection', (ws) => {
  // Clients refetch GET /elections/:id/public on connect/reconnect (spec section 11).
  ws.send(JSON.stringify({ event: 'connected', serverTime: new Date().toISOString() }));
});

const port = Number(process.env.PORT || 4000);
server.listen(port, () => {
  console.log(`Yotor Voting API + WebSocket listening on http://localhost:${port}`);
  startScheduler();
});
