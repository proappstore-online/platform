interface AuthLike {
  token: string | null;
  /** True in platform-cookie mode, where same-origin /.pas/api requests carry the session. */
  usesPlatformCookie?: boolean;
  handleUnauthorized(): void;
  authenticatedFetch(input: string | URL, init?: RequestInit): Promise<Response>;
}

interface UploadResult {
  key: string;
  size: number;
  contentType: string;
  url: string;
}

/** Options for {@link Storage.uploadLarge}. */
interface LargeUploadOptions {
  contentType?: string;
  /**
   * Identifies this write. Keep it (e.g. in sessionStorage) and pass it again to resume after a reload: parts
   * already uploaded are skipped, and finishing twice returns the same result. Defaults to a fresh random id.
   */
  writeId?: string;
  /** Called after each part with the bytes confirmed uploaded so far. */
  onProgress?: (uploaded: number, total: number) => void;
  signal?: AbortSignal;
  /** Tries per request before giving up (default 3). */
  retries?: number;
}

interface UploadState {
  writeId: string;
  state: 'open' | 'completed' | 'aborted';
  size: number;
  partSize: number;
  partCount: number;
  parts: { partNumber: number; size: number }[];
}

interface FileInfo {
  key: string;
  size: number;
  uploaded: string;
}

/**
 * File storage — upload, download, list, delete files.
 * Backed by R2 on the PAS API, scoped to (appId, userId).
 */
export class Storage {
  constructor(
    private readonly appId: string,
    private readonly apiBase: string,
    private readonly auth: AuthLike,
    /**
     * The app is private (#259): its "public" files are readable only by users
     * it admits, so a bare API URL — which an `<img>` loads without credentials
     * — would be refused. See {@link publicUrl}.
     */
    private readonly privateApp = false,
  ) {}

