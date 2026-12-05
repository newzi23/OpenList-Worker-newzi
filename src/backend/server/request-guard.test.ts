import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { createRequestGuard, setupRequestGuard } from "./request-guard"

function harness(clock?: () => number) {
  const app = new Hono()
  app.use("*", createRequestGuard(clock))
  app.all("*", (c) => c.text("accepted"))
  return app
}

function post(
  app: Hono,
  path: string,
  env: any = {},
  headers: Record<string, string> = {},
) {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "CF-Connecting-IP": "1.1.1.1", ...headers },
  })
  Object.defineProperty(request, "cf", { value: { colo: "HKG" } })
  return app.fetch(request, env)
}

function cfPost(app: Hono, ip: string, path = "/api/fs/search") {
  const req = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "CF-Connecting-IP": ip },
  })
  Object.defineProperty(req, "cf", { value: { colo: "HKG" } })
  return app.fetch(req)
}

test("login variants share a bucket, return Retry-After and reset after one minute", async () => {
  let now = 1000
  const app = harness(() => now)
  const env = { REQUEST_GUARD_LOGIN_PER_MINUTE: "2" }
  assert.equal((await post(app, "/api/auth/login", env)).status, 200)
  assert.equal((await post(app, "/api/auth/login/hash", env)).status, 200)
  now += 1500
  const limited = await post(app, "/api/auth/login", env)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("Retry-After"), "59")
  assert.equal(limited.headers.get("Cache-Control"), "no-store")
  assert.equal((await limited.json()).code, 429)
  now = 61_000
  assert.equal((await post(app, "/api/auth/login", env)).status, 200)
})

test("search and list have independent configurable budgets; list and dirs share one", async () => {
  const app = harness()
  const env = {
    REQUEST_GUARD_SEARCH_PER_MINUTE: "1",
    REQUEST_GUARD_LIST_PER_MINUTE: "1",
  }
  assert.equal((await post(app, "/api/fs/search", env)).status, 200)
  assert.equal((await post(app, "/api/fs/search", env)).status, 429)
  assert.equal((await post(app, "/api/fs/list", env)).status, 200)
  assert.equal((await post(app, "/api/fs/dirs", env)).status, 429)
})

test("0 disables a rule and invalid limits retain the moderate default", async () => {
  const app = harness()
  for (let i = 0; i < 40; i++) {
    assert.equal(
      (
        await post(app, "/api/auth/login", {
          REQUEST_GUARD_LOGIN_PER_MINUTE: "0",
        })
      ).status,
      200,
    )
  }
  for (let i = 0; i < 30; i++) {
    assert.equal(
      (
        await post(app, "/api/auth/login", {
          REQUEST_GUARD_LOGIN_PER_MINUTE: "bad",
        })
      ).status,
      200,
    )
  }
  assert.equal(
    (
      await post(app, "/api/auth/login", {
        REQUEST_GUARD_LOGIN_PER_MINUTE: "-1",
      })
    ).status,
    429,
  )
})

test("untrusted runtimes and missing platform IP never share a global fallback budget", async () => {
  const app = harness()
  const env = { REQUEST_GUARD_LOGIN_PER_MINUTE: "1" }
  for (let i = 0; i < 4; i++) {
    const request = new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: {
        "X-Forwarded-For": "1.1.1.1",
        "X-Real-IP": "1.1.1.1",
        "CF-Connecting-IP": "1.1.1.1",
      },
    })
    assert.equal((await app.fetch(request, env)).status, 200)
    const missingIp = new Request("http://localhost/api/auth/login", {
      method: "POST",
    })
    Object.defineProperty(missingIp, "cf", { value: { colo: "HKG" } })
    assert.equal((await app.fetch(missingIp, env)).status, 200)
  }
  // Forwarding headers cannot change an identity on a real platform request.
  assert.equal((await post(app, "/api/auth/login", env)).status, 200)
  assert.equal(
    (await post(app, "/api/auth/login", env, { "X-Forwarded-For": "2.2.2.2" }))
      .status,
    429,
  )
})

