import type { AppEventMessage } from './lib/app-event-queue.js';

export interface Env {
  DB: D1Database;
  /** Authenticated service binding to the MCP worker.  The remote-auth broker
   * may ask it to mint an opaque, resource-bound OAuth credential; it must
   * never mint or return a PAS session from the API worker. */
  MCP?: Fetcher;
  /** Self service binding — internal re-entry into this worker's own routes
   *  (same-zone subrequests bypass the api.proappstore.online route). */
  SELF: Fetcher;
  /** Shared R2 bucket for file storage. Files keyed as {appId}/{userId}/{path}. */
  STORAGE: R2Bucket;
  /** pas-apps, the bucket the host serves. The backend writes only marketing
   *  artifacts to it, under marketing/<appId>/revisions/<revision>/ (#399). */
  APPS?: R2Bucket;
  /** Optional service binding to the headless QA executor (packages/qa-worker). */
  QA_WORKER?: Fetcher;
  /**
   * ProAgentStore verifier trial (#456), all optional: with any of the three unset a
   * `pags` run falls back to the headless executor, recording `pags_not_configured`.
   * PAGS_API_URL: the PAGS HTTP API base. PAGS_TOKEN: its LIMITED token (queue work,
   * read status on chosen instances). PAGS_CALLBACK_SECRET: shared HMAC secret for
   * POST /v1/pags/callback. Set the two secrets with `wrangler secret put`.
   */
  PAGS_API_URL?: string;
  PAGS_TOKEN?: string;
  PAGS_CALLBACK_SECRET?: string;
  /** Per-(app, client IP) limit on anonymous registered-action calls (#211):
   *  120 per 60 s, declared as an unsafe `ratelimit` binding in wrangler.toml. */
  PUBLIC_ACTION_RATE_LIMIT: RateLimit;
  /** Anonymous log ingest (#438): 30 requests per 60 s per (app, client IP), checked before any D1 work. */
  PUBLIC_LOG_RATE_LIMIT: RateLimit;
  /** How often one (app, client) may add to the `client_error` counter behind error-spike alerts (#438): 1 per 60 s. */
  PUBLIC_LOG_ERROR_COUNT_LIMIT: RateLimit;
  /** Per-user secret writes (#587): 30 per 60 s per (app, user). */
  USER_SECRET_RATE_LIMIT: RateLimit;
  /** /v1/ai/* requests: 20 per minute per user (#218). Callers fail open if absent. */
  AI_RATE_LIMIT: RateLimit;
  /** Moderation model calls: 60 per minute per user, key `mod:{userId}` (#218). Callers fail open if absent. */
  MODERATION_RATE_LIMIT: RateLimit;
  /** Durable Object namespace for realtime rooms. */
  ROOM: DurableObjectNamespace;
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** Stripe price ID for the platform Pro entitlement. Read by GET /v1/pricing. */
  STRIPE_PRO_MONTHLY_PRICE_ID?: string;
  /**
   * App billing's test-mode identity (#519), both optional and independent of the live keys above: an app's
   * checkout only runs in test mode when its own `app_billing.stripe_env = 'test'` (an admin's explicit
   * switch), and even then every test-mode operation fails closed (503) if either of these is unset. Never a
   * fallback for the live keys, and never read for the Pro subscription flow, which has no test mode.
   *   wrangler secret put STRIPE_TEST_SECRET_KEY
   *   wrangler secret put STRIPE_TEST_WEBHOOK_SECRET
   */
  STRIPE_TEST_SECRET_KEY?: string;
  STRIPE_TEST_WEBHOOK_SECRET?: string;
  /** Signs + verifies PAS session JWTs (build-core/session-jwt). */
  SESSION_SIGNING_KEY: string;
  /** Ops-managed JSON of enabled, salted password verifiers for the two fixed store-review identities. */
  REVIEWER_ACCOUNTS?: string;
  /** Step-up window for `step_up` actions, seconds (#231). Default 300. */
  STEP_UP_MAX_AGE_SECONDS?: string;
  /** Public base URL of this API, for building OAuth callback URLs. e.g. https://api.proappstore.online */
  APP_BASE?: string;
  /** PAS OAuth app credentials — set as secrets to enable browser sign-in. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Kill switch (#196): set to '1' to stop delivering `#pas_session=` to app
   *  origins (non-first-party `return_to`). Legacy-bearer bundles then get
   *  `#auth_error=fragment_delivery_retired` instead of a token. First-party
   *  surfaces are never affected. Flip only after the hosted fleet is on
   *  @proappstore/sdk ≥ 1.16.46, where cookie mode is the default. */
  RETIRE_FRAGMENT_DELIVERY?: string;
  /** Kill switch for anonymous credential self-registration (#118):
   *  '0' / 'false' makes POST /v1/auth/credentials/register answer 403.
   *  Unset = enabled. */
  CREDENTIAL_SELF_REGISTRATION?: string;
  /** Cloudflare Turnstile (#26) on anonymous self-registration. Public widget
   *  site key (var) + siteverify secret (secret). Enforced only when BOTH are
   *  set; unset = inert. GET /v1/auth/turnstile publishes the site key. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** CF credentials for provisioning (D1, Pages, Workers). */
  CF_API_TOKEN: string;
  CF_ACCOUNT_ID: string;
  /** workers.dev host the per-app data workers live on, e.g.
   *  `serge-the-dev.workers.dev` (#153). Internal callers (action executor,
   *  registration-time schema validation, provisioning) reach
   *  `https://pas-data-<app>.<DATA_WORKER_HOST>` directly with the internal
   *  token; browsers use cookie mediation via `data-<app>.proappstore.online`.
   *  See lib/data-worker-url.ts. Missing → 503 at the call site. */
  DATA_WORKER_HOST?: string;
  /** Access key id of the parent `pas-apps` R2 API token. Used to mint
   *  short-lived, prefix-scoped deploy credentials (see routes/deploy.ts).
   *  NOT a secret on its own — an access key id; minting also requires
   *  CF_API_TOKEN (which must have R2 read/write). Set via:
   *    wrangler secret put R2_PARENT_ACCESS_KEY_ID */
  R2_PARENT_ACCESS_KEY_ID?: string;
  /** Proxied hostname on the SaaS zone that external custom domains CNAME to.
   *  Optional — defaults to `cname.proappstore.online`. Set when Cloudflare for
   *  SaaS is enabled. */
  CF_SAAS_CNAME_TARGET?: string;
  // ADMIN service binding (was: freeappstore-admin) removed 2026-05-28
  // per PLAN-ARCH-CLEANUP Phase 4. PAS provisioning is fully self-contained
  // in routes/provision.ts; the binding was unused.
  /** VAPID keys for Web Push notifications. */
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  /**
   * Workers AI binding — backs the app.ai SDK primitive. Set via the
   * [ai] block in wrangler.toml. Type is loose because @cloudflare/workers-types
   * exposes it as `Ai` only when ai_binding feature is enabled.
   */
  AI: {
    run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
  };
  /**
   * Twilio credentials for SMS. Optional so the Worker boots without them;
   * /sms/send returns 503 if unset. Provision via:
   *   wrangler secret put TWILIO_ACCOUNT_SID
   *   wrangler secret put TWILIO_AUTH_TOKEN
   *   wrangler secret put TWILIO_FROM_NUMBER
   */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  /** Sender number in E.164 format, e.g. "+15551234567". */
  TWILIO_FROM_NUMBER?: string;
  /**
   * Cloudflare Realtime SFU (#712), backing app.video. The app id and secret are
   * the Realtime app's; they never reach the browser. Both unset: every
   * /v1/apps/:id/video route answers 503 "video not configured". The TURN key
   * is a separate Realtime resource; without it clients get STUN only.
   *   CF_REALTIME_APP_ID, CF_REALTIME_APP_SECRET
   *   CF_REALTIME_TURN_KEY_ID, CF_REALTIME_TURN_KEY_TOKEN
   */
  CF_REALTIME_APP_ID?: string;
  CF_REALTIME_APP_SECRET?: string;
  CF_REALTIME_TURN_KEY_ID?: string;
  CF_REALTIME_TURN_KEY_TOKEN?: string;
  /**
   * Comma-separated list of `gh:<id>` strings allowed to approve/reject
   * submissions and to list all submissions across the platform. Other
   * authenticated users see only their own submissions.
   */
  ADMIN_GITHUB_IDS?: string;
  /**
   * Team accounts (#534). Deployment gates, not user authority; all default OFF. '1' enables.
   * ACCOUNTS_READ serves the read routes, ACCOUNTS_WRITE the mutating ones (and implies reads).
   * ACCOUNT_AUTHORIZATION_SHADOW only logs divergences between the legacy and account decisions.
   */
  ACCOUNTS_READ?: string;
  ACCOUNTS_WRITE?: string;
  ACCOUNT_AUTHORIZATION_SHADOW?: string;
  /**
   * Optional GitHub token used by the server-side compliance check at
   * /v1/provision (raises GitHub's unauth rate limit of 60/hr to 5000/hr).
   * A fine-grained PAT with read-only "Contents" + "Metadata" permissions
   * on the storefront orgs is enough for that. The session-key drift check (#70,
   * lib/session-key-drift.ts) additionally uses it to dispatch
   * redeploy-data-workers.yml when a data worker holds a stale key, which needs
   * "Actions: write" on proappstore-online/platform; without that permission the
   * check reports drift and skips the dispatch.
   *   wrangler secret put GITHUB_TOKEN
   */
  GITHUB_TOKEN?: string;
  /**
   * Shared secret the admin Worker uses to authenticate inbound calls to
   * `/v1/internal/*` (e.g. PUT analytics/cf-token after minting a CF Web
   * Analytics site for a pro app). Set via `wrangler secret put
   * INTERNAL_TOKEN` and mirror the same value on the admin Worker. Internal
   * routes 403 when the secret is unset.
   */
  INTERNAL_TOKEN?: string;
  /** Canonical public MCP origin used by the remote-auth broker. */
  MCP_ORIGIN?: string;
  /**
   * Workers Analytics Engine dataset binding for first-party server-side
   * visitor + custom event analytics. Powers the in-platform dashboard
   * (queryable via the SQL API at /v1/apps/:id/analytics/stats).
   */
  ANALYTICS?: AnalyticsEngineDataset;
  /** Immutable AE ledger for subscriber usage-share payouts and reconciled AI Gateway costs. */
  PAYOUT_METER?: AnalyticsEngineDataset;
  /** Secret, immutable salt used to pseudonymise subscriber ids in PAYOUT_METER. */
  PAYOUT_METER_SALT?: string;
  /**
   * Analytics Engine dataset for error telemetry — 5xx and unhandled exceptions,
   * written by lib/error-telemetry.ts (ADR-008). Kept separate from ANALYTICS so
   * error events cannot inflate visitor stats or skew the analytics diagnostics
   * verdict, which counts every row for an app.
   */
  ERRORS?: AnalyticsEngineDataset;
  /** #391: request outcomes + latency of app-scoped routes (REQUEST_METRICS_DATASET). */
  REQUEST_METRICS?: AnalyticsEngineDataset;
  /**
   * CF API token with 'Account Analytics:Read' permission. Used by the
   * /stats endpoint to query Analytics Engine via the SQL API.
   */
  CF_ANALYTICS_API_TOKEN?: string;
  /** Account token with AI Gateway Read, used only by payout reconciliation. */
  CF_AI_GATEWAY_API_TOKEN?: string;
  /** Gateway whose logs are reconciled into PAYOUT_METER. */
  AI_GATEWAY_ID?: string;
  /** Resend API key for transactional email. If unset, /v1/email/send returns 503. */
  RESEND_API_KEY?: string;
  /** Cloudflare Email Service `send_email` binding (#566). Absent until Email Service is enabled; verified app email then answers `email_not_configured`. */
  EMAIL?: EmailSendingBinding;
  /** Anthropic API key for Managed Agents. If unset, /v1/agent/* returns 503. */
  ANTHROPIC_API_KEY?: string;
  /**
   * Master key-encryption-key for the proxy's envelope encryption of app
   * secrets. Base64-encoded 32-byte key. Set via `wrangler secret put APP_SECRET_KEK`.
   * Without this, proxy/secrets/allowlist endpoints return 503.
   */
  APP_SECRET_KEK?: string;
  /**
   * The platform's GitHub App (#258) — NOT the GitHub OAuth sign-in app above
   * (GITHUB_CLIENT_ID/SECRET). GH_APP_ID, GH_APP_CLIENT_ID and GH_APP_SLUG are public
   * [vars]; the private key (PKCS#8 PEM), webhook secret and client secret are Worker
   * secrets. Any one missing and every /v1/connectors/github route answers 503.
   */
  GH_APP_ID?: string;
  GH_APP_CLIENT_ID?: string;
  GH_APP_SLUG?: string;
  GH_APP_PRIVATE_KEY?: string;
  GH_APP_WEBHOOK_SECRET?: string;
  GH_APP_CLIENT_SECRET?: string;
  /** Sender address for outbound emails. Defaults to "ProAppStore <noreply@proappstore.online>". */
  EMAIL_FROM?: string;
  /**
   * App-worker hosting backend (#253, ADR-009 §5). Unset: app workers are off —
   * deploys and invocations answer 503, removal still works.
   */
  APP_WORKER_BACKEND?: 'account' | 'loader' | 'dispatch';
  /** Worker Loader (Dynamic Workers) binding; required by the `loader` backend. */
  LOADER?: WorkerLoader;
  /** Producer of the app-events queue (#257): schedule and worker-hook deliveries, with retries. Consumed by this Worker's `queue()`. */
  APP_EVENTS?: Queue<AppEventMessage>;
  /** Compatibility date of loaded app workers. Defaults to the platform pin (lib/app-worker-host.ts). */
  APP_WORKER_COMPATIBILITY_DATE?: string;
  /** One data point per app-worker `PAS` call (#254, ADR-009 §4): index app id; blobs method, action, outcome. */
  APP_WORKER_CALLS?: AnalyticsEngineDataset;
  /** #267: one point per app-worker outbound request through the AppWorkerEgress gateway (index app id; blobs method, host, allow|block, reason). */
  APP_WORKER_EGRESS?: AnalyticsEngineDataset;
  /**
   * #275 account guard: JSON `{ "cpu_ms": n, "invocations": n }`, today's sum over
   * all apps. Above it, new app-worker enables close (app_worker_platform.open).
   * Unset or malformed: the guard is off.
   */
  APP_WORKER_ACCOUNT_CEILING?: string;

