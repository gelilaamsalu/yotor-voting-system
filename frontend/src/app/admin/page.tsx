'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';

interface Election {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  status: 'DRAFT' | 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'PUBLISHED';
  published_at: string | null;
}

interface Candidate {
  id: string;
  full_name: string;
  display_order: number;
  is_active: boolean;
  online_votes: number;
  onsite_votes: number;
  combined_votes: number;
}

interface ElectionDetail {
  election: Election;
  candidates: Candidate[];
  stats: {
    eligible_remote_voters: number;
    remote_ballots_cast: number;
    onsite_votes_recorded: number;
  };
}

interface ImportedVoter {
  userId: string;
  fullName: string;
  email: string;
  memberCode: string | null;
  canVoteOnline: boolean;
  activationToken?: string;
}

interface ManualEntry {
  id: string;
  batch_reference: string;
  entry_type: 'BATCH' | 'CORRECTION';
  vote_delta: number;
  reason: string | null;
  candidate_name: string;
  entered_by_name: string;
  entered_at: string;
  corrects_batch_id?: string | null;
  candidate_id?: string;
}

const NEXT_STATUS: Record<string, Array<'SCHEDULED' | 'OPEN' | 'CLOSED' | 'PUBLISHED'>> = {
  DRAFT: ['SCHEDULED', 'OPEN'],
  SCHEDULED: ['OPEN'],
  OPEN: ['CLOSED'],
  CLOSED: ['PUBLISHED'],
  PUBLISHED: [],
};