test("platform CF metadata enables per-client buckets", async () => {
  const app = harness()
  for (let i = 0; i < 20; i++)
    assert.equal((await cfPost(app, "1.1.1.1")).status, 200)
  assert.equal((await cfPost(app, "1.1.1.1")).status, 429)
  assert.equal((await cfPost(app, "2.2.2.2")).status, 200)
})

test("bounded counters fail closed at capacity and reclaim expired entries", async () => {
  let now = 1000
  const app = harness(() => now)
  for (let i = 0; i < 10_000; i++) {
    assert.equal((await cfPost(app, `client-${i}`)).status, 200)
  }
  const saturated = await cfPost(app, "new-client")
  assert.equal(saturated.status, 429)
  assert.equal(saturated.headers.get("Retry-After"), "60")
  // Previously admitted identities keep their counter, rather than being evicted.
  assert.equal((await cfPost(app, "client-0")).status, 200)
  now += 60_000
  assert.equal((await cfPost(app, "new-client")).status, 200)
})

test("download Range, DAV, uploads and OPTIONS stay outside targeted limits", async () => {
  const app = harness()
  const env = { REQUEST_GUARD_LOGIN_PER_MINUTE: "1" }
  await post(app, "/api/auth/login", env)
  assert.equal(
    (await post(app, "/api/auth/login", env, { Range: "bytes=0-1" })).status,
    429,
  )
  for (const [path, method] of [
    ["/dav/movie.mp4", "PROPFIND"],
    ["/dav/movie.mp4", "GET"],
    ["/d/movie.mp4", "GET"],
    ["/api/raw/movie.mp4", "GET"],
    ["/api/auth/login", "OPTIONS"],
    ["/api/fs/put", "PUT"],
  ]) {
    assert.equal(
      (
        await app.request(
          path,
          { method, headers: { Range: "bytes=0-1023" } },
          env,
        )
      ).status,
      200,
    )
  }
})

test("robots is real text; noindex covers HTML, errors, redirects and admission failures", async () => {
  const app = new Hono()
  setupRequestGuard(app)
  app.get("/", (c) => c.html("<html></html>"))
  app.get("/error", (c) => c.json({ error: true }, 503))
  app.get("/redirect", (c) => c.redirect("/"))
  app.post("/api/auth/login", (c) => c.text("ok"))
  const robots = await app.request("/robots.txt")
  assert.equal(robots.status, 200)
  assert.match(robots.headers.get("Content-Type")!, /^text\/plain/)
  assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n")
  const head = await app.request("/robots.txt", { method: "HEAD" })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), "")
  for (const path of ["/", "/error", "/redirect", "/missing", "/robots.txt"]) {
    assert.equal(
      (await app.request(path)).headers.get("X-Robots-Tag"),
      "noindex, nofollow",
    )
  }
  const env = { REQUEST_GUARD_LOGIN_PER_MINUTE: "1" }
  await post(app, "/api/auth/login", env)
  const limited = await post(app, "/api/auth/login", env)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("X-Robots-Tag"), "noindex, nofollow")
})

test("actual app serves robots before storage errors and tags early 503 responses", async () => {
  const { default: app } = await import("../index")
  const env = {
    DB_DRIVER: "invalid-driver",
    REQUEST_GUARD_LIST_PER_MINUTE: "1",
  }
  const robots = await app.request("/robots.txt", {}, env)
  assert.equal(robots.status, 200)
  assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n")
  const failure = await post(app, "/api/fs/list", env)
  assert.equal(failure.status, 503)
  assert.equal(failure.headers.get("X-Robots-Tag"), "noindex, nofollow")
  const limited = await post(app, "/api/fs/dirs", env)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("X-Robots-Tag"), "noindex, nofollow")
})
