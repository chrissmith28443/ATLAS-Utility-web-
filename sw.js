/* =========================================================================
   ATLAS Utility Web — sw.js  (service worker)
   Precaches the same-origin app shell so the app loads offline, and
   runtime-caches the CDN libraries (SheetJS, JSZip) and Google Fonts on
   first online load. Bump CACHE on every release to refresh the cache.
   ========================================================================= */
// Renamed for the security fix: activate deletes every older cache, which also
// removes any ATLAS API responses an earlier version had stored.
const CACHE = "atlas-cache-v2.9.62-driver-vetting-layout";
const SCOPE_PATH = new URL(self.registration.scope).pathname;   // e.g. "/_acf/"
const RUNTIME_HOSTS = ["cdn.sheetjs.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"];
const APP_SHELL = [
  "./", "./index.html", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/icon-512-maskable.png", "icons/apple-touch-icon.png", "icons/favicon-32.png", "icons/atlas-logo.png?v=62",
  "css/app.css?v=111",
  "js/vendor/xlsx.full.min.js", "js/vendor/jszip.min.js", "js/vendor/pdf-lib.min.js", "js/vendor/pptxgen.min.js",
  "js/app.js?v=136",
  "js/assets.js?v=64",
  "js/about.js?v=250",
  "js/a11y.js?v=61",
  "js/backup.js?v=71",
  "js/constants.js?v=241",
  "js/dangerous_goods.js?v=69",
  "js/metrics_dashboard.js?v=108",
  "js/pwa.js?v=63",
  "js/audit.js?v=62",
  "js/formcache.js?v=65",
  "js/compare.js?v=66",
  "js/json_udq.js?v=40",
  "js/settings.js?v=84",
  "js/tools/ci.js?v=72",
  "js/tools/coreims.js?v=62",
  "js/tools/coreims_template.js?v=61",
  "js/tools/deltek.js?v=5",
  "js/tools/deltek_template.js?v=2",
  "js/tools/dd1149.js?v=61",
  "js/tools/dd1149_template.js?v=61",
  "js/tools/ecm.js?v=67",
  "js/tools/ecm_template.js?v=61",
  "js/tools/ipc.js?v=63",
  "js/tools/ipc_template.js?v=63",
  "js/tools/mct.js?v=61",
  "js/tools/mct_template.js?v=61",
  "js/tools/packet.js?v=64",
  "js/tools/pl.js?v=76",
  "js/tools/inventory.js?v=8",
  "js/tools/pl_templates.js?v=61",
  "js/tools/manual_parents.js?v=5",
  "js/consol.js?v=10",
  "js/item_split.js?v=7",
  "js/tools/manual_details.js?v=5",
  "js/tools/placards.js?v=65",
  "js/tools/awb.js?v=1",
  "js/offline.js?v=4",
  "js/holiday.js?v=2",
  "js/tools/pmr.js?v=89",
  "js/tools/pmr_template.js?v=61",
  "js/tools/po.js?v=66",
  "js/tools/propo.js?v=64",
  "js/tools/po_pdf.js?v=64",
  "js/tools/reqatt.js?v=66",
  "js/tools/rfq.js?v=65",
  "js/tools/rfq_template.js?v=72",
  "js/data/history_index.js?v=67",
  "js/tools/search.js?v=64",
  "js/tools/sli.js?v=70",
  "js/tools/sli_template.js?v=61",
  "js/tools/topdocs.js?v=61",
  "js/tools/topdocs_template.js?v=61",
  "js/tools/validate.js?v=71",
  "js/tools/xmastree.js?v=52",
  "js/tools/record_audit.js?v=5",
  "js/tools/cop.js?v=72",
  "js/tools/pmdash.js?v=26",
  "js/tools/mgmt.js?v=6",
  "js/tools/invconv.js?v=4",
  "js/tools/drvvet.js?v=4",
  "js/tools/invgen.js?v=3",
  "js/udq.js?v=72",
  "js/udq_tools.js?v=64",
  "js/util.js?v=70",
];

self.addEventListener("install", (e) => {
  // Note: no skipWaiting() here — the new worker waits until the user accepts
  // the "update available" prompt (pwa.js posts SKIP_WAITING), so we never swap
  // assets out from under an open session.
  // cache: "reload" skips the browser's HTTP cache so a server that lets pages
  // sit in that cache can't hand the new worker a stale shell.
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_SHELL.map((u) => new Request(u, { cache: "reload" })))));
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
  // pwa.js asks a waiting worker which release it carries: when the page is
  // already on that release, the worker takes over quietly (no "new version" prompt).
  if (e.data === "GET_VERSION" && e.ports && e.ports[0]) e.ports[0].postMessage(CACHE);
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const isRuntime = RUNTIME_HOSTS.indexOf(url.hostname) !== -1;

  // App navigations: try network, fall back to the cached shell when offline.
  // "no-cache" makes the browser check with the server every time instead of
  // reusing a stored copy of the page — the page lists which ?v= files to load,
  // so a stale copy would keep the whole app on the old version.
  if (req.mode === "navigate") {
    let fresh;
    try { fresh = new Request(req, { cache: "no-cache" }); } catch (err) { fresh = req; }
    e.respondWith(
      fetch(fresh).catch(() =>
        caches.match("./index.html", { ignoreSearch: true }).then((r) => r || caches.match("./"))
      )
    );
    return;
  }

  if (!sameOrigin && !isRuntime) return; // let anything else hit the network normally

  // Only the Utility's own files are cached. Same-origin calls outside this
  // folder (the ATLAS API: /api/UDQ, daily status, ...) always go to the network,
  // so ATLAS data is never kept in the cache, never shown stale, and never
  // handed to someone without an ATLAS session on a shared computer.
  if (sameOrigin && !url.pathname.startsWith(SCOPE_PATH)) return;

  // Cache-first for shell + CDN; populate the runtime cache on success.
  e.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && (resp.ok || resp.type === "opaque")) {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return resp;
      }).catch(() => cached);
    })
  );
});