  /**
   * #516: max apps that may hold `app_workers.enabled` at once (`parseAppWorkerCap`,
   * routes/app-workers.ts). Unset or not a positive integer: the default, 5.
   */
  APP_WORKER_CAP?: string;

  /**
   * #267 item 10: owner eligibility policy switch (`appWorkerOwnerSelfServeOpen`,
   * lib/app-worker-usage.ts). `'1'`/`'true'`: an app's own owner — not only a platform admin — may
   * enable its app worker, for any app (not only first-party), and the cap of 5 no longer applies.
   * Unset or anything else: the original prototype gate (admin-only, first-party-only, capped at 5).
   * Does not affect the #275 account ceiling, per-app quotas, the per-app kill switch, or any
   * runtime isolation/limit/egress control — those are unconditional on every backend.
   */
  APP_WORKER_OWNER_SELF_SERVE?: string;
}

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  app_id: string;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
  created_at: number;
}

export interface SubscriptionRow {
  user_id: string;
  stripe_customer_id: string;
  stripe_subscription_id: string | null;
  status: string;
  tier: string;
  price_id: string | null;
  current_period_end: number;
  cancel_at_period_end: number;
  created_at: number;
  updated_at: number;
}

export interface LicenseRow {
  key: string;
  app_id: string;
  user_id: string;
  issued_at: number;
  expires_at: number | null;
  revoked: number;
}

