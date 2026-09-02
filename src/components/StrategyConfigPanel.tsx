/**
 * Strategy Config Panel — editable EMA strategy parameters.
 *
 * Reads from `strategyConfig` table via Convex queries/mutations.
 * Allows real-time tuning of all scoring and risk parameters.
 */

import { useQuery, useMutation, useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RotateCcw, Save, Play, Loader2, ChevronDown, ChevronUp } from "lucide-react";
import { GlassCard } from "@/components/GlassPanel";
import { cn } from "@/lib/utils";

interface FieldDef {
  key: string;
  label: string;
  type: "number";
  min?: number;
  max?: number;
  step?: number;
  group: string;
}

const FIELDS: FieldDef[] = [
  // EMA Settings
  { key: "emaFast", label: "Fast EMA", type: "number", min: 2, max: 50, step: 1, group: "EMA" },
  { key: "emaSlow", label: "Slow EMA", type: "number", min: 5, max: 100, step: 1, group: "EMA" },
  { key: "gapThreshold", label: "Gap Threshold %", type: "number", min: 0, max: 1, step: 0.01, group: "EMA" },
  // Scoring
  { key: "minScore", label: "Min Score", type: "number", min: 0, max: 100, step: 1, group: "Scoring" },
  { key: "minGap", label: "Min Gap", type: "number", min: 0, max: 50, step: 1, group: "Scoring" },
  { key: "bookWeight", label: "Book Weight", type: "number", min: 0, max: 50, step: 1, group: "Scoring" },
  { key: "flowWeight", label: "Flow Weight", type: "number", min: 0, max: 50, step: 1, group: "Scoring" },
  { key: "fundingWeight", label: "Funding Weight", type: "number", min: 0, max: 20, step: 1, group: "Scoring" },
  // Risk
  { key: "stopLossPct", label: "Stop Loss %", type: "number", min: 0.1, max: 10, step: 0.1, group: "Risk" },
  { key: "takeProfitPct", label: "Take Profit %", type: "number", min: 0.1, max: 20, step: 0.1, group: "Risk" },
  { key: "feePct", label: "Fee %", type: "number", min: 0, max: 1, step: 0.01, group: "Risk" },
  // Filters
  { key: "spreadTight", label: "Spread Tight %", type: "number", min: 0, max: 0.5, step: 0.01, group: "Filters" },
  { key: "spreadWide", label: "Spread Wide %", type: "number", min: 0, max: 1, step: 0.01, group: "Filters" },
  { key: "atrSpikeMult", label: "ATR Spike Mult", type: "number", min: 1, max: 5, step: 0.1, group: "Filters" },
];