// <input type="datetime-local"> expects LOCAL time as YYYY-MM-DDTHH:MM (toISOString() would give UTC).
function toLocalInput(iso: string | Date): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function AdminConsolePage() {
  const router = useRouter();
  const [elections, setElections] = useState<Election[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<ElectionDetail | null>(null);
  const [ledger, setLedger] = useState<ManualEntry[]>([]);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // Create Election Form
  const [title, setTitle] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');

  // Add Candidate Form
  const [candName, setCandName] = useState('');
  const [candOrder, setCandOrder] = useState(1);

  // XLSX Upload State
  const [xlsxFile, setXlsxFile] = useState<File | null>(null);
  const [importedVoters, setImportedVoters] = useState<ImportedVoter[]>([]);
  const [importErrors, setImportErrors] = useState<Array<{ row: number; email?: string; reason: string }>>([]);

  // Manual Votes Form
  const [mvCandidateId, setMvCandidateId] = useState('');
  const [mvBatchRef, setMvBatchRef] = useState('');
  const [mvType, setMvType] = useState<'BATCH' | 'CORRECTION'>('BATCH');
  const [mvDelta, setMvDelta] = useState<string>('1');
  const [mvReason, setMvReason] = useState('');
  const [mvCorrects, setMvCorrects] = useState('');

  // Schedule editor (local time)
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedStart, setSchedStart] = useState('');
  const [schedEnd, setSchedEnd] = useState('');
  const [schedReason, setSchedReason] = useState('');

  async function checkAuthAndLoad() {
    const meRes = await fetch('/api/v1/auth/me');
    const meBody = await meRes.json();
    if (!meBody.data || meBody.data.role !== 'ADMIN') {
      router.push('/');
      return;
    }
    await loadElections();
  }

  async function loadElections(keepId?: string) {
    const res = await fetch('/api/v1/admin/elections');
    if (!res.ok) return;
    const body = await res.json();
    const list: Election[] = body.data || [];
    setElections(list);
    const activeId = keepId || selectedId || list[0]?.id || '';
    if (activeId) {
      setSelectedId(activeId);
      await loadDetail(activeId);
    }
  }

  async function loadDetail(id: string) {
    const [detRes, ledRes] = await Promise.all([
      fetch(`/api/v1/admin/elections/${id}`),
      fetch(`/api/v1/admin/elections/${id}/manual-votes`),
    ]);
    if (detRes.ok) {
      const detBody = await detRes.json();
      setDetail(detBody.data);
      if (detBody.data.candidates?.length > 0 && !mvCandidateId) {
        setMvCandidateId(detBody.data.candidates[0].id);
      }
    }
    if (ledRes.ok) {
      const ledBody = await ledRes.json();
      setLedger(ledBody.data || []);
    }
  }

  useEffect(() => {
    checkAuthAndLoad();
    // Set default schedule window (now -> +2 hours) for convenience
    const now = new Date();
    const twoHours = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    setStartsAt(toLocalInput(now));
    setEndsAt(toLocalInput(twoHours));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleCreateElection(e: React.FormEvent) {
    e.preventDefault();
    setBanner(null);
    const res = await fetch('/api/v1/admin/elections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Failed to create election' });
      return;
    }
    setTitle('');
    setBanner({ type: 'ok', msg: `Election "${body.data.title}" created.` });
    await loadElections(body.data.id);
  }

  async function handleAddCandidate(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId) return;
    setBanner(null);
    const res = await fetch(`/api/v1/admin/elections/${selectedId}/candidates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: candName, displayOrder: Number(candOrder) }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Failed to add candidate' });
      return;
    }
    setCandName('');
    setCandOrder((prev) => prev + 1);
    setBanner({ type: 'ok', msg: `Candidate "${body.data.full_name}" added.` });
    await loadDetail(selectedId);
  }

  async function handleTransition(targetStatus: 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'PUBLISHED') {
    if (!selectedId) return;
    setBanner(null);
    // BR-09: publishing needs the admin's explicit confirmation that the physical tally is reconciled.
    if (
      targetStatus === 'PUBLISHED' &&
      !window.confirm('Confirm the physical ballot tally has been reconciled. Publishing makes candidate totals public and cannot be undone.')
    ) {
      return;
    }
    const res = await fetch(`/api/v1/admin/elections/${selectedId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: targetStatus, reconciled: targetStatus === 'PUBLISHED' ? true : undefined }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Status transition failed' });
      return;
    }
    setBanner({ type: 'ok', msg: `Election status updated to ${targetStatus}.` });
    await loadElections(selectedId);
  }

  function handleChangeSchedule() {
    if (!detail) return;
    setSchedStart(toLocalInput(detail.election.starts_at));
    setSchedEnd(toLocalInput(detail.election.ends_at));
    setSchedReason('');
    setBanner(null);
    setSchedOpen(true);
  }

  async function handleSaveSchedule(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId) return;
    const start = new Date(schedStart);
    const end = new Date(schedEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      setBanner({ type: 'err', msg: 'Choose a valid start and end time.' });
      return;
    }
    if (end <= start) {
      setBanner({ type: 'err', msg: 'The end time must be after the start time.' });
      return;
    }
    if (schedReason.trim().length < 3) {
      setBanner({ type: 'err', msg: 'Please give a reason (at least 3 characters).' });
      return;
    }
    setBanner(null);
    const res = await fetch(`/api/v1/admin/elections/${selectedId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        reason: schedReason.trim(),
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Schedule change failed' });
      return;
    }
    setSchedOpen(false);
    setBanner({ type: 'ok', msg: 'Schedule updated; public displays refresh automatically.' });
    await loadElections(selectedId);
  }

  async function handleImportVoters(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId || !xlsxFile) return;
    setBanner(null);
    const formData = new FormData();
    formData.append('file', xlsxFile);

    const res = await fetch(`/api/v1/admin/elections/${selectedId}/voters/import`, {
      method: 'POST',
      body: formData,
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'XLSX import failed' });
      return;
    }
    setImportedVoters(body.data.voters || []);
    setImportErrors(body.data.errors || []);
    setBanner({
      type: 'ok',
      msg: `Imported ${body.data.importedCount} voter(s) with ${body.data.errorCount} row error(s).`,
    });
    await loadDetail(selectedId);
  }

  async function handleSendInvitations() {
    if (!selectedId) return;
    setBanner(null);
    const res = await fetch(`/api/v1/admin/elections/${selectedId}/invitations`, { method: 'POST' });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Could not issue invitations' });
      return;
    }
    const d = body.data;
    setBanner({
      type: 'ok',
      msg: d.emailConfigured
        ? `Invitations emailed: ${d.emailed} of ${d.issuedCount}${d.failed.length ? `; ${d.failed.length} failed (links shown below)` : ''}.`
        : `${d.issuedCount} new activation links issued (email is not configured, copy the links below).`,
    });
    if (d.voters?.length) {
      setImportedVoters(
        d.voters.map((v: { userId: string; fullName: string; email: string; activationToken: string }) => ({
          userId: v.userId,
          fullName: v.fullName,
          email: v.email,
          memberCode: null,
          canVoteOnline: true,
          activationToken: v.activationToken,
        }))
      );
    }
  }

  async function handleRecordManualVote(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId) return;
    if (!/^-?\d+$/.test(mvDelta.trim()) || Number(mvDelta) === 0) {
      setBanner({ type: 'err', msg: 'Enter a whole number that is not zero (for a correction, a minus sign removes votes).' });
      return;
    }
    setBanner(null);
    const res = await fetch(`/api/v1/admin/elections/${selectedId}/manual-votes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidateId: mvCandidateId,
        batchReference: mvBatchRef,
        entryType: mvType,
        voteDelta: Number(mvDelta),
        reason: mvReason || undefined,
        correctsBatchId: mvType === 'CORRECTION' ? mvCorrects || undefined : undefined,
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner({ type: 'err', msg: body.error?.message || 'Failed to record manual votes' });
      return;
    }
    setMvBatchRef('');
    setMvReason('');
    setMvCorrects('');
    const shown = Number(mvDelta);
    setBanner({ type: 'ok', msg: `Recorded ${mvType} (${shown > 0 ? `+${shown}` : shown} votes).` });
    await loadDetail(selectedId);
  }

  async function handleLogout() {
    await fetch('/api/v1/auth/logout', { method: 'POST' });
    router.push('/');
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">
            Yotor General Assembly
          </span>
          <h1 className="text-xl font-bold text-white">Election Administration Console</h1>
        </div>

        <div className="flex items-center gap-3">
          {selectedId && (
            <>
              <Link
                href={`/public/${selectedId}`}
                target="_blank"
                className="px-3.5 py-2 rounded-lg bg-sky-500/10 border border-sky-500/30 text-sky-300 text-sm font-medium hover:bg-sky-500/20"
              >
                Open 16:9 Hall Screen ↗
              </Link>
              <a
                href={`/api/v1/admin/elections/${selectedId}/report.xlsx`}
                className="px-3.5 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-sm font-medium hover:bg-emerald-500/20"
              >
                Export .XLSX Report
              </a>
            </>
          )}
          <button
            onClick={handleLogout}
            className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm cursor-pointer"
          >
            Sign Out
          </button>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-6 space-y-6">
        {banner && (
          <div
            className={`p-4 rounded-xl border text-sm ${
              banner.type === 'ok'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-red-500/10 border-red-500/30 text-red-300'
            }`}
          >
            {banner.msg}
          </div>
        )}

        {/* Top Row: Election Selector & Create New Election */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
            <h2 className="text-lg font-semibold text-white">1. Active Election & Lifecycle</h2>
            {elections.length > 0 ? (
              <div>
                <label className="block text-xs uppercase text-slate-400 mb-1">Select Election</label>
                <select
                  value={selectedId}
                  onChange={(e) => {
                    setSelectedId(e.target.value);
                    loadDetail(e.target.value);
                  }}
                  className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-white"
                >
                  {elections.map((el) => (
                    <option key={el.id} value={el.id}>
                      {el.title} [{el.status}]
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <p className="text-sm text-slate-400">No elections created yet. Create one on the right.</p>
            )}

            {detail && (
              <div className="pt-2 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-950 p-4 rounded-xl border border-slate-800">
                  <div>
                    <div className="text-xs text-slate-400">Current State</div>
                    <div className="text-lg font-bold text-amber-400">{detail.election.status}</div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(NEXT_STATUS[detail.election.status] || []).map((st) => (
                      <button
                        key={st}
                        onClick={() => handleTransition(st)}
                        className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
                      >
                        Advance to {st}
                      </button>
                    ))}
                    {['DRAFT', 'SCHEDULED', 'OPEN'].includes(detail.election.status) && (
                      <button
                        onClick={handleChangeSchedule}
                        className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm cursor-pointer"
                      >
                        {detail.election.status === 'OPEN' ? 'Extend End Time' : 'Change Schedule'}
                      </button>
                    )}
                  </div>
                  {schedOpen && (
                    <form
                      onSubmit={handleSaveSchedule}
                      className="mt-3 p-3 rounded-lg bg-slate-950 border border-slate-700 space-y-3"
                    >
                      <div className="text-xs text-slate-400">Times are in your local time zone.</div>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="text-xs text-slate-400">
                          Starts
                          <input
                            type="datetime-local"
                            required
                            value={schedStart}
                            disabled={detail.election.status === 'OPEN'}
                            onChange={(e) => setSchedStart(e.target.value)}
                            className="mt-1 w-full px-2 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white text-sm disabled:opacity-50"
                          />
                        </label>
                        <label className="text-xs text-slate-400">
                          Ends
                          <input
                            type="datetime-local"
                            required
                            value={schedEnd}
                            onChange={(e) => setSchedEnd(e.target.value)}
                            className="mt-1 w-full px-2 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white text-sm"
                          />
                        </label>
                      </div>
                      <input
                        type="text"
                        required
                        placeholder="Reason for the change (kept in the audit log)"
                        value={schedReason}
                        onChange={(e) => setSchedReason(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white text-sm"
                      />
                      <div className="flex gap-2">
                        <button
                          type="submit"
                          className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
                        >
                          Save Schedule
                        </button>
                        <button
                          type="button"
                          onClick={() => setSchedOpen(false)}
                          className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800">
                    <div className="text-xs text-slate-400">Eligible Remote</div>
                    <div className="text-xl font-bold text-white">{detail.stats.eligible_remote_voters}</div>
                  </div>
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800">
                    <div className="text-xs text-slate-400">Online Cast</div>
                    <div className="text-xl font-bold text-sky-400">{detail.stats.remote_ballots_cast}</div>
                  </div>
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800">
                    <div className="text-xs text-slate-400">On-Site Physical</div>
                    <div className="text-xl font-bold text-amber-400">{detail.stats.onsite_votes_recorded}</div>
                  </div>
                </div>
              </div>
            )}
          </section>

          <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
            <h2 className="text-lg font-semibold text-white mb-4">Create New Election</h2>
            <form onSubmit={handleCreateElection} className="space-y-3">
              <div>
                <label className="block text-xs uppercase text-slate-400 mb-1">Assembly Election Title</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="2026 Board of Directors Election"
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs uppercase text-slate-400 mb-1">Starts At (Local)</label>
                  <input
                    type="datetime-local"
                    required
                    value={startsAt}
                    onChange={(e) => setStartsAt(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs uppercase text-slate-400 mb-1">Ends At (Local)</label>
                  <input
                    type="datetime-local"
                    required
                    value={endsAt}
                    onChange={(e) => setEndsAt(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-sm cursor-pointer"
              >
                Create Draft Election
              </button>
            </form>
          </section>
        </div>

        {detail && (
          <>
            {/* Second Row: Candidates & XLSX Voter Import */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
                <h2 className="text-lg font-semibold text-white">2. Candidates & Live Tallies</h2>
                {['DRAFT', 'SCHEDULED'].includes(detail.election.status) && (
                  <form onSubmit={handleAddCandidate} className="flex gap-2">
                    <input
                      type="text"
                      required
                      value={candName}
                      onChange={(e) => setCandName(e.target.value)}
                      placeholder="Candidate full name"
                      className="flex-1 px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                    />
                    <input
                      type="number"
                      value={candOrder}
                      onChange={(e) => setCandOrder(Number(e.target.value))}
                      className="w-20 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                      title="Ballot display order"
                    />
                    <button
                      type="submit"
                      className="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-sm cursor-pointer"
                    >
                      Add
                    </button>
                  </form>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="text-xs uppercase text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2">#</th>
                        <th className="py-2">Candidate</th>
                        <th className="py-2 text-right">Online</th>
                        <th className="py-2 text-right">On-Site</th>
                        <th className="py-2 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {detail.candidates.map((c) => (
                        <tr key={c.id}>
                          <td className="py-2.5 text-slate-400">{c.display_order}</td>
                          <td className="py-2.5 font-medium text-white">{c.full_name}</td>
                          <td className="py-2.5 text-right text-sky-400">{c.online_votes}</td>
                          <td className="py-2.5 text-right text-amber-400">{c.onsite_votes}</td>
                          <td className="py-2.5 text-right font-bold text-white">{c.combined_votes}</td>
                        </tr>
                      ))}
                      {detail.candidates.length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-4 text-center text-slate-500">
                            No candidates added yet (minimum 2 required before opening).
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
                <h2 className="text-lg font-semibold text-white">3. Import Eligible Remote Voters (.XLSX)</h2>
                <p className="text-xs text-slate-400">
                  Required columns: <code className="text-amber-300">full_name</code>,{' '}
                  <code className="text-amber-300">email</code>. Optional:{' '}
                  <code className="text-slate-300">member_code</code>,{' '}
                  <code className="text-slate-300">can_vote_online</code>.
                </p>

                <form onSubmit={handleImportVoters} className="flex flex-wrap items-center gap-3">
                  <input
                    type="file"
                    accept=".xlsx"
                    required
                    onChange={(e) => setXlsxFile(e.target.files?.[0] || null)}
                    className="text-sm text-slate-300 file:mr-3 file:py-2 file:px-3.5 file:rounded-lg file:border-0 file:bg-slate-800 file:text-white hover:file:bg-slate-700"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
                  >
                    Upload & Generate Links
                  </button>
                  <button
                    type="button"
                    onClick={handleSendInvitations}
                    className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-sm cursor-pointer"
                  >
                    Send / Resend Invitations
                  </button>
                </form>

                {importErrors.length > 0 && (
                  <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300 space-y-1">
                    <div className="font-semibold">Row Errors:</div>
                    {importErrors.map((err, i) => (
                      <div key={i}>
                        Row {err.row} ({err.email || 'no email'}): {err.reason}
                      </div>
                    ))}
                  </div>
                )}

                {importedVoters.length > 0 && (
                  <div className="max-h-56 overflow-y-auto border border-slate-800 rounded-xl divide-y divide-slate-800">
                    {importedVoters.map((v) => (
                      <div key={v.userId} className="p-3 text-xs flex items-center justify-between gap-2 bg-slate-950">
                        <div>
                          <div className="font-semibold text-white">
                            {v.fullName} <span className="text-slate-400">({v.email})</span>
                          </div>
                          {v.activationToken ? (
                            <div className="text-amber-400 font-mono mt-1 break-all">
                              {origin}/activate?token={v.activationToken}
                            </div>
                          ) : (
                            <div className="text-emerald-400 mt-0.5">Already Activated</div>
                          )}
                        </div>
                        {v.activationToken && (
                          <button
                            type="button"
                            onClick={() =>
                              navigator.clipboard.writeText(`${origin}/activate?token=${v.activationToken}`)
                            }
                            className="px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-white shrink-0 cursor-pointer"
                          >
                            Copy Link
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* Third Row: Manual Physical Ballot Ledger */}
            <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <h2 className="text-lg font-semibold text-white">4. Physical On-Site Ballot Batches & Signed Corrections</h2>
              <form onSubmit={handleRecordManualVote} className="grid grid-cols-1 md:grid-cols-6 gap-3">
                <select
                  required
                  value={mvCandidateId}
                  onChange={(e) => setMvCandidateId(e.target.value)}
                  className="md:col-span-2 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                >
                  <option value="">Select candidate...</option>
                  {detail.candidates.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.full_name}
                    </option>
                  ))}
                </select>

                <input
                  type="text"
                  required
                  value={mvBatchRef}
                  onChange={(e) => setMvBatchRef(e.target.value)}
                  placeholder={
                    mvType === 'CORRECTION'
                      ? 'NEW unique ref for this correction (e.g. CORR-BOX-A-01-1)'
                      : 'Batch Ref (e.g. BOX-A-01)'
                  }
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                />

                <select
                  value={mvType}
                  onChange={(e) => setMvType(e.target.value as 'BATCH' | 'CORRECTION')}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                >
                  <option value="BATCH">BATCH (+)</option>
                  <option value="CORRECTION">CORRECTION (+/-)</option>
                </select>

                {mvType === 'CORRECTION' && (
                  <select
                    required
                    value={mvCorrects}
                    onChange={(e) => {
                      setMvCorrects(e.target.value);
                      const orig = ledger.find((m) => m.id === e.target.value);
                      if (orig?.candidate_id) setMvCandidateId(orig.candidate_id);
                    }}
                    className="md:col-span-3 px-3 py-2 rounded-lg bg-slate-950 border border-amber-500/50 text-white text-sm"
                  >
                    <option value="">Original batch to correct...</option>
                    {ledger
                      .filter((m) => m.entry_type === 'BATCH')
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.batch_reference} — {m.candidate_name} (+{m.vote_delta})
                        </option>
                      ))}
                  </select>
                )}

                {mvType === 'CORRECTION' && (
                  <p className="md:col-span-3 text-xs text-amber-300">
                    Enter the CHANGE, not the new total: to go from 20 to 18 type -2. Every correction needs its own new
                    Batch Ref, and entries are never deleted, only offset by another correction.
                  </p>
                )}

                <input
                  type="number"
                  required
                  value={mvDelta}
                  onChange={(e) => setMvDelta(e.target.value)}
                  placeholder={
                    mvType === 'CORRECTION'
                      ? 'CHANGE in votes (-2 removes 2, 3 adds 3)'
                      : 'Votes counted in this batch (e.g. 20)'
                  }
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white text-sm"
                />

                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
                >
                  Record Entry
                </button>

                {mvType === 'CORRECTION' && (
                  <input
                    type="text"
                    required
                    value={mvReason}
                    onChange={(e) => setMvReason(e.target.value)}
                    placeholder="Mandatory audit reason for correction..."
                    className="md:col-span-6 px-3 py-2 rounded-lg bg-slate-950 border border-amber-500/50 text-white text-sm"
                  />
                )}
              </form>

              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="text-xs uppercase text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2">Batch Ref</th>
                      <th className="py-2">Type</th>
                      <th className="py-2">Candidate</th>
                      <th className="py-2 text-right">Delta</th>
                      <th className="py-2">Reason</th>
                      <th className="py-2">Recorded By</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {ledger.map((m) => (
                      <tr key={m.id}>
                        <td className="py-2 font-mono text-xs text-slate-300">{m.batch_reference}</td>
                        <td className="py-2">
                          <span
                            className={`px-2 py-0.5 rounded text-xs font-semibold ${
                              m.entry_type === 'BATCH'
                                ? 'bg-sky-500/10 text-sky-300'
                                : 'bg-amber-500/10 text-amber-300'
                            }`}
                          >
                            {m.entry_type}
                          </span>
                        </td>
                        <td className="py-2 text-white">{m.candidate_name}</td>
                        <td className="py-2 text-right font-bold text-white">
                          {m.vote_delta > 0 ? `+${m.vote_delta}` : m.vote_delta}
                        </td>
                        <td className="py-2 text-slate-400 text-xs">{m.reason || '—'}</td>
                        <td className="py-2 text-slate-400 text-xs">{m.entered_by_name}</td>
                      </tr>
                    ))}
                    {ledger.length === 0 && (
                      <tr>
                        <td colSpan={6} className="py-4 text-center text-slate-500">
                          No physical ballot batches recorded yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  );
}