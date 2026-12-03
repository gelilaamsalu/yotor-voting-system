import { pool } from '../db/pool';

/**
 * The one place that builds the public view of an election (spec sections 9 and 11).
 * Used by GET /elections/:id/public and by the WebSocket broadcast, so both always agree.
 *
 * - Runs in a single REPEATABLE READ snapshot, so turnout and candidate totals can never come
 *   from two different moments.
 * - Candidate-level totals are included ONLY when the election is PUBLISHED (BR-07).
 */
export async function getPublicSnapshot(electionId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const elRes = await client.query(
      `SELECT id, title, starts_at, ends_at, status, published_at FROM elections WHERE id = $1`,
      [electionId]
    );
    if (elRes.rows.length === 0) {
      await client.query('COMMIT');
      return null;
    }
    const election = elRes.rows[0];

    const totals = await client.query(
      `SELECT (SELECT COUNT(*) FROM online_ballots WHERE election_id = $1)::int AS online,
              (SELECT COALESCE(SUM(vote_delta), 0) FROM manual_vote_batches WHERE election_id = $1)::int AS onsite`,
      [electionId]
    );
    const onlineVotes: number = totals.rows[0].online;
    const onsiteVotes: number = totals.rows[0].onsite;

    let results: Array<Record<string, unknown>> | null = null;
    if (election.status === 'PUBLISHED') {
      const candRes = await client.query(
        `SELECT c.id, c.full_name, c.display_order,
                COALESCE(ob.n, 0)::int AS online_votes,
                COALESCE(mb.n, 0)::int AS onsite_votes,
                (COALESCE(ob.n, 0) + COALESCE(mb.n, 0))::int AS combined_votes
         FROM candidates c
         LEFT JOIN (SELECT candidate_id, COUNT(*) AS n FROM online_ballots WHERE election_id = $1 GROUP BY candidate_id) ob
           ON ob.candidate_id = c.id
         LEFT JOIN (SELECT candidate_id, SUM(vote_delta) AS n FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id) mb
           ON mb.candidate_id = c.id
         WHERE c.election_id = $1 AND c.is_active = true
         ORDER BY c.display_order ASC, c.full_name ASC`,
        [electionId]
      );
      results = candRes.rows;
    }

    await client.query('COMMIT');
    return {
      serverTime: new Date().toISOString(),
      election,
      turnout: { onlineVotes, onsiteVotes, combinedVotes: onlineVotes + onsiteVotes },
      results,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