export function StrategyConfigPanel() {
  const config = useQuery(api.strategyEngine.getConfig);
  const updateConfig = useMutation(api.strategyEngine.updateConfig);
  const resetConfig = useMutation(api.strategyEngine.resetConfig);

  const [local, setLocal] = useState<Record<string, number>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<string>("");
  const [runOutput, setRunOutput] = useState<string[]>([]);
  const [showOutput, setShowOutput] = useState(false);
  const [running, setRunning] = useState<"layer1" | "layer2" | null>(null);

  const runLayer1 = useAction(api.marketData.marketDataTick);
  const runLayer2 = useAction(api.strategyEngine.strategyTick);

  // Sync local state when config loads
  useEffect(() => {
    if (config) {
      const vals: Record<string, number> = {};
      for (const f of FIELDS) {
        vals[f.key] = (config as any)[f.key] ?? 0;
      }
      setLocal(vals);
    }
  }, [config]);

  const handleChange = (key: string, value: string) => {
    const num = parseFloat(value);
    if (isNaN(num)) return;
    setLocal((prev) => ({ ...prev, [key]: num }));
    setDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await updateConfig(local as any);
      setDirty(false);
      setLastSaved(new Date().toLocaleTimeString());
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    const result = await resetConfig();
    if (result?.config) {
      const vals: Record<string, number> = {};
      for (const f of FIELDS) {
        vals[f.key] = (result.config as any)[f.key] ?? 0;
      }
      setLocal(vals);
      setDirty(false);
      setLastSaved("reset");
    }
  };

  const handleRunLayer1 = async () => {
    setRunning("layer1");
    setRunOutput(["Running Layer 1 (market data for 29 pairs)..."]);
    setShowOutput(true);
    try {
      const result = await runLayer1({});
      setRunOutput([
        `Layer 1 complete:`,
        `  Status: ${result.status}`,
        `  Pairs fetched: ${result.pairs}`,
        `  Errors: ${result.errors}`,
      ]);
    } catch (e: any) {
      setRunOutput([`Layer 1 error: ${e.message}`]);
    } finally {
      setRunning(null);
    }
  };

  const handleRunLayer2 = async () => {
    setRunning("layer2");
    setRunOutput(["Running Layer 2 (strategy scan)..."]);
    setShowOutput(true);
    try {
      const result = await runLayer2({});
      const lines = [
        `Layer 2 complete:`,
        `  Scanned: ${result.scanned} pairs`,
        `  Signals: ${result.signals}`,
        `  Entries: ${result.entries}`,
        "",
        ...result.results,
      ];
      setRunOutput(lines);
    } catch (e: any) {
      setRunOutput([`Layer 2 error: ${e.message}`]);
    } finally {
      setRunning(null);
    }
  };

  if (!config) {
    return (      <GlassCard title="Strategy Config">
        <div className="animate-pulse text-muted-foreground text-sm">Loading config...</div>
      </GlassCard>
    );
  }

  // Group fields
  const groups = [...new Set(FIELDS.map((f) => f.group))];

  return (
    <GlassCard title="Strategy Config">
      <div className="space-y-4">
        {/* Status bar */}
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {dirty ? "● Unsaved changes" : "✓ Saved"}
            {lastSaved && !dirty && ` — ${lastSaved}`}
          </span>
          <span>
            EMA {local.emaFast ?? "?"}/{local.emaSlow ?? "?"} · SL {local.stopLossPct ?? "?"}% · TP {local.takeProfitPct ?? "?"}%
          </span>
        </div>

        {/* Fields by group */}
        {groups.map((group) => (
          <div key={group}>
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">
              {group}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {FIELDS.filter((f) => f.group === group).map((field) => (
                <div key={field.key} className="space-y-1">
                  <Label className="text-xs text-muted-foreground">
                    {field.label}
                  </Label>
                  <Input
                    type="number"
                    value={local[field.key] ?? ""}
                    onChange={(e) => handleChange(field.key, e.target.value)}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    className="h-8 text-xs bg-white/50 dark:bg-white/5 border-white/20"
                  />
                </div>
              ))}
            </div>
          </div>
        ))}

        {/* Action buttons */}
        <div className="flex items-center gap-2 pt-2">
          <Button
            size="sm"
            onClick={handleSave}
            disabled={!dirty || saving}
            className={cn(
              "gap-1.5",
              dirty && "bg-emerald-600 hover:bg-emerald-700 text-white",
            )}
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "Saving..." : "Save"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={handleReset}
            className="gap-1.5"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset to Default
          </Button>
        </div>

        {/* Run Now buttons */}
        <div className="border-t border-white/30 pt-3">
          <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">
            Run Now
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={handleRunLayer1}
              disabled={running !== null}
              className="gap-1.5 border-sky-200/60 bg-sky-50/40 text-sky-700 hover:bg-sky-100/60"
            >
              {running === "layer1" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Layer 1 (Data)
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={handleRunLayer2}
              disabled={running !== null}
              className="gap-1.5 border-violet-200/60 bg-violet-50/40 text-violet-700 hover:bg-violet-100/60"
            >
              {running === "layer2" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Layer 2 (Scan)
            </Button>
            {runOutput.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setShowOutput(!showOutput)}
                className="gap-1 text-xs text-muted-foreground"
              >
                {showOutput ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                Output
              </Button>
            )}
          </div>
          {showOutput && runOutput.length > 0 && (
            <div className="mt-2 rounded-lg bg-slate-50/80 border border-slate-200/50 p-3 max-h-48 overflow-y-auto">
              <pre className="text-[11px] text-slate-600 whitespace-pre-wrap font-mono leading-relaxed">
                {runOutput.join("\n")}
              </pre>
            </div>
          )}
        </div>
      </div>
    </GlassCard>
  );
}
