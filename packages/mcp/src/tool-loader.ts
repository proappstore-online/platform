import { text, type Text } from "./text-result.js";
import { APP_GUIDE_TOOL, appToolAnnotations, appToolReads } from "./tool-metadata.js";
/**
 * Load app tools from the platform API and register them on the MCP server.
 *
 * Two surfaces, one executor (#157):
 *
 *   · `/mcp/apps/<app_id>` — that ONE app's tools, registered under their
 *     manifest names beside the fixed `whoami` / `mcp_audit_log`
 *     (`registerAppTools`). Fetched from `GET /v1/apps/:appId/tools`, which
 *     returns the allowlisted public view (#158): never SQL.
 *   · `/mcp` — the shared platform endpoint registers NO app tools, so its size
 *     does not depend on how many apps exist. It reaches any app's tools through
 *     `list_app_tools(app_id)` → `call_app_tool(app_id, tool, params)`
 *     (`registerAppDiscoveryTools`), which read the same per-app listing.
 *
 * Both paths execute through the platform action executor
 * (`POST /v1/apps/:appId/actions/:name`, `executeToolCall`), which is the real
 * authority on auth and params. Nothing here re-validates a manifest.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { gateMutation, type SafetyEnv } from './safety.js';
import { errText } from './errors.js';
import { fetchAppGuide, guideToolResult, invalidateGuideCache, PROMPT_ARG_SHAPE } from './app-guide.js';

interface ToolParam {
  type: string;
  description?: string;
  optional?: boolean;
  default?: unknown;
  max?: number;
}

interface ToolManifest {
  name: string;
  description: string;
  /** `verify` (#148) runs a platform verifier and may write; it is gated as a mutation here. */
  operation: 'query' | 'execute' | 'batch' | 'verify' | 'worker';
  /** `worker` (#579): a call that only reads; absent or false, it is gated as a mutation. */
  read_only?: boolean;
  sql?: string;
  statements?: string[];
  verifier?: string;
  params: Record<string, ToolParam>;
  requires_auth?: boolean;
  auth?: {
    required?: boolean;
    platform_roles?: string[];
    app_roles?: string[];
  };
  /** Always pre-loaded on an app-scoped session, even when the manifest is large (#117). */
  core?: boolean;
  /** Runs only on the platform scheduler; the executor refuses it over HTTP/MCP (#203). */
  scheduled?: boolean;
  /** #254: who may run it; absent means users. */
  callers?: string[];
  /** #500: only the signed-in owner in the app's own UI may run it; an assistant session neither lists nor calls it. */
  owner_ui_only?: boolean;
}

export interface AppTool extends ToolManifest {
  app_id: string;
  /** #428: 'staged' until the app goes live. Only the app's team is ever shown a staged action. */
  state?: 'staged' | 'live';
}

/** Tools every app-scoped session carries besides the app's own; a manifest name that collides
 *  with one is skipped (and logged) rather than shadowing it. */
const FIXED_APP_SCOPED_TOOLS = ['whoami', 'mcp_audit_log'] as const;

const APP_ID_RE = /^[a-z][a-z0-9-]{0,57}$/;

/**
 * Pre-flight platform-role check for an app tool. The backend action executor
 * (enforceActionAuth in backend/routes/actions.ts) is the REAL authority; this
 * mirrors only the manifest's PLATFORM-role requirement at the MCP edge so a
 * caller lacking it gets a fast, clear error instead of an opaque backend 403.
 *
 * app_roles are deliberately NOT enforced here: the session token's per-app
 * roles are minted at login and can lag a just-granted role in the app_roles D1
 * table, so pre-rejecting on them would risk a false denial. The backend checks
 * those live against D1. Platform roles use the verified session claims; the backend remains the
 * final authority.
 */
