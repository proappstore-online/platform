// Self-contained PAS SDK. All primitives (auth, kv, counters, rooms, roles,
// proxy, db, etc.) hit the PAS backend — no FAS dependency at runtime.
import { Auth, resolveAuthMode, resolvePrivateApp } from './auth.js';
import { Kv } from './kv.js';
import { Counters } from './counters.js';
import { Rooms } from './rooms.js';
import { Video } from './video.js';
import { Roles } from './roles.js';
import { ApiProxy } from './proxy.js';
import { UserSecrets } from './user-secrets.js';
import { AI } from './ai.js';
import { Database } from './db.js';
import { Maps } from './maps.js';
import { Notifications } from './notifications.js';
import { SMS } from './sms.js';
import { Storage } from './storage.js';
import { Account } from './account.js';
import { SubscriptionApi } from './subscription.js';
import { BillingApi } from './billing.js';
import { LicenseApi } from './license.js';
import { Usage } from './usage.js';
import { Email } from './email.js';
import { Webhooks } from './webhooks.js';
import { Invites } from './invites.js';
import { Referrals } from './referrals.js';
import { Actions } from './actions.js';
import { Tokens } from './tokens.js';
import { Logs } from './logs.js';
import { WorkerHttp } from './worker-http.js';
import type { ProInitOptions } from './types.js';

// Vendored base primitive types — one import for app authors.
export type { User, Unsubscribe } from './base-types.js';
export type { AuthMode, AuthProvider, AuthStatus, RegisterOptions } from './auth.js';
export type { ConnectionState, Room, RoomEvent, RoomMessage, RoomPeer, RoomCloseInfo, RoomCloseKind } from './rooms.js';
export { ROOM_CLOSE_CODES, classifyClose } from './rooms.js';
export type { Video, VideoRoom, VideoJoinOptions, VideoQuality, RemoteVideo } from './video.js';
export type { DefaultRole, RoleAssignment } from './roles.js';
export { DEFAULT_ROLES } from './roles.js';
export type {
  Invite, InviteListItem, CreateInviteOptions, RedeemResult,
  DelegatedInvitePolicy, GroupAdminGrant,
} from './invites.js';
export { Referrals, REFERRAL_CAPTURE_TTL_MS } from './referrals.js';
export type {
  ReferralState, ReferralClaimResult, ReferralStorage, ContributionPeriodQuery, ContributionShare, PublicContributorCard, PublicContributors,
  PublicContributorCardResponse, PromoterContributions, PromoterStandings,
} from './referrals.js';
export { Actions, ActionError } from './actions.js';
export type { ActionVerifyResult, ActionCallOptions } from './actions.js';
export { BillingApi } from './billing.js';
export type { BillingProduct, BillingCheckoutRequest, BillingEntitlement, BillingPurchase, BillingMode, EntitlementStatus } from './billing.js';
// #392: breadcrumbs, delivery health and React error-boundary capture.
export type { Breadcrumb, BreadcrumbCategory, BreadcrumbData, LogHealth } from './logs.js';
// #390: request context for app.logs.capture / captureException.
export type { CaptureContext } from './trace.js';
export { Tokens } from './tokens.js';
export type { UserSecret } from './user-secrets.js';
export type { AppToken, MintedAppToken, CreateTokenOptions, TokenAccess } from './tokens.js';

export type {
  ProInitOptions,
  Subscription,
  SubscriptionStatus as SubscriptionStatusType,
  CheckoutRequest,
  LicenseInfo,
} from './types.js';

export type { QueryResult, ExecuteResult, Migration, MigrateResult } from './db.js';
export type { NotificationPayload, NotifyChannel, SendResult } from './notifications.js';
export type { SmsSendResult } from './sms.js';
export type {
  TextModelAlias,
  EmbedModelAlias,
  ChatMessage,
  GenerateOptions,
  GenerateResult,
  EmbedOptions,
  EmbedResult,
} from './ai.js';
export { TenantScope } from './tenant.js';
export { Usage } from './usage.js';
export type { UsageOptions } from './usage.js';
export { Email } from './email.js';
export { Account } from './account.js';
export type { DeleteHandler, PublicFileInfo } from './account.js';
export { Webhooks } from './webhooks.js';
export type { WebhookConfig, WebhookTestResult } from './webhooks.js';

