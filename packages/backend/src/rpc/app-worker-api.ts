/**
 * `AppWorkerApi` — the RPC entrypoint behind an app worker's `PAS` binding
 * (#254, ADR-009 §2). The loader backend hands each worker a stub made from
 * `ctx.exports.AppWorkerApi({ props: { appId } })` (lib/app-worker-host.ts), so
 * `props` is set by platform code; the worker's token is still required on every
 * call, and is the authoritative factor.
 *
 *   env.PAS.actions.call(name, params, ctx)      env.PAS.actions.batch(calls, ctx)   (ctx.as: a caller grant, #260)
 *   env.PAS.secrets.get(name, ctx)               env.PAS.log(level, message, fields, ctx)
 *   env.PAS.storage.put(key, body, opts, ctx)    env.PAS.storage.get(key, ctx)
 *   env.PAS.storage.signUrl(key, { expiresIn }, ctx)   → { url, expires_at } | null   (#715: expiring playback URL for a protected object)
 *   env.PAS.connectors.token(name, { repo?, mode? }, ctx)   (#258)
 *   env.PAS.rooms.publish(roomId, data, ctx)     → { delivered }   (#351)
 *   env.PAS.mail.send(input, ctx)                → send record   (#566: SDK `pas.email.send`; the binding name `email` is a reserved handler)
 *   env.PAS.mail.get(id, ctx) / .identities(ctx)
 *   env.PAS.apps.query(appId, action, params, ctx)   → { rows, meta }   (#599: another app's public read-only action, as an anonymous caller)
 *
 * with ctx = { token: env.PAS_WORKER_TOKEN, invocation: '<envelope id>:<attempt>' }.
 * The SDK's `defineAppWorker` (@proappstore/sdk/worker) fills ctx in.
 *
 * Workers RPC exposes prototype methods and getters, not instance fields, so the
 * namespaces are getters returning `RpcTarget`s; the shared runner is a private
 * field, which RPC never exposes. The logic is lib/app-worker-calls.ts.
 */
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from '../types.js';
import {
  authorizeWorkerCall, recordWorkerCall, workerActionBatch, workerActionCall, workerLog,
  workerAppsQuery, workerConnectorToken, workerEmailGet, workerEmailIdentities, workerEmailSend, workerSecretGet, workerStorageGet, workerStoragePut, workerStorageSignUrl, WorkerCallError, type CallerIdentity,
} from '../lib/app-worker-calls.js';
import { workerRoomPublish } from '../lib/room-access.js';
import { workerGoogleCalendar } from '../lib/google-calendar-worker.js';

type Run = <T>(method: string, action: string, ctx: unknown, fn: (appId: string, caller: CallerIdentity | null) => Promise<T>) => Promise<T>;

function runner(env: Env, appId: string | undefined): Run {
  return async (method, action, ctx, fn) => {
    let outcome = 'ok';
    try {
      const { caller } = await authorizeWorkerCall(env, appId, ctx);
      return await fn(appId!, caller);
    } catch (e) {
      outcome = e instanceof WorkerCallError ? e.code : 'Failed';
      if (e instanceof WorkerCallError) throw e;
      console.error(`[app-worker] ${appId ?? '?'} ${method} failed: ${(e as Error)?.message ?? e}`);
      throw new WorkerCallError('Failed', `${method} failed`);
    } finally {
      if (appId) recordWorkerCall(env, appId, method, action, outcome);
    }
  };
}

class ActionsApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  call(name: string, params: Record<string, unknown> | undefined, ctx: unknown): Promise<unknown> {
    // With ctx.as (a caller grant, #260) the action runs as that user; otherwise as system:worker.
    return this.#run('actions.call', String(name ?? ''), ctx, (appId, caller) => workerActionCall(this.#env, appId, name, params, caller));
  }
  /** Many invocations, one D1 transaction; counts as ONE PAS call. */
  batch(calls: { name: string; params?: Record<string, unknown> }[], ctx: unknown): Promise<{ name: string; results: unknown[] }[]> {
    return this.#run('actions.batch', '', ctx, (appId, caller) => workerActionBatch(this.#env, appId, calls, caller));
  }
}

class SecretsApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  get(name: string, ctx: unknown): Promise<string | null> {
    return this.#run('secrets.get', '', ctx, (appId) => workerSecretGet(this.#env, appId, name));
  }
}

class ConnectorsApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  /** A GitHub token for a connector the manifest declares (#258); null when none applies. */
  token(name: string, opts: { repo?: string; mode?: 'app' | 'pat' } | undefined, ctx: unknown): Promise<string | null> {
    return this.#run('connectors.token', String(name ?? ''), ctx, (appId) => workerConnectorToken(this.#env, appId, name, opts));
  }
  googleCalendar(name: string, input: unknown, ctx: unknown): Promise<Record<string, unknown>> {
    return this.#run('connectors.googleCalendar', String(name ?? ''), ctx, (appId, caller) => workerGoogleCalendar(this.#env, appId, name, input, caller));
  }
}

class StorageApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  put(key: string, body: string | ArrayBuffer | Uint8Array, opts: { contentType?: string } | undefined, ctx: unknown): Promise<{ key: string; size: number }> {
    return this.#run('storage.put', '', ctx, (appId) => workerStoragePut(this.#env, appId, key, body, opts));
  }
  get(key: string, ctx: unknown): Promise<{ body: ArrayBuffer; contentType: string } | null> {
    return this.#run('storage.get', '', ctx, (appId) => workerStorageGet(this.#env, appId, key));
  }
  /** An expiring URL for `<app>/_protected/<key>` (#715); null when the object does not exist. */
  signUrl(key: string, opts: { expiresIn?: number } | undefined, ctx: unknown): Promise<{ url: string; expires_at: number } | null> {
    return this.#run('storage.signUrl', '', ctx, (appId) => workerStorageSignUrl(this.#env, appId, key, opts));
  }
}

class RoomsApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  /**
   * Send `data` as a server event to every socket open in `roomId` of this app
   * (#351), as `system:worker`. One PAS call, and one of the app's
   * ROOM_PUBLISH_PER_MINUTE publishes. `{ delivered: 0 }` when nobody is connected.
   */
  publish(roomId: string, data: unknown, ctx: unknown): Promise<{ delivered: number }> {
    return this.#run('rooms.publish', String(roomId ?? '').slice(0, 128), ctx, (appId) => workerRoomPublish(this.#env, appId, roomId, data));
  }
}

class EmailApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  constructor(run: Run, env: Env) { super(); this.#run = run; this.#env = env; }
  /** Send as one of this app's verified identities (#566). The action is the identity named, for the call record. */
  send(input: Record<string, unknown>, ctx: unknown): Promise<unknown> {
    return this.#run('email.send', String((input as { identity?: unknown } | null)?.identity ?? '').slice(0, 128), ctx, (appId) => workerEmailSend(this.#env, appId, input));
  }
  get(id: string, ctx: unknown): Promise<unknown> {
    return this.#run('email.get', String(id ?? '').slice(0, 64), ctx, (appId) => workerEmailGet(this.#env, appId, id));
  }
  identities(ctx: unknown): Promise<unknown> {
    return this.#run('email.identities', '', ctx, (appId) => workerEmailIdentities(this.#env, appId));
  }
}

class AppsApi extends RpcTarget {
  readonly #run: Run;
  readonly #env: Env;
  readonly #waitUntil: (p: Promise<unknown>) => void;
  constructor(run: Run, env: Env, waitUntil: (p: Promise<unknown>) => void) { super(); this.#run = run; this.#env = env; this.#waitUntil = waitUntil; }
  /** Another app's public, read-only action, under the anonymous HTTP caller's rules (#599). Never runs as `system:worker`, never takes `ctx.as`. */
  query(appId: string, action: string, params: Record<string, unknown> | undefined, ctx: unknown): Promise<unknown> {
    return this.#run('apps.query', `${String(appId ?? '').slice(0, 64)}/${String(action ?? '').slice(0, 64)}`, ctx,
      (callerApp) => workerAppsQuery(this.#env, callerApp, appId, action, params, this.#waitUntil));
  }
}

export class AppWorkerApi extends WorkerEntrypoint<Env, { appId: string }> {
  #runner(): Run {
    return runner(this.env, (this.ctx as { props?: { appId?: string } }).props?.appId);
  }
  get actions(): ActionsApi { return new ActionsApi(this.#runner(), this.env); }
  get secrets(): SecretsApi { return new SecretsApi(this.#runner(), this.env); }
  get connectors(): ConnectorsApi { return new ConnectorsApi(this.#runner(), this.env); }
  get storage(): StorageApi { return new StorageApi(this.#runner(), this.env); }
  get rooms(): RoomsApi { return new RoomsApi(this.#runner(), this.env); }
  /** Named `mail`, not `email`: `email` is a reserved WorkerEntrypoint handler. The SDK still exposes `pas.email`. */
  get mail(): EmailApi { return new EmailApi(this.#runner(), this.env); }
  get apps(): AppsApi { return new AppsApi(this.#runner(), this.env, (p) => this.ctx.waitUntil(p)); }
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown> | undefined, ctx: unknown): Promise<boolean> {
    // The runner has authorised ctx, so its invocation is a string naming this app's running invocation.
    return this.#runner()('log', '', ctx, (appId) => workerLog(this.env, appId, level, message, fields, (ctx as { invocation: string }).invocation));
  }
}
