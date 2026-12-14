/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as calls from "../calls.js";
import type * as cme from "../cme.js";
import type * as crons from "../crons.js";
import type * as lib_access from "../lib/access.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_fsm from "../lib/fsm.js";
import type * as lib_limits from "../lib/limits.js";
import type * as lib_rollup from "../lib/rollup.js";
import type * as maintenance from "../maintenance.js";
import type * as members from "../members.js";
import type * as ops from "../ops.js";
import type * as pcr from "../pcr.js";
import type * as privacy from "../privacy.js";
import type * as push from "../push.js";
import type * as pushNode from "../pushNode.js";
import type * as seed from "../seed.js";
import type * as stats from "../stats.js";
import type * as watchdog from "../watchdog.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  calls: typeof calls;
  cme: typeof cme;
  crons: typeof crons;
  "lib/access": typeof lib_access;
  "lib/crypto": typeof lib_crypto;
  "lib/fsm": typeof lib_fsm;
  "lib/limits": typeof lib_limits;
  "lib/rollup": typeof lib_rollup;
  maintenance: typeof maintenance;
  members: typeof members;
  ops: typeof ops;
  pcr: typeof pcr;
  privacy: typeof privacy;
  push: typeof push;
  pushNode: typeof pushNode;
  seed: typeof seed;
  stats: typeof stats;
  watchdog: typeof watchdog;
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
