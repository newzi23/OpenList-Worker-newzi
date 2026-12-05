import type { Hono, MiddlewareHandler } from "hono"

/**
 * Per-isolate request admission, before body parsing / database access.
 * Complements auth.ts's existing KV-backed failed-login lockout; it does not
 * replace account lockout or provide a globally consistent Cloudflare limit.
 * Env values are requests/minute; 0 disables a rule. Invalid values use defaults.
 * Downloads, DAV, OPTIONS and Range requests are intentionally outside the rules.
 */
const RULES = {
  login: { env: "REQUEST_GUARD_LOGIN_PER_MINUTE", limit: 30 },
  search: { env: "REQUEST_GUARD_SEARCH_PER_MINUTE", limit: 20 },
  list: { env: "REQUEST_GUARD_LIST_PER_MINUTE", limit: 120 },
} as const

type Rule = keyof typeof RULES
const WINDOW_MS = 60_000
const MAX_BUCKETS = 10_000

function ruleFor(method: string, path: string): Rule | null {
  if (method !== "POST") return null
  if (path === "/api/auth/login" || path === "/api/auth/login/hash")
    return "login"
  if (path === "/api/fs/search") return "search"
  if (path === "/api/fs/list" || path === "/api/fs/dirs") return "list"
  return null
}

function configuredLimit(env: any, rule: Rule): number {
  const config = RULES[rule]
  const raw = env?.[config.env]
  if (raw === undefined || raw === null || String(raw).trim() === "")
    return config.limit
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : config.limit
}

/**
 * CF-Connecting-IP is trusted only on a Workers request carrying platform cf
 * metadata. Never accept X-Forwarded-For / X-Real-IP supplied by a client.
 * Other runtimes skip IP admission until a trusted adapter exists; sharing one
 * fallback bucket would let a client exhaust every user's budget.
 */
function clientKey(request: Request): string | null {
  const cf = (request as Request & { cf?: unknown }).cf
  return cf && typeof cf === "object"
    ? request.headers.get("CF-Connecting-IP") || null
    : null
}

export function createRequestGuard(
  now: () => number = Date.now,
): MiddlewareHandler {
  const buckets = new Map<string, { start: number; count: number }>()
  let nextSweepAt = 0
  return async (c, next) => {
    const rule = ruleFor(c.req.method, c.req.path)
    if (!rule) return next()
    const limit = configuredLimit(c.env, rule)
    if (limit === 0) return next()
    const client = clientKey(c.req.raw)
    if (!client) return next()

    const timestamp = now()
    const key = `${rule}:${client}`
    let bucket = buckets.get(key)
    if (!bucket || timestamp - bucket.start >= WINDOW_MS) {
      if (!bucket && buckets.size >= MAX_BUCKETS) {
        // At capacity, sweep at most once per second to keep header/IP churn
        // from turning each rejected request into a full map scan.
        if (timestamp >= nextSweepAt) {
          nextSweepAt = timestamp + 1000
          for (const [storedKey, stored] of buckets) {
            if (timestamp - stored.start >= WINDOW_MS) buckets.delete(storedKey)
          }
        }
        // Saturation fails closed for new identities instead of evicting active
        // counters (which would let header/IP churn reset a previous limit).
        if (buckets.size >= MAX_BUCKETS) {
          return c.json(
            {
              code: 429,
              message: "Too many requests, please retry later",
              data: null,
            },
            429,
            { "Retry-After": "60", "Cache-Control": "no-store" },
          )
        }
      }
      bucket = { start: timestamp, count: 0 }
      buckets.set(key, bucket)
    }
    if (bucket.count >= limit) {
      return c.json(
        {
          code: 429,
          message: "Too many requests, please retry later",
          data: null,
        },
        429,
        {
          "Retry-After": String(
            Math.max(
              1,
              Math.ceil((bucket.start + WINDOW_MS - timestamp) / 1000),
            ),
          ),
          "Cache-Control": "no-store",
        },
      )
    }
    bucket.count += 1
    return next()
  }
}

/** Install first so HTML, API errors, redirects and raw responses are covered. */
export function setupRequestGuard(app: Hono) {
  app.use("*", async (c, next) => {
    await next()
    c.header("X-Robots-Tag", "noindex, nofollow")
  })
  app.use("*", createRequestGuard())
  app.get("/robots.txt", (c) =>
    c.text("User-agent: *\nDisallow: /\n", 200, {
      "Cache-Control": "public, max-age=3600",
    }),
  )
}
