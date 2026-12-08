import type { ListCacheObservation } from "./list-cache"

/** Fixed-schema logs: never include paths, filenames, credentials, URLs or errors. */
export class ListObservation {
  private started = performance.now()
  readonly cache: ListCacheObservation = {}
  readonly timings: Record<string, number> = {}
  driver = "Virtual"
  bypass = "disabled"
  async stage<T>(name: string, work: () => Promise<T>): Promise<T> {
    const start = performance.now()
    try {
      return await work()
    } finally {
      this.timings[name] = Math.round(performance.now() - start)
    }
  }
  finish(ok: boolean): void {
    console.log(
      JSON.stringify({
        event: "openlist.directory.v1",
        driver: /^[a-zA-Z0-9_ -]{1,40}$/.test(this.driver)
          ? this.driver
          : "Other",
        ok,
        total_ms: Math.round(performance.now() - this.started),
        resolve_ms: this.timings.resolve ?? 0,
        initialize_ms: this.timings.initialize ?? 0,
        list_ms: this.timings.list ?? 0,
        upstream_ms: this.timings.upstream ?? 0,
        persist_ms: this.timings.persist ?? 0,
        cache: this.cache.outcome ?? "bypass",
        retention: this.cache.retention ?? "none",
        bypass:
          this.cache.bypass ?? (this.cache.outcome ? "none" : this.bypass),
        refresh: this.cache.refresh ?? false,
      }),
    )
  }
}
