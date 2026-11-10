/**
 * DOWN-BLOCK forward test — the live record of what the macro veto refused.
 *
 * The BTC 4h DOWN-BLOCK refuses BOTH sides in a down regime, and it fires
 * BEFORE the SHORT flow gate, so most SHORT refusals would have died one step
 * later anyway (the flow gate is short-only — LONG refusals never meet it, so
 * the flow split below is SHORT-only). This card prices each cohort with the
 * pre-registered bracket (1.5% stop, 1R target, 16-bar / 4h window, first
 * touch, stop wins ties), so "does the block help?" is answered by the forward
 * record instead of by the backtest that wired it.
 *
 * SCOPE, stated on the card because it changes what the numbers mean: these are
 * the PAPER scan's refusals (the live book writes no rejection rows) and only
 * the candidates that reached the decision log — so it under-counts what the
 * block actually refused. `n` also counts correlated rows: one broad selloff
 * refuses every coin at once, which is why the card shows the bucket count and
 * the per-bucket (cluster) mean next to the row-weighted one.
 *
 * Record only: nothing here feeds a gate, a size or an entry.
 *
 * THE ONE CONTROL ON THIS CARD (2026-11-07) is the gate's own on/off switch, not
 * a part of the record: it writes the shared `btcRegimeDownBlock` config value
 * (one value, both books — the live view overlays the paper row's gates), so an
 * operator can run the block disabled for a measured stretch without touching
 * `strategyEngine:updateConfig` from a terminal. Two clicks, because a single
 * stray tap on a veto that guards a live book is not a recoverable accident.
 */
import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Chip, pht } from "@/components/ui-kit";
import { cn } from "@/lib/utils";
import { ShieldQuestion } from "lucide-react";

interface Cohort {
  n: number;
  wins: number;
  losses: number;
  timeouts: number;
  winRate: number | null;
  netR: number;
  meanR: number | null;
  medMfePct: number | null;
  medMaePct: number | null;
  buckets: number;
  meanRCluster: number | null;
}

interface RecentRow {
  _id: string;
  pair: string;
  side: string;
  signalBarClose: number;
  decisionAt: number;
  status: string;
  result: string | null;
  r: number | null;
  mfePct: number | null;
  maePct: number | null;
  entryPx: number | null;
  shortScore: number;
  flowBias: number;
}

/**
 * One fine-tune cut: a band of the regime reading, priced on both sides.
 *
 * These are the axes the 2026-10-28 replay left standing — depth into the down
 * run, and the direction the slope is moving. Record-only: nothing here feeds
 * a gate.
 */
export interface DownBlockCutRow {
  band: string;
  short: Cohort;
  long: Cohort;
}

/** One 4h bucket in the deep-run slope-reversal watch. */
export interface DownBlockReversalBucket {
  bucketAt: number;
  direction: "flat" | "rising";
  n: number;
  netR: number;
  meanR: number | null;
  winRate: number;
  longN: number;
  longNetR: number;
  shortN: number;
  shortNetR: number;
  slopeDeltaPct: number | null;
  runBarsMin: number | null;
  runBarsMax: number | null;
}

/** The read-only deep-run reversal watch (server-side `getDownBlockReversals`). */
export interface DownBlockReversalState {
  window: number;
  truncated: boolean;
  firstAt: number | null;
  lastAt: number | null;
  all: Cohort;
  flat: Cohort;
  rising: Cohort;
  long: Cohort;
  short: Cohort;
  bucketCount: number;
  buckets: DownBlockReversalBucket[];
}

/** The settled record (server-side query `getDownBlockForward`). */
export interface DownBlockForwardState {
  firstAt: number | null;
  lastAt: number | null;
  truncated: boolean;
  unresolved: number;
  all: Cohort;
  shorts: Cohort;
  longs: Cohort;
  confirmed: Cohort;
  silent: Cohort;
  /** SHORT refusals on a clean tape: not extended below the EMAs, tight 4h bar. */
  antiChaseClean: Cohort;
  /** SHORT refusals chasing: already extended, or the 4h bar already wide. */
  antiChaseExtended: Cohort;
  /** Gate ON: the block vetoed these — the pre-registered cohort. */
  gateRefused?: Cohort;
  /** Gate OFF: the block WOULD have refused these; they passed and were priced. */
  gatePassed?: Cohort;
  verdict: "helping" | "costing" | "flat" | "insufficient";
  verdictConfirmed: "helping" | "costing" | "flat" | "insufficient";
  /** Depth into the down run at each refusal (starts 2026-10-28). */
  depth: DownBlockCutRow[];
  /** Slope direction at each refusal (starts 2026-10-28). */
  slope: DownBlockCutRow[];
}

/** The live tail (server-side query `getDownBlockTail`). */
export interface DownBlockTailState {
  open: number;
  openAtLeast: boolean;
  lastPrintAt: number | null;
  recent: RecentRow[];
}

/**
 * The monitor state (server-side query `getDownBlockMonitor`).
 *
 * Derived from the cached regime label, never toggled: `parked` means the label
 * is not `down`, so nothing is scanned and nothing is recorded — the down-block
 * record resumes by itself on the next down bar.
 */
