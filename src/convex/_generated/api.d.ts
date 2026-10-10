/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as advisor from "../advisor.js";
import type * as analytics from "../analytics.js";
import type * as archive from "../archive.js";
import type * as auth from "../auth.js";
import type * as auth_emailOtp from "../auth/emailOtp.js";
import type * as candidateLog from "../candidateLog.js";
import type * as candidateOutcomes from "../candidateOutcomes.js";
import type * as btcRegimeCache from "../btcRegimeCache.js";
import type * as cleanup from "../cleanup.js";
import type * as cronWrappers from "../cronWrappers.js";
import type * as crons from "../crons.js";
import type * as d1ShadowCache from "../d1ShadowCache.js";
import type * as executionRecord from "../executionRecord.js";
import type * as displacementScan from "../displacementScan.js";
import type * as emaContext from "../emaContext.js";
import type * as emaReports from "../emaReports.js";
import type * as emaRollups from "../emaRollups.js";
import type * as h4ShadowCache from "../h4ShadowCache.js";
import type * as heartbeat from "../heartbeat.js";
import type * as htfCache from "../htfCache.js";
import type * as http from "../http.js";
import type * as liveBroker from "../liveBroker.js";
import type * as liveBrokerRuntime from "../liveBrokerRuntime.js";
import type * as liveEngine from "../liveEngine.js";
import type * as liveReconcile from "../liveReconcile.js";
import type * as marketData from "../marketData.js";
import type * as mexcForward from "../mexcForward.js";
import type * as mining from "../mining.js";
import type * as nvctShadowCache from "../nvctShadowCache.js";
import type * as pairReview from "../pairReview.js";
import type * as paperTrading from "../paperTrading.js";
import type * as rLockExit from "../rLockExit.js";
import type * as reset from "../reset.js";
import type * as strategyEngine from "../strategyEngine.js";
import type * as ubiCache from "../ubiCache.js";
import type * as users from "../users.js";
import type * as wolfeLog from "../wolfeLog.js";
import type * as wolfeOutcomes from "../wolfeOutcomes.js";
import type * as wolfeTick from "../wolfeTick.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  advisor: typeof advisor;
  analytics: typeof analytics;
  archive: typeof archive;
  auth: typeof auth;
  "auth/emailOtp": typeof auth_emailOtp;
  candidateLog: typeof candidateLog;
  candidateOutcomes: typeof candidateOutcomes;
  btcRegimeCache: typeof btcRegimeCache;
  cleanup: typeof cleanup;
  cronWrappers: typeof cronWrappers;
  crons: typeof crons;
  d1ShadowCache: typeof d1ShadowCache;
  executionRecord: typeof executionRecord;
  displacementScan: typeof displacementScan;
  emaContext: typeof emaContext;
  emaReports: typeof emaReports;
  emaRollups: typeof emaRollups;
  h4ShadowCache: typeof h4ShadowCache;
  heartbeat: typeof heartbeat;
  htfCache: typeof htfCache;
  http: typeof http;
  liveBroker: typeof liveBroker;
  liveBrokerRuntime: typeof liveBrokerRuntime;
  liveEngine: typeof liveEngine;
  liveReconcile: typeof liveReconcile;
  marketData: typeof marketData;
  mexcForward: typeof mexcForward;
  mining: typeof mining;
  nvctShadowCache: typeof nvctShadowCache;
  pairReview: typeof pairReview;
  paperTrading: typeof paperTrading;
  rLockExit: typeof rLockExit;
  reset: typeof reset;
  strategyEngine: typeof strategyEngine;
  ubiCache: typeof ubiCache;
  users: typeof users;
  wolfeLog: typeof wolfeLog;
  wolfeOutcomes: typeof wolfeOutcomes;
  wolfeTick: typeof wolfeTick;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