// Re-export hooks and UI from subpaths so `import { useProAuth } from '@proappstore/sdk'` works.
// The subpath imports (`@proappstore/sdk/hooks`, `@proappstore/sdk/ui`) still work too.
export { useAuth, useSubscription, useGate, useNotifications, useTheme } from './hooks.js';
// Backward-compat aliases
export { useProAuth, useProSubscription, useProGate, useProNotifications } from './hooks.js';
export { ProProvider, useApp } from './provider.js';
export { AdminConsole, AdminErrorBoundary, useAdminContext, useAction } from './admin.js';
export type { AdminConsoleProps, AdminContextValue, UseActionOptions, ActionInvoker } from './admin.js';
export type { ProProviderProps } from './provider.js';
export { AppShell, ProShell } from './shell.js';
export type { AppShellProps, AppShellRenderContext, LocalAppShellRenderContext, AppShellNavContext, ProShellProps, ProShellRenderContext, ProShellNavContext, MenuItem, ShellErrorContext } from './shell.js';
export { useToast, useOnline } from './shell-resilience.js';
export type { ToastApi, ToastOptions, ShellToastVariant } from './shell-resilience.js';
export { PageHeader, useDocumentTitle } from './page.js';
export type { PageHeaderProps } from './page.js';
export { NavBar } from './navbar.js';
export type { NavBarProps, NavItem } from './navbar.js';
export {
  Avatar, ThemeToggle, TextSizeToggle, SignInButton, SignInButtons, ProfileMenu,
  ProBadge, SubscriptionStatus, UpgradeCard, BillingButton, GateScreen,
  ProProfilePage,
} from './ui.js';
export type { SignInButtonsProps, SignInProvider } from './ui.js';

/**
 * Pro SDK instance — all features hit the PAS backend.
 */
export class ProAppStore {
  readonly auth: Auth;
  readonly kv: Kv;
  readonly counters: Counters;
  readonly rooms: Rooms;
  /** Live audio/video on the Cloudflare Realtime SFU, admitted by the same `rooms` rule as `rooms` (#712): `join(roomId, { publish })`. */
  readonly video: Video;
  readonly roles: Roles;
  readonly proxy: ApiProxy;
  /** The signed-in user's own secrets for this app (#587): `set`, `delete`, `list` (never values). */
  readonly userSecrets: UserSecrets;
  readonly subscription: SubscriptionApi;
  /** What this app sells (#509): products, checkout, the user's own purchases and entitlements, the customer portal. */
  readonly billing: BillingApi;
  readonly license: LicenseApi;
  readonly db: Database;
  readonly storage: Storage;
  /** Per-app account deletion (#379): `onDelete(handler)`, `delete()`. */
  readonly account: Account;
  readonly maps: Maps;
  readonly notifications: Notifications;
  readonly sms: SMS;
  readonly ai: AI;
  readonly usage: Usage;
  readonly email: Email;
  readonly webhooks: Webhooks;
  readonly invites: Invites;
  /** Referral capture across sign-in (#550): keeps a `?ref=` code and claims it once signed in. Started automatically. */
  readonly referrals: Referrals;
  readonly actions: Actions;
  /** Personal app tokens for the HTTP actions route (#154). */
  readonly tokens: Tokens;
  /** Runtime error capture — auto-captures errors + records failed ops to app_logs. */
  readonly logs: Logs;
  /** The app's own worker (#260): `pro.worker.fetch('/v1/ping')` → `/.pas/worker/v1/ping`. */
  readonly worker: WorkerHttp;
  /** The app id this instance was initialised with. */
  readonly appId: string;