  /** Upload a file. Returns the upload result with the file URL. */
  async upload(path: string, data: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<UploadResult> {
    const url = `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage/${path}`;
    const response = await this.auth.authenticatedFetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType || (data instanceof Blob ? data.type : 'application/octet-stream'),
      },
      body: data as BodyInit,
    });

    if (response.status === 401) {
      this.auth.handleUnauthorized();
      throw new Error('Not signed in.');
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`storage.upload failed (${response.status}): ${text}`);
    }

    return (await response.json()) as UploadResult;
  }

  /**
   * Upload a large file (up to 200,000,000 bytes) in 10 MiB parts, resumable. Same paths as upload(): private,
   * `_userpub/…` or owner-only `_public/…`. `upload()` stays the right call under 50 MB.
   * A failed part is retried; if the page reloads, call again with the same `writeId` and only the missing
   * parts are sent. Safe to repeat after a lost final response: the result is the same and nothing is stored twice.
   */
  async uploadLarge(path: string, data: Blob, options: LargeUploadOptions = {}): Promise<UploadResult & { writeId: string }> {
    const writeId = options.writeId ?? crypto.randomUUID();
    const base = `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage-uploads`;
    const retries = Math.max(1, options.retries ?? 3);
    const call = async (url: string, init: RequestInit): Promise<Response> => {
      let last: unknown;
      for (let attempt = 1; attempt <= retries; attempt++) {
        if (options.signal?.aborted) throw new Error('Upload aborted.');
        try {
          const res = await this.auth.authenticatedFetch(url, options.signal ? { ...init, signal: options.signal } : init);
          if (res.status === 401) { this.auth.handleUnauthorized(); throw new Error('Not signed in.'); }
          if (res.status < 500 && res.status !== 429) return res;
          last = new Error(`storage.uploadLarge failed (${res.status}): ${await res.text()}`);
        } catch (e) {
          if (options.signal?.aborted || (e as Error).message === 'Not signed in.') throw e;
          last = e;
        }
        if (attempt < retries) await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
      }
      throw last;
    };
    const fail = async (what: string, res: Response): Promise<never> => { throw new Error(`storage.uploadLarge ${what} failed (${res.status}): ${await res.text()}`); };

    const init = await call(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ writeId, path, size: data.size, contentType: options.contentType || data.type || 'application/octet-stream' }),
    });
    if (!init.ok) return fail('start', init);
    const state = (await init.json()) as UploadState;
    if (state.state === 'completed') {
      const done = await call(`${base}/${writeId}/complete`, { method: 'POST' });
      if (!done.ok) return fail('complete', done);
      return (await done.json()) as UploadResult & { writeId: string };
    }

    const have = new Set(state.parts.map((p) => p.partNumber));
    let uploaded = state.parts.reduce((n, p) => n + p.size, 0);
    options.onProgress?.(uploaded, data.size);
    for (let n = 1; n <= state.partCount; n++) {
      if (have.has(n)) continue;
      const chunk = data.slice((n - 1) * state.partSize, Math.min(n * state.partSize, data.size));
      const res = await call(`${base}/${writeId}/parts/${n}`, { method: 'PUT', body: chunk });
      if (!res.ok) return fail(`part ${n}`, res);
      uploaded += chunk.size;
      options.onProgress?.(uploaded, data.size);
    }
    const done = await call(`${base}/${writeId}/complete`, { method: 'POST' });
    if (!done.ok) return fail('complete', done);
    return (await done.json()) as UploadResult & { writeId: string };
  }

  /** Abandon a large upload started with uploadLarge(), freeing its file slot. Repeating it is harmless. */
  async abortLargeUpload(writeId: string): Promise<void> {
    const res = await this.auth.authenticatedFetch(`${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage-uploads/${writeId}`, { method: 'DELETE' });
    if (res.status === 401) { this.auth.handleUnauthorized(); throw new Error('Not signed in.'); }
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`storage.abortLargeUpload failed (${res.status}): ${await res.text()}`);
  }

  /** Download a file. Returns the Response (use .blob(), .arrayBuffer(), etc.). */
  async download(path: string): Promise<Response> {
    const url = `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage/${path}`;
    const response = await this.auth.authenticatedFetch(url);

    if (response.status === 401) {
      this.auth.handleUnauthorized();
      throw new Error('Not signed in.');
    }
    if (response.status === 404) throw new Error('File not found.');
    if (!response.ok) throw new Error(`storage.download failed: ${response.status}`);

    return response;
  }

  /**
   * Upload a public file. Anyone can view it without auth (for profile pics, event photos, etc.).
   * Stored under the _public/ prefix. Returns a public URL usable in <img src>.
   */
  async uploadPublic(path: string, data: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<UploadResult> {
    return this.upload(`_public/${path}`, data, contentType);
  }

  /**
   * Upload a user-generated PUBLIC file (rating photos, user avatars, etc.).
   * Unlike uploadPublic (owner-only), ANY signed-in user can call this — the file
   * is stored publicly under the caller's own id, which the server assigns from the
   * session, so users can't spoof or overwrite each other. The returned `key`
   * (e.g. `u/<userId>/<path>`) is what you pass to publicUrl() + store in your DB.
   */
  async uploadUserPublic(path: string, data: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<UploadResult> {
    return this.upload(`_userpub/${path}`, data, contentType);
  }

  /**
   * Upload a private document for review (#208) — e.g. a registration
   * certificate. Only you and holders of the app's declared review roles can
   * read it; it is never public or cached. PDF, PNG, JPEG, WebP or HEIC only.
   * The returned `key` (`_review/u/<userId>/<path>`) is what reviewers pass to
   * downloadForReview(); store it on the row under review.
   */
  async uploadForReview(path: string, data: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<UploadResult> {
    return this.upload(`_review/${path}`, data, contentType);
  }

  /** The authenticated URL of a review upload (send the session; never usable in a bare <img src>). */
  reviewUrl(userId: string, path: string): string {
    return this.url(`_review/u/${encodeURIComponent(userId)}/${path}`);
  }

  /**
   * Download a review upload — as its uploader, or as a holder of a review role.
   * Every reviewer read is recorded in the app's audit trail. Throws
   * 'Not allowed to read this file.' for anyone else.
   */
  async downloadForReview(userId: string, path: string): Promise<Response> {
    const response = await this.auth.authenticatedFetch(this.reviewUrl(userId, path));
    if (response.status === 401) {
      this.auth.handleUnauthorized();
      throw new Error('Not signed in.');
    }
    if (response.status === 403) throw new Error('Not allowed to read this file.');
    if (response.status === 404) throw new Error('File not found.');
    if (!response.ok) throw new Error(`storage.downloadForReview failed: ${response.status}`);
    return response;
  }

  /** Delete a review upload — its uploader or a reviewer. Throws if there is no such file or you may not. */
  async deleteForReview(userId: string, path: string): Promise<void> {
    return this.remove(`_review/u/${encodeURIComponent(userId)}/${path}`, false);
  }

  /**
   * Get a URL for a file uploaded with uploadPublic()/uploadUserPublic(), usable in `<img src>`.
   *
   * On a public app it is the API URL, readable by anyone. On a PRIVATE app
   * (#259) served by the PAS host it is the same-origin
   * `/.pas/api/v1/apps/<id>/public/<path>`: the browser sends the session
   * cookie with it and the host forwards the request with the session, so the
   * image loads for users the app admits and for nobody else. Such a URL only
   * works on the app's own origin — do not share it elsewhere.
   */
  publicUrl(path: string): string {
    const apiPath = `/v1/apps/${encodeURIComponent(this.appId)}/public/${path}`;
    if (this.privateApp && this.auth.usesPlatformCookie) {
      const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
      return `${origin}/.pas/api${apiPath}`;
    }
    return `${this.apiBase}${apiPath}`;
  }

  /** Get a private URL for a file (requires auth header). */
  url(path: string): string {
    return `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage/${path}`;
  }

  /** List all files for the current user in this app. */
  async list(): Promise<FileInfo[]> {
    const url = `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/files`;
    const response = await this.auth.authenticatedFetch(url);

    if (response.status === 401) {
      this.auth.handleUnauthorized();
      throw new Error('Not signed in.');
    }
    if (!response.ok) throw new Error(`storage.list failed: ${response.status}`);

    const data = (await response.json()) as { files: FileInfo[] };
    return data.files;
  }

  /** Delete one of your own private files. A missing file is not an error. */
  async delete(path: string): Promise<void> {
    return this.remove(path, true);
  }

  /**
   * Delete one of YOUR user-public files — the `path` you passed to uploadUserPublic(),
   * not the returned `u/<userId>/…` key. The server scopes it to the caller's id, so
   * nobody can delete another user's upload this way. Throws if there is no such file.
   */
  async deleteUserPublic(path: string): Promise<void> {
    return this.remove(`_userpub/${path}`, false);
  }

  /**
   * Delete a public file by its key, for the app team: a user upload's returned key
   * (`u/<userId>/…`, team admin+, for takedowns) or an owner-curated uploadPublic()
   * path (app owner). Browsers may keep serving a deleted public file from cache for
   * up to a year, so upload each version under a fresh path when takedown speed matters.
   * Throws if there is no such file, so a wrong key is never a silent success.
   */
  async deletePublic(key: string): Promise<void> {
    return this.remove(`_public/${key}`, false);
  }

  private async remove(path: string, missingOk: boolean): Promise<void> {
    const url = `${this.apiBase}/v1/apps/${encodeURIComponent(this.appId)}/storage/${path}`;
    const response = await this.auth.authenticatedFetch(url, {
      method: 'DELETE',
    });

    if (response.status === 401) {
      this.auth.handleUnauthorized();
      throw new Error('Not signed in.');
    }
    if (response.status === 404 && missingOk) return;
    if (response.status === 404) throw new Error('File not found.');
    if (response.status === 403) throw new Error('Not allowed to delete this file.');
    if (!response.ok) {
      throw new Error(`storage.delete failed: ${response.status}`);
    }
  }
}
