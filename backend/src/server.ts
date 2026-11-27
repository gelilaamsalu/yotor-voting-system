import http from 'http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { WebSocketServer } from 'ws';
import dotenv from 'dotenv';
import { authRouter } from './modules/auth';
import { electionsRouter } from './modules/elections';
import { votersRouter } from './modules/voters';
import { manualVotesRouter } from './modules/manualVotes';
import { reportsRouter } from './modules/reports';
import { verifySession } from './utils/http';
import { pool } from './db/pool';

dotenv.config();

const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || 'http://localhost:3000', credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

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

const server = http.createServer(app);
export const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ event: 'connected', serverTime: new Date().toISOString() }));
});

const port = Number(process.env.PORT || 4000);
server.listen(port, () => {
  console.log(`Yotor Voting API + WebSocket listening on http://localhost:${port}`);
});