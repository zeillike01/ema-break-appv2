import { Link, useLocation, useNavigate } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { LogOut, Radio, TrendingUp } from "lucide-react";

/** Shared header for the authenticated workspace pages (paper + live). */
export function WorkspaceHeader({
  accent,
  title,
  subtitle,
  actions,
}: {
  accent: "paper" | "live";
  title: string;
  subtitle: string;
  actions?: React.ReactNode;
}) {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const handleSignOut = async () => {
    await signOut();
    navigate("/");
  };

  const isPaper = accent === "paper";
  const iconBox = isPaper
    ? "bg-gradient-to-br from-sky-500 to-indigo-600 shadow-sky-500/25"
    : "bg-gradient-to-br from-rose-500 to-orange-500 shadow-rose-500/20";

  const nav = [
    { to: "/dashboard", label: "Paper", icon: TrendingUp },
    { to: "/live", label: "Live", icon: Radio },
  ];

  return (
    <header className="mb-6 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
      <div className="flex items-center gap-3">
        <div
          className={cn(
            "flex size-10 items-center justify-center rounded-2xl shadow-lg shadow-sky-500/10",
            iconBox,
          )}
        >
          {isPaper ? (
            <TrendingUp className="size-5 text-white" />
          ) : (
            <Radio className="size-5 text-white" />
          )}
        </div>
        <div>
          <h1 className="text-lg font-bold tracking-tight text-slate-800">{title}</h1>
          <p className="text-xs text-slate-400">{subtitle}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {/* Workspace switcher */}
        <nav className="flex rounded-xl border border-white/40 bg-white/25 p-1 backdrop-blur-sm">
          {nav.map(({ to, label, icon: Icon }) => {
            const active = pathname.startsWith(to);
            return (
              <Link
                key={to}
                to={to}
                className={cn(
                  "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold transition-all",
                  active
                    ? to === "/live"
                      ? "bg-white/70 text-rose-600 shadow-sm"
                      : "bg-white/70 text-sky-700 shadow-sm"
                    : "text-slate-500 hover:text-slate-700",
                )}
              >
                <Icon className="size-3.5" />
                {label}
                {to === "/live" && !active && (
                  <span className="rounded-full bg-rose-100 px-1.5 py-px text-[8px] font-bold uppercase text-rose-600">
                    real
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        {actions}

        <span className="hidden md:inline max-w-32 truncate text-xs text-slate-400">
          {user?.name || "Account"}
        </span>
        <ThemeToggle />
        <Button
          variant="outline"
          size="sm"
          onClick={handleSignOut}
          className="rounded-full border-slate-200/60 bg-white/40 text-xs text-slate-600 backdrop-blur-sm"
        >
          <LogOut className="size-3 mr-1" />
          Sign out
        </Button>
      </div>
    </header>
  );
}
