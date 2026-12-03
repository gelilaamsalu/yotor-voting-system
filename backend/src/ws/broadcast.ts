import { WebSocket } from 'ws';
import { getWss } from './registry';
import { getPublicSnapshot } from '../services/publicSnapshot';

// A failed broadcast must never turn an already-committed write into an error response.
export async function broadcastElectionUpdate(electionId: string, event: string) {
  try {
    const snapshot = await getPublicSnapshot(electionId);
    if (!snapshot) return;

    // Safe payload only: aggregate turnout, and candidate totals strictly after PUBLISHED (BR-07).
    // Clients treat this as a "something changed" signal and refetch the authoritative snapshot.
    const payload = JSON.stringify({ event, electionId, revision: Date.now(), ...snapshot });

    const wss = getWss();
    if (!wss) return;
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    });
  } catch (err) {
    console.error('broadcast failed', err);
  }
}
