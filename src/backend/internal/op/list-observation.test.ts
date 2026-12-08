import assert from "node:assert/strict"
import { test } from "node:test"
import { DirectoryListCache, type ListCacheObservation } from "./list-cache"
import { ListObservation } from "./list-observation"

test("listItems emits opt-in metrics and preserves cache/refresh behavior", async () => {
  const { getDb, saveDb } = await import("../model/db")
  const { getDriver, listItems } = await import("./storage")
  const env = { LIST_CACHE_ENABLED: "true", LIST_METRICS_ENABLED: "true" }
  const db: any = await getDb(env)
  const storage = {
    id: "metrics-test",
    driver: "Virtual",
    status: "work",
    mount_path: "/private",
    addition: "{}",
  }
  db.storages = [storage]
  await saveDb(db, env)
  const driver = await getDriver("Virtual", storage)
  driver.list = async () => files()
  const lines: string[] = []
  const log = console.log
  console.log = (line: string) => {
    if (
      typeof line === "string" &&
      line.includes('"event":"openlist.directory.v1"')
    )
      lines.push(line)
  }
  try {
    await listItems("/private", { env })
    await listItems("/private", { env })
    await listItems("/private", { env, refresh: true })
    await listItems("/private", { env: { LIST_CACHE_ENABLED: "true" } })
  } finally {
    console.log = log
  }
  assert.equal(lines.length, 3)
  const events = lines.map((line) => JSON.parse(line))
  assert.deepEqual(
    events.map((e) => e.cache),
    ["miss", "hit", "miss"],
  )
  assert.equal(events[2].refresh, true)
  assert.ok(events.every((e) => e.ok))
  assert.ok(
    lines.every(
      (line) => !line.includes("private") && !line.includes("secret"),
    ),
  )
})

const files = () => [
  {
    name: "private.txt",
    size: 1,
    is_dir: false,
    modified: "now",
    sign: "secret",
    type: 0,
  },
]
test("observations distinguish retention, hits, merged requests and bypass without retaining data", async () => {
  const cache = new DirectoryListCache()
  const miss: ListCacheObservation = {}
  await cache.list("secret-key", 30000, async () => files(), false, miss)
  assert.equal(miss.outcome, "miss")
  assert.equal(miss.retention, "stored")
  const hit: ListCacheObservation = {}
  await cache.list(
    "secret-key",
    30000,
    async () => {
      throw Error("unexpected load")
    },
    false,
    hit,
  )
  assert.equal(hit.outcome, "hit")
  const url: ListCacheObservation = {}
  await cache.list(
    "url",
    30000,
    async () => [{ ...files()[0], raw_url: "https://secret.example" }],
    false,
    url,
  )
  assert.equal(url.retention, "download_url")
  const bypass: ListCacheObservation = {}
  await cache.list("x".repeat(4097), 30000, async () => files(), false, bypass)
  assert.equal(bypass.bypass, "key_size")
  let resolve!: (value: ReturnType<typeof files>) => void
  const pending = cache.list(
    "pending",
    30000,
    () =>
      new Promise((done) => {
        resolve = done
      }),
  )
  const merged: ListCacheObservation = {}
  const joined = cache.list(
    "pending",
    30000,
    async () => files(),
    false,
    merged,
  )
  await Promise.resolve()
  resolve(files())
  await Promise.all([pending, joined])
  assert.equal(merged.outcome, "coalesced")
})

test("directory metric log has a fixed safe schema and records failure timing", async () => {
  const lines: string[] = []
  const log = console.log
  console.log = (line: string) => {
    lines.push(line)
  }
  try {
    const metric = new ListObservation()
    metric.driver = "https://secret.example/token"
    await assert.rejects(
      metric.stage("upstream", async () => {
        throw Error("secret-error")
      }),
    )
    metric.finish(false)
  } finally {
    console.log = log
  }
  const event = JSON.parse(lines[0])
  assert.equal(event.ok, false)
  assert.equal(event.driver, "Other")
  assert.equal(event.event, "openlist.directory.v1")
  assert.equal(typeof event.upstream_ms, "number")
  assert.ok(!lines[0].includes("secret"))
})