  constructor(opts: ProInitOptions) {
    this.appId = opts.appId;
    const apiBase = opts.proApiBase ?? 'https://api.proappstore.online';
    const authMode = resolveAuthMode(opts.authMode);
    this.auth = new Auth(opts.appId, apiBase, authMode);
    const dataApiBase = opts.dataApiBase ?? (this.auth.usesPlatformCookie ? '/.pas/data' : `https://data-${opts.appId}.proappstore.online`);
    this.kv = new Kv(opts.appId, apiBase, this.auth);
    this.counters = new Counters(opts.appId, apiBase, this.auth);
    // Constructed before Rooms and Actions: both report to the logger (#106, #392).
    this.logs = new Logs(opts.appId, apiBase, this.auth, opts.monitoring ?? {});
    this.auth.setTelemetryReporter(this.logs);
    // #392: platform calls that never got a response (offline, DNS, CORS, timeout)
    // are seen by no server. A cancellation the caller asked for is a breadcrumb;
    // anything else one error event, with no trace (nothing correlates to it), so
    // repeats fold into one entry instead of flooding the queue.
    const logs = this.logs;
    this.auth.observeTransportFailures(({ kind, operation, durationMs, error }) => {
      if (kind === 'cancelled') logs.addBreadcrumb('network', `${operation} cancelled`, { durationMs });
      else logs.captureException(error, { operation, result: 'error', errorCode: kind === 'timeout' ? 'timeout' : 'network_error', durationMs, category: 'network' });
    });
    this.rooms = new Rooms(opts.appId, apiBase, this.auth, this.logs);
    this.video = new Video(opts.appId, apiBase, this.auth, this.rooms);
    this.roles = new Roles(opts.appId, apiBase, this.auth);
    this.proxy = new ApiProxy(opts.appId, apiBase, this.auth);
    this.userSecrets = new UserSecrets(opts.appId, apiBase, this.auth);
    this.subscription = new SubscriptionApi(opts.appId, apiBase, this.auth);
    this.billing = new BillingApi(opts.appId, apiBase, this.auth);
    this.license = new LicenseApi(opts.appId, apiBase, this.auth);
    this.db = new Database(opts.appId, dataApiBase, this.auth);
    this.storage = new Storage(opts.appId, apiBase, this.auth, resolvePrivateApp(opts.visibility));
    this.account = new Account(opts.appId, apiBase, this.auth);
    this.maps = new Maps(apiBase, this.auth);
    this.notifications = new Notifications(opts.appId, apiBase, this.auth);
    this.sms = new SMS(opts.appId, apiBase, this.auth);
    this.ai = new AI(apiBase, this.auth);
    this.usage = new Usage(opts.appId, apiBase, this.auth);
    this.email = new Email(opts.appId, apiBase, this.auth);
    this.webhooks = new Webhooks(opts.appId, apiBase, this.auth);
    this.invites = new Invites(opts.appId, apiBase, this.auth);
    this.referrals = new Referrals(opts.appId, apiBase, this.auth);
    // Capture a personal link's code now, and claim it each time a person is signed in (a no-op when none was captured).
    this.referrals.capture();
    this.auth.onChange((user) => { if (user) void this.referrals.claim(); });
    this.worker = new WorkerHttp();
    this.actions = new Actions(opts.appId, apiBase, this.auth, this.logs);
    this.tokens = new Tokens(opts.appId, apiBase, this.auth);
    // Auto-start telemetry unless the app opts out. Wrapped in try-catch
    // because localStorage can throw in incognito, sandboxed iframes, or
    // when storage quota is exceeded.
    if (opts.usage?.auto !== false) {
      try { this.usage.start(); } catch { /* non-fatal — app runs without usage tracking */ }
    }
    // Runtime error capture. Started here rather than lazily so a crash during the
    // app's own first render is still recorded — the white-screen case is exactly
    // what platform#105 exists for, and it happens before any app code could call
    // start() itself.
    if (opts.monitoring?.auto !== false) {
      try { this.logs.start(); } catch { /* non-fatal — app runs without monitoring */ }
    }
    // Breadcrumbs belong to one session: forget them when the signed-in user
    // signs out or changes (#392).
    let lastUserId: string | null = null;
    this.auth.onChange((user) => {
      const id = user?.id ?? null;
      if (lastUserId !== null && id !== lastUserId) this.logs.clearBreadcrumbs();
      lastUserId = id;
    });
  }
}

/** Create a new ProAppStore SDK instance. Includes all free + pro features. */
export function initPro(opts: ProInitOptions): ProAppStore {
  return new ProAppStore(opts);
}
