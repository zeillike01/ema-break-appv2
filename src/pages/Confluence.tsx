import { WorkspaceHeader } from "@/components/WorkspaceHeader";
import { ConfluenceBookPanel } from "@/components/ConfluenceBookPanel";

export default function Confluence() {
  return (
    <main className="min-h-screen relative">
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-48 -right-28 size-[580px] rounded-full bg-gradient-to-br from-sky-400/20 via-cyan-300/15 to-indigo-300/10 blur-[100px]" />
        <div className="absolute top-1/4 -left-32 size-[480px] rounded-full bg-gradient-to-tr from-indigo-400/15 via-blue-300/10 to-teal-200/10 blur-[100px]" />
        <div className="absolute bottom-10 right-1/4 size-[400px] rounded-full bg-gradient-to-tl from-emerald-400/15 via-sky-200/10 to-transparent blur-[90px]" />
      </div>
      <div className="relative z-10 mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8">
        <WorkspaceHeader
          accent="paper"
          title="Confluence Paper Book"
          subtitle="NVCT + FWMS on 15m candles · 4H FWMS alignment · independent simulated ledger"
        />
        <ConfluenceBookPanel />
      </div>
    </main>
  );
}
