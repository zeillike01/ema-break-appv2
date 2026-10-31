import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { cn } from "@/lib/utils";
import { KeyRound, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";

const DAY_MS = 24 * 60 * 60 * 1000;
/** MEXC opens renewal 5 days before expiry. */
const RENEW_WINDOW_DAYS = 5;
/** Quiet heads-up window; beyond this the banner stays out of the way. */
const WATCH_WINDOW_DAYS = 14;

/**
 * KeyExpiryBanner — the MEXC API key's renewal clock.
 *
 * Rendered from WorkspaceHeader, so it appears on every workspace page (paper
 * and live) without any page having to opt in. It reads ONE record
 * (convex/opsState.ts) and counts down from the stored date, so the reminder
 * survives closed tabs: the date is a property of the deployment, not of a
 * browser session.
 *
 * Three states, and the difference matters:
 *   watch    — ≤14 days. Amber, informational.
 *   critical — ≤5 days, MEXC's renewal window is open. Red, actionable.
 *   expired  — the live book can no longer sign a request.
 *
 * The button applies the exchange's rule (+90 days from the current expiry)
 * rather than asking for a new date, because that is exactly what
 * MEXC → My API Key → Action → Renew does.
 */
export function KeyExpiryBanner() {
  const state = useQuery(api.opsState.getOpsState, {});
  const markRenewed = useMutation(api.opsState.markMexcKeyRenewed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The clock starts from the query's server timestamp (no impure read during
  // render, and no setState in the effect body), then ticks from the interval
  // callback so a tab left open across midnight flips the countdown without a
  // reload. Until the first tick the server's `now` is the clock.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const expiresAt = state?.mexcKeyExpiresAt ?? null;
  const clock = now ?? state?.now ?? null;
  if (!expiresAt || clock === null) return null;

  const daysLeft = Math.ceil((expiresAt - clock) / DAY_MS);
  if (daysLeft > WATCH_WINDOW_DAYS) return null;

  const expired = daysLeft <= 0;
  const critical = !expired && daysLeft <= RENEW_WINDOW_DAYS;
  const expiryDate = new Date(expiresAt).toISOString().slice(0, 10);

  const tone = expired
    ? "border-rose-400/80 bg-rose-100/90 text-rose-900"
    : critical
      ? "border-rose-300/70 bg-rose-50/85 text-rose-900"
      : "border-amber-300/60 bg-amber-50/80 text-amber-900";

  const handleRenewed = async () => {
    setBusy(true);
    setError(null);
    try {
      await markRenewed({});
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not record the renewal",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={cn(
        "mb-4 flex flex-col gap-3 rounded-2xl border px-4 py-3 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-xl sm:flex-row sm:items-center sm:justify-between",
        tone,
      )}
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-xl border border-current/20 bg-white/60">
          {expired || critical ? (
            <ShieldAlert className="size-4" />
          ) : (
            <KeyRound className="size-4" />
          )}
        </span>
        <div className="min-w-0">
          <p className="text-xs font-bold tracking-tight">
            {expired
              ? "MEXC API key has expired — the live book cannot sign requests"
              : `MEXC API key expires in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`}
          </p>
          <p className="mt-0.5 text-[11px] font-medium leading-relaxed opacity-80">
            {expiryDate} UTC · renew at MEXC → My API Key → Action → Renew
            (opens 5 days before expiry, adds 90 days). After renewing, roll the
            clock here.
          </p>
          {error && (
            <p className="mt-1 text-[11px] font-semibold text-rose-700">
              {error}
            </p>
          )}
        </div>
      </div>

      <button
        onClick={handleRenewed}
        disabled={busy}
        className={cn(
          "shrink-0 rounded-xl border border-current/25 bg-white/80 px-3 py-1.5 text-[11px] font-bold tracking-tight transition-all hover:bg-white",
          busy && "cursor-wait opacity-60",
        )}
      >
        {busy ? "Saving…" : "Renewed at MEXC · add 90 days"}
      </button>
    </div>
  );
}
