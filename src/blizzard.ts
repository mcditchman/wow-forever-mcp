// Minimal Blizzard API client for WoW Forever.
// Auth: OAuth client-credentials. Namespaces: {static|dynamic|profile}-forever-{region}.

export type Region = "us" | "eu" | "kr" | "tw";
export type NamespaceKind = "static" | "dynamic" | "profile";

export class BlizzardApiError extends Error {
  constructor(
    public status: number,
    public path: string,
    message: string,
  ) {
    super(message);
  }
}

interface Token {
  value: string;
  expiresAt: number;
}

export class BlizzardClient {
  private token?: Token;
  private cache = new Map<string, { at: number; data: unknown }>();

  constructor(
    private clientId: string,
    private clientSecret: string,
    public defaultRegion: Region,
    public locale = "en_US",
    private cacheTtlMs = 60_000,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;
    const res = await this.fetchImpl("https://oauth.battle.net/token", {
      method: "POST",
      headers: {
        Authorization:
          "Basic " + Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    if (!res.ok) {
      throw new BlizzardApiError(res.status, "/token", `OAuth token request failed (${res.status}). Check BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET.`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return this.token.value;
  }

  namespace(kind: NamespaceKind, region: Region = this.defaultRegion): string {
    return `${kind}-forever-${region}`;
  }

  private buildUrl(
    path: string,
    namespace: NamespaceKind | string,
    regionOpt?: Region,
    query: Record<string, string | number> = {},
  ): { url: URL; ns: string } {
    const region = regionOpt ?? this.defaultRegion;
    const ns = ["static", "dynamic", "profile"].includes(namespace)
      ? this.namespace(namespace as NamespaceKind, region)
      : namespace;
    const url = new URL(`https://${region}.api.blizzard.com${path.startsWith("/") ? path : "/" + path}`);
    url.searchParams.set("namespace", ns);
    if (!url.searchParams.has("locale")) url.searchParams.set("locale", this.locale);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    return { url, ns };
  }

  private apiError(status: number, path: string, ns: string): BlizzardApiError {
    const hint =
      status === 404 && path.includes("/profile/wow/character/")
        ? " Characters only appear in the API from level 10 and after logging out; media can lag by many hours. Name/surname must be spelled as in game."
        : "";
    return new BlizzardApiError(status, path, `Blizzard API ${status} for ${path} (namespace ${ns}).${hint}`);
  }

  /**
   * Conditional GET that bypasses the in-memory cache (for large bodies).
   * Sends If-Modified-Since when given; a 304 yields { notModified: true }.
   */
  async getIfModified<T = any>(
    path: string,
    namespace: NamespaceKind | string,
    ifModifiedSince?: number,
    opts: { region?: Region } = {},
  ): Promise<{ notModified: true } | { notModified: false; data: T; lastModified: number }> {
    const { url, ns } = this.buildUrl(path, namespace, opts.region);
    const token = await this.getToken();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (ifModifiedSince !== undefined) headers["If-Modified-Since"] = new Date(ifModifiedSince).toUTCString();
    const res = await this.fetchImpl(url, { headers });
    if (res.status === 304) return { notModified: true };
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw this.apiError(res.status, path, ns);
    const data = (await res.json()) as T;
    const parsed = Date.parse(res.headers.get("Last-Modified") ?? "");
    return { notModified: false, data, lastModified: Number.isNaN(parsed) ? Date.now() : parsed };
  }

  /**
   * GET an API path. `namespace` may be a kind ("profile") or a full namespace string.
   * Extra query params are appended.
   */
  async get<T = any>(
    path: string,
    namespace: NamespaceKind | string,
    opts: { region?: Region; query?: Record<string, string | number>; noCache?: boolean } = {},
  ): Promise<T> {
    const { url, ns } = this.buildUrl(path, namespace, opts.region, opts.query);

    const key = url.toString();
    const hit = this.cache.get(key);
    if (!opts.noCache && hit && Date.now() - hit.at < this.cacheTtlMs) return hit.data as T;

    const token = await this.getToken();
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw this.apiError(res.status, path, ns);
    const data = (await res.json()) as T;
    this.cache.set(key, { at: Date.now(), data });
    return data;
  }
}

/** Character slug is "{name}-{surname}" lowercased. */
export function characterSlug(name: string, surname: string): string {
  const clean = (s: string) => s.trim().toLowerCase().replace(/\s+/g, "");
  return `${encodeURIComponent(clean(name))}-${encodeURIComponent(clean(surname))}`;
}
