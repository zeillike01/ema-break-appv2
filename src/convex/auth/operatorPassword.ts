import { Password } from "@convex-dev/auth/providers/Password";
import {
  OPERATOR_PASSWORD_MAX_LENGTH,
  OPERATOR_PASSWORD_MIN_LENGTH,
  operatorEmails,
} from "../../lib/operator-policy";

/**
 * Email + password sign-in for the operator.
 *
 * The allowlist check runs for BOTH `signIn` and `signUp` (Convex Auth calls
 * `profile` for every flow), so a non-allowlisted email can neither create an
 * account nor obtain a session. The first successful `signUp` for the operator
 * email creates the only password account; later sign-ins must supply that
 * password. No OTP/email step is involved.
 */
export const operatorPassword = Password({
  id: "operator-password",
  profile: (params) => {
    const email =
      typeof params.email === "string"
        ? params.email.trim().toLowerCase()
        : "";
    if (!email) throw new Error("Email is required");

    const allowed = operatorEmails();
    if (allowed.length === 0) {
      throw new Error(
        "Operator sign-in is disabled: OPERATOR_EMAILS is not set on this deployment",
      );
    }
    if (!allowed.includes(email)) {
      throw new Error(`${email} is not an operator on this deployment`);
    }
    return { email };
  },
  validatePasswordRequirements: (password) => {
    if (
      password.length < OPERATOR_PASSWORD_MIN_LENGTH ||
      password.length > OPERATOR_PASSWORD_MAX_LENGTH
    ) {
      throw new Error(
        `Password must be ${OPERATOR_PASSWORD_MIN_LENGTH}–${OPERATOR_PASSWORD_MAX_LENGTH} characters`,
      );
    }
  },
});