export interface DownBlockMonitorState {
  state: "active" | "draining" | "parked" | "stale";
  label: string | null;
  /** The cached verdict is inside the current 4h bucket — capture's own predicate. */
  regimeFresh: boolean;
  slopePct: number | null;
  runBars: number | null;
  /** EMA75 at the newest closed 4h bar. */
  ema?: number | null;
  /** Record-only EMA8 at the same bar. */
  fastEma?: number | null;
  fastEmaSlopePct?: number | null;
  fastSlowSpreadPct?: number | null;
  priceVsFastPct?: number | null;
  /** Record-only newest closed 4h bar: USD quote volume. */
  quoteVolume?: number | null;
  /** Record-only: current volume / median of the prior 20 closed 4h bars. */
  volumeRatio20?: number | null;
  /** Record-only: 0 = closed at the bar low, 1 = closed at the high. */
  closeLocation?: number | null;
  since: number | null;
  open: number;
  openAtLeast: boolean;
  lastRecordAt: number | null;
  /** Recent 4h labels, oldest → newest — the park/resume sequence. */
  runs?: Array<{ regime: string; startedAt: number; bars: number; slopePct: number }>;
}

const MONITOR_COPY: Record<DownBlockMonitorState["state"], { label: string; tone: "neutral" | "amber"; title: string }> = {
  active: {
    label: "collecting",
    tone: "neutral",
    title: "BTC is in a down regime — refusals are being scanned and recorded",
  },
  draining: {
    label: "draining",
    tone: "amber",
    title: "The label left down: no new refusals are scanned, and the rows already captured are settling",
  },
  parked: {
    label: "parked",
    tone: "neutral",
    title: "The label is not down, and every captured row has settled — the record resumes by itself on the next down bar",
  },
  stale: {
    label: "stale",
    tone: "amber",
    title: "The cached BTC verdict is older than the current 4h bar, so capture cannot prove the pause and is still scanning",
  },
};

const VERDICT_COPY: Record<DownBlockForwardState["verdict"], { label: string; tone: string; title: string }> = {
  helping: {
    label: "helping",
    tone: "text-emerald-600",
    title: "Negative expectancy among refused setups — the block is saving money",
  },
  costing: {
    label: "costing",
    tone: "text-rose-600",
    title: "Positive expectancy among refused setups — the block is leaving money on the table",
  },
  flat: { label: "flat", tone: "text-slate-500", title: "Expectancy inside ±0.05R — no signal either way yet" },
  insufficient: { label: "building", tone: "text-amber-600", title: "Under 30 settled setups — the record cannot say anything yet" },
};

const fmtR = (r: number | null | undefined) =>
  r == null || !Number.isFinite(r) ? "—" : `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`;

const fmtPp = (n: number | null | undefined) =>
  n == null || !Number.isFinite(n) ? "—" : `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(3)}pp`;

const compactUsd = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 2,
});

const px = (n: number) => (n >= 1000 ? n.toFixed(0) : n >= 10 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(4) : n.toPrecision(3));

const RUN_TONE: Record<string, string> = {
  down: "border-rose-300/60 bg-rose-50/70 text-rose-700",
  up: "border-emerald-300/60 bg-emerald-50/70 text-emerald-700",
  chop: "border-slate-300/60 bg-slate-50/70 text-slate-500",
};

/** Day + month in PHT — the strip's "when it began" label. */
const dayLabel = (ms: number) =>
  new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "Asia/Manila" });

function CohortRow({ label, c, strong }: { label: string; c: Cohort; strong?: boolean }) {
  return (
    <tr className="border-b border-white/40 last:border-b-0">
      <td className={cn("px-2 py-1", strong ? "font-bold text-slate-700" : "text-slate-500")}>{label}</td>
      <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">{c.n}</td>
      <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">
        {c.winRate == null ? "—" : `${Math.round(c.winRate)}%`}
      </td>
      <td
        className={cn(
          "px-2 py-1 text-right font-mono font-semibold tabular-nums",
          (c.meanR ?? 0) > 0 ? "text-rose-700" : (c.meanR ?? 0) < 0 ? "text-emerald-700" : "text-slate-500",
        )}
      >
        {fmtR(c.meanR)}
      </td>
      <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-400">{fmtR(c.netR)}</td>
      <td
        className={cn(
          "px-2 py-1 text-right font-mono tabular-nums",
          (c.meanRCluster ?? 0) > 0 ? "text-rose-700" : (c.meanRCluster ?? 0) < 0 ? "text-emerald-700" : "text-slate-500",
        )}
        title={`${c.buckets} distinct 4h bucket(s) — one market event per bucket`}
      >
        {c.meanRCluster == null ? "—" : fmtR(c.meanRCluster)}
        <span className="ml-1 text-[9px] text-slate-400">/{c.buckets}</span>
      </td>
    </tr>
  );
}

/**
 * The gate switch, plus the confirmation step — owned by the connected wrapper
 * so the pure view stays props-only (the render script mounts it without a
 * Convex client, and a missing `gate` simply renders no control).
 */
