import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";

import { useAuth } from "@/hooks/use-auth";
import logo from "@/assets/logo.svg";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ArrowRight, KeyRound, Loader2, Mail, UserX } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

interface AuthProps {
  redirectAfterAuth?: string;
}

type AuthMode = "signIn" | "signUp";

function resolveRedirectAfterAuth(
  returnTo: string | null,
  fallback = "/dashboard",
) {
  if (returnTo?.startsWith("/") && !returnTo.startsWith("//")) {
    return returnTo;
  }
  return fallback;
}

function Auth({ redirectAfterAuth }: AuthProps = {}) {
  const { isLoading: authLoading, isAuthenticated, user, signIn, signOut } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirect = resolveRedirectAfterAuth(
    searchParams.get("returnTo"),
    redirectAfterAuth,
  );
  // A guest session is authenticated, but it cannot arm or configure the live
  // book. Keep the form reachable so the guest can replace it with the operator
  // password instead of being bounced straight back to the app.
  const isGuest = isAuthenticated && !!user && !user.isOperator;
  const [mode, setMode] = useState<AuthMode>("signIn");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authLoading && isAuthenticated && !isGuest) {
      // Force a clean client after auth changes. A client-side navigation can
      // leave the Convex client on the pre-sign-in guest connection even
      // though the server has already created the operator session.
      window.location.replace(redirect);
    }
  }, [authLoading, isAuthenticated, isGuest, redirect]);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsLoading(true);
    setError(null);

    const formData = new FormData(event.currentTarget);
    const email = String(formData.get("email") ?? "")
      .trim()
      .toLowerCase();
    const password = String(formData.get("password") ?? "");
    const confirmPassword = String(formData.get("confirmPassword") ?? "");

    if (mode === "signUp" && password !== confirmPassword) {
      setError("Passwords do not match.");
      setIsLoading(false);
      return;
    }

    try {
      // Replace the read-only guest session rather than leaving its tokens in
      // place; the operator session is the one every write gate accepts.
      if (isGuest) await signOut();
      await signIn("operator-password", {
        email,
        password,
        flow: mode,
      });
      // Same reason as the effect above: reload with the new session token
      // instead of carrying the guest connection into the Live page.
      window.location.replace(redirect);
    } catch (signInError) {
      console.error("Operator password auth error:", signInError);
      const message =
        signInError instanceof Error
          ? signInError.message
          : "Could not sign in. Please try again.";
      setError(
        /InvalidAccountId|Invalid credentials/i.test(message)
          ? "Incorrect email or password. If this is your first time, choose “Create operator password” below."
          : message,
      );
      setIsLoading(false);
    }
  };

  const handleGuestLogin = async () => {
    setIsLoading(true);
    setError(null);
    try {
      await signIn("anonymous");
      navigate(redirect);
    } catch (guestError) {
      console.error("Guest login error:", guestError);
      setError(
        guestError instanceof Error
          ? guestError.message
          : "Could not continue as a guest.",
      );
      setIsLoading(false);
    }
  };

  const isSignUp = mode === "signUp";

  return (
    <div className="relative min-h-screen flex flex-col">
      <ThemeToggle className="absolute right-4 top-4 z-50" />

      <div className="flex-1 flex items-center justify-center">
        <div className="flex items-center justify-center h-full flex-col">
          <Card className="w-full min-w-0 max-w-[370px] pb-0 border shadow-md">
            <CardHeader className="text-center">
              <div className="flex justify-center">
                <img
                  src={logo}
                  alt="EMA"
                  width={64}
                  height={64}
                  className="rounded-lg mb-4 mt-4 cursor-pointer"
                  onClick={() => navigate("/")}
                />
              </div>
              <CardTitle className="text-xl">
                {isSignUp ? "Create operator password" : "Operator sign in"}
              </CardTitle>
              <CardDescription>
                {isGuest
                  ? "Guest session active — sign in below to switch to the operator account."
                  : isSignUp
                    ? "First-time setup. Use the allowlisted operator email."
                    : "Enter your allowlisted email and password."}
              </CardDescription>
            </CardHeader>

            <form onSubmit={handleSubmit}>
              <CardContent className="space-y-3">
                <div className="relative">
                  <Mail className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                  <Input
                    name="email"
                    placeholder="name@example.com"
                    type="email"
                    autoComplete="email"
                    className="pl-9"
                    disabled={isLoading}
                    required
                  />
                </div>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                  <Input
                    name="password"
                    placeholder={isSignUp ? "Create a password" : "Password"}
                    type="password"
                    autoComplete={isSignUp ? "new-password" : "current-password"}
                    minLength={isSignUp ? 12 : undefined}
                    maxLength={200}
                    className="pl-9"
                    disabled={isLoading}
                    required
                  />
                </div>
                {isSignUp && (
                  <div className="relative">
                    <KeyRound className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                    <Input
                      name="confirmPassword"
                      placeholder="Confirm password"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={200}
                      className="pl-9"
                      disabled={isLoading}
                      required
                    />
                  </div>
                )}
                {isSignUp && (
                  <p className="text-xs text-muted-foreground">
                    12–200 characters. After this, only this password can sign
                    in to this email.
                  </p>
                )}

                {error && (
                  <p className="text-sm text-red-500" role="alert">
                    {error}
                  </p>
                )}

                <Button
                  type="submit"
                  className="w-full"
                  disabled={isLoading}
                >
                  {isLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {isSignUp ? "Creating..." : "Signing in..."}
                    </>
                  ) : (
                    <>
                      {isSignUp ? "Create password" : "Sign in"}
                      <ArrowRight className="ml-2 h-4 w-4" />
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  className="w-full"
                  onClick={() => switchMode(isSignUp ? "signIn" : "signUp")}
                  disabled={isLoading}
                >
                  {isSignUp
                    ? "Already have a password? Sign in"
                    : "First time? Create operator password"}
                </Button>
              </CardContent>
            </form>

            <CardContent className={isGuest ? "hidden" : "pt-0"}>
              <div className="relative mb-4">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-background px-2 text-muted-foreground">
                    Or
                  </span>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={handleGuestLogin}
                disabled={isLoading}
              >
                <UserX className="mr-2 h-4 w-4" />
                Continue as Guest
              </Button>
            </CardContent>

            <div className="py-4 px-6 text-xs text-center text-muted-foreground bg-muted border-t rounded-b-lg">
              Secured by{" "}
              <a
                href="https://freebuff.com"
                target="_blank"
                rel="noopener noreferrer"
                className="underline hover:text-primary transition-colors"
              >
                freebuff.com
              </a>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

export default function AuthPage(props: AuthProps) {
  return (
    <Suspense>
      <Auth {...props} />
    </Suspense>
  );
}
