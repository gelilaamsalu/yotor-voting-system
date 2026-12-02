import { WebSocket } from 'ws';
import { getWss } from './registry';
import { pool } from '../db/pool';

// A failed broadcast must never turn an already-committed write into an error response.
export async function broadcastElectionUpdate(electionId: string, event: string) {
  try {
    await buildAndSend(electionId, event);
  } catch (err) {
    console.error('broadcast failed', err);
  }
}

async function buildAndSend(electionId: string, event: string) {
  const elRes = await pool.query(
    `SELECT id, title, starts_at, ends_at, status, published_at FROM elections WHERE id = $1`,
    [electionId]
  );
  if (elRes.rows.length === 0) return;

  const election = elRes.rows[0];
  const onlineRes = await pool.query(
    `SELECT COUNT(*)::int AS count FROM online_ballots WHERE election_id = $1`,
    [electionId]
  );
  const onsiteRes = await pool.query(
    `SELECT COALESCE(SUM(vote_delta), 0)::int AS count FROM manual_vote_batches WHERE election_id = $1`,
    [electionId]
  );

  const onlineVotes = onlineRes.rows[0].count;
  const onsiteVotes = onsiteRes.rows[0].count;

  let results = null;
  if (election.status === 'PUBLISHED') {
    const candRes = await pool.query(
      `SELECT c.id, c.full_name, c.display_order,
              COALESCE(ob.online_count, 0)::int AS online_votes,
              COALESCE(mb.onsite_count, 0)::int AS onsite_votes,
              (COALESCE(ob.online_count, 0) + COALESCE(mb.onsite_count, 0))::int AS combined_votes
       FROM candidates c
       LEFT JOIN (
         SELECT candidate_id, COUNT(*) AS online_count FROM online_ballots WHERE election_id = $1 GROUP BY candidate_id
       ) ob ON ob.candidate_id = c.id
       LEFT JOIN (
         SELECT candidate_id, SUM(vote_delta) AS onsite_count FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id
       ) mb ON mb.candidate_id = c.id
       WHERE c.election_id = $1 AND c.is_active = true
       ORDER BY c.display_order ASC, c.full_name ASC`,
      [electionId]
    );
    results = candRes.rows;
  }

  // Safe payload only: aggregate turnout, and candidate totals strictly after PUBLISHED (BR-07).
  const payload = JSON.stringify({
    event,
    electionId,
    revision: Date.now(),
    serverTime: new Date().toISOString(),
    election,
    turnout: {
      onlineVotes,
      onsiteVotes,
      combinedVotes: onlineVotes + onsiteVotes,
    },
    results,
  });

  const wss = getWss();
  if (!wss) return;
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}