export interface DownBlockGateControl {
  /** The shared `btcRegimeDownBlock` value the engines read. */
  on: boolean;
  saving: boolean;
  error: string | null;
  armed: boolean;
  onArm: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The status chips, mounted twice: once in the header (sm and up) and once
 * under it on a phone. One component so the two can never drift apart.
 *
 * With the gate switched off the monitor chip is REPLACED, not supplemented:
 * `collecting` claims refusals are being recorded, and while nothing is vetoed
 * no refusal row can exist. The record's own state is not hidden — settled/open
 * and the verdict still render.
 */
function MonitorChips({
  monitor,
  settled,
  open,
  openAtLeast,
  verdict,
  gateOn,
}: {
  monitor?: DownBlockMonitorState | null;
  settled: number;
  open: number;
  openAtLeast: boolean;
  verdict: { label: string; tone: string; title: string };
  gateOn?: boolean;
}) {
  return (
    <>
      {gateOn === false ? (
        <Chip
          tone="amber"
          className="font-mono text-[10px]"
          title="The DOWN-BLOCK is switched off in the shared config — nothing is vetoed, but the engine still marks every decision it would have refused, so the record keeps collecting"
        >
          gate off
        </Chip>
      ) : (
        monitor && (
          <Chip
            tone={MONITOR_COPY[monitor.state].tone}
            className="font-mono text-[10px]"
            title={MONITOR_COPY[monitor.state].title}
          >
            {MONITOR_COPY[monitor.state].label}
            {monitor.state === "draining" ? ` ${monitor.open}` : ""}
          </Chip>
        )
      )}
      <Chip tone="neutral" className="font-mono text-[10px]">
        {settled} settled
      </Chip>
      {open > 0 && (
        <Chip tone="amber" className="font-mono text-[10px]" title="Refusals whose 4h window has not closed yet">
          {open}
          {openAtLeast ? "+" : ""} open
        </Chip>
      )}
      <span className={cn("text-[10px] font-bold uppercase tracking-wide", verdict.tone)} title={verdict.title}>
        {verdict.label}
      </span>
    </>
  );
}

/** Pure view — props only, so it renders without a Convex client. */
export function DownBlockForwardCardView({
  state,
  tail,
  monitor,
  reversal,
  gate,
}: {
  state: DownBlockForwardState | null | undefined;
  tail: DownBlockTailState | null | undefined;
  monitor?: DownBlockMonitorState | null;
  reversal?: DownBlockReversalState | null;
  /** Absent on the props-only render path → no control rendered. */
  gate?: DownBlockGateControl | null;
}) {
  if (!state) {
    return (
      <GlassCard
        icon={<ShieldQuestion className="size-4" />}
        title="DOWN-BLOCK forward test"
        subtitle="Recording what the BTC 4h macro veto refuses, and how each refusal resolved."
      >
        <p className="text-[11px] text-slate-400">Waiting on the record…</p>
      </GlassCard>
    );
  }

  const v = VERDICT_COPY[state.verdict];
  const vc = VERDICT_COPY[state.verdictConfirmed];
  // Absent on callers that build a monitor object by hand (the render script).
  const runs = monitor?.runs ?? [];
  const open = tail?.open ?? 0;
  const recent = tail?.recent ?? [];
  // Unresolved rows never enter `all` (they carry no R), so counting only
  // settled+open would show "no refusals yet" on a record that is all
  // unreadable rows. Unreadable is still a recorded refusal.
  const rows = state.all.n + state.unresolved + open;

  return (
    <GlassCard
      icon={<ShieldQuestion className="size-4" />}
      title="DOWN-BLOCK forward test"
      subtitle="Paper-scan candidates the BTC 4h macro veto refused, priced forward with a fixed bracket: 1.5% stop, 1R target, 4h window, first touch, stop wins ties. Record only — no gate reads this."
      action={
        <span className="hidden flex-wrap items-center justify-end gap-1.5 sm:flex">
          <MonitorChips
            monitor={monitor}
            settled={state.all.n}
            open={open}
            openAtLeast={tail?.openAtLeast === true}
            verdict={v}
            gateOn={gate?.on}
          />
        </span>
      }
    >
      {/* MOBILE (2026-10-28): the header chips are `hidden` below `sm` so the
          four of them cannot flank the title on a phone. The same component
          renders here, in the card body, where they have the full width. */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5 sm:hidden">
        <MonitorChips
          monitor={monitor}
          settled={state.all.n}
          open={open}
          openAtLeast={tail?.openAtLeast === true}
          verdict={v}
          gateOn={gate?.on}
        />
      </div>
      {gate && (
        <div className="mb-3 rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
              Down-block gate
            </span>
            <span
              className={cn(
                "font-mono text-[10px] font-semibold",
                gate.on ? "text-emerald-700" : "text-amber-700",
              )}
            >
              {gate.on ? "ON — refuses both sides in a down regime" : "OFF — nothing is refused"}
            </span>
            {gate.armed ? (
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={gate.saving}
                  onClick={gate.onConfirm}
                  className="rounded-full border border-rose-300/70 bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                >
                  {gate.saving ? "saving…" : `Confirm ${gate.on ? "OFF" : "ON"}`}
                </button>
                <button
                  type="button"
                  disabled={gate.saving}
                  onClick={gate.onCancel}
                  className="rounded-full border border-slate-300/70 bg-white/60 px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-white disabled:opacity-50"
                >
                  cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={gate.onArm}
                className="rounded-full border border-slate-300/70 bg-white/60 px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-white"
              >
                Turn {gate.on ? "OFF" : "ON"}
              </button>
            )}
            {gate.error && <span className="text-[10px] font-semibold text-rose-700">{gate.error}</span>}
          </div>
          {gate.armed && (
            <p className="mt-1 text-[10px] leading-relaxed text-rose-700">
              {gate.on
                ? "Both books would admit entries while BTC is in a down regime — the paper record stops gaining refusals too."
                : "Both books would go back to refusing both sides while BTC is in a down regime."}{" "}
              This is the shared gate config: it changes live as well as paper.
            </p>
          )}
        </div>
      )}
      {gate && !gate.on && (
        <p className="mb-3 rounded-2xl border border-amber-300/50 bg-amber-50/60 px-2.5 py-2 text-[10px] leading-relaxed text-amber-800">
          <b>Down-block switched off — experimental run.</b> Nothing is refused at this gate, but the engine now MARKS
          every decision the block would have refused, so the record keeps collecting: those rows land in{" "}
          <span className="font-mono">Gate OFF · passed</span> and price the trades the block would have cost. Rows already
          captured keep settling, and the verdict above still reads only what the gate itself refused. Both books read
          this one switch.
        </p>
      )}
      {rows === 0 ? (
        <p className="text-[11px] leading-relaxed text-slate-400">
          No refusals recorded yet. The capture job runs at :05/:20/:35/:50 and stores the first print per coin, side
          and 4h bucket; outcomes settle once each 4h window has closed.
        </p>
      ) : (
        <>
          {monitor?.state === "stale" && (
            <p className="mb-3 rounded-2xl border border-amber-300/50 bg-amber-50/60 px-2.5 py-2 text-[10px] leading-relaxed text-amber-800">
              <b>Not parked — the BTC verdict is stale</b>
              {monitor.label == null ? " (no cached label at all)" : ` (last cached label: ${monitor.label})`}.
              A stale verdict never skips the capture scan, so the record is still collecting refusals right now — this
              card is reporting that, not a pause. It corrects itself on the next strategy tick that refreshes the 4h
              verdict; no setting to flip.
            </p>
          )}
          {monitor && (monitor.state === "draining" || monitor.state === "parked") && (
            <p className="mb-3 rounded-2xl border border-amber-300/50 bg-amber-50/60 px-2.5 py-2 text-[10px] leading-relaxed text-amber-800">
              <b>Paused — BTC is {monitor.label ?? "not down"}</b>
              {monitor.slopePct == null ? "" : ` (slope ${monitor.slopePct.toFixed(2)}%)`}.
              {monitor.since ? ` Since ${pht(monitor.since)}.` : ""} Nothing is scanned or recorded while the label
              is not <span className="font-mono">down</span>
              {monitor.open > 0
                ? `; the ${monitor.open}${monitor.openAtLeast ? "+" : ""} row(s) already captured are still settling, and no outcome is abandoned at the flip.`
                : "; every captured row has settled."}
              {" "}It resumes on its own at the next <span className="font-mono">down</span> bar — no setting to flip.
            </p>
          )}
          {runs.length > 0 && (
            <div className="mb-3">
              <p className="mb-1 text-[9px] font-bold uppercase tracking-wider text-slate-400">
                BTC 4h regime runs · oldest → newest
              </p>
              <div className="flex flex-wrap items-center gap-1">
                {runs.map((r, i) => {
                  const isCurrent = i === runs.length - 1;
                  return (
                    <span
                      key={`${r.startedAt}-${i}`}
                      title={`${r.regime} for ${r.bars} closed 4h bar(s), began ${pht(r.startedAt)} (slope ${r.slopePct.toFixed(2)}%)`}
                      className={cn(
                        "rounded-full border px-1.5 py-0.5 font-mono text-[9px] tabular-nums",
                        RUN_TONE[r.regime] ?? RUN_TONE.chop!,
                        isCurrent && "ring-1 ring-slate-400",
                      )}
                    >
                      {r.regime} {r.bars}b
                      {/* The date is the widest part of a pill; the tooltip keeps
                          it on a phone, where seven of them would wrap four deep. */}
                      <span className="hidden sm:inline"> · {dayLabel(r.startedAt)}</span>
                    </span>
                  );
                })}
              </div>
            </div>
          )}
          {monitor &&
            (monitor.quoteVolume != null ||
              monitor.volumeRatio20 != null ||
              monitor.closeLocation != null) && (
              <p
                className="mb-3 rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-600 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md"
                title="Newest closed BTC 4h bar. Record-only; no gate reads these readings."
              >
                <span className="font-sans text-[9px] font-bold uppercase tracking-wider text-slate-400">
                  BTC 4h close
                </span>{" "}
                quote vol {monitor.quoteVolume == null ? "—" : `$${compactUsd.format(monitor.quoteVolume)}`}
                {monitor.volumeRatio20 == null ? "" : ` · ${monitor.volumeRatio20.toFixed(2)}× prior-20 median`}
                {monitor.closeLocation == null
                  ? ""
                  : ` · close at ${Math.round(monitor.closeLocation * 100)}% of range`}
                <span className="text-slate-400"> · record-only</span>
              </p>
            )}
          {monitor &&
            (monitor.fastEma != null ||
              monitor.fastEmaSlopePct != null ||
              monitor.fastSlowSpreadPct != null ||
              monitor.priceVsFastPct != null) && (
              <p
                className="mb-3 rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-600 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md"
                title="Newest closed BTC 4h bar. EMA8 and the price-vs-fast gap are record-only; no gate reads them."
              >
                <span className="font-sans text-[9px] font-bold uppercase tracking-wider text-slate-400">
                  BTC 4h EMAs
                </span>{" "}
                EMA8 {monitor.fastEma == null ? "—" : `$${px(monitor.fastEma)}`}
                {monitor.fastEmaSlopePct == null ? "" : ` · fast slope ${monitor.fastEmaSlopePct.toFixed(2)}%`}
                {monitor.priceVsFastPct == null ? "" : ` · price vs fast ${monitor.priceVsFastPct.toFixed(2)}%`}
                {monitor.fastSlowSpreadPct == null ? "" : ` · fast−slow ${fmtPp(monitor.fastSlowSpreadPct)}`}
                {monitor.ema == null ? "" : ` · EMA75 $${px(monitor.ema)}`}
                {monitor.slopePct == null ? "" : ` · slope75 ${monitor.slopePct.toFixed(2)}%`}
                <span className="text-slate-400"> · record-only</span>
              </p>
            )}
          <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Settled" value={String(state.all.n)} hint={`${state.all.buckets} buckets · ${open} waiting`} />
            <Stat
              label="Win rate"
              value={state.all.winRate == null ? "—" : `${Math.round(state.all.winRate)}%`}
              hint={`${state.all.wins}W / ${state.all.losses}L`}
            />
            <Stat
              label="Mean"
              value={fmtR(state.all.meanR)}
              hint="per setup"
              tone={(state.all.meanR ?? 0) > 0 ? "down" : (state.all.meanR ?? 0) < 0 ? "up" : "neutral"}
            />
            <Stat
              label="Net"
              value={fmtR(state.all.netR)}
              hint={`${state.all.timeouts} time-outs`}
              tone={state.all.netR > 0 ? "down" : state.all.netR < 0 ? "up" : "neutral"}
            />
          </div>

          {/* MOBILE (2026-10-28): `overflow-hidden` clipped the last columns on a
              phone, and `w-full` squeezed the cohort labels into two lines. The
              scroller keeps every column reachable at a readable width. */}
          <div className="overflow-x-auto rounded-2xl border border-white/60 bg-white/45 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
            <table className="w-full min-w-[520px] border-collapse text-[11px]">
              <thead>
                <tr className="bg-white/60 text-[9px] uppercase tracking-wider text-slate-400">
                  <th className="px-2 py-1.5 text-left font-bold">Cohort</th>
                  <th className="px-2 py-1.5 text-right font-bold">n</th>
                  <th className="px-2 py-1.5 text-right font-bold">WR</th>
                  <th className="px-2 py-1.5 text-right font-bold">Mean</th>
                  <th className="px-2 py-1.5 text-right font-bold">Net</th>
                  <th
                    className="px-2 py-1.5 text-right font-bold"
                    title="Mean of per-4h-bucket means / bucket count. Refusals inside one bucket are one market event, so this is the effective sample, not n."
                  >
                    Cluster
                  </th>
                </tr>
              </thead>
              <tbody>
                <CohortRow label="All refusals" c={state.all} strong />
                <CohortRow label="SHORT" c={state.shorts} />
                <CohortRow label="LONG" c={state.longs} />
                <CohortRow label="SHORT · sell flow" c={state.confirmed} />
                <CohortRow label="SHORT · no flow" c={state.silent} />
                <CohortRow label="SHORT · not extended" c={state.antiChaseClean} />
                <CohortRow label="SHORT · extended/flushed" c={state.antiChaseExtended} />
                {((state.gateRefused?.n ?? 0) + (state.gatePassed?.n ?? 0) > 0) && (
                  <>
                    <CohortRow label="Gate ON · refused" c={state.gateRefused ?? state.all} />
                    <CohortRow label="Gate OFF · passed" c={state.gatePassed ?? state.all} />
                  </>
                )}
              </tbody>
            </table>
          </div>

          {((state.depth ?? []).some((d) => d.short.n + d.long.n > 0) ||
            (state.slope ?? []).some((d) => d.short.n + d.long.n > 0)) && (
            <>
              <div className="mt-3 overflow-x-auto rounded-2xl border border-white/60 bg-white/45 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
                <table className="w-full min-w-[420px] border-collapse text-[11px]">
                  <thead>
                    <tr className="bg-white/60 text-[9px] uppercase tracking-wider text-slate-400">
                      <th className="px-2 py-1.5 text-left font-bold">Fine-tune cut</th>
                      <th className="px-2 py-1.5 text-right font-bold">SHORT n</th>
                      <th className="px-2 py-1.5 text-right font-bold">SHORT mean R</th>
                      <th className="px-2 py-1.5 text-right font-bold">LONG n</th>
                      <th className="px-2 py-1.5 text-right font-bold">LONG mean R</th>
                    </tr>
                  </thead>
                  <tbody>
                    <CutRows rows={state.depth ?? []} />
                    <CutRows rows={state.slope ?? []} />
                  </tbody>
                </table>
              </div>
              <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
                Fine-tune cuts start 2026-10-28. <b>Depth</b> is how many closed 4h bars the down label had
                run at the decision (1 = the bar it flipped). <b>Direction</b> is the slope change against the
                previous closed bar, ±0.01pp counting as flat. Both readings are copied from the regime cache
                when the refusal is captured, so they cannot drift with a later re-read of the BTC series.
              </p>
            </>
          )}

          {reversal && <ReversalWatch reversal={reversal} />}

          {recent.length > 0 && (
            <div className="mt-3 overflow-hidden rounded-2xl border border-white/60 bg-white/45 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
              <div className="max-h-56 overflow-auto">
                <table className="w-full min-w-[480px] border-collapse text-[11px]">
                  <thead className="sticky top-0 z-10 bg-white/85 backdrop-blur-md">
                    <tr className="text-[9px] uppercase tracking-wider text-slate-400">
                      <th className="px-2 py-1.5 text-left font-bold">Coin</th>
                      <th className="px-2 py-1.5 text-left font-bold">Side</th>
                      <th className="px-2 py-1.5 text-right font-bold">Entry</th>
                      <th className="px-2 py-1.5 text-right font-bold">MFE</th>
                      <th className="px-2 py-1.5 text-right font-bold">MAE</th>
                      <th className="px-2 py-1.5 text-right font-bold">Outcome</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recent.map((r) => (
                      <tr key={r._id} className="border-b border-white/40 last:border-b-0">
                        <td className="px-2 py-1 font-bold text-slate-700">{r.pair}</td>
                        <td className="px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-500">{r.side}</td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">
                          {r.entryPx == null ? "—" : px(r.entryPx)}
                        </td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums text-emerald-700">
                          {r.mfePct == null ? "—" : `${r.mfePct.toFixed(2)}%`}
                        </td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums text-rose-700">
                          {r.maePct == null ? "—" : `${r.maePct.toFixed(2)}%`}
                        </td>
                        <td className="px-2 py-1 text-right">
                          {r.status === "open" ? (
                            <span className="text-[9px] font-bold uppercase tracking-wide text-amber-600">open</span>
                          ) : r.result === "unresolved" ? (
                            <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">no data</span>
                          ) : (
                            <span
                              className={cn(
                                "font-mono text-[10px] font-semibold tabular-nums",
                                (r.r ?? 0) > 0 ? "text-emerald-700" : (r.r ?? 0) < 0 ? "text-rose-700" : "text-slate-500",
                              )}
                            >
                              {fmtR(r.r)} <span className="text-slate-400">{r.result}</span>
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
            The SHORT · sell-flow cohort is the honest one: the veto fires before the SHORT flow gate, and most SHORT
            refusals are silent prints that gate would have killed a step later. LONG refusals are excluded from both
            flow cohorts — that gate is short-only, so it can never decide a LONG.{" "}
            <span className={cn("font-semibold", vc.tone)}>{vc.label}</span> on that cohort ·{" "}
            {state.unresolved > 0 ? `${state.unresolved} unreadable · ` : ""}
            {state.firstAt ? `settled ${pht(state.firstAt)} → ${pht(state.lastAt ?? state.firstAt)}` : ""}
            {tail?.lastPrintAt ? ` · last print ${pht(tail.lastPrintAt)}` : ""}
          </p>
          <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
            The anti-chase split labels each SHORT refusal at capture time: <b>not extended</b> means the fast EMA is
            still above −0.5% of the slow one <i>and</i> the last closed 4h bar had a range under 1.8%;
            <b>extended/flushed</b> means either test failed. It starts later than the record because rows captured
            before 2026-10-26 carry neither reading, which is why these two cohorts show fewer buckets.
          </p>
          <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
            Cluster = mean of per-bucket means, /n buckets. A broad selloff refuses every coin at once, so the settled
            count overstates the evidence: trust the bucket count. This is the PAPER scan's log — the live book does not
            write refusal rows — and only candidates that reached the decision log (near-miss band, after the advisor and
            regime-side gates), so it under-counts what the block actually refused.
            {state.truncated ? " Figures cover the newest rows only; older rows are outside this window." : ""}
          </p>
        </>
      )}
    </GlassCard>
  );
}

function ReversalWatch({ reversal }: { reversal: DownBlockReversalState }) {
  if (!reversal.all.n) {
    return (
      <div className="mt-3 rounded-2xl border border-amber-300/60 bg-amber-50/40 p-2.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
        <p className="text-[9px] font-bold uppercase tracking-wider text-amber-700">Deep-run slope reversal watch</p>
        <p className="mt-1 text-[10px] leading-relaxed text-amber-800">
          No 13+ refusals with a flat or rising slope in the newest {reversal.window} settled rows. The 2026-10-29
          reference event may sit outside that window; the watch is read-only and changes no gate.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-2xl border border-amber-300/60 bg-amber-50/40 p-2.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <p className="text-[9px] font-bold uppercase tracking-wider text-amber-700">Deep-run slope reversal watch</p>
        <Chip tone="amber" className="font-mono text-[9px]" title={`${reversal.bucketCount} bucket(s) in the window`}>
          {reversal.all.n} rows · {reversal.bucketCount}b
        </Chip>
      </div>
      <p className="mt-1 text-[10px] leading-relaxed text-amber-800">
        Refusals 13+ bars into a down run while the 4h slope stopped falling (flat) or turned up (rising). The two
        shapes are split on purpose: combining them would hide the 10/29-type stall inside the much larger rising
        cohort. Positive net = the refused setups won, so the block cost money. Read-only; no gate reads this.
      </p>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Rows" value={String(reversal.all.n)} hint={`${reversal.bucketCount} buckets`} />
        <Stat
          label="Flat"
          value={fmtR(reversal.flat.netR)}
          hint={`${reversal.flat.n} rows · ${reversal.flat.buckets}b`}
          tone={reversal.flat.netR > 0 ? "down" : reversal.flat.netR < 0 ? "up" : "neutral"}
        />
        <Stat
          label="Rising"
          value={fmtR(reversal.rising.netR)}
          hint={`${reversal.rising.n} rows · ${reversal.rising.buckets}b`}
          tone={reversal.rising.netR > 0 ? "down" : reversal.rising.netR < 0 ? "up" : "neutral"}
        />
        <Stat
          label="Net"
          value={fmtR(reversal.all.netR)}
          hint="+R = block cost"
          tone={reversal.all.netR > 0 ? "down" : reversal.all.netR < 0 ? "up" : "neutral"}
        />
      </div>
      <div className="mt-2 overflow-x-auto rounded-xl border border-amber-200/70 bg-white/45">
        <table className="w-full min-w-[560px] border-collapse text-[10px]">
          <thead>
            <tr className="bg-white/60 text-[8px] uppercase tracking-wider text-amber-700/70">
              <th className="px-2 py-1 text-left font-bold">Bucket</th>
              <th className="px-2 py-1 text-right font-bold">Depth</th>
              <th className="px-2 py-1 text-right font-bold">n</th>
              <th className="px-2 py-1 text-right font-bold">LONG</th>
              <th className="px-2 py-1 text-right font-bold">SHORT</th>
              <th className="px-2 py-1 text-right font-bold">Net</th>
              <th className="px-2 py-1 text-right font-bold">WR</th>
              <th className="px-2 py-1 text-right font-bold">Slope</th>
            </tr>
          </thead>
          <tbody>
            {reversal.buckets.map((b, i) => {
              const latest = i === reversal.buckets.length - 1;
              return (
                <tr key={b.bucketAt} className={cn("border-b border-white/50 last:border-b-0", latest && "bg-amber-100/40")}>
                  <td className="px-2 py-1 font-mono tabular-nums text-amber-900">
                    {pht(b.bucketAt)}
                    {latest && <span className="ml-1 text-[8px] font-bold uppercase text-amber-600">latest</span>}
                  </td>
                  <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">
                    {b.runBarsMin == null
                      ? "—"
                      : b.runBarsMin === b.runBarsMax
                        ? String(b.runBarsMin)
                        : `${b.runBarsMin}–${b.runBarsMax}`}
                  </td>
                  <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">{b.n}</td>
                  <td
                    className={cn(
                      "px-2 py-1 text-right font-mono tabular-nums",
                      b.longNetR > 0 ? "text-rose-700" : b.longNetR < 0 ? "text-emerald-700" : "text-slate-400",
                    )}
                  >
                    {fmtR(b.longNetR)}
                  </td>
                  <td
                    className={cn(
                      "px-2 py-1 text-right font-mono tabular-nums",
                      b.shortNetR > 0 ? "text-rose-700" : b.shortNetR < 0 ? "text-emerald-700" : "text-slate-400",
                    )}
                  >
                    {fmtR(b.shortNetR)}
                  </td>
                  <td
                    className={cn(
                      "px-2 py-1 text-right font-mono font-semibold tabular-nums",
                      b.netR > 0 ? "text-rose-700" : b.netR < 0 ? "text-emerald-700" : "text-slate-500",
                    )}
                  >
                    {fmtR(b.netR)}
                  </td>
                  <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">{b.winRate.toFixed(0)}%</td>
                  <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">
                    <span className="mr-1 text-[8px] font-bold uppercase text-amber-600">{b.direction}</span>
                    {fmtPp(b.slopeDeltaPct)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-[9px] leading-relaxed text-amber-700/70">
        {reversal.buckets.length < reversal.bucketCount
          ? `Showing the latest ${reversal.buckets.length} of ${reversal.bucketCount} buckets. The summary above covers all ${reversal.bucketCount}.`
          : `Showing all ${reversal.bucketCount} buckets.`}
      </p>
      <p className="mt-1.5 text-[10px] leading-relaxed text-amber-800/80">
        <b>2026-10-29 reference:</b> two adjacent 16:00–20:00 PH buckets at depth 28–29, 100 rows — LONG
        +52.47R, SHORT −34.38R, net +18.10R. That was one broad reversal, not an independent edge. Adjacent 4h
        buckets are separate rows here; a single event can span two.
        {reversal.truncated ? ` Only the newest ${reversal.window} settled rows are scanned.` : ""}
      </p>
    </div>
  );
}

function CutRows({ rows }: { rows: DownBlockCutRow[] }) {
  return (
    <>
      {rows.map((d) => (
        <tr key={d.band} className="border-b border-white/40 last:border-b-0">
          <td className="px-2 py-1 text-slate-500">{d.band}</td>
          <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">{d.short.n}</td>
          <td
            className={cn(
              "px-2 py-1 text-right font-mono tabular-nums",
              (d.short.meanR ?? 0) > 0 ? "text-rose-700" : (d.short.meanR ?? 0) < 0 ? "text-emerald-700" : "text-slate-400",
            )}
          >
            {fmtR(d.short.meanR)}
          </td>
          <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">{d.long.n}</td>
          <td
            className={cn(
              "px-2 py-1 text-right font-mono tabular-nums",
              (d.long.meanR ?? 0) > 0 ? "text-rose-700" : (d.long.meanR ?? 0) < 0 ? "text-emerald-700" : "text-slate-400",
            )}
          >
            {fmtR(d.long.meanR)}
          </td>
        </tr>
      ))}
    </>
  );
}

function Stat({
  label,
  value,
  hint,
  tone = "neutral",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "up" | "down" | "neutral";
}) {
  return (
    <div className="rounded-2xl border border-white/60 bg-white/45 p-2.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
      <p className="text-[9px] font-bold uppercase tracking-wider text-slate-400">{label}</p>
      <p
        className={cn(
          "mt-0.5 font-mono text-sm font-semibold tabular-nums",
          tone === "up" ? "text-emerald-700" : tone === "down" ? "text-rose-700" : "text-slate-700",
        )}
      >
        {value}
      </p>
      {hint && <p className="text-[9px] text-slate-400">{hint}</p>}
    </div>
  );
}

/**
 * Live page wiring.
 *
 * TWO subscriptions on purpose (see the query docs): the aggregate's read set is
 * settled rows, so it re-runs hourly; the tail is what rides the 15-minute
 * capture. One combined query would re-read the whole record on every insert.
 */
export function DownBlockForwardCard() {
  const state = useQuery(api.downBlockShadow.getDownBlockForward, {}) as DownBlockForwardState | null | undefined;
  const tail = useQuery(api.downBlockShadow.getDownBlockTail, {}) as DownBlockTailState | null | undefined;
  const monitor = useQuery(api.downBlockShadow.getDownBlockMonitor, {}) as DownBlockMonitorState | null | undefined;
  const reversal = useQuery(api.downBlockShadow.getDownBlockReversals, {}) as
    | DownBlockReversalState
    | null
    | undefined;
  // The gate's own switch. `getConfig` with no book is the paper row, and the
  // engines resolve gates from that row (the live view overlays it), so ONE
  // value governs both books — writing it to the paper row is the whole edit.
  const cfg = useQuery(api.strategyEngine.getConfig, {}) as { btcRegimeDownBlock?: boolean } | null | undefined;
  const updateConfig = useMutation(api.strategyEngine.updateConfig);
  const [armed, setArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Absent config reads as OFF: the gate is opt-in, so a loading query (or a
  // row that lost the field) must never claim the block is armed. Only an
  // explicit stored true — written by the confirmed switch below — shows ON.
  const gateOn = cfg?.btcRegimeDownBlock === true;

  const confirm = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateConfig({ book: "paper", btcRegimeDownBlock: !gateOn });
      setArmed(false);
    } catch (e) {
      // Never flip the display on failure: `gateOn` is read from the config
      // query, so the label can only change when the write actually landed.
      setError(`save failed: ${e instanceof Error ? e.message : "try again"}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DownBlockForwardCardView
      state={state}
      tail={tail}
      monitor={monitor}
      reversal={reversal}
      gate={{
        on: gateOn,
        saving,
        error,
        armed,
        onArm: () => {
          setError(null);
          setArmed(true);
        },
        onCancel: () => setArmed(false),
        onConfirm: confirm,
      }}
    />
  );
}
