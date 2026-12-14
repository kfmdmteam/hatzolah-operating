import type { AuthConfig } from "convex/server";

// Clerk proves identity; see auth.ts `login`. CLERK_JWT_ISSUER_DOMAIN is the Clerk Frontend API URL.
export default {
  providers: [{ domain: process.env.CLERK_JWT_ISSUER_DOMAIN!, applicationID: "convex" }],
} satisfies AuthConfig;
