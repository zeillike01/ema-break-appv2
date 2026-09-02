/**
 * EMA Momentum Strategy — Session Classification
 *
 * Maps UTC hour to trading session:
 *   ASIA:      00:00 – 07:59 UTC
 *   LONDON:    08:00 – 14:59 UTC
 *   NEW_YORK:  15:00 – 21:59 UTC
 *   OFF_HOURS: 22:00 – 23:59 UTC
 */

import type { Session } from "./types";

export function getSession(timestampMs: number): Session {
  const h = new Date(timestampMs).getUTCHours();
  if (h >= 0 && h < 8) return "ASIA";
  if (h >= 8 && h < 15) return "LONDON";
  if (h >= 15 && h < 22) return "NEW_YORK";
  return "OFF_HOURS";
}