/**
 * Per-(app, user, day) usage rollup row. Mirrors the `usage_daily` table.
 * Payouts are archived (#381); this is retained for heartbeat rate limiting
 * and usage screens only.
 */
interface UsageRow {
  app_id: string;
  user_id: string;
  /** YYYY-MM-DD in UTC. */
  day: string;
  session_seconds: number;
  api_calls: number;
  /** Epoch ms of the most recent ping. */
  last_seen: number;
}

/** A pending / reviewed dev submission. Mirrors `submissions` table. */
export interface SubmissionRow {
  id: string;
  app_id: string;
  creator_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'published';
  name: string;
  category: string;
  description: string;
  icon: string | null;
  icon_bg: string | null;
  /** JSON-stringified string[]. Null when not set. */
  pro_features: string | null;
  suggested_monthly_price_cents: number | null;
  repo_url: string | null;
  /** #366: approved template the app was created from; null when provenance is unknown. */
  template_id: string | null;
  /** #366: exact template source commit; null when unknown. */
  template_rev: string | null;
  reviewer_id: string | null;
  rejection_reason: string | null;
  created_at: number;
  reviewed_at: number | null;
}

/** What `env.EMAIL.send()` takes, as verified app email uses it. */
export interface EmailSendMessage {
  from: string | { email: string; name: string };
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
}

/** The Cloudflare Email Service `send_email` binding. */
export interface EmailSendingBinding {
  send(message: EmailSendMessage): Promise<{ messageId: string }>;
}
