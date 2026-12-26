const MF_ACTIVE_CACHE = "mf-active-cache-v1";
const MF_STAGING_CACHE = "mf-staging-cache-v1";
const MF_ROLLBACK_CACHE = "mf-rollback-cache-v1";

const ESSENTIAL_PRECACHE = [
  "./",
  "./manifest.webmanifest",
  "./favicon-32x32.png",
  "./icon.svg",
  "./apple-touch-icon.png",
  "./pwa-192x192.png",
  "./pwa-512x512.png",
  "./pwa-maskable-512x512.png",
];

function getScopeBase() {
  try {
    return new URL("./", self.registration.scope).href;
  } catch {
    return new URL("./", self.location.href).href;
  }
}

function normalizeRelPath(rawPath) {
  const clean = String(rawPath || "").trim().split("?")[0].split("#")[0];
  if (!clean || clean === "/" || clean === "./" || clean === ".") return "./";
  return "./" + clean.replace(/^\.?\//, "").replace(/^\/+/, "");
}

function resolveScopeUrl(rawPath) {
  const base = getScopeBase();
  const rel = normalizeRelPath(rawPath);
  return new URL(rel === "./" ? "./" : rel, base).href;
}

function parseVer(v) {
  return String(v || "0.0.0")
    .trim()
    .replace(/^v/i, "")
    .split(".")
    .map((p) => {
      const n = parseInt(p.replace(/[^\d].*$/, ""), 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
}

function compareVer(a, b) {
  const pa = parseVer(a);
  const pb = parseVer(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

function extractVersionFromHtml(html) {
  if (typeof html !== "string") return "";
  const m = html.match(/var\s+CURRENT_VERSION\s*=\s*"([^"]+)"/);
  return m && m[1] ? m[1].trim().replace(/^v/i, "") : "";
}

async function readVersionFromResponse(res) {
  if (!res) return "";
  try {
    const txt = await res.clone().text();
    return extractVersionFromHtml(txt);
  } catch {
    return "";
  }
}

function getRootUrl() {
  return resolveScopeUrl("./");
}

function isSameAppRoot(urlHref) {
  const root = getRootUrl();
  if (urlHref === root) return true;
  if (urlHref === root + "index.html") return true;
  return false;
}

async function isPromotedNewerThanNetworkHtml(cache) {
  try {
    const rootUrl = getRootUrl();
    const cached = await cache.match(rootUrl);
    if (!cached) return false;
    const cacheVer = await readVersionFromResponse(cached);
    if (!cacheVer) return false;
    const netRes = await fetch(rootUrl, { credentials: "same-origin", cache: "no-store" });
    if (!netRes || !netRes.ok) return true;
    const netVer = await readVersionFromResponse(netRes);
    if (!netVer) return true;
    return compareVer(cacheVer, netVer) > 0;
  } catch {
    return false;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(MF_ACTIVE_CACHE)
      .then((cache) =>
        Promise.allSettled(
          ESSENTIAL_PRECACHE.map(async (relPath) => {
            const targetUrl = resolveScopeUrl(relPath);
            // Never overwrite an already-cached newer HTML during SW reinstall
            const existing = await cache.match(targetUrl);
            try {
              const res = await fetch(targetUrl, { credentials: "same-origin" });
              if (!res || !res.ok) return;
              if (relPath === "./" && existing) {
                const cacheVer = await readVersionFromResponse(existing);
                const netVer = await readVersionFromResponse(res);
                if (cacheVer && (!netVer || compareVer(netVer, cacheVer) < 0)) {
                  return;
                }
              }
              await cache.put(targetUrl, res.clone());
            } catch {
              // Offline install fallback: keep existing cache entry
            }
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([MF_ACTIVE_CACHE, MF_STAGING_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Safe staged cache management from the game page (never breaks active version on failure)
self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  const reply = (payload) => {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage(payload);
    } else if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage(payload);
    }
  };

  if (msg.type === "MF_PRECACHE_FILES" && Array.isArray(msg.paths)) {
    event.waitUntil(
      caches
        .open(MF_ACTIVE_CACHE)
        .then(async (cache) => {
          let cached = 0;
          let failed = 0;
          for (const rawP of msg.paths) {
            try {
              const rel = normalizeRelPath(rawP);
              const targetUrl = resolveScopeUrl(rel);
              const existing = await cache.match(targetUrl);
              if (existing && !msg.force) {
                cached++;
                continue;
              }
              const res = await fetch(targetUrl, { credentials: "same-origin" });
              if (res && res.ok) {
                if (rel === "./" && existing) {
                  const cacheVer = await readVersionFromResponse(existing);
                  const netVer = await readVersionFromResponse(res);
                  if (cacheVer && (!netVer || compareVer(netVer, cacheVer) < 0)) {
                    cached++;
                    continue;
                  }
                }
                await cache.put(targetUrl, res.clone());
                cached++;
              } else {
                failed++;
              }
            } catch {
              failed++;
            }
          }
          reply({ type: "MF_PRECACHE_DONE", cached, failed, total: msg.paths.length });
        })
        .catch(() => reply({ type: "MF_PRECACHE_DONE", cached: 0, failed: msg.paths.length, total: msg.paths.length }))
    );
    return;
  }

  if (msg.type === "MF_STAGE_APPLY") {
    event.waitUntil(
      (async () => {
        const backedUp = [];
        try {
          const staging = await caches.open(MF_STAGING_CACHE);
          const active = await caches.open(MF_ACTIVE_CACHE);
          const rollback = await caches.open(MF_ROLLBACK_CACHE);
          const keys = await staging.keys();

          if (msg.expectedCount > 0 && keys.length === 0) {
            reply({ type: "MF_STAGE_APPLIED", ok: false, error: "empty_staging", promoted: 0 });
            return;
          }

          // Backup every target entry before mutating active cache so any failure can roll back
          for (const req of keys) {
            const targetUrl = resolveScopeUrl(new URL(req.url).pathname.startsWith(new URL(getScopeBase()).pathname)
              ? "./" + new URL(req.url).pathname.slice(new URL(getScopeBase()).pathname.length)
              : new URL(req.url).pathname);
            const prevRes = await active.match(targetUrl);
            if (prevRes) {
              await rollback.put(targetUrl, prevRes.clone());
              backedUp.push({ url: targetUrl, existed: true });
            } else {
              backedUp.push({ url: targetUrl, existed: false });
            }
          }

          if (msg.simulateFail === true) {
            throw new Error("simulated_apply_failure");
          }

          let promoted = 0;
          for (const req of keys) {
            const res = await staging.match(req);
            if (!res || !res.ok) {
              throw new Error("invalid_staged_entry_" + req.url);
            }
            const reqPath = new URL(req.url).pathname;
            const scopePath = new URL(getScopeBase()).pathname;
            const rel = reqPath.startsWith(scopePath)
              ? "./" + reqPath.slice(scopePath.length)
              : reqPath;
            const targetUrl = resolveScopeUrl(rel);
            await active.put(targetUrl, res.clone());
            promoted++;
          }

          // Clean up obsolete files safely (never delete root or essential/kept files)
          let removedCount = 0;
          if (Array.isArray(msg.removed) && msg.removed.length > 0) {
            const keepSet = new Set(ESSENTIAL_PRECACHE.map((p) => resolveScopeUrl(p)));
            if (Array.isArray(msg.keepPaths)) {
              for (const kp of msg.keepPaths) keepSet.add(resolveScopeUrl(kp));
            }
            for (const oldPath of msg.removed) {
              const targetUrl = resolveScopeUrl(oldPath);
              if (targetUrl === getRootUrl() || keepSet.has(targetUrl)) continue;
              const deleted = await active.delete(targetUrl);
              if (deleted) removedCount++;
            }
          }

          await caches.delete(MF_STAGING_CACHE);
          await caches.delete(MF_ROLLBACK_CACHE);
          reply({ type: "MF_STAGE_APPLIED", ok: true, promoted, removedCount });
        } catch (err) {
          // Restore active cache from rollback backup on any promotion error
          try {
            const active = await caches.open(MF_ACTIVE_CACHE);
            const rollback = await caches.open(MF_ROLLBACK_CACHE);
            for (const item of backedUp) {
              if (item.existed) {
                const prev = await rollback.match(item.url);
                if (prev) await active.put(item.url, prev.clone());
              } else {
                await active.delete(item.url);
              }
            }
          } catch {
            // Best-effort rollback
          }
          await caches.delete(MF_ROLLBACK_CACHE).catch(() => {});
          await caches.delete(MF_STAGING_CACHE).catch(() => {});
          reply({ type: "MF_STAGE_APPLIED", ok: false, rolledBack: true, error: String(err) });
        }
      })()
    );
    return;
  }

  if (msg.type === "MF_CLEAR_STAGING") {
    event.waitUntil(
      Promise.all([caches.delete(MF_STAGING_CACHE), caches.delete(MF_ROLLBACK_CACHE)])
        .then(() => reply({ type: "MF_STAGING_CLEARED", ok: true }))
        .catch(() => reply({ type: "MF_STAGING_CLEARED", ok: false }))
    );
    return;
  }

  if (msg.type === "MF_CACHE_STATUS") {
    event.waitUntil(
      caches
        .open(MF_ACTIVE_CACHE)
        .then((cache) => cache.keys())
        .then((keys) => reply({ type: "MF_CACHE_STATUS", count: keys.length, cacheName: MF_ACTIVE_CACHE }))
        .catch(() => reply({ type: "MF_CACHE_STATUS", count: 0, cacheName: MF_ACTIVE_CACHE }))
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Always let the browser fetch version metadata and file manifests directly (never stale!)
  if (url.pathname.endsWith("/version.json") || url.pathname.endsWith("/manifest-files.json")) {
    return;
  }

  const rootUrl = getRootUrl();
  const isHtmlNav = req.mode === "navigate" || isSameAppRoot(url.href) || url.pathname.endsWith(".html");

  // Version-safe HTML navigation: NEVER let an older server HTML overwrite or replace a newer promoted version!
  if (isHtmlNav) {
    event.respondWith(
      (async () => {
        const active = await caches.open(MF_ACTIVE_CACHE);
        const cached = (await active.match(req.url)) || (await active.match(rootUrl));
        try {
          const netRes = await fetch(req, { credentials: "same-origin", cache: "no-cache" });
          if (netRes && netRes.ok && netRes.type === "basic") {
            if (cached) {
              const cacheVer = await readVersionFromResponse(cached);
              const netVer = await readVersionFromResponse(netRes);
              // Keep promoted newer version even if the local 127.0.0.1 server still serves an older file
              if (cacheVer && (!netVer || compareVer(netVer, cacheVer) < 0)) {
                return cached;
              }
            }
            const copy = netRes.clone();
            const storeKey = isSameAppRoot(url.href) || req.mode === "navigate" ? rootUrl : req.url;
            active.put(storeKey, copy).catch(() => {});
            return netRes;
          }
          if (cached) return cached;
          return netRes;
        } catch {
          return (
            cached ||
            new Response("Sin conexión: abre el juego una vez con conexión para guardarlo localmente.", {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        }
      })()
    );
    return;
  }

  // Cache-first for static assets (icons, manifest, scripts) with version-safe background refresh
  event.respondWith(
    caches.open(MF_ACTIVE_CACHE).then(async (cache) => {
      const cached = await cache.match(req.url);
      if (cached) {
        // Refresh in background only if the origin server is not serving an older HTML than our promoted cache
        event.waitUntil(
          isPromotedNewerThanNetworkHtml(cache).then((keepPromoted) => {
            if (keepPromoted) return;
            return fetch(req, { credentials: "same-origin" })
              .then((res) => {
                if (res && res.ok && res.type === "basic") {
                  return cache.put(req.url, res.clone());
                }
              })
              .catch(() => {});
          })
        );
        return cached;
      }
      try {
        const fresh = await fetch(req, { credentials: "same-origin" });
        if (fresh && fresh.ok && fresh.type === "basic") {
          cache.put(req.url, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch {
        return new Response("", { status: 504 });
      }
    })
  );
});
