import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileItem, StorageDriver } from "../driver/base"
import {
  DirectoryListCache,
  directoryListCache,
  guardDriverWrites,
  listCacheTtl,
} from "./list-cache"

test("listItems adapter caches raw data before mount merging and refresh/write bypass it", async () => {
  const { getDb, saveDb } = await import("../model/db")
  const { getDriver, listItems, makeDirectory } = await import("./storage")
  const env = { LIST_CACHE_ENABLED: "true" }
  const db: any = await getDb(env)
  const storage = {
    id: "list-cache-integration",
    driver: "Virtual",
    status: "work",
    mount_path: "/disk",
    modified: "v1",
    addition: "{}",
  }
  db.storages = [
    storage,
    { ...storage, id: "nested", mount_path: "/disk/nested", disabled: false },
  ]
  await saveDb(db, env)
  const driver = await getDriver("Virtual", storage)
  let calls = 0
  driver.list = async () => {
    calls++
    return files()
  }
  const first = await listItems("/disk", { env })
  assert.equal(first.content.length, 2)
  first.content[0].name = "request-specific"
  const second = await listItems("/disk", { env })
  assert.equal(calls, 1)
  assert.equal(second.content[0].name, "a")
  assert.equal(
    second.content.filter((item) => item.name === "nested").length,
    1,
  )
  await listItems("/disk", { env, refresh: true })
  assert.equal(calls, 2)
  await makeDirectory("/disk/new", { env })
  await listItems("/disk", { env })
  assert.equal(calls, 3)
  await listItems("/disk", { env: { LIST_CACHE_ENABLED: "true" } })
  assert.equal(calls, 4)
})
test("alias factory name variants bypass composite result caching", async () => {
  const { getDb, saveDb } = await import("../model/db")
  const { getDriver, listItems } = await import("./storage")
  const env = { LIST_CACHE_ENABLED: "true" }
  const db: any = await getDb(env)
  for (const name of ["Alias", "AliasDriver", "custom-alias"]) {
    const storage = {
      id: "alias-check",
      driver: name,
      status: "work",
      mount_path: "/alias",
      modified: "v1",
      addition: "{}",
    }
    db.storages = [storage]
    await saveDb(db, env)
    const driver = await getDriver(name, storage)
    let calls = 0
    driver.list = async () => [
      { ...files()[0], name: `target-version-${++calls}` },
    ]
    assert.equal(
      (await listItems("/alias", { env })).content[0].name,
      "target-version-1",
    )
    assert.equal(
      (await listItems("/alias", { env })).content[0].name,
      "target-version-2",
    )
  }
})

const files = (): FileItem[] => [
  { name: "a", size: 1, is_dir: false, modified: "now", sign: "id", type: 0 },
]
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("explicit deployment opt-in, default TTL, cap and invalid values", () => {
  assert.equal(listCacheTtl(undefined), 0)
  assert.equal(listCacheTtl({ LIST_CACHE_ENABLED: "false" }), 0)
  assert.equal(listCacheTtl({ LIST_CACHE_ENABLED: "true" }), 30000)
  assert.equal(
    listCacheTtl({ LIST_CACHE_ENABLED: "1", LIST_CACHE_TTL_SECONDS: "90" }),
    60000,
  )
  for (const value of ["bad", "0", "-1", "Infinity"]) {
    assert.equal(
      listCacheTtl({ LIST_CACHE_ENABLED: true, LIST_CACHE_TTL_SECONDS: value }),
      0,
    )
  }
})

test("shares concurrent raw listing, returns independent copies, expires", async () => {
  let time = 0,
    calls = 0
  const cache = new DirectoryListCache(128, 10000, () => time)
  const load = async () => {
    calls++
    return files()
  }
  const [a, b] = await Promise.all([
    cache.list("a", 30, load),
    cache.list("a", 30, load),
  ])
  a[0].name = "changed"
  a.push(files()[0])
  assert.equal(b[0].name, "a")
  assert.equal((await cache.list("a", 30, load)).length, 1)
  assert.equal(calls, 1)
  time = 30
  await cache.list("a", 30, load)
  assert.equal(calls, 2)
})

test("isolates env, complete storage config, virtual and physical paths", () => {
  const cache = new DirectoryListCache(),
    env = {},
    config = { id: 1, addition: "secret1" }
  const key = cache.key(env, config, "/a", "/root")
  assert.equal(key, cache.key(env, { ...config }, "/a", "/root"))
  assert.notEqual(key, cache.key({}, config, "/a", "/root"))
  assert.notEqual(
    key,
    cache.key(env, { ...config, addition: "secret2" }, "/a", "/root"),
  )
  assert.notEqual(key, cache.key(env, config, "/b", "/root"))
  assert.notEqual(key, cache.key(env, config, "/a", "/different"))
})

