// Auth providers. The operator signs in with the allowlisted email and the
// password created on first sign-up. Anonymous remains available for read-only
// guest access; writes require an allowlisted, password-authenticated identity.
import { convexAuth } from "@convex-dev/auth/server";
import { Anonymous } from "@convex-dev/auth/providers/Anonymous";
import { operatorPassword } from "./auth/operatorPassword";

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [operatorPassword, Anonymous],
});