export function checkPlatformRoles(tool: AppTool, roles: string[]): string | null {
  const required = tool.auth?.platform_roles ?? [];
  if (required.length === 0) return null;
  if (roles.some((r) => required.includes(r))) return null;
  return `Error: ${tool.app_id}/${tool.name} requires platform role(s): ${required.join(', ')}. Your session has: ${roles.join(', ') || '(none)'}. Ask the app owner to grant one.`;
}

interface ToolsResponse {
  tools: AppTool[];
}

// Cache one app's tools for 60 seconds, keyed per app so one connection cannot
// widen another. There is no global cache and no global fetch any more (#157):
// the cross-app `GET /v1/tools` is retired (#193).
const cachedTools = new Map<string, { tools: AppTool[]; time: number; fetched: number; etag: string | null }>();
/**
 * How long one isolate reuses an app's signed-out tool list. Short because it is
 * also the bound on how long a public → private flip (#259) can keep listing the
 * app's tool metadata to callers the app no longer admits (never its data — every
 * call is re-checked in the backend). See index.ts PUBLIC_APP_TTL_MS.
 */
export const TOOL_CACHE_TTL_MS = 10_000;

/**
 * #609: once the TTL lapses the list is revalidated with the backend's ETag (a 1-row
 * read; the visibility check still runs) rather than re-read in full. This caps how
 * long one fetched copy may be revalidated, so a change the stamp does not track (a
 * backend deploy that changes the public view) still reaches every isolate.
 */
export const TOOL_LIST_MAX_AGE_MS = 10 * 60_000;

/**
 * One app's registered tools, from `GET /v1/apps/:appId/tools` (public view — never SQL).
 *
 * Fetched signed out first, which is what the shared per-app cache holds. A
 * private app (#259) refuses that: its list is then asked for AS the caller, and
 * never cached — it is per-caller, and a cached copy would outlive a revoked
 * role. A refusal also drops any cached copy from before the app went private.
 */
export async function fetchTools(api: Fetcher, apiBase: string, appId: string, token?: string | null): Promise<AppTool[]> {
  const now = Date.now();
  const cacheKey = `app:${appId}`;
  const cached = cachedTools.get(cacheKey);
  if (cached && now - cached.time < TOOL_CACHE_TTL_MS) return cached.tools;

  const url = `${apiBase}/v1/apps/${encodeURIComponent(appId)}/tools`;
  const revalidate = cached?.etag && now - cached.fetched < TOOL_LIST_MAX_AGE_MS ? cached.etag : null;
  let res: Response;
  try {
    res = revalidate ? await api.fetch(url, { headers: { 'If-None-Match': revalidate } }) : await api.fetch(url);
  } catch (err) {
    console.error(`Failed to fetch tools (network):`, err);
    return cached?.tools ?? [];
  }
  if (res.status === 304 && cached) {
    cached.time = now;
    return cached.tools;
  }
  if (res.status === 401 || res.status === 403) {
    cachedTools.delete(cacheKey);
    if (!token) return [];
    try {
      res = await api.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      console.error(`Failed to fetch tools (network):`, err);
      return [];
    }
    if (!res.ok) return [];
    return toolsFrom((await res.json()) as ToolsResponse, appId).map(publicToolFields);
  }
  if (!res.ok) {
    console.error(`Failed to fetch tools: ${res.status}`);
    return cached?.tools ?? [];
  }

  const tools = toolsFrom((await res.json()) as ToolsResponse, appId);
  cachedTools.set(cacheKey, { tools, time: now, fetched: now, etag: res.headers.get('ETag') });
  return tools;
}

function toolsFrom(data: ToolsResponse, appId: string): AppTool[] {
  // #203: a scheduled action is platform-only — the executor 403s it — so no
  // session registers, lists or resolves it by name. (`scheduled` on the public
  // view; `schedule` on the full manifest a team member receives.)
  return (data.tools ?? [])
    // #254: a worker/hook-only action refuses user sessions, so it is hidden too.
    // #500: an owner-UI-only action is not offered to an assistant (the executor refuses it too).
    .filter((tool) => !tool.scheduled && !(tool as { schedule?: unknown }).schedule && (tool.callers ?? ['user']).includes('user') && tool.owner_ui_only !== true)
    .map((tool) => ({ ...tool, app_id: appId }));
}

