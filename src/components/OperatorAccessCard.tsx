import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { KeyRound, Loader2, Lock, ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

type Mode = "set" | "unlock" | "change" | null;

const passwordCopy = (mode: Exclude<Mode, null>) => {
  switch (mode) {
    case "set":
      return {
        title: "Set operator password",
        description:
          "Trading writes need this password in addition to your allowlisted email. It is stored on the Convex deployment as a salted hash, never in source.",
        action: "Set password",
      };
    case "change":
      return {
        title: "Change operator password",
        description:
          "Enter your current password, then choose a new one. Every other browser is locked out immediately.",
        action: "Change password",
      };
    default:
      return {
        title: "Unlock trading writes",
        description:
          "Your allowlisted email is signed in. Enter the operator password to authorise trading changes for the next 12 hours.",
        action: "Unlock",
      };
  }
};

/**
 * Operator access banner (2026-10-31).
 *
 * The server gate requires an allowlisted email AND a password session. This
 * card is the only place the password is entered; it never stores the secret in
 * the browser, only the server-issued unlock session does.
 */
export function OperatorAccessCard() {
  const status = useQuery(api.users.getOperatorStatus, {});
  const unlock = useMutation(api.users.unlockOperator);
  const setPasswordMutation = useMutation(api.users.setOperatorPassword);
  const lock = useMutation(api.users.lockOperator);

  const [mode, setMode] = useState<Mode>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === undefined) return null;
  if (!status.signedIn) return null;

  const open = (next: Exclude<Mode, null>) => {
    setMode(next);
    setPassword("");
    setConfirm("");
    setCurrentPassword("");
    setError(null);
  };

  const close = () => {
    if (!busy) setMode(null);
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!mode) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "unlock") {
        await unlock({ password });
        toast.success("Operator unlocked", {
          description: "Trading writes are authorised for the next 12 hours.",
        });
      } else {
        if (password !== confirm) throw new Error("The two passwords do not match");
        if (password.length < 12) {
          throw new Error("Use at least 12 characters for the operator password");
        }
        await setPasswordMutation({
          password,
          ...(mode === "change" ? { currentPassword } : {}),
        });
        toast.success(mode === "set" ? "Operator password set" : "Operator password changed", {
          description: "Trading writes are unlocked for this browser.",
        });
      }
      setMode(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Operator authentication failed");
    } finally {
      setBusy(false);
    }
  };

  const copy = mode ? passwordCopy(mode) : null;
  const lockedOut =
    status.lockedUntil != null && status.lockedUntil > Date.now()
      ? Math.max(1, Math.ceil((status.lockedUntil - Date.now()) / 60_000))
      : null;

  return (
    <>
      <div
        className={cn(
          "mb-4 flex flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-2.5 text-xs shadow-[inset_0_1px_1px_rgba(255,255,255,0.8)] backdrop-blur-xl",
          !status.allowlistConfigured || !status.allowlisted
            ? "border-rose-300/60 bg-rose-50/60 text-rose-800"
            : status.unlocked
              ? "border-emerald-300/60 bg-emerald-50/55 text-emerald-800"
              : "border-amber-300/60 bg-amber-50/60 text-amber-900",
        )}
      >
        {!status.allowlistConfigured ? (
          <>
            <ShieldAlert className="size-4 shrink-0" />
            <span className="font-semibold">Writes are disabled:</span>
            <span>OPERATOR_EMAILS is not set on this deployment.</span>
          </>
        ) : !status.allowlisted ? (
          <>
            <ShieldAlert className="size-4 shrink-0" />
            <span className="font-semibold">Read-only account:</span>
            <span>
              {status.email
                ? `${status.email} is not on the operator allowlist.`
                : "guest sessions cannot change trading settings."}
            </span>
          </>
        ) : status.unlocked ? (
          <>
            <ShieldCheck className="size-4 shrink-0" />
            <span className="font-semibold">Operator access active</span>
            <span className="text-emerald-700/80">
              {status.email} · until{" "}
              {status.expiresAt
                ? new Date(status.expiresAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                : "session expiry"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto h-7 px-2 text-[11px] text-emerald-800 hover:bg-emerald-100/70"
              onClick={() => lock({})}
            >
              <Lock className="mr-1 size-3" />
              Lock now
            </Button>
          </>
        ) : (
          <>
            <KeyRound className="size-4 shrink-0" />
            <span className="font-semibold">
              {status.passwordConfigured ? "Trading writes are locked." : "Set an operator password."}
            </span>
            <span className="text-amber-800/80">
              {status.passwordConfigured
                ? "Your email is allowlisted; the second factor is still required."
                : "Trading stays disabled until an allowlisted email sets one."}
            </span>
            {lockedOut && (
              <span className="font-semibold text-rose-700">
                Locked for {lockedOut} more minute{lockedOut === 1 ? "" : "s"}.
              </span>
            )}
            <Button
              type="button"
              size="sm"
              className="ml-auto h-7 px-2.5 text-[11px]"
              onClick={() => open(status.passwordConfigured ? "unlock" : "set")}
            >
              {status.passwordConfigured ? "Unlock" : "Set password"}
            </Button>
          </>
        )}
      </div>

      <Dialog open={mode !== null} onOpenChange={(isOpen) => (isOpen ? null : close())}>
        <DialogContent className="sm:max-w-md">
          {copy && (
            <form onSubmit={submit}>
              <DialogHeader>
                <DialogTitle>{copy.title}</DialogTitle>
                <DialogDescription>{copy.description}</DialogDescription>
              </DialogHeader>
              <div className="space-y-3 py-4">
                {(mode === "change" || mode === "unlock") && (
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-slate-700">
                      {mode === "change" ? "Current password" : "Operator password"}
                    </span>
                    <Input
                      autoFocus
                      type="password"
                      autoComplete="current-password"
                      value={mode === "change" ? currentPassword : password}
                      onChange={(event) =>
                        mode === "change"
                          ? setCurrentPassword(event.target.value)
                          : setPassword(event.target.value)
                      }
                      required
                    />
                  </label>
                )}
                {mode !== "unlock" && (
                  <>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700">New password</span>
                      <Input
                        autoFocus={mode === "set"}
                        type="password"
                        autoComplete="new-password"
                        minLength={12}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        required
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700">Confirm new password</span>
                      <Input
                        type="password"
                        autoComplete="new-password"
                        minLength={12}
                        value={confirm}
                        onChange={(event) => setConfirm(event.target.value)}
                        required
                      />
                    </label>
                  </>
                )}
                {error && <p className="text-xs font-medium text-rose-600">{error}</p>}
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy && <Loader2 className="mr-2 size-4 animate-spin" />}
                  {copy.action}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
