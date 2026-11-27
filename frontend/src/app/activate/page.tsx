'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';

function ActivateForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [token, setToken] = useState(searchParams.get('token') || '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleActivate(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch('/api/v1/auth/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim(), password }),
      });
      const body = await res.json();

      if (!res.ok) {
        setError(body.error?.message || 'Activation failed');
        setLoading(false);
        return;
      }

      router.push('/vote');
    } catch {
      setError('Network error while activating account.');
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleActivate} className="space-y-4">
      {error && (
        <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-sm">
          {error}
        </div>
      )}

      <div>
        <label className="block text-xs font-medium uppercase tracking-wider text-slate-400 mb-1.5">
          Single-Use Activation Token
        </label>
        <input
          type="text"
          required
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Paste your activation token"
          className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono text-sm focus:outline-none focus:border-amber-500"
        />
      </div>

      <div>
        <label className="block text-xs font-medium uppercase tracking-wider text-slate-400 mb-1.5">
          Create Password (Min 8 Characters)
        </label>
        <input
          type="password"
          required
          minLength={8}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="••••••••"
          className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-amber-500"
        />
      </div>

      <div>
        <label className="block text-xs font-medium uppercase tracking-wider text-slate-400 mb-1.5">
          Confirm Password
        </label>
        <input
          type="password"
          required
          minLength={8}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder="••••••••"
          className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-amber-500"
        />
      </div>

      <button
        type="submit"
        disabled={loading}
        className="w-full py-2.5 px-4 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-semibold transition cursor-pointer"
      >
        {loading ? 'Activating...' : 'Activate & Enter Voting Portal'}
      </button>
    </form>
  );
}

export default function ActivatePage() {
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-2xl">
        <div className="mb-6">
          <span className="inline-block px-3 py-1 text-xs font-semibold tracking-wider uppercase rounded-full bg-sky-500/10 text-sky-400 border border-sky-500/20">
            Delegate Onboarding
          </span>
          <h1 className="text-2xl font-bold mt-3 text-white">Activate Voter Account</h1>
          <p className="text-sm text-slate-400 mt-1">
            Enter your single-use token from the General Assembly Secretariat to set your password.
          </p>
        </div>

        <Suspense fallback={<p className="text-sm text-slate-400">Loading activation form...</p>}>
          <ActivateForm />
        </Suspense>

        <div className="mt-6 pt-5 border-t border-slate-800 text-center text-sm">
          <Link href="/" className="text-slate-400 hover:text-white">
            ← Back to Sign In
          </Link>
        </div>
      </div>
    </main>
  );
}