import type { FileItem, StorageDriver } from "../driver/base"

/** Isolate-local only. No KV writes, HTTP responses, ACL decisions or download links. */
export type ListCacheObservation = {
  outcome?: "hit" | "miss" | "coalesced" | "bypass"
  retention?: "stored" | "invalidated" | "download_url" | "oversize"
  bypass?: "write" | "disabled" | "key_size"
  refresh?: boolean
}

export class DirectoryListCache {
  private entries = new Map<
    string,
    {
      expires: number
      value?: FileItem[]
      pending?: Promise<FileItem[]>
      bytes: number
    }
  >()
  private generation = 0
  private writers = 0
  private bytes = 0
  private environments = new WeakMap<object, number>()
  private nextEnvironment = 0

  constructor(
    private maxEntries = 128,
    private maxBytes = 8 * 1024 * 1024,
    private now = Date.now,
  ) {}

  key(
    env: object,
    storage: unknown,
    virtualPath: string,
    physicalPath: string,
  ): string {
    let id = this.environments.get(env)
    if (id === undefined) {
      id = ++this.nextEnvironment
      this.environments.set(env, id)
    }
    // Include the entire config: changes to credentials/root/mount must never reuse data.
    return JSON.stringify([id, storage, virtualPath, physicalPath])
  }

  invalidate(): void {
    this.generation++
    this.entries.clear()
    this.bytes = 0
  }

  beginWrite(): () => void {
    this.writers++
    this.invalidate()
    return () => {
      this.writers--
      // A list started during the write must not populate a post-write cache.
      this.invalidate()
    }
  }

  async list(
    key: string,
    ttlMs: number,
    load: () => Promise<FileItem[]>,
    refresh = false,
    observation?: ListCacheObservation,
  ): Promise<FileItem[]> {
    if (observation) observation.refresh = refresh
    if (refresh) this.invalidate()
    // Bound retained key material as well as values (large embedded credentials/configs).
    if (this.writers || ttlMs <= 0 || key.length > 4096) {
      if (observation) {
        observation.outcome = "bypass"
        observation.bypass = this.writers
          ? "write"
          : ttlMs <= 0
            ? "disabled"
            : "key_size"
      }
      return load()
    }
    const hit = this.entries.get(key)
    if (hit?.pending) {
      if (observation) observation.outcome = "coalesced"
      return structuredClone(await hit.pending)
    }
    if (hit?.value && hit.expires > this.now()) {
      if (observation) observation.outcome = "hit"
      return structuredClone(hit.value)
    }
    if (observation) observation.outcome = "miss"
    if (hit) {
      this.bytes -= hit.bytes
      this.entries.delete(key)
    }
    while (this.entries.size >= this.maxEntries) this.evictOldest()
    const generation = this.generation
    const entry = { expires: 0, bytes: 0 } as {
      expires: number
      bytes: number
      value?: FileItem[]
      pending?: Promise<FileItem[]>
    }
    // Schedule after installing the entry, including synchronously throwing loaders.
    const pending = Promise.resolve()
      .then(load)
      .then((items) => {
        if (generation !== this.generation || this.entries.get(key) !== entry) {
          if (observation) observation.retention = "invalidated"
          return items
        }
        // Some drivers embed expiring download URLs in list results. Bypass storage entirely.
        if (
          items.some(
            (item) =>
              item.raw_url || item.raw_url_headers || item.raw_url_error,
          )
        ) {
          if (observation) observation.retention = "download_url"
          this.entries.delete(key)
          return items
        }
        const bytes = new TextEncoder().encode(JSON.stringify(items)).byteLength
        if (bytes > Math.min(this.maxBytes, 2 * 1024 * 1024)) {
          if (observation) observation.retention = "oversize"
          this.entries.delete(key)
          return items
        }
        while (this.bytes + bytes > this.maxBytes) this.evictOldest()
        if (this.entries.get(key) !== entry) {
          if (observation) observation.retention = "invalidated"
          return items
        }
        if (observation) observation.retention = "stored"
        entry.value = structuredClone(items)
        entry.bytes = bytes
        entry.expires = this.now() + ttlMs
        this.bytes += bytes
        return items
      })
      .finally(() => {
        if (this.entries.get(key) === entry) {
          entry.pending = undefined
          if (!entry.value) this.entries.delete(key)
        }
      })
    entry.pending = pending
    this.entries.set(key, entry)
    return structuredClone(await pending)
  }

  private evictOldest(): void {
    const key = this.entries.keys().next().value
    if (key === undefined) return
    this.bytes -= this.entries.get(key)!.bytes
    this.entries.delete(key)
  }
}

export const directoryListCache = new DirectoryListCache()

/** Explicit opt-in only; missing env cannot safely identify a deployment. */
export function listCacheTtl(env: any): number {
  if (!env || ![true, "true", "1"].includes(env.LIST_CACHE_ENABLED)) return 0
  const seconds =
    env.LIST_CACHE_TTL_SECONDS === undefined
      ? 30
      : Number(env.LIST_CACHE_TTL_SECONDS)
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds, 60) * 1000
    : 0
}

const readMethods = new Set([
  "list",
  "get",
  "createReadStream",
  "consumePendingCookie",
  "checkCookieValid",
])
const wrapped = new WeakMap<object, StorageDriver>()

/** All protocols receive this adapter. Unknown optional methods are conservatively writes.
 * Clearing all mounts also covers aliases, cross-storage copies and nested drivers.
 * Direct uploads performed externally remain subject to the short TTL, like any
 * change performed directly in a cloud drive; refresh always bypasses cached data.
 */
export function guardDriverWrites(driver: StorageDriver): StorageDriver {
  const existing = wrapped.get(driver)
  if (existing) return existing
  const proxy = new Proxy(driver, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== "function" || property === "constructor")
        return value
      if (typeof property === "string" && readMethods.has(property))
        return value.bind(target)
      return (...args: unknown[]) => {
        const done = directoryListCache.beginWrite()
        try {
          const result = value.apply(target, args)
          if (result && typeof result.then === "function")
            return Promise.resolve(result).finally(done)
          done()
          return result
        } catch (error) {
          done()
          throw error
        }
      }
    },
  })
  wrapped.set(driver, proxy)
  wrapped.set(proxy, proxy)
  return proxy
}
