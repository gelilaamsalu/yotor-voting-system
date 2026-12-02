'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';

interface PublicPayload {
  serverTime: string;
  election: {
    id: string;
    title: string;
    starts_at: string;
    ends_at: string;
    status: 'DRAFT' | 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'PUBLISHED';
    published_at: string | null;
  };
  turnout: {
    onlineVotes: number;
    onsiteVotes: number;
    combinedVotes: number;
  };
  results: Array<{
    id: string;
    full_name: string;
    display_order: number;
    online_votes: number;
    onsite_votes: number;
    combined_votes: number;
  }> | null;
}

export default function PublicDisplayPage() {
  const params = useParams<{ id: string }>();
  const electionId = params.id;
  const [data, setData] = useState<PublicPayload | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  // Difference between the server clock and this device's clock, so the countdown follows server time.
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  function applySnapshot(next: PublicPayload) {
    setClockOffsetMs(new Date(next.serverTime).getTime() - Date.now());
    setData(next);
  }

  async function fetchSnapshot() {
    if (!electionId) return;
    const res = await fetch(`/api/v1/elections/${electionId}/public`);
    if (res.ok) {
      const body = await res.json();
      applySnapshot(body.data);
    }
  }

  useEffect(() => {
    fetchSnapshot();

    // Connect to backend WebSocket (handles both localhost and GitHub Codespaces forwarded URLs)
    let ws: WebSocket | null = null;
    try {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = window.location.hostname.includes('-3000.')
        ? window.location.hostname.replace('-3000.', '-4000.')
        : `${window.location.hostname}:4000`;
      ws = new WebSocket(`${proto}//${host}/ws`);

      ws.onopen = () => {
        setWsConnected(true);
        fetchSnapshot();
      };
      ws.onclose = () => setWsConnected(false);
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          // Events only say "something changed": refetch the authoritative snapshot (spec section 11).
          if (msg.election?.id === electionId || msg.electionId === electionId) {
            fetchSnapshot();
          }
        } catch {
          // ignore non-election heartbeat messages
        }
      };
    } catch {
      setWsConnected(false);
    }

    // 5-second fallback polling ensures projector stays live even if WebSockets are blocked
    const interval = setInterval(fetchSnapshot, 5000);
    return () => {
      clearInterval(interval);
      if (ws) ws.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [electionId]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!data) {
    return (
      <main className="min-h-screen bg-slate-950 text-white flex items-center justify-center">
        <p className="text-xl text-slate-400">Connecting to General Assembly Display Feed...</p>
      </main>
    );
  }

  const msToStart = new Date(data.election.starts_at).getTime() - (nowMs + clockOffsetMs);
  const showCountdown = ['DRAFT', 'SCHEDULED'].includes(data.election.status);
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
  const total = Math.max(0, Math.floor(msToStart / 1000));
  const countdown = `${pad(total / 86400)}d ${pad((total % 86400) / 3600)}h ${pad((total % 3600) / 60)}m ${pad(total % 60)}s`;

  const maxVotes = Math.max(1, ...(data.results || []).map((r) => r.combined_votes));

  return (
    <main className="min-h-screen bg-slate-950 text-white p-8 lg:p-12 flex flex-col justify-between">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-6">
        <div>
          <div className="flex items-center gap-3">
            <span className="px-3 py-1 rounded-full text-xs font-bold uppercase tracking-widest bg-amber-500/15 text-amber-400 border border-amber-500/30">
              Yotor General Assembly
            </span>
            <span className="text-xs text-slate-400 flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-full ${wsConnected ? 'bg-emerald-400' : 'bg-amber-400'}`} />
              {wsConnected ? 'LIVE STREAM' : 'SYNCING'}
            </span>
          </div>
          <h1 className="text-3xl lg:text-5xl font-extrabold mt-2 tracking-tight">
            {data.election.title}
          </h1>
        </div>

        <div className="text-right">
          <div className="text-xs uppercase tracking-widest text-slate-400">Election Status</div>
          <div className="text-2xl lg:text-3xl font-black text-sky-400 mt-1">
            {data.election.status}
          </div>
        </div>
      </header>

      {showCountdown && (
        <section className="my-8 bg-slate-900 border border-amber-500/30 rounded-3xl p-8 text-center">
          <div className="text-sm uppercase tracking-widest text-amber-400 font-semibold">
            {msToStart > 0 ? 'Voting opens in' : 'Voting is about to open'}
          </div>
          <div className="text-6xl lg:text-8xl font-black mt-3 font-mono text-white">{countdown}</div>
          <div className="text-sm text-slate-400 mt-3">
            Scheduled start: {new Date(data.election.starts_at).toLocaleString()}
          </div>
        </section>
      )}

      {/* Center Turnout KPIs */}
      <section className="my-8 grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-slate-900 border border-slate-800 rounded-3xl p-8 text-center">
          <div className="text-sm uppercase tracking-widest text-sky-400 font-semibold">
            Remote Online Votes
          </div>
          <div className="text-5xl lg:text-6xl font-black mt-3 text-white">
            {data.turnout.onlineVotes}
          </div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-3xl p-8 text-center">
          <div className="text-sm uppercase tracking-widest text-amber-400 font-semibold">
            On-Site Physical Votes
          </div>
          <div className="text-5xl lg:text-6xl font-black mt-3 text-white">
            {data.turnout.onsiteVotes}
          </div>
        </div>

        <div className="bg-gradient-to-br from-sky-950 to-slate-900 border border-sky-500/40 rounded-3xl p-8 text-center">
          <div className="text-sm uppercase tracking-widest text-emerald-400 font-semibold">
            Combined Assembly Turnout
          </div>
          <div className="text-5xl lg:text-6xl font-black mt-3 text-emerald-300">
            {data.turnout.combinedVotes}
          </div>
        </div>
      </section>

      {/* Results Section (Strictly Sealed Until PUBLISHED) */}
      <section className="bg-slate-900 border border-slate-800 rounded-3xl p-8">
        {data.election.status !== 'PUBLISHED' || !data.results ? (
          <div className="py-10 text-center space-y-2">
            <div className="text-2xl font-bold text-slate-200">
              {data.election.status === 'CLOSED'
                ? 'Voting Closed — Verification in Progress'
                : 'Candidate Tallies Sealed Until Official Publication'}
            </div>
            <p className="text-slate-400">
              Live turnout updates automatically while voting and physical ballot reconciliation are in progress.
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            <h2 className="text-2xl font-bold text-amber-400">Official Published Results</h2>
            <div className="space-y-4">
              {data.results.map((cand, idx) => {
                const pct =
                  data.turnout.combinedVotes > 0
                    ? ((cand.combined_votes / data.turnout.combinedVotes) * 100).toFixed(1)
                    : '0.0';
                const barWidth = Math.round((cand.combined_votes / maxVotes) * 100);
                return (
                  <div key={cand.id} className="space-y-1.5">
                    <div className="flex justify-between items-baseline">
                      <span className="text-xl font-bold text-white">
                        #{idx + 1} {cand.full_name}
                      </span>
                      <span className="text-lg font-semibold text-slate-300">
                        {cand.combined_votes} votes ({pct}%) —{' '}
                        <span className="text-sky-400 text-sm">{cand.online_votes} online</span> +{' '}
                        <span className="text-amber-400 text-sm">{cand.onsite_votes} on-site</span>
                      </span>
                    </div>
                    <div className="w-full h-4 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                      <div
                        className="h-full bg-gradient-to-r from-sky-500 to-amber-400 transition-all duration-500"
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      <footer className="mt-6 flex justify-between text-xs text-slate-500">
        <span>Yotor General Assembly Hybrid Election System</span>
        <span>Server Sync: {new Date(data.serverTime).toLocaleTimeString()}</span>
      </footer>
    </main>
  );
}