/**
 * A caller asking as themselves may be on the app's team and receive the full
 * manifest. The session keeps only the fields of the backend's public view
 * (publicToolView, #158) — an allowlist, so no SQL is registered into an MCP
 * session or echoed back to a model.
 */
function publicToolFields(tool: AppTool): AppTool {
  return {
    app_id: tool.app_id,
    name: tool.name,
    description: tool.description,
    operation: tool.operation,
    ...(tool.read_only === true ? { read_only: true } : {}),
    ...(tool.verifier !== undefined ? { verifier: tool.verifier } : {}),
    params: tool.params,
    requires_auth: tool.requires_auth,
    ...(tool.core !== undefined ? { core: tool.core } : {}),
    ...((tool as { step_up?: boolean }).step_up ? { step_up: true } : {}),
    ...(tool.auth ? { auth: { required: tool.auth.required, platform_roles: tool.auth.platform_roles, app_roles: tool.auth.app_roles } } : {}),
    ...(tool.state === 'staged' ? { state: 'staged' } : {}),
  } as AppTool;
}

/**
 * #428: the caller's staged actions for an app, when the caller is on its team.
 * The listing everyone shares hides staged actions; the backend shows them, with
 * `state`, only to the app's owner and team, so this asks as the caller and is
 * never cached. Anyone else, or any failure, gets none.
 */