test("refresh bypasses pending older load and prevents old cache refill", async () => {
  const cache = new DirectoryListCache(),
    gate = deferred<FileItem[]>()
  const old = cache.list("a", 10000, () => gate.promise)
  const fresh = files()
  fresh[0].name = "fresh"
  await cache.list("a", 10000, async () => fresh, true)
  gate.resolve(files())
  await old
  assert.equal(
    (
      await cache.list("a", 10000, async () => {
        throw Error("unexpected")
      })
    )[0].name,
    "fresh",
  )
})

test("write invalidation prevents cache hits and refill during or across writes", async () => {
  const cache = new DirectoryListCache(),
    gate = deferred<FileItem[]>()
  const old = cache.list("a", 10000, () => gate.promise)
  const done = cache.beginWrite()
  let calls = 0
  const load = async () => {
    calls++
    return files()
  }
  await cache.list("a", 10000, load)
  await cache.list("a", 10000, load)
  done()
  gate.resolve(files())
  await old
  await cache.list("a", 10000, load)
  assert.equal(calls, 3)
})

test("concurrent upstream failure is shared and the next request retries", async () => {
  const cache = new DirectoryListCache()
  let calls = 0
  const fail = async () => {
    calls++
    throw Error("upstream failed")
  }
  const outcomes = await Promise.allSettled([
    cache.list("failed", 30000, fail),
    cache.list("failed", 30000, fail),
  ])
  assert.equal(calls, 1)
  assert.deepEqual(
    outcomes.map((result) => result.status),
    ["rejected", "rejected"],
  )
  const retry = await cache.list("failed", 30000, async () => {
    calls++
    return files()
  })
  assert.equal(retry[0].name, "a")
  assert.equal(calls, 2)
})

test("errors and download links are not retained", async () => {
  const cache = new DirectoryListCache()
  await assert.rejects(
    cache.list("a", 10000, async () => {
      throw Error("upstream")
    }),
    /upstream/,
  )
  let calls = 0
  const load = async () => {
    calls++
    return [{ ...files()[0], raw_url: "https://private/link" }]
  }
  await cache.list("a", 10000, load)
  await cache.list("a", 10000, load)
  assert.equal(calls, 2)
})

test("bounds entries and bytes including oversized directory bypass", async () => {
  const cache = new DirectoryListCache(2, 300)
  let calls = 0
  const load = async () => {
    calls++
    return files()
  }
  for (const key of ["a", "b", "c", "a"]) await cache.list(key, 10000, load)
  assert.equal(calls, 4)
  const huge = async () => {
    calls++
    return [{ ...files()[0], name: "a".repeat(1000) }]
  }
  await cache.list("huge", 10000, huge)
  await cache.list("huge", 10000, huge)
  assert.equal(calls, 6)
  await cache.list("key".repeat(2000), 10000, load)
  await cache.list("key".repeat(2000), 10000, load)
  assert.equal(calls, 8)
})

test("driver adapter covers all protocols, optional writes, failures and this binding", async () => {
  const methods = [
    "mkdir",
    "rename",
    "remove",
    "move",
    "copy",
    "put",
    "other",
    "getDirectUploadInfo",
    "createUploadSession",
    "uploadPart",
    "completeUploadSession",
    "rapidUpload",
    "futureWrite",
  ]
  const original: any = {
    state: 42,
    get() {
      return this.state
    },
    consumePendingCookie() {
      return "cookie"
    },
  }
  for (const method of methods)
    original[method] = async function () {
      assert.equal(this.state, 42)
    }
  original.fail = async () => {
    throw Error("write failure")
  }
  const driver = guardDriverWrites(original as StorageDriver) as any
  assert.equal(guardDriverWrites(original), driver)
  assert.equal(driver.get(), 42)
  assert.equal(driver.consumePendingCookie(), "cookie")
  for (const method of [...methods, "fail"]) {
    directoryListCache.invalidate()
    let calls = 0
    const load = async () => {
      calls++
      return files()
    }
    await directoryListCache.list("check", 10000, load)
    if (method === "fail")
      await assert.rejects(driver[method](), /write failure/)
    else await driver[method]()
    await directoryListCache.list("check", 10000, load)
    assert.equal(calls, 2, method)
  }
})
