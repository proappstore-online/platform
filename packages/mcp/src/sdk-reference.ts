/**
 * Browser-snippet/reference builder for the `sdk_reference` MCP tool.
 *
 * Returns the per-feature documentation sections for @proappstore/sdk as a
 * record keyed by feature name. The tool joins/selects from this map.
 */
/**
 * What every create-app path hands the building AI (#237): provision_pas_app and
 * scaffold_app success output, and platform_guide. One source, so the MCP tells
 * one story — and an AI that only ever sees MCP output still builds on AppShell
 * with real navigation from the first render instead of hand-rolled chrome.
 */
export const BUILD_WITH_APPSHELL = `## Next — build the app on AppShell (the standard app frame)
1. First, wrap the whole app in \`<AppShell app={app} appName="…" nav={[…]}>\` from '@proappstore/sdk'. List every screen in \`nav\` ({ label, href, title? }): the shell renders the app's main navigation as \`<nav aria-label="Main">\` in its topbar, marks the current route and collapses to a menu on small screens. Do not put navigation on a page, do not hand-roll a header, navbar or profile menu, and do not stack a second bar under the shell.
2. Render the screen for \`location.pathname\` (or pass \`onNavigate={navigate}\` with a router). Start each screen with \`<PageHeader title="…" />\` (its one h1) and \`useDocumentTitle('…')\`.
3. Build screens from the SDK components — Button, Card, Input, Modal, Tabs, EmptyState, Spinner, useToast — not hand-rolled UI. The error boundary, loading fallback, toast region, offline banner and skip link come with the shell.
A complete minimal app: sdk_reference({ feature: 'shell' }). Every UI component: sdk_reference({ feature: 'components' }).`;