async function fetchStagedTools(api: Fetcher, apiBase: string, appId: string, token?: string | null): Promise<AppTool[]> {
  if (!token) return [];
  try {
    // #609: `?state=staged` so the backend reads only staged rows. This runs on every
    // call_app_tool, and the unfiltered list read the app's whole manifest each time.
    const res = await api.fetch(`${apiBase}/v1/apps/${encodeURIComponent(appId)}/tools?state=staged`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return [];
    return toolsFrom((await res.json()) as ToolsResponse, appId).filter((t) => t.state === 'staged').map(publicToolFields);
  } catch {
    return [];
  }
}

/**
 * The tools visible to this connected caller. Live/public actions come from
 * {@link fetchTools}; an app owner or teammate may additionally see staged
 * actions. Keep the latter out of the shared cache: team membership can change
 * between calls, and staging is specifically private until go-live.
 *
 * This must be used for execution as well as discovery. Otherwise an owner can
 * be told that a staged tool exists but receives an "Unknown tool" error when
 * invoking it — contrary to the staged-action contract (#428).
 */
export async function fetchVisibleTools(api: Fetcher, apiBase: string, appId: string, token?: string | null): Promise<AppTool[]> {
  const listed = await fetchTools(api, apiBase, appId, token);
  const staged = await fetchStagedTools(api, apiBase, appId, token);
  return [...listed, ...staged.filter((tool) => !listed.some((live) => live.name === tool.name))];
}

/** Clear the tool cache (e.g. after a publish) */
export function invalidateCache(): void {
  cachedTools.clear();
  invalidateGuideCache();
}

// ── Progressive disclosure (#117) ────────────────────────────────────────────
//
// A per-app session used to register the whole manifest — chess-academy's 122 tools
// are ~73 KB of `tools/list`, ~18k tokens in the model's context on EVERY call, and
// tool selection degrades fastest among near-identical candidates (31 `list_*`
// tools differing by table). Above the threshold the session registers a small
// resident core plus the same discovery pair the shared endpoint uses, scoped to
// the app, so context occupancy follows what a task uses, not what an app has ever
// registered. Below it nothing changes. No `listChanged` promotion: clients that
// cache `tools/list` would not see it, and the static core + discovery pair needs
// no client cooperation.

/** `tools/list` bytes above which an app-scoped session switches to core + discovery. */
export const PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES = 40_000;
/**
 * How many tools stay resident on a progressive session when the manifest marks none. A manifest's own
 * `core: true` marks are never cut by it: an author who marks 27 tools resident has said those are called by
 * name, and a client calling a deferred name directly gets "Tool not found" (only `call_app_tool` reaches it).
 */
export const CORE_TOOL_MAX = 10;
/** Cheap reads that are useful in most tasks — resident unless the manifest says otherwise. */
const CORE_NAME_RE = /^(get_|count_)/;

/** The JSON Schema the SDK publishes for a manifest's params — mirrors `buildZodSchema`. */
function inputSchemaFor(params: Record<string, ToolParam> | undefined): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, def] of Object.entries(params ?? {})) {
    const type = def.type === 'integer' || def.type === 'timestamp_ms' ? 'integer' : def.type === 'number' ? 'number' : def.type === 'boolean' ? 'boolean' : 'string';
    properties[name] = { type, description: def.description ?? name,
      ...(def.default !== undefined ? { default: def.default } : {}),
      ...(def.max !== undefined && (type === 'integer' || type === 'number') ? { maximum: def.max } : {}),
    };
    if (!def.optional && def.default === undefined) required.push(name);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

/**
 * Estimated `tools/list` bytes for these tools as an app-scoped session publishes
 * them: name, `[app] description`, inputSchema. SQL is never published, so it is
 * never counted — the same accounting the backend reports at registration.
 */
export function measureToolsListBytes(tools: AppTool[]): number {
  const enc = new TextEncoder();
  let bytes = 2; // the surrounding `[]`
  for (const tool of tools) {
    bytes += enc.encode(JSON.stringify({ name: tool.name, description: `[${tool.app_id}] ${tool.description}`, inputSchema: inputSchemaFor(tool.params), annotations: appToolAnnotations(tool) })).byteLength + 1;
  }
  return bytes;
}

/**
 * The resident core: every manifest-marked `core: true` tool first, then `get_*` / `count_*`
 * reads, manifest order within each tier. The reads fill what is left of {@link CORE_TOOL_MAX};
 * the marked tools are never cut.
 */
export function selectCoreTools(tools: AppTool[]): AppTool[] {
  const marked = tools.filter((t) => t.core === true);
  const cheapReads = tools.filter((t) => t.core !== true && CORE_NAME_RE.test(t.name));
  return [...marked, ...cheapReads.slice(0, Math.max(0, CORE_TOOL_MAX - marked.length))];
}

/** Execute an app tool through the shared platform action executor. */
export async function executeToolCall(
  tool: AppTool,
  args: Record<string, unknown>,
  userToken: string | null,
  api: Fetcher,
  apiBase: string,
): Promise<Text> {
  if (!userToken) {
    return errText('Authentication required: reconnect the PAS MCP server.');
  }

  let res: Response;
  try {
    res = await api.fetch(`${apiBase}/v1/apps/${encodeURIComponent(tool.app_id)}/actions/${encodeURIComponent(tool.name)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
        // #500: tells the executor this call is an assistant's, so it refuses an owner-UI-only action.
        'X-PAS-Via': 'mcp',
      },
      body: JSON.stringify({ params: args }),
    });
  } catch (err) {
    return errText(`Error: platform action executor unreachable (${err instanceof Error ? err.message : String(err)})`);
  }

  if (!res.ok) {
    const text = await res.text();
    // #606: the body carries the stable errorCode; the wait the platform asked for is not in it.
    const retryAfter = res.headers?.get?.('Retry-After');
    return errText(`Error from platform action executor (${res.status}): ${text}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}`);
  }

  const result = await res.json();

  if (tool.operation === 'query') {
    // Data worker returns { rows: [...], meta: {...} }
    const data = result as { rows?: unknown[] };
    const rows = data.rows ?? [];
    if (rows.length === 0) return text('No results found.');
    return text(JSON.stringify(rows, null, 2));
  }

  // execute/batch: return metadata from the data worker.
  return text(JSON.stringify(result, null, 2));
}

/**
 * Build a Zod schema from the tool's param definitions.
 */
function buildZodSchema(params: Record<string, { type: string; description?: string; optional?: boolean; default?: unknown; max?: number }> | undefined): Record<string, z.ZodTypeAny> {
  const schema: Record<string, z.ZodTypeAny> = {};
  if (!params) return schema;

  for (const [name, def] of Object.entries(params)) {
    let field: z.ZodTypeAny;
    switch (def.type) {
      case 'integer':
      case 'timestamp_ms':
      case 'number':
        field = (def.type === 'number' ? z.number() : z.number().int()).describe(def.description ?? name);
        if (def.max !== undefined) field = (field as z.ZodNumber).max(def.max);
        break;
      case 'boolean':
        field = z.boolean().describe(def.description ?? name);
        break;
      default:
        field = z.string().describe(def.description ?? name);
    }

    if (def.default !== undefined) field = field.default(def.default);
    else if (def.optional) field = field.optional();

    schema[name] = field;
  }

  return schema;
}

type UserContext = () => { userId: string | null; token: string | null; roles: string[] };

/**
 * Register ONE app's tools on an app-scoped session (`/mcp/apps/<app_id>`),
 * under their manifest names (#157 step 3). The client's server name already
 * namespaces them (a client shows `mcp__crm__list_companies`), and `<app>/<tool>`
 * violated the MCP tool-name rule (`[A-Za-z0-9._-]`), which the SDK warned about
 * on every registration. A manifest name that collides with a fixed tool is
 * skipped and logged rather than shadowing it. Returns the names registered.
 */
export function registerAppTools(
  server: McpServer,
  tools: AppTool[],
  getUserContext: UserContext,
  api: Fetcher,
  apiBase: string,
  env: SafetyEnv,
): string[] {
  const registered: string[] = [];

  for (const tool of tools) {
    if ((FIXED_APP_SCOPED_TOOLS as readonly string[]).includes(tool.name)) {
      console.warn(`Skipping app tool ${tool.app_id}/${tool.name}: collides with the fixed tool "${tool.name}"`);
      continue;
    }
    const zodSchema = buildZodSchema(tool.params);

    const registration = server.tool(
      tool.name,
      `[${tool.app_id}] ${tool.description}`,
      zodSchema,
      async (args) => {
        const { userId, token, roles } = getUserContext();
        // Pre-flight platform-role check: reject fast (clear error) when the
        // manifest requires a platform role this session lacks. Backend
        // enforceActionAuth remains the authority (esp. for app_roles).
        const roleErr = checkPlatformRoles(tool, roles);
        if (roleErr) return errText(roleErr);
        // `execute` and `batch` actions mutate app data; `query` actions are read-only.
        // Gate + audit the mutating ones (read-only mode throws here). `scope: "app"`
        // lets the audit log tell this path from `call_app_tool` on the shared endpoint.
        if (!appToolReads(tool)) {
          await gateMutation({ env, subject: userId }, tool.name, { app_id: tool.app_id, scope: 'app' });
        }
        return executeToolCall(tool, args as Record<string, unknown>, token, api, apiBase);
      },
    );

    if (registration && typeof registration.update === "function") registration.update({ annotations: appToolAnnotations(tool) });
    registered.push(tool.name);
  }

  return registered;
}

/** One line per tool for `list_app_tools`: what it is, whether it writes, whether it needs a session. */
function describeTool(t: AppTool, includeParams: boolean): string {
  const kind = appToolReads(t) ? 'reads' : 'writes';
  const auth = t.requires_auth === false ? 'public' : 'auth';
  // #428: staged actions are listed only to the app's team, who can call them; its users cannot yet.
  const staged = t.state === 'staged' ? ' — staged (owner and team only until the app goes live)' : '';
  const line = `${t.name} — ${kind} — ${auth}${staged} — ${t.description}`;
  if (!includeParams) return line;
  const params = Object.entries(t.params ?? {})
    .map(([name, def]) => `${name}${def.optional || def.default !== undefined ? '?' : ''}: ${def.type}${def.description ? ` — ${def.description}` : ''}`)
    .join(', ');
  return params ? `${line}\n  params: ${params}` : line;
}

/**
 * The shared endpoint's way to reach any app's tools without registering them
 * all (#157 step 2, vendored from PAGS `list_instance_tools` / `call_instance_tool`):
 *
 *   · `list_app_tools(app_id, include_params?)` — one line per tool, schemas off
 *     by default ("ask for them when you are about to call one"). Never `sql`.
 *   · `call_app_tool(app_id, tool, params?)` — the generic invoker: the same
 *     platform-role pre-flight and mutation gate as a registered tool, then the
 *     same `executeToolCall`. The backend validates params; nothing here does.
 *
 * Discovery deliberately mirrors the executor: any authenticated caller may list
 * any app, because the executor already lets any signed-in user call any app's
 * `requires_auth` action by name — a stricter list would claim a boundary the
 * executor does not enforce. Identity comes from the connection, not a `token` arg.
 */
export function registerAppDiscoveryTools(
  server: McpServer,
  getUserContext: UserContext,
  api: Fetcher,
  apiBase: string,
  env: SafetyEnv,
): void {
  registerDiscoveryPair(server, getUserContext, api, apiBase, env);
  registerSharedAppGuide(server, getUserContext, api, apiBase);
}

/**
 * `get_app_instructions(app_id, prompt?, arguments?)` (#721): the app-scoped tool of that name
 * (#720), reached from the shared endpoint. Same fetch and rendering as the scoped session; a
 * private app's guide is asked for as the caller, so it is visible to whoever `list_app_tools` lists it to.
 * Read-only annotations come from READS in tool-metadata.
 */
function registerSharedAppGuide(server: McpServer, getUserContext: UserContext, api: Fetcher, apiBase: string): void {
  server.tool(
    'get_app_instructions', // literal: server-json.test scans for it; same name as APP_GUIDE_TOOL
    "Call this FIRST for an app you reach through call_app_tool: how to operate it. With only app_id it returns the app's own instructions and the list of its prompts. " +
      "Then call it again with `prompt` set to a prompt name (and `arguments` for that prompt's declared arguments) to get that prompt's text. An app that ships no guide returns a notice.",
    { app_id: z.string().describe("The app id, e.g. 'cv'."), ...PROMPT_ARG_SHAPE },
    async ({ app_id, prompt, arguments: args }) => {
      if (!APP_ID_RE.test(app_id)) return errText(`Error: invalid app_id "${app_id}".`);
      const guide = await fetchAppGuide(api, apiBase, app_id, getUserContext().token);
      if (!guide) return { content: [{ type: 'text' as const, text: `${app_id} ships no instructions or prompts (or does not exist).` }] };
      return guideToolResult(guide, prompt, args);
    },
  );
}

/** What a scoped discovery pair knows about its app (#117): fixed id, and the split it should explain. */
interface DiscoveryScope {
  appId: string;
  total: number;
  core: number;
}

/**
 * The discovery pair, either app-agnostic (shared endpoint: `app_id` is an argument)
 * or scoped to one app (a progressive per-app session: `app_id` is fixed and the
 * descriptions say how many tools are pre-loaded and how many are one call away).
 */
function registerDiscoveryPair(
  server: McpServer,
  getUserContext: UserContext,
  api: Fetcher,
  apiBase: string,
  env: SafetyEnv,
  scope?: DiscoveryScope,
): void {
  const appIdArg: z.ZodRawShape = scope ? {} : { app_id: z.string().describe("The app id (its subdomain / repository name), e.g. 'crm'.") };
  const resolveAppId = (args: { app_id?: string }): string | null => {
    const id = scope ? scope.appId : args.app_id ?? '';
    return APP_ID_RE.test(id) ? id : null;
  };
  const listDescription = scope
    ? `This app (${scope.appId}) has ${scope.total} tools total; ${scope.core} are pre-loaded on this session. Call this tool to discover the rest — name, reads or writes, auth or public, description, and each tool's params with include_params — then use call_app_tool to invoke one by name. Never SQL.`
    : "One app's registered data tools (its mcp.json), as the platform sees them: name, reads or writes, auth or public, description — and each tool's params with include_params. Never SQL. From the shared /mcp endpoint this is how you find what an app exposes; call one with call_app_tool, or connect to /mcp/apps/<app_id> to have them registered directly. An empty list means the app has no registered tools or does not exist.";
  const callDescription = scope
    ? `Call any of this app's (${scope.appId}) ${scope.total} registered data tools by name — including the ${scope.total - scope.core} not pre-loaded on this session — through the platform action executor, exactly as a pre-loaded tool runs: the executor enforces requires_auth and the manifest's platform / app roles, validates params against the manifest, and scopes rows in the tool's SQL. Query tools return rows; execute and batch tools mutate app data, are audited, and are refused in read-only mode. Runs as the connected account. Use list_app_tools first to see names and params.`
    : "Call one app's registered data tool through the platform action executor, exactly as the app's own /mcp/apps/<app_id> endpoint and the browser SDK do: the executor enforces requires_auth and the manifest's platform / app roles, validates params against the manifest, and scopes rows in the tool's SQL. Query tools return rows; execute and batch tools mutate app data, are audited, and are refused in read-only mode. Runs as the connected account. Use list_app_tools first to see names and params. If the app ships instructions (list_app_tools says so on its first line), call get_app_instructions(app_id) first and follow them.";

  const listShape: z.ZodRawShape = {
    ...appIdArg,
    include_params: z.boolean().optional().describe("Append each tool's params (name, type, description). Off by default; ask for them when you are about to call one."),
    filter: z.string().optional().describe("Only tools whose name or description contains this text (case-insensitive) — e.g. a group prefix like 'tournament_' on a large app, so the listing stays short."),
  };
  server.tool(
    'list_app_tools',
    listDescription,
    listShape,
    async (args) => {
      const { app_id, include_params, filter } = args as { app_id?: string; include_params?: boolean; filter?: string };
      const id = resolveAppId({ app_id });
      if (!id) return errText(`Error: invalid app_id "${app_id ?? ''}".`);
      const tools = await fetchVisibleTools(api, apiBase, id, getUserContext().token);
      if (tools.length === 0) {
        return { content: [{ type: 'text' as const, text: `${id} has no registered tools (or does not exist). Apps register tools by committing an mcp.json; list_apps shows the apps you can see.` }] };
      }
      // #109: a large app (hundreds of tools) is browsed by group, not dumped whole.
      const needle = (filter ?? '').trim().toLowerCase();
      const matched = needle ? tools.filter((t) => t.name.toLowerCase().includes(needle) || (t.description ?? '').toLowerCase().includes(needle)) : tools;
      const call = scope ? `call_app_tool({ tool: "<name>", params: { … } })` : `call_app_tool({ app_id: "${id}", tool: "<name>", params: { … } })`;
      if (matched.length === 0) {
        return { content: [{ type: 'text' as const, text: `# ${id}: 0 of ${tools.length} tool(s) match "${filter}". Try a shorter filter, or omit it to list all ${tools.length}.` }] };
      }
      const lines = matched.map((t) => describeTool(t, include_params === true));
      // #721: an app that ships a guide says so first, so a caller on this surface reads it before calling anything.
      const guide = await fetchAppGuide(api, apiBase, id, getUserContext().token);
      const pointer = guide ? `This app ships instructions: call ${scope ? `${APP_GUIDE_TOOL}()` : `${APP_GUIDE_TOOL}({ app_id: "${id}" })`} first.\n\n` : '';
      const head = needle ? `# ${id}: ${matched.length} of ${tools.length} tool(s) matching "${filter}"` : `# ${id}: ${tools.length} tool(s)`;
      return { content: [{ type: 'text' as const, text: `${pointer}${head}\n\n${lines.join('\n')}\n\nCall one with ${call}.` }] };
    },
  );

  const callShape: z.ZodRawShape = {
    ...(scope ? {} : { app_id: z.string().describe("The app id, e.g. 'crm'.") }),
    tool: z.string().describe('The tool name from list_app_tools.'),
    params: z.record(z.unknown()).optional().describe("The tool's params, by name."),
  };
  server.tool(
    'call_app_tool',
    callDescription,
    callShape,
    async (args) => {
      const { app_id, tool, params } = args as { app_id?: string; tool: string; params?: Record<string, unknown> };
      const id = resolveAppId({ app_id });
      if (!id) return errText(`Error: invalid app_id "${app_id ?? ''}".`);
      const app_idResolved = id;
      const tools = await fetchVisibleTools(api, apiBase, app_idResolved, getUserContext().token);
      const manifest = tools.find((t) => t.name === tool);
      if (!manifest) {
        const hint = scope ? 'call list_app_tools({}) for the names it exposes' : `call list_app_tools({ app_id: "${app_idResolved}" }) for the names it exposes`;
        return errText(`Unknown tool ${tool} for ${app_idResolved}; ${hint}.`);
      }
      const { userId, token, roles } = getUserContext();
      const roleErr = checkPlatformRoles(manifest, roles);
      if (roleErr) return errText(roleErr);
      // Query tools must keep working under MCP_READ_ONLY; only the mutating operations are
      // gated and audited. PAGS gates its invoker unconditionally because it cannot know the
      // side effect; PAS knows `operation`.
      if (!appToolReads(manifest)) {
        await gateMutation({ env, subject: userId }, 'call_app_tool', { app_id: app_idResolved, tool, scope: scope ? 'app' : 'shared' });
      }
      return executeToolCall(manifest, params ?? {}, token, api, apiBase);
    },
  );
}

export interface ProgressiveRegistration {
  mode: 'full' | 'progressive';
  /** Tool names registered on the session (core tools + the discovery pair when progressive). */
  registered: string[];
  total: number;
  /** Estimated `tools/list` bytes of the whole manifest, and of what was actually registered. */
  bytes: number;
  registeredBytes: number;
}

/**
 * Register an app's tools on its own session with progressive disclosure (#117).
 *
 * Below {@link PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES} this is exactly `registerAppTools`.
 * Above it, only {@link selectCoreTools} are registered directly, plus `list_app_tools`
 * and `call_app_tool` fixed to this app — every other tool is one discovery call away
 * and callable by name, so nothing is hidden, only deferred.
 */
export function registerAppToolsProgressive(
  server: McpServer,
  tools: AppTool[],
  appId: string,
  getUserContext: UserContext,
  api: Fetcher,
  apiBase: string,
  env: SafetyEnv,
): ProgressiveRegistration {
  const bytes = measureToolsListBytes(tools);
  if (bytes < PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES) {
    const registered = registerAppTools(server, tools, getUserContext, api, apiBase, env);
    return { mode: 'full', registered, total: tools.length, bytes, registeredBytes: bytes };
  }
  const core = selectCoreTools(tools);
  const registered = registerAppTools(server, core, getUserContext, api, apiBase, env);
  registerDiscoveryPair(server, getUserContext, api, apiBase, env, { appId, total: tools.length, core: registered.length });
  const registeredBytes = measureToolsListBytes(core.filter((t) => registered.includes(t.name)));
  console.log(
    `Progressive disclosure for ${appId}: ${tools.length} tools / ~${bytes} B of tools/list → ${registered.length} core + list_app_tools/call_app_tool (~${registeredBytes} B); ~${bytes - registeredBytes} B saved per call`,
  );
  return { mode: 'progressive', registered: [...registered, 'list_app_tools', 'call_app_tool'], total: tools.length, bytes, registeredBytes };
}
