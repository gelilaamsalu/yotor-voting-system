'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';

interface AssignedElection {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  status: string;
  can_vote_online: boolean;
  has_voted: boolean;
  cast_at: string | null;
}

interface BallotData {
  serverTime: string;
  election: {
    id: string;
    title: string;
    startsAt: string;
    endsAt: string;
    status: string;
  };
  hasVoted: boolean;
  castAt: string | null;
  candidates: Array<{ id: string; full_name: string; display_order: number }>;
}

export default function VoterPortalPage() {
  const router = useRouter();
  const [voterName, setVoterName] = useState('');
  const [elections, setElections] = useState<AssignedElection[]>([]);
  const [activeElectionId, setActiveElectionId] = useState('');
  const [ballot, setBallot] = useState<BallotData | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [receiptTime, setReceiptTime] = useState('');

  async function init() {
    const meRes = await fetch('/api/v1/auth/me');
    const meBody = await meRes.json();
    if (!meBody.data || meBody.data.role !== 'VOTER') {
      router.push('/');
      return;
    }
    setVoterName(meBody.data.fullName);

    const elRes = await fetch('/api/v1/voter/elections');
    if (elRes.ok) {
      const elBody = await elRes.json();
      const list: AssignedElection[] = elBody.data.elections || [];
      setElections(list);
      if (list.length > 0) {
        setActiveElectionId(list[0].id);
        await loadBallot(list[0].id);
      }
    }
  }

  async function loadBallot(id: string) {
    setError('');
    const res = await fetch(`/api/v1/voter/elections/${id}/ballot`);
    const body = await res.json();
    if (!res.ok) {
      setError(body.error?.message || 'Unable to load ballot');
      setBallot(null);
      return;
    }
    setBallot(body.data);
    if (body.data.castAt) setReceiptTime(body.data.castAt);
  }

  useEffect(() => {
    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submitVote() {
    if (!activeElectionId || !selectedCandidate) return;
    setSubmitting(true);
    setError('');

    const res = await fetch(`/api/v1/voter/elections/${activeElectionId}/ballot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: selectedCandidate }),
    });
    const body = await res.json();
    setSubmitting(false);
    setConfirmOpen(false);

    if (!res.ok) {
      setError(body.error?.message || 'Could not submit vote');
      return;
    }

    setReceiptTime(body.data.castAt);
    await loadBallot(activeElectionId);
  }

  async function handleLogout() {
    await fetch('/api/v1/auth/logout', { method: 'POST' });
    router.push('/');
  }

  const chosenCandidateName =
    ballot?.candidates.find((c) => c.id === selectedCandidate)?.full_name || '';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 px-6 py-4 flex items-center justify-between">
        <div>
          <span className="text-xs font-semibold uppercase tracking-wider text-sky-400">
            Secret Remote Ballot
          </span>
          <h1 className="text-lg font-bold text-white">Welcome, {voterName}</h1>
        </div>
        <button
          onClick={handleLogout}
          className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm text-slate-200 cursor-pointer"
        >
          Sign Out
        </button>
      </header>

      <main className="max-w-2xl mx-auto p-6 space-y-6">
        {elections.length > 1 && (
          <select
            value={activeElectionId}
            onChange={(e) => {
              setActiveElectionId(e.target.value);
              loadBallot(e.target.value);
            }}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white"
          >
            {elections.map((el) => (
              <option key={el.id} value={el.id}>
                {el.title} ({el.status})
              </option>
            ))}
          </select>
        )}

        {error && (
          <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-sm">
            {error}
          </div>
        )}

        {!ballot && !error && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center text-slate-400">
            No active election ballot is currently assigned to your account.
          </div>
        )}

        {ballot && (
          <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6 sm:p-8 space-y-6 shadow-xl">
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-800 pb-4">
              <div>
                <h2 className="text-xl font-bold text-white">{ballot.election.title}</h2>
                <p className="text-xs text-slate-400 mt-1">
                  Window: {new Date(ballot.election.startsAt).toLocaleString()} —{' '}
                  {new Date(ballot.election.endsAt).toLocaleString()}
                </p>
              </div>
              <span className="px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20">
                {ballot.election.status}
              </span>
            </div>

            {ballot.hasVoted || receiptTime ? (
              <div className="p-6 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-3">
                <div className="text-lg font-bold text-emerald-300">✓ Your Ballot Has Been Recorded</div>
                <p className="text-sm text-slate-300">
                  Participation timestamp:{' '}
                  <span className="font-mono text-white">
                    {new Date(receiptTime || ballot.castAt!).toLocaleString()}
                  </span>
                </p>
                <p className="text-xs text-slate-400">
                  To protect ballot secrecy, your candidate choice is stored anonymously without any link to your identity.
                </p>
                <div className="pt-2">
                  <Link
                    href={`/public/${ballot.election.id}`}
                    className="inline-block px-4 py-2 rounded-lg bg-sky-500 text-slate-950 font-semibold text-sm"
                  >
                    View Live Turnout & Results Screen →
                  </Link>
                </div>
              </div>
            ) : ballot.election.status !== 'OPEN' ? (
              <div className="p-6 rounded-xl bg-slate-950 border border-slate-800 text-center space-y-2">
                <div className="font-semibold text-amber-400">
                  Voting is currently {ballot.election.status.toLowerCase()}.
                </div>
                <p className="text-sm text-slate-400">
                  Your official ballot will unlock automatically as soon as the Election Administrator opens voting.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-sm text-slate-300">
                  Select <strong>one</strong> candidate below. Once submitted, your vote is final and cannot be changed.
                </p>

                <div className="space-y-2.5">
                  {ballot.candidates.map((cand) => {
                    const checked = selectedCandidate === cand.id;
                    return (
                      <label
                        key={cand.id}
                        className={`flex items-center justify-between p-4 rounded-xl border cursor-pointer transition ${
                          checked
                            ? 'bg-sky-500/10 border-sky-400 text-white'
                            : 'bg-slate-950 border-slate-800 text-slate-200 hover:border-slate-700'
                        }`}
                      >
                        <span className="font-semibold text-base">{cand.full_name}</span>
                        <input
                          type="radio"
                          name="candidate"
                          value={cand.id}
                          checked={checked}
                          onChange={() => setSelectedCandidate(cand.id)}
                          className="h-5 w-5 accent-sky-400"
                        />
                      </label>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={!selectedCandidate}
                  onClick={() => setConfirmOpen(true)}
                  className="w-full py-3 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-40 text-slate-950 font-bold text-base transition cursor-pointer"
                >
                  Review & Cast Secret Ballot
                </button>
              </div>
            )}
          </section>
        )}

        {/* Confirmation Modal */}
        {confirmOpen && (
          <div className="fixed inset-0 bg-black/75 flex items-center justify-center p-4 z-50">
            <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">
              <h3 className="text-lg font-bold text-white">Confirm Final Ballot</h3>
              <p className="text-sm text-slate-300">
                You are casting your secret vote for{' '}
                <span className="font-bold text-amber-400">{chosenCandidateName}</span>. This action cannot be undone.
              </p>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setConfirmOpen(false)}
                  className="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 text-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={submitVote}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-sm cursor-pointer"
                >
                  {submitting ? 'Submitting...' : 'Confirm & Submit Vote'}
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}