export function buildSdkReferenceSections(): Record<string, string> {
  return {
    shell: `## Start here: AppShell is the app frame
Every PAS app is wrapped in \`AppShell\` — FIRST, before any screen. It owns the sign-in and subscription gates, the topbar (app name, text size, profile menu), the app's main navigation, the footer, and the resilience layer. Do not hand-roll any of it.
\`ProShell\` remains a deprecated alias for the same React component and types for at least one major version; existing apps can change names without resetting mounted state.

\`\`\`tsx
// web/src/App.tsx — a complete minimal app
import { initPro, AppShell, PageHeader, useDocumentTitle, Button, EmptyState, useToast } from '@proappstore/sdk'

const app = initPro({ appId: 'my-app', authMode: 'platform-cookie' })

// Every screen, once. The shell renders these as <nav aria-label="Main"> in its topbar.
const NAV = [
  { label: 'Home', href: '/', title: 'Home — My App' },
  { label: 'Cases', href: '/cases', title: 'Cases — My App' },
]

export default function App() {
  return (
    <AppShell app={app} appName="My App" nav={NAV}>
      <Screens />
    </AppShell>
  )
}

// Items are plain links: a click loads that path and the platform serves the app for it.
function Screens() {
  const path = window.location.pathname
  if (path.startsWith('/cases')) return <Cases />
  return <Home />
}

function Home() {
  return <PageHeader title="Home" description="What this app is for" />
}

function Cases() {
  useDocumentTitle('Cases — My App')
  const toast = useToast()
  return (
    <>
      <PageHeader title="Cases" actions={<Button onClick={() => toast.show('Case created', { variant: 'success' })}>New case</Button>} />
      <EmptyState title="No cases yet" description="Create the first one." />
    </>
  )
}
\`\`\`

### How do I add navigation?
Pass the screens as \`nav\` — that is the only step. The shell renders \`<nav aria-label="Main">\`, marks the current route (\`aria-current="page"\`, nested routes mark their section), collapses to a menu button below 640 px, and sets a nav item's \`title\` as the tab title.
- With a router: \`<AppShell … nav={NAV} onNavigate={navigate}>\` — clicks navigate client-side, and the shell scrolls to top / restores on back-forward and moves focus to the new screen's heading.
- Custom navbar: \`renderNav={({ items, currentPath, onNavigate }) => …}\` (render a \`<nav aria-label="Main">\`).
- Custom topbar: \`renderTopbar={({ appName, nav, profileMenu, textSizeToggle }) => …}\` — place \`nav\`.
- Never: navigation inside a page, or a second navbar under the shell.

### Built in — nothing to wire
Error boundary around the screens (fallback with Try again, error recorded via app.logs; \`renderError\` to customise) · Suspense spinner for \`lazy()\` screens (\`renderLoading\`) · toast region (\`useToast\`) · offline banner (\`useOnline()\` for data screens) · skip link to \`<main id="main">\`.

### In each screen
\`<PageHeader title description? actions? />\` (the screen's one h1) · \`useDocumentTitle('…')\` · the SDK components (sdk_reference({ feature: 'components' })).

AppShell props: app, appName, nav, onNavigate, renderNav, allowFree, showThemeToggle, menuItems, hideTopbar, hideFooter, renderTopbar, renderFooter, renderError, renderLoading.
Full docs: https://docs.proappstore.online/sdk-overview/#appshell-component`,
    components: `## UI components — what exists (use these, don't hand-roll)
Everything imports from '@proappstore/sdk' (also '@proappstore/sdk/ui'). All are styled on the platform design tokens, follow light/dark theme, and carry their accessibility.

**App frame and navigation**
- \`AppShell\` — the app frame: gates, topbar, main navigation (\`nav\`), footer, resilience layer. See sdk_reference({ feature: 'shell' }).
- \`NavBar\` — the main navigation on its own (\`items\`, \`currentPath?\`, \`onNavigate?\`), for a \`hideTopbar\` layout.
- \`PageHeader\` — \`title\`, \`description?\`, \`actions?\`: the screen's single h1.
- \`useDocumentTitle(title)\` — the tab title for the screen.

**Feedback**
- \`useToast()\` — \`show(message, { variant: 'info' | 'success' | 'error', duration? })\`, \`dismiss(id)\` (inside AppShell).
- \`Toast\` — a standalone toast (\`open\`, \`message\`, \`variant?\`, \`onClose\`, \`duration?\`); prefer useToast inside AppShell.
- \`Spinner\` — \`size?\`, \`color?\`.
- \`EmptyState\` — \`title\`, \`description?\`, \`icon?\`, \`action?\`.
- \`useOnline()\` — true/false, for a data screen's offline state.

**Controls and layout**
- \`Button\` — \`variant?: 'primary' | 'secondary' | 'ghost' | 'danger'\`, \`size?: 'sm' | 'md'\`, \`loading?\`, plus button attributes.
- \`Input\` — \`label?\`, \`error?\`, plus input attributes.
- \`Card\` — \`children\`, \`padding?\`, \`onClick?\`.
- \`Modal\` — \`open\`, \`onClose\`, \`title?\`, \`children\`, \`width?\` (Escape closes).
- \`Tabs\` — \`tabs: { key, label, content }[]\`, \`defaultTab?\`.

**Account and subscription**
- \`Avatar\` — \`user\`, \`size?\`. \`SignInButton\` — \`app\`, \`label?\`, \`provider?\`. \`SignInButtons\` — \`app\`, \`providers?\` (default GitHub + Google; AppShell and GateScreen take \`providers\` too).
- \`ProfileMenu\` — \`app?\`, \`showThemeToggle?\`, \`showBilling?\` (AppShell already renders one).
- \`ProProfilePage\` — \`app?\`, \`showThemeToggle?\`: full account page.
- \`ProBadge\` — \`size?\`. \`SubscriptionStatus\` — \`app?\`, \`showUpgrade?\`. \`UpgradeCard\` — \`app?\`, \`title?\`, \`description?\`, \`priceLabel?\`, \`features?\`. \`BillingButton\` — \`app?\`, \`label?\`, \`variant?\`.
- \`GateScreen\` — \`gate\`, \`app?\`, \`appName?\` (AppShell uses it for its gates).
- \`ThemeToggle\`, \`TextSizeToggle\` — the theme and text-size controls (both already in AppShell).

Full docs: https://docs.proappstore.online/ui/`,
    auth: `## Auth
\`\`\`tsx
import { initPro } from '@proappstore/sdk'
// Hosted apps: platform-cookie mode — the session lives in an HttpOnly cookie,
// never in JS (Application Standard PAS-AUTH-001, https://docs.proappstore.online/standard/auth/#pas-auth-001)
const app = initPro({ appId: 'my-app', authMode: 'platform-cookie' })
await app.auth.init()
app.auth.signIn()        // GitHub OAuth
app.auth.signOut()
app.auth.user            // { id, name, login, avatarUrl } | null
// app.auth.token is null in platform-cookie mode — never build requests from it (PAS-AUTH-003)
app.auth.signIn('google') // Google OAuth
await app.auth.signInWithEmail('user@example.com') // magic link

// Provisioned credential accounts (username + password, NO email/OAuth) —
// for kids/students without email. An adult (creator) provisions; the child
// signs in with the returned login + password. Mints a normal PAS session.
const { login, password } = await app.auth.provisionChild({ displayName: 'Sam' })
// → show login+password to the adult ONCE (never retrievable again)
await app.auth.signInWithCredentials(login, password) // child sign-in
\`\`\``,
    kv: `## Per-user KV Storage
\`\`\`tsx
await app.kv.set('key', { any: 'json' })
const val = await app.kv.get('key')
await app.kv.delete('key')
const keys = await app.kv.list({ prefix: 'draft:' })
const many = await app.kv.getMany(keys)
\`\`\`
Limits: 10MB/user on Pro (1MB on Free).`,
    counters: `## Shared Counters
\`\`\`tsx
await app.counters.increment('likes')       // +1, auth required
await app.counters.increment('score', 10)   // +10
await app.counters.get('likes')             // no auth needed
await app.counters.list()
\`\`\``,
    rooms: `## Real-time Rooms (WebSocket)
\`\`\`tsx
const room = app.rooms.join('lobby')
room.send({ type: 'move', x: 10 })
room.onMessage(msg => console.log(msg))
room.onPeers(peers => console.log(peers))
room.close()
\`\`\`
Limits: 32 peers/room, no per-app room cap, no LRU; a room with peers is never evicted (24 h with no peers clears its storage).
Close codes: 4429 room_full (capacity, no retry), 4401 unauthorized (sign in again). room.onClose(info => info.kind) → 'capacity' | 'auth' | 'network' | 'normal' | 'server'; the SDK only auto-reconnects on network/server.`,
    video: `## Live Video (Cloudflare Realtime SFU)
\`\`\`tsx
const video = await app.video.join('show:friday', { publish: cameraStream, quality: 'high' }) // publish optional
video.remotes                      // [{ uid, login, stream }] -> <video autoPlay playsInline>, srcObject = stream
video.onRemoteAdded(r => attach(r.stream)); video.onRemoteRemoved(uid => detach(uid))
video.publish(stream); video.unpublish(); video.leave()
// React: const { remotes, status, error } = useVideo('show:friday', { publish: cameraStream })
\`\`\`
Same room id and \`mcp.json\` \`rooms\` rule as app.rooms: the rule's \`authorize\` action admits viewers, its \`publish\` action (optional; without it nobody publishes) admits publishers.
Simulcast (3 layers) with a bitrate ceiling; max 4 publishers per room; \`quality\` high|medium|low picks the layer you receive. Cloudflare credentials stay on the server.`,
    proxy: `## Secret-injecting API Proxy
\`\`\`tsx
const res = await app.proxy.fetch('api.example.com/v1/data')
\`\`\`
Requires \`initPro({ appId, authMode: 'platform-cookie' })\`. The proxy spends the app's
secrets, so it only answers calls mediated through the app's own origin; a
legacy-bearer call gets 403.

### Per-user secrets (BYO keys)
Declare names in mcp.json \`"user_secrets": [{ "name": "OPENAI_KEY", "label": "…", "description": "…" }]\`, add a rule with
\`pas proxy allow <pattern> --inject bearer --user-secret OPENAI_KEY\`, then:
\`\`\`tsx
await app.userSecrets.set('OPENAI_KEY', keyTheUserPasted)   // write-only
await app.userSecrets.list()                                // [{ name, updatedAt, lastUsedAt }], never values
await app.userSecrets.delete('OPENAI_KEY')
\`\`\`
The rule injects the calling user's own key; a user without one gets 412 user_secret_missing, never the app secret.`,
    db: `## Per-app SQL Database (D1)

### Schema lives in migrations.json (canonical — applied on every deploy)
Put the app's schema in a \`migrations.json\` file at the repo root. The deploy applies
it to D1 BEFORE the frontend goes live and BEFORE mcp.json actions register, so an
action can never reference a column that isn't there yet. Every column your mcp.json
actions read/write MUST exist in migrations.json.
\`\`\`json
{ "migrations": [
  { "name": "0001_init", "sql": "CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, user_id TEXT, title TEXT NOT NULL, city TEXT, created_at INTEGER NOT NULL)" }
] }
\`\`\`
Rules (enforced by the platform on deploy):
- ADDITIVE ONLY — CREATE TABLE/INDEX, ALTER TABLE … ADD COLUMN, INSERT. DROP / RENAME /
  DELETE / UPDATE are rejected and fail the deploy. Evolve by adding, never dropping;
  keep new columns nullable/defaulted so old rows and old code stay valid. In particular,
  \`ALTER TABLE ... ADD COLUMN ... NOT NULL\` must include a non-null \`DEFAULT\`; otherwise split it:
  add a nullable/defaulted column first, deploy compatible code, then tighten/contract later.
- NEVER edit an applied migration — add a new one (0002_…, 0003_…). Applied names are
  tracked, so redeploys are idempotent.

\`\`\`tsx
// migrations.json is authoritative; app.db.migrate mirrors it for local iteration:
await app.db.migrate([{ name: '0001_init', sql: '...' }])
const tables = await app.db.tables()

// User-facing reads/writes should use registered app actions:
const { rows } = await app.actions.call<{ rows: Event[] }>('list_events', { city: 'SF' })
await app.actions.call('create_event', { title: 'Meetup', city: 'SF' })
// A verify action runs a platform verifier (e.g. chess.replay) between a scoped read
// and a write guarded on the verdict — the trusted path for logic SQL cannot express:
const v = await app.actions.call<ActionVerifyResult>('claim_game_over', { game_id })
if (v.ok && v.output.over) { /* result + reason were derived server-side */ }
\`\`\``,
    storage: `## File Storage (R2)
\`\`\`tsx
await app.storage.upload('photos/pic.jpg', file, 'image/jpeg')
await app.storage.uploadPublic('avatar.jpg', file, 'image/jpeg')
const url = app.storage.publicUrl('avatar.jpg')  // for <img src>
const res = await app.storage.download('photos/pic.jpg')
const files = await app.storage.list()
await app.storage.delete('photos/pic.jpg')
\`\`\``,
    maps: `## Maps + Geocoding + Routing
\`\`\`tsx
const results = await app.maps.geocode('Times Square, NYC')
const place = await app.maps.reverseGeocode(40.758, -73.985)
const route = await app.maps.route(from, to)
// route.geometry, route.distanceMeters, route.durationSeconds
const mapUrl = app.maps.embedUrl(lat, lng)   // for <iframe>
const tileUrl = app.maps.staticUrl(lat, lng) // for <img>
\`\`\`
OpenStreetMap powered, no Google keys needed.`,
    ai: `## Server-side AI (Workers AI)
\`\`\`tsx
const { text } = await app.ai.generate('Write a haiku')
const { text } = await app.ai.generate('Summarize...', { model: 'smart' })
const { text } = await app.ai.chat([
  { role: 'system', content: 'You are helpful.' },
  { role: 'user', content: 'Hello' }
])
const { vectors } = await app.ai.embed(['hello', 'world'])
\`\`\`
Models: 'fast' (Llama 8B), 'smart' (Llama 70B). Included in subscription.`,
    notifications: `## Push Notifications (Web Push)
\`\`\`tsx
await app.notifications.subscribe()
await app.notifications.isSubscribed()
await app.notifications.send('user-id', { title: 'Hey!', body: 'Event soon.' })
await app.notifications.broadcast({ title: 'New!', body: 'Check it out.' })
\`\`\``,
    sms: `## SMS (Twilio-backed)
\`\`\`tsx
await app.sms.send('+15551234567', 'Confirmed!')
await app.sms.broadcast(['+1555...', '+1555...'], 'Reminder!')
\`\`\`
Creator-only. Numbers must be E.164.`,
    subscription: `## Subscription (Stripe)
\`\`\`tsx
const sub = await app.subscription.status()
// { status, tier, priceId, currentPeriodEnd, cancelAtPeriodEnd } | null
await app.subscription.openCheckout({ priceId, successUrl, cancelUrl })
await app.subscription.openPortal(returnUrl)
\`\`\``,
    tenant: `## Multi-tenant Helpers
\`\`\`tsx
const tx = app.db.tenant('studio-123')
await tx.insert('clients', { id: 'c-1', name: 'Alice' })
const alice = await tx.find('clients', { id: 'c-1' })
const all = await tx.findMany('clients')
await tx.update('clients', { id: 'c-1' }, { name: 'Alicia' })
await tx.delete('clients', { id: 'c-1' })
await tx.count('clients')
\`\`\`
Auto-scopes all queries by tenant_id. Tables need a \`tenant_id TEXT\` column.`,
    hooks: `## React Hooks
\`\`\`tsx
import { useProAuth, useProSubscription, useProGate, useProNotifications, useTheme, useToast, useOnline, useDocumentTitle } from '@proappstore/sdk'

const { user, loading, signIn, signOut, deleteAccount } = useProAuth(app)
// deleteAccount: THIS app only — runs app.account.onDelete(handler) first (delete/anonymise your own db rows),
// then the platform removes kv, files, public uploads, roles for this user in this app, then signs out.
const { isPro, upgrade, manageBilling } = useProSubscription(app)
const { gate, user, signIn, upgrade } = useProGate(app)
const { theme, preference, setPreference } = useTheme()
const { isSubscribed, subscribe, unsubscribe } = useProNotifications(app)
const toast = useToast()        // inside AppShell: toast.show('Saved', { variant: 'success' })
const online = useOnline()      // false while the connection is down
useDocumentTitle('Cases — My App')
\`\`\``,
    ui: `## UI Components
\`\`\`tsx
import {
  initPro, AppShell, NavBar, PageHeader, useDocumentTitle, useToast, useOnline,
  Button, Card, Input, Modal, Spinner, EmptyState, Tabs, Toast,
  Avatar, SignInButton, SignInButtons, ProBadge, ProfileMenu, ProProfilePage, ThemeToggle, TextSizeToggle,
  SubscriptionStatus, UpgradeCard, BillingButton, GateScreen,
} from '@proappstore/sdk'
// Start with sdk_reference({ feature: 'shell' }); the full list: sdk_reference({ feature: 'components' }).

// The app frame: auth gate, subscription gate, topbar, avatar menu — and the app's
// main navigation. Every multi-screen app declares its screens with \`nav\`: the shell
// renders <nav aria-label="Main"> in the topbar, marks the current route
// (aria-current), and collapses to a menu button on small screens. Items are links;
// render the screen for location.pathname, or pass onNavigate={navigate} with a router.
<AppShell
  app={app}
  appName="My App"
  nav={[{ label: 'Home', href: '/' }, { label: 'Cases', href: '/cases' }]}
  menuItems={[{ label: 'Profile', onClick: () => navigate('/profile') }]}
>
  {children}
</AppShell>

// Custom topbar, keeping the gates: place the rendered \`nav\` with the account controls.
// (renderNav={({ items, currentPath, onNavigate }) => …} replaces only the navbar.)
<AppShell
  app={app}
  appName="My App"
  nav={NAV}
  renderTopbar={({ appName, nav, profileMenu, textSizeToggle }) => (
    <header className="top-nav">
      <a href="/">{appName}</a>
      {nav}
      {textSizeToggle}
      {profileMenu}
    </header>
  )}
>
  {children}
</AppShell>

// Fully custom shell chrome, while keeping auth/subscription gates (render your own
// <nav aria-label="Main">, e.g. the exported <NavBar items={NAV} />):
<AppShell app={app} appName="My App" hideTopbar hideFooter>
  {children}
</AppShell>

// Built into AppShell: error boundary (renderError), Suspense spinner for lazy screens
// (renderLoading), offline banner, skip link to <main id="main">, and — with onNavigate —
// scroll + focus on route changes. In screens:
useDocumentTitle('Cases — Support')            // or a \`title\` on the nav item
<PageHeader title="Cases" actions={<Button>New</Button>} />   // the screen's one h1
const toast = useToast(); toast.show('Saved', { variant: 'success' })

// Individual components:
<Avatar user={user} size={32} />
<ProBadge size="md" />
<ThemeToggle />
<ProfileMenu app={app} />
<SubscriptionStatus app={app} />
<UpgradeCard app={app} />
<BillingButton app={app} variant="secondary" />
<GateScreen gate={gate} app={app} appName="My App" />
<ProProfilePage app={app} />
\`\`\`
Full docs: https://docs.proappstore.online/ui/`,
    recipes: `## Recipes (pre-built code patterns)
Available recipes — copy-paste-ready patterns using the PAS SDK, design system, and pre-installed libraries:

- **crud-list** — Fetch rows through a registered app action, render a list with cards, click to view detail
- **form-create** — Form to create a row through a registered app action with inline validation
- **search-filter** — Search bar with debounce, category filter, sort dropdown
- **modal** — Accessible modal with backdrop, escape to close, focus trap
- **file-upload** — Upload images/files to app.storage with drag-drop and preview
- **data-table** — Sortable table with pagination for action query results
- **tabs** — Accessible tab switcher with active state
- **i18n-setup** — Multi-language setup with react-i18next and language switcher
- **icons** — Pre-installed lucide-react icon library reference
- **maps-autocomplete** — Location input with debounced geocode and dropdown
- **realtime-chat** — WebSocket chat room with presence and typing indicator
- **ai-chat** — Multi-turn chat with server-side AI (Workers AI)
- **notifications** — Push notification subscribe, send, and bell component
- **roles-rbac** — Role-based access control with app.roles
- **kv-preferences** — Per-user settings stored in KV with React state sync
- **stripe-paywall** — Gate premium features behind a Stripe subscription
- **email-send** — Transactional email (100/day free)
- **map-embed** — Embed OpenStreetMap iframe and show driving directions

Use the \`recipe\` MCP tool with a recipe name to get the full code.`,
    design_system: `## Design System (CSS Classes)
Prefer the SDK components (sdk_reference({ feature: 'components' })) — AppShell, PageHeader, Button, Card, Input, Modal, Tabs, EmptyState — over these classes; use the classes for app-specific layout.
The PAS app scaffold includes a design system with CSS custom properties and utility classes in \`src/index.css\`.

### Colors (CSS variables)
\`\`\`css
var(--accent)    /* Brand accent (configurable per app) */
var(--ink)       /* Primary text */
var(--muted)     /* Secondary text */
var(--paper)     /* Background */
var(--line)      /* Borders */
var(--panel-hover) /* Hover state for panels */
var(--danger)    /* Error / destructive state (with --danger-soft background) */
\`\`\`

### Layout
- \`.card\` — Panel with border, shadow, padding, rounded corners
- \`.empty-state\` — Centered message with icon + text + action

### Buttons
- \`.btn .btn-primary\` — Accent-colored filled button
- \`.btn .btn-secondary\` — Outlined button
- \`.btn .btn-ghost\` — Transparent/minimal button

### Forms
- \`.input\` — Styled input/select with border, focus ring

### Tags
- \`.badge .badge-accent\` — Accent-colored pill
- \`.badge-success\` — Green pill
- \`.badge-error\` — Red pill

### Typography
- \`.display-font\` — Display/heading font (Fraunces)
- Body font is Manrope (inherited)

### Icons
Import from \`lucide-react\`: \`import { MapPin, Plus, Search } from 'lucide-react'\`
Never use emoji for icons. Sizes: 14-16 inline, 20-24 buttons, 40-48 empty states.

### Dates
\`import { format, formatDistanceToNow } from 'date-fns'\` (pre-installed)`,
  };
}
