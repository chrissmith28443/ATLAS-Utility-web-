/* =========================================================================
   ATLAS Utility Web — tools/mgmt.js
   Dashboard › Management (2.9.47): the weekly slide (moved here from the
   Procurement / Property / PLS tabs) and the Over $200K report.

   Over $200K report — one row per vendor cost line whose burdened total is
   over $200,000: PR / SRF Cost List "Total in USD" + "Total in USD (Other
   Cost)", PLS service lists "Line Item Total (USD)". Tab 1 = active requests,
   tab 2 = closed out (Completed / Ready To Invoice / Invoiced / Cancelled
   with charges). Read from the UDQs the Dashboard already holds: PR =
   XTree.slots.PR, SRF = the Metrics UDQ (AppState.grid) or the Christmas Tree
   SRF slot, PLS = PmPls.slot.

   Paid to Date = the "Paid" receipts in the A/P export (AccountPayable-….xlsx),
   dropped by hand until A/P is a UDQ. Request numbers are matched with every
   space / tab removed. Within a request a payment goes to the vendor whose
   name matches best (shared words or initials, e.g. "VLG" = "Veterans
   Logistics Group"). Payments in another currency are converted with the
   rate on that vendor's ATLAS line (Unburdened Rate (USD) ÷ Vendor Rate).

   Vendor Names: ATLAS vs. RIMS (2.9.50) — every vendor name in the loaded
   UDQs (Cost List, Inventory List, Shipping Activity carrier, every PLS
   service list) and on the A/P receipts must match a RIMS Company Name
   exactly. The RIMS export is dropped in the Dashboard drop box. Listed per
   TTI POC so each POC can be sent their own requests to fix.
   ========================================================================= */

const MG_BIG = 200000;
const MgAp = { fileName: "", rows: null, status: "", err: false };
const MgRims = { fileName: "", names: null, idx: null, status: "" };
const MgUi = { vendOpen: false, poc: "" };

/* ---- small helpers ---- */
function mgLowerMap(row) {                       // { lower-case header -> 1-based col }, first one wins
  const m = {};
  (row || []).forEach((v, i) => { const k = normKey(v); if (k && !(k in m)) m[k] = i + 1; });
  return m;
}
function mgCell(grid, r, c) { return c ? norm(gridCell(grid, r, c)) : ""; }
function mgPick(H, names) { for (const n of names) if (H[n]) return H[n]; return 0; }
/** Request number with every space / tab removed; family + 5-digit number as the match key. */
function mgReqKey(s) {
  const t = String(s || "").replace(/[\s ​]+/g, "").toUpperCase();
  const m = t.match(/^(WMTR|PLS|IR|DTR)-.*?(\d{5})/);
  return m ? `${m[1]}-${m[2]}` : t;
}
function mgSerial(d) {                           // Excel date serial (no time zone drift)
  return d ? (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 864e5 : null;
}
function mgMoneyTxt(n, cur) {
  const v = (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return !cur || cur === "USD" ? `$${v}` : `${v} ${cur}`;
}

/* ---- vendor names ---- */
const MG_STOP = new Set("inc llc ltd co corp corporation company the and of sa gmbh plc pte jsc fze lp llp limited dba srl sarl".split(" "));
const MG_GENERIC = new Set("hotel hotels travel travels tours tour services service international global systems system technologies technology defense defence logistics group solutions resort resorts recreation".split(" "));
function mgNameNorm(s) {
  return norm(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
/** Same name, ignoring capitals, punctuation, accents and "&" vs "and" ("Sovana Global Logistics, LLC" = "… LLC"). */
function mgSameName(a, b) { return mgNameNorm(a) === mgNameNorm(b); }
function mgVend(name) {
  const tok = mgNameNorm(name).split(" ").filter((t) => t && !MG_STOP.has(t));
  const acr = new Set();
  for (const m of String(name || "").matchAll(/\(([A-Za-z]{2,8})\)/g)) acr.add(m[1].toLowerCase());
  const words = mgNameNorm(String(name || "").replace(/\([^)]*\)/g, " ")).split(" ").filter((t) => t && !MG_STOP.has(t));
  if (words.length >= 2) acr.add(words.map((w) => w[0]).join(""));
  return { tok, acr };
}
/** How well two vendor names match: 0 = not at all. */
function mgVendScore(a, b) {
  if (mgNameNorm(a) === mgNameNorm(b)) return 100;
  const A = mgVend(a), B = mgVend(b);
  let s = 0;
  for (const t of new Set(A.tok)) if (t.length >= 3 && !MG_GENERIC.has(t) && B.tok.indexOf(t) !== -1) s += 10;
  const one = (X, Y) => X.tok.length === 1 && Y.acr.has(X.tok[0]);
  if (one(A, B) || one(B, A) || [...A.acr].some((x) => B.acr.has(x))) s += 20;
  return s;
}

/* -------------------------------------------------------------------------
   READ THE UDQs — record rows + their cost lines
   ------------------------------------------------------------------------- */
/** Titled col-B sections inside a record block: [{ title, H, rows:[row numbers] }]. */
function mgSections(grid, rr, rEnd) {
  const out = [];
  let cur = null;
  for (let r = rr + 1; r < rEnd; r++) {
    const row = grid[r - 1] || [];
    const b = norm(row[1]);
    const title = b && !/^[\d.,\s]+$/.test(b) && row.every((c, i) => i === 1 || !norm(c));
    if (title) { cur = { title: b, H: mgLowerMap(grid[r] || []), rows: [] }; out.push(cur); r++; continue; }
    if (cur) cur.rows.push(r);
  }
  return out;
}
/** Vendor cost lines of one record (PR / SRF Cost List, PLS service lists). */
function mgLines(grid, rr, rEnd) {
  const lines = [];
  for (const s of mgSections(grid, rr, rEnd)) {
    const H = s.H;
    const vC = mgPick(H, ["vendor", "vendor name"]);
    const tC = mgPick(H, ["total in usd", "line item total (usd)", "line item total(usd)"]);
    if (!vC || !tC) continue;
    const oC = H["total in usd (other cost)"] || 0;
    for (const r of s.rows) {
      const vendor = mgCell(grid, r, vC), tot = mgCell(grid, r, tC);
      if (!vendor || tot === "") continue;
      const qty = mgCell(grid, r, H["quantity"]);
      let terms = mgCell(grid, r, H["payment terms"]);
      if (/^none$/i.test(terms)) terms = "";
      // PLS: non-standard terms aren't in the Payment Terms drop-down, so they get typed into
      // Vendor Cancellation Terms — use that (its "Payment terms:" part if it has one) and flag it (2.9.49).
      let termsFlag = false;
      const cancel = terms ? "" : mgCell(grid, r, H["vendor cancellation terms"]);
      if (cancel) {
        const i = cancel.search(/payment\s*terms?\s*:/i);
        terms = (i >= 0 ? cancel.slice(i) : cancel).trim();
        termsFlag = true;
      }
      lines.push({
        section: s.title, vendor,
        total: toFloat(tot) + toFloat(mgCell(grid, r, oC)),
        rate: mgCell(grid, r, H["rate type"]),
        qty: qty === "" ? "" : toFloat(qty),
        uom: mgCell(grid, r, mgPick(H, ["unit of measure", "uom"])),
        terms, termsFlag,
        cur: mgCell(grid, r, H["currency"]).toUpperCase(),
        vRate: toFloat(mgCell(grid, r, H["vendor rate"])),
        usdRate: toFloat(mgCell(grid, r, mgPick(H, ["unburdened rate(usd)", "unburdened rate (usd)"]))),
      });
    }
  }
  return lines;
}
function mgParseGrid(grid, svc) {
  if (!grid || !grid.length) return [];
  const H = mgLowerMap(grid[0]);
  const isPls = svc === "PLS";
  const idC = mgPick(H, isPls ? ["pls number"] : ["wmtr number"]) || 1;
  const idRe = isPls ? /^PLS-\d/i : /^WMTR-\d/i;
  const starts = [];
  for (let r = 2; r <= grid.length; r++) {
    const id = mgCell(grid, r, idC);
    if (!idRe.test(id)) continue;
    if (!isPls && typeof xtServiceTag === "function" && xtServiceTag(id) !== svc) continue;   // stale cross-listings
    starts.push(r);
  }
  const all = [];
  for (let r = 2; r <= grid.length; r++) if (idRe.test(mgCell(grid, r, idC))) all.push(r);
  const nextStart = (r) => { const i = all.indexOf(r); return i + 1 < all.length ? all[i + 1] : grid.length + 1; };
  const S = (r, names) => mgCell(grid, r, mgPick(H, names));
  return starts.map((r) => ({
    svc, id: mgCell(grid, r, idC), key: mgReqKey(mgCell(grid, r, idC)),
    status: S(r, ["status"]),
    submitted: xtParseDate(S(r, ["date submitted"])),
    pm: S(r, isPls ? ["ct project manager name"] : ["ctr project manager name"]),
    program: S(r, isPls ? ["ct funding program"] : ["ctr program"]),
    country: S(r, isPls ? ["funding country"] : ["ctr country"]),
    charge: S(r, ["charge code"]),
    lines: mgLines(grid, r, nextStart(r)),
  }));
}
function mgSrfGrid() {
  if (AppState.udqType === "metrics" && AppState.grid) return AppState.grid;
  const s = typeof XTree !== "undefined" && XTree.slots.SRF;
  return s && s.grid ? s.grid : null;
}
function mgSources() {
  const pr = typeof XTree !== "undefined" && XTree.slots.PR ? XTree.slots.PR.grid : null;
  const pls = typeof PmPls !== "undefined" && PmPls.slot ? PmPls.slot.grid : null;
  return { pr, srf: mgSrfGrid(), pls };
}
/** "active" | "closed" | null (drafts and plain cancellations aren't reported). */
function mgBucket(status) {
  const s = norm(status);
  if (!s || /^draft$/i.test(s)) return null;
  if (/^cancel/i.test(s)) return /with\s*charge/i.test(s) && !/without/i.test(s) ? "closed" : null;
  return /^(completed|ready to invoice|invoiced)/i.test(s) ? "closed" : "active";
}

/* -------------------------------------------------------------------------
   A/P EXPORT — dropped by hand in the Dashboard drop box (copHubIngest), alone or
   with UDQs; the box also shows on the Management tab inside ATLAS (2.9.48)
   ------------------------------------------------------------------------- */
function mgIsApGrid(grid) {
  const H = mgLowerMap((grid || [])[0]);
  return !!(H["request number"] && H["receipt amount"] && H["vendor"]);
}
/** Load an A/P export grid. Returns the number of rows, 0 if it isn't one. */
function mgApTake(grid, fileName) {
  if (!mgIsApGrid(grid)) return 0;
  const H = mgLowerMap(grid[0]);
  const rows = [];
  for (let r = 2; r <= grid.length; r++) {
    const req = gridCell(grid, r, H["request number"]);
    if (!norm(req)) continue;
    rows.push({
      req: req.replace(/[\s ​]+/g, ""), key: mgReqKey(req),
      vendor: mgCell(grid, r, H["vendor"]), vendorRaw: gridCell(grid, r, H["vendor"]),
      amount: toFloat(gridCell(grid, r, H["receipt amount"])),
      cur: (mgCell(grid, r, H["currency"]) || "USD").toUpperCase(),
      status: mgCell(grid, r, H["payment notification status"]),
      payDate: xtParseDate(mgCell(grid, r, H["pay date"])),
    });
  }
  MgAp.fileName = fileName || "A/P export"; MgAp.rows = rows; MgAp.at = 0;
  const paid = rows.filter((x) => /^paid$/i.test(x.status)).length;
  MgAp.status = `A/P: ${MgAp.fileName} · ${rows.length.toLocaleString()} rows, ${paid.toLocaleString()} paid.`; MgAp.err = false;
  _mgCache = null;
  return rows.length || 1;
}

/* A/P UDQ (2.9.49): once its ID is in Settings › ATLAS data source, the Management tab pulls
   it inside ATLAS (a dropped A/P export is left alone). Its JSON field names aren't known yet,
   so fields are turned into words ("ReceiptAmount" → "Receipt Amount") to line up with the
   export's headers; if they don't, the status line says so and dropping the export still works. */
const MgPull = { busy: false, tried: 0 };
function mgApId() { try { return typeof atlasIds === "function" ? String(atlasIds().ap || "").trim() : ""; } catch (e) { return ""; } }
function mgApJsonToGrid(recs) {
  const words = (k) => String(k).replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").trim();
  const keys = [];
  for (const r of recs) for (const k of Object.keys(r || {})) if (keys.indexOf(k) === -1 && (r[k] == null || typeof r[k] !== "object")) keys.push(k);
  return [keys.map(words)].concat(recs.map((r) => keys.map((k) => (r[k] == null ? "" : String(r[k])))));
}
async function mgPullAp() {
  if (MgPull.busy) return;
  MgPull.busy = true; MgPull.tried = Date.now();
  try {
    const recs = ((await atlasFetchUdqJson(mgApId())) || []).filter((r) => r && typeof r === "object");
    if (mgApTake(mgApJsonToGrid(recs), "ATLAS A/P UDQ")) MgAp.at = Date.now();
    else { MgAp.status = "Pulled the A/P UDQ from ATLAS, but couldn't read its layout yet — drop the A/P export until the Utility is updated for it."; MgAp.err = true; }
  } catch (e) { console.error(e); MgAp.status = `Couldn't pull the A/P UDQ from ATLAS — ${e.message || e}`; MgAp.err = true; }
  MgPull.busy = false;
  if (AppState.activeTool === "mgmt") renderWorkspace();
}
/** Pull the A/P UDQ when its ID is set, we're inside ATLAS, and there's no dropped file or recent pull. */
function mgApAutoPull() {
  if (!mgApId() || MgPull.busy || typeof AtlasLive === "undefined" || !AtlasLive.ok) return;
  const fresh = (t) => t && Date.now() - t < (typeof PM_AUTO_PULL_MIN !== "undefined" ? PM_AUTO_PULL_MIN : 10) * 60000;
  if ((MgAp.rows && !MgAp.at) || fresh(MgAp.at) || fresh(MgPull.tried)) return;
  mgPullAp();
}

/* -------------------------------------------------------------------------
   RIMS — the approved-supplier list (RIMs Export.xlsx: Approval Status, Company
   Name, Supplier Type…), dropped in the Dashboard drop box (2.9.50). Session only.
   ------------------------------------------------------------------------- */
function mgIsRimsGrid(grid) {
  const H = mgLowerMap((grid || [])[0]);
  return !!(H["company name"] && H["approval status"] && H["supplier type"]);
}
/** Load a RIMS export grid. Returns the number of names, 0 if it isn't one. */
function mgRimsTake(grid, fileName) {
  if (!mgIsRimsGrid(grid)) return 0;
  const H = mgLowerMap(grid[0]);
  const names = [];
  for (let r = 2; r <= grid.length; r++) {
    const name = gridCell(grid, r, H["company name"]);
    if (name.trim()) names.push({ name, status: mgCell(grid, r, H["approval status"]), type: mgCell(grid, r, H["supplier type"]) });
  }
  MgRims.fileName = fileName || "RIMS export"; MgRims.names = names; MgRims.idx = null;
  MgRims.status = `RIMS: ${MgRims.fileName} · ${names.length.toLocaleString()} companies.`;
  _mgVCache = null;
  return names.length || 1;
}
function mgRimsToks(s) { return mgNameNorm(s).split(" ").filter((w) => w && !MG_STOP.has(w)); }
/** A name with no space / tab / line break at the start or end and single spaces inside — how RIMS names should read. */
function mgClean(s) { return String(s).replace(/\s+/g, " ").trim(); }
/** What's wrong with the spacing of a name ("" = nothing). */
function mgSpaceIssue(s) {
  const out = [];
  if (/^\s/.test(s)) out.push("space at the start");
  if (/\s$/.test(s)) out.push("space at the end");
  const mid = s.trim();
  if (/[\t\r\n]/.test(mid)) out.push("tab or line break inside");
  else if (/\s{2,}|[^\S ]/.test(mid)) out.push("double space inside");
  return out.length ? out.join(", ").replace(/^./, (c) => c.toUpperCase()) : "";
}
function mgRimsIndex() {
  if (MgRims.idx) return MgRims.idx;
  const exact = new Map(), loose = new Map(), tok = new Map(), df = new Map();
  for (const e of MgRims.names) {
    const t = e.clean = mgClean(e.name);   // ATLAS is compared with the name as RIMS should have it
    if (!exact.has(t)) exact.set(t, e);
    const k = mgNameNorm(e.name);
    if (!loose.has(k)) loose.set(k, e);
    e.toks = new Set(mgRimsToks(e.name));
    for (const w of e.toks) { df.set(w, (df.get(w) || 0) + 1); if (!tok.has(w)) tok.set(w, []); tok.get(w).push(e); }
  }
  MgRims.idx = { exact, loose, tok, df, n: MgRims.names.length, memo: new Map() };
  return MgRims.idx;
}
/** How an ATLAS vendor name compares with RIMS: { ok } or { e: RIMS entry | null, issue }.
    RIMS names are compared as they should read (mgClean) — their own extra spaces are on the RIMS tab. */
function mgRimsMatch(v) {
  const I = mgRimsIndex();
  if (I.memo.has(v)) return I.memo.get(v);
  const t = mgClean(v);
  let res;
  if (I.exact.has(t)) res = t === v ? { ok: true, e: I.exact.get(t) } : { e: I.exact.get(t), issue: `Extra spaces — ${mgSpaceIssue(v).toLowerCase()}` };
  else if (I.loose.has(mgNameNorm(v))) res = { e: I.loose.get(mgNameNorm(v)), issue: "Spelled differently from RIMS (capitals, punctuation or spacing)" };
  else {
    // Closest RIMS name by shared words — rare words count more ("Metechi" beats "Hotel").
    const tv = new Set(mgRimsToks(v)), w = (x) => Math.log(I.n / (1 + (I.df.get(x) || 0)));
    let best = null, bs = 0;
    const seen = new Set();
    for (const x of tv) for (const e of I.tok.get(x) || []) {
      if (seen.has(e)) continue;
      seen.add(e);
      let inter = 0, uni = 0;
      for (const y of tv) { uni += w(y); if (e.toks.has(y)) inter += w(y); }
      for (const y of e.toks) if (!tv.has(y)) uni += w(y);
      const s = uni ? inter / uni : 0;
      if (s > bs) { bs = s; best = e; }
    }
    res = best && bs >= 0.5 ? { e: best, issue: "Not a RIMS name — closest RIMS name shown, check it" } : { e: null, issue: "Not in RIMS" };
  }
  I.memo.set(v, res);
  return res;
}

/* -------------------------------------------------------------------------
   RIMS Linguist List — interpreters / translators, kept apart from the supplier export and not
   exportable from RIMS, so it comes as its own sheet (file or tab named "Linguist…"): A last name
   (or company), B first name ("." for a company), D company / display name, H approval status.
   Only the PLS Interpretation and Translation lists are checked against it (PLS rep, 2.9.52).
   ------------------------------------------------------------------------- */
const MgLing = { fileName: "", names: null, idx: null, status: "" };
const MG_LING_SECS = /^(interpretation|translation) list ›/i;
/** Load a Linguist List grid. Returns the number of linguists. */
function mgLingTake(grid, fileName) {
  if (!grid || !grid.length) return 0;
  const H = mgLowerMap(grid[0]);
  const head = !!(H["last name"] || H["first name"]);
  const cL = H["last name"] || 1, cF = H["first name"] || 2;
  const cD = mgPick(H, ["company name", "display name", "company"]) || 4, cS = mgPick(H, ["approval status", "status"]) || 8;
  const names = [];
  for (let r = head ? 2 : 1; r <= grid.length; r++) {
    const last = gridCell(grid, r, cL), first = gridCell(grid, r, cF), disp = gridCell(grid, r, cD);
    if (!last.trim() && !disp.trim()) continue;
    const co = first.trim() === "." || !first.trim();
    // How ATLAS can write it: the company / display name, or "First Last" for a person.
    const forms = [disp, co ? last : `${first.trim()} ${last.trim()}`].filter((x) => x.trim());
    const raw = [disp, co ? last : `${first} ${last}`].filter((x) => x.trim() && x !== mgClean(x));   // names with extra spaces, to fix in RIMS
    names.push({ forms, raw, status: mgCell(grid, r, cS) });
  }
  if (!names.length) return 0;
  MgLing.fileName = fileName || "Linguist List"; MgLing.names = names; MgLing.idx = null;
  MgLing.status = `Linguist List: ${MgLing.fileName} · ${names.length.toLocaleString()} linguists.`;
  _mgVCache = null;
  return names.length;
}
/** A dropped workbook with a sheet named "Linguist…" (any tab), or a file named that → the Linguist List. */
function mgLingTakeBuf(buf, fileName, grid) {
  if (/linguist/i.test(fileName || "")) return mgLingTake(grid, fileName);
  const wb = XLSX.read(buf, { type: "array", bookSheets: true });
  const sheet = (wb.SheetNames || []).find((n) => /linguist/i.test(n));
  if (!sheet) return 0;
  const all = workbookAllSheets(buf);
  return mgLingTake(all.grids[sheet], `${fileName} › ${sheet}`);
}
function mgLingMatch(v) {
  if (!MgLing.idx) {
    const exact = new Map(), loose = new Map();
    for (const e of MgLing.names) {
      const st = `Linguist List${e.status ? ` — ${e.status}` : ""}`;
      for (const f of e.forms) {
        const x = { clean: mgClean(f), status: st };
        if (!exact.has(x.clean)) exact.set(x.clean, x);
        if (!loose.has(mgNameNorm(f))) loose.set(mgNameNorm(f), x);
      }
    }
    MgLing.idx = { exact, loose };
  }
  const I = MgLing.idx, t = mgClean(v);
  if (I.exact.has(t)) return t === v ? { ok: true, e: I.exact.get(t) } : { e: I.exact.get(t), issue: `Extra spaces — ${mgSpaceIssue(v).toLowerCase()}` };
  if (I.loose.has(mgNameNorm(v))) return { e: I.loose.get(mgNameNorm(v)), issue: "Spelled differently from the RIMS Linguist List (capitals, punctuation or spacing)" };
  return null;
}
/** RIMS check for one vendor entry — Interpretation / Translation lists and A/P receipts (linguists get paid)
    also against the Linguist List (best of the two). */
function mgVendMatch(s) {
  const r = mgRimsMatch(s.vendor);
  if (r.ok || !MgLing.names || !(MG_LING_SECS.test(s.where) || s.ap)) return r;
  const l = mgLingMatch(s.vendor);
  const rank = (x) => (!x ? 9 : x.ok ? 0 : /^Extra/.test(x.issue) ? 1 : /^Spelled/.test(x.issue) ? 2 : x.e ? 3 : 4);
  if (rank(l) < rank(r)) return l;
  return r.e ? r : { e: null, issue: "Not in RIMS or the Linguist List" };
}

/* Every vendor name in a UDQ grid: [{ rec:{ id, svc, poc, email, status }, where, vendor (as typed) }].
   Vendor columns in the Cost List (PR / SRF / PMCT / WS) and in every PLS service list. Nested sub-tables (attachments, travelers, daily
   status history, transshipments) are skipped. Airline carriers on PLS itineraries aren't vendors. */
const MG_VEND_COLS = ["vendor", "vendor name", "actual vendor", "recommended vendor", "carrier / freight forwarder"];
const MG_NESTED = /^(attachments?|attachment list|travelers|daily status history|transshipments)$/i;
function mgVendorSpots(grid, svc) {
  if (!grid || !grid.length) return [];
  const H = mgLowerMap(grid[0]);
  const isPls = svc === "PLS";
  const idRe = isPls ? /^PLS-\d/i : /^WMTR-\d/i;
  const idC = mgPick(H, isPls ? ["pls number"] : ["wmtr number"]) || 1;
  const out = [];
  let rec = null, sec = null, nest = 0;
  for (let r = 2; r <= grid.length; r++) {
    const row = grid[r - 1] || [];
    const id = mgCell(grid, r, idC);
    if (idRe.test(id)) {
      sec = null; nest = 0;
      rec = !isPls && typeof xtServiceTag === "function" && xtServiceTag(id) !== svc ? null    // stale cross-listings
        : { id, svc, poc: mgCell(grid, r, H["tti poc name"]), email: mgCell(grid, r, H["tti poc email"]), status: mgCell(grid, r, H["status"]) };
      continue;
    }
    if (!rec) continue;
    const filled = [];
    row.forEach((c, i) => { if (c != null && String(c).trim() !== "") filled.push(i); });
    if (!filled.length) continue;
    if (filled.length === 1 && filled[0] === 1 && !/^[\d.,\s]+$/.test(norm(row[1]))) {      // section title in col B
      const hdr = grid[r] || [];
      sec = { title: norm(row[1]), cols: [] };
      // PR / SRF / PMCT / WS: only the Cost List vendor has to match RIMS — Inventory List vendors and the
      // Shipping Activity carrier / freight forwarder don't (user, 2.9.51). PLS: every service list.
      // PLS Onsite Support and Visa Arrangement lists go on their own tabs (PLS rep, 2.9.52 — see mgVendorModel).
      if (isPls || /^cost list$/i.test(sec.title))
        hdr.forEach((h, i) => { if (MG_VEND_COLS.indexOf(normKey(h)) !== -1) sec.cols.push({ c: i + 1, label: norm(h) }); });
      nest = 0; r++;
      continue;
    }
    if (filled.length === 1 && filled[0] >= 2 && MG_NESTED.test(norm(row[filled[0]]))) {   // nested sub-table: skip it
      const hdr = grid[r] || [];
      nest = 0;
      hdr.forEach((h, i) => { if (h != null && String(h).trim() !== "") nest = i; });
      r++;
      continue;
    }
    if (nest && filled[filled.length - 1] <= nest) continue;
    nest = 0;
    if (!sec || !sec.cols.length) continue;
    for (const { c, label } of sec.cols) {
      const v = gridCell(grid, r, c);
      // Skip blanks, placeholders and "N/A (Hand Carry…)" — not vendors.
      if (v.trim() && !PLACEHOLDER_VALUES.has(norm(v).toUpperCase()) && !/^n\/a\b/i.test(v.trim())) out.push({ rec, where: `${sec.title} › ${label}`, vendor: v });
    }
  }
  return out;
}

/* The Vendor Names: ATLAS vs. RIMS list — one row per request + place + name that
   isn't exactly a RIMS name, sorted by TTI POC then request. */
let _mgVCache = null;
function mgVendorModel() {
  const m = mgModel();
  const X = typeof XTree !== "undefined" ? XTree.slots : {};
  const grids = [[m.src.pr, "PR"], [X.PMCT && X.PMCT.grid, "PMCT"], [X.WS && X.WS.grid, "WS"], [m.src.srf, "SRF"], [m.src.pls, "PLS"]];
  const keys = grids.map((g) => g[0]).concat([MgAp.rows, MgRims.names, MgLing.names]);
  if (_mgVCache && _mgVCache.keys.every((k, i) => k === keys[i])) return _mgVCache.v;
  const v = { rows: [], spots: 0, ok: 0, pocs: [], loaded: grids.filter((g) => g[0]).map((g) => g[1]) };
  if (!MgRims.names) { _mgVCache = { keys, v }; return v; }
  const spots = [];
  const recByKey = new Map();
  for (const [grid, svc] of grids) {
    for (const s of mgVendorSpots(grid, svc)) { spots.push(s); recByKey.set(mgReqKey(s.rec.id), s.rec); }
  }
  // A/P receipts: same check; POC from the request in the UDQs. Payments the Over $200K
  // report couldn't place on a vendor say so.
  const apNote = new Map();
  for (const c of m.checks) {
    const note = c.issue.split("; ").filter((x) => /not counted/.test(x)).join("; ");
    if (note) apNote.set(`${c.id}|${c.apVendor}`, note);
  }
  for (const p of MgAp.rows || []) {
    const raw = p.vendorRaw != null ? p.vendorRaw : p.vendor;
    if (!raw.trim()) continue;
    const rec = recByKey.get(p.key) || { id: p.req, svc: (p.key.match(/^[A-Z]+/) || [""])[0], poc: "", email: "", status: "" };
    spots.push({ rec, where: "A/P receipt › Vendor", vendor: raw, ap: p });
  }
  // Own tabs, not in the main list or counts: Stipend / Per Diem / Honoraria participants don't need to be in RIMS
  // (user, 2.9.50); Onsite Support and Visa Arrangement only need to when a vendor is paid for it (PLS rep, 2.9.52).
  const tabOf = (s) => (/^stipend/i.test(s.where) ? "stipend" : /^onsite support list/i.test(s.where) ? "onsite" : /^visa arrangement list/i.test(s.where) ? "visa" : "");
  v.spots = spots.filter((s) => !tabOf(s)).length;
  const grouped = new Map();
  for (const s of spots) {
    const res = mgVendMatch(s);
    if (res.ok) { if (!tabOf(s)) v.ok++; continue; }
    const k = `${s.rec.id}|${s.where}|${s.vendor}`;
    let g = grouped.get(k);
    if (!g) {
      let issue = res.issue;
      const note = s.ap && apNote.get(`${s.rec.id}|${s.ap.vendor}`);
      if (note) issue += `. Over $200K report: ${note}`;
      g = { poc: s.rec.poc, email: s.rec.email, id: s.rec.id, svc: s.rec.svc, status: s.rec.status, where: s.where, vendor: s.vendor,
        rims: res.e ? res.e.clean : "", rimsStatus: res.e ? res.e.status : "", issue, n: 0, tab: tabOf(s) };
      grouped.set(k, g);
    }
    g.n++;
  }
  const byPoc = (a, b) => (!a.poc - !b.poc) || a.poc.localeCompare(b.poc) || a.id.localeCompare(b.id) || a.where.localeCompare(b.where) || a.vendor.localeCompare(b.vendor);
  const all = Array.from(grouped.values()).sort(byPoc);
  v.rows = all.filter((r) => !r.tab);
  v.stipend = all.filter((r) => r.tab === "stipend");
  v.onsite = all.filter((r) => r.tab === "onsite");
  v.visa = all.filter((r) => r.tab === "visa");
  // RIMS's own names with extra spaces (fix in RIMS).
  mgRimsIndex();
  v.rimsFix = MgRims.names.filter((e) => e.name !== e.clean).map((e) => ({ name: e.name, clean: e.clean, status: e.status, type: e.type, issue: mgSpaceIssue(e.name) }))
    .sort((a, b) => a.clean.localeCompare(b.clean));
  for (const e of MgLing.names || []) for (const x of e.raw)
    v.rimsFix.push({ name: x, clean: mgClean(x), status: e.status, type: "Linguist List", issue: mgSpaceIssue(x) });
  const pm = new Map();
  for (const r of v.rows) {
    const k = r.poc || "";
    if (!pm.has(k)) pm.set(k, { poc: k, email: r.email, reqs: new Set(), n: 0 });
    const p = pm.get(k);
    p.reqs.add(r.id); p.n++;
    if (!p.email && r.email) p.email = r.email;
  }
  v.pocs = Array.from(pm.values()).sort((a, b) => (!a.poc - !b.poc) || a.poc.localeCompare(b.poc));
  _mgVCache = { keys, v };
  return v;
}

/* -------------------------------------------------------------------------
   MODEL — report rows + the vendor-name check
   ------------------------------------------------------------------------- */
let _mgCache = null;
function mgModel() {
  const src = mgSources();
  if (_mgCache && _mgCache.pr === src.pr && _mgCache.srf === src.srf && _mgCache.pls === src.pls && _mgCache.ap === MgAp.rows) return _mgCache.m;
  const recs = [].concat(mgParseGrid(src.pr, "PR"), mgParseGrid(src.srf, "SRF"), mgParseGrid(src.pls, "PLS"));
  const byKey = new Map();
  for (const r of recs) if (!byKey.has(r.key)) byKey.set(r.key, r);

  // Vendors per request (lines grouped by exact spelling) and their payments.
  for (const r of recs) {
    r.groups = [];
    for (const l of r.lines) {
      let g = r.groups.find((x) => mgSameName(x.name, l.vendor));
      if (!g) { g = { name: l.vendor, lines: [], paid: 0, pays: [], skipped: [] }; r.groups.push(g); }
      g.lines.push(l);
    }
  }
  const checks = [];
  let notLoaded = 0;
  for (const p of (MgAp.rows || []).filter((x) => /^paid$/i.test(x.status))) {
    const r = byKey.get(p.key);
    if (!r) { if (/^(WMTR|PLS)-/.test(p.key)) notLoaded++; continue; }
    const scored = r.groups.map((g) => ({ g, s: mgVendScore(p.vendor, g.name) })).sort((a, b) => b.s - a.s);
    let g = null, issue = "";
    if (scored.length && scored[0].s > 0 && !(scored[1] && scored[1].s === scored[0].s)) g = scored[0].g;
    else if (r.groups.length === 1) { g = r.groups[0]; issue = "Different name — the only vendor on the request, so the payment was counted for it"; }
    else issue = r.groups.length ? "No vendor on the request matches this name — payment not counted" : "Request has no vendor cost lines — payment not counted";
    const row = { id: r.id, svc: r.svc, apVendor: p.vendor, atlas: g ? g.name : r.groups.map((x) => x.name).join("; "), amount: p.amount, cur: p.cur, payDate: p.payDate, issue };
    if (g) {
      let usd = p.cur === "USD" ? p.amount : null;
      if (usd == null) {
        const l = g.lines.find((x) => x.cur === p.cur && x.vRate > 0 && x.usdRate > 0);
        if (l) usd = p.amount * (l.usdRate / l.vRate);
      }
      if (usd == null) { g.skipped.push(p); row.issue = (row.issue ? row.issue + "; " : "") + `No ${p.cur} exchange rate on the ATLAS line — payment not counted`; }
      else { g.paid += usd; g.pays.push({ p, usd }); }
      if (!issue && !mgSameName(p.vendor, g.name)) row.issue = (row.issue ? "Spelled differently; " + row.issue : "Spelled differently");
    }
    if (row.issue) checks.push(row);
  }

  // Report rows: every line over $200K. A vendor's payments sit on its biggest line on the request.
  const out = { active: [], closed: [] };
  for (const r of recs) {
    const bucket = mgBucket(r.status);
    if (!bucket) continue;
    for (const g of r.groups) {
      const big = g.lines.reduce((a, b) => (b.total > a.total ? b : a), g.lines[0]);
      for (const l of g.lines) {
        if (!(l.total > MG_BIG)) continue;
        const notes = [];
        if (l.termsFlag) notes.push("Payment Terms is blank in ATLAS — taken from Vendor Cancellation Terms. Check it");
        let paid = 0;
        if (l === big) {
          paid = g.paid;
          if (g.lines.length > 1 && g.pays.length) notes.push(`Paid to Date covers all ${g.lines.length} ${g.name} lines on this request`);
          const fx = {};
          for (const x of g.pays) if (x.p.cur !== "USD") fx[x.p.cur] = (fx[x.p.cur] || 0) + x.p.amount;
          for (const c of Object.keys(fx)) notes.push(`Includes ${mgMoneyTxt(fx[c], c)} converted at the rate on the ATLAS line`);
          const sk = {};
          for (const p of g.skipped) sk[p.cur] = (sk[p.cur] || 0) + p.amount;
          for (const c of Object.keys(sk)) notes.push(`${mgMoneyTxt(sk[c], c)} paid but not counted — no ${c} rate on the ATLAS line`);
        } else if (g.pays.length) notes.push(`Payments to ${g.name} are counted on its ${mgMoneyTxt(big.total)} line`);
        out[bucket].push({ r, l, paid: Math.round(paid * 100) / 100, notes: notes.join(". ") });
      }
    }
  }
  const order = (a, b) => ((b.r.submitted ? b.r.submitted.getTime() : 0) - (a.r.submitted ? a.r.submitted.getTime() : 0)) || a.r.id.localeCompare(b.r.id) || (b.l.total - a.l.total);
  out.active.sort(order); out.closed.sort(order);
  // One check row per request + A/P name + issue (count, total per currency, last pay date).
  const grouped = new Map();
  for (const c of checks) {
    const k = [c.id, normKey(c.apVendor), c.issue, c.cur].join("|");
    const g = grouped.get(k);
    if (!g) { grouped.set(k, Object.assign({}, c, { n: 1 })); continue; }
    g.n++; g.amount += c.amount;
    if (c.payDate && (!g.payDate || c.payDate > g.payDate)) g.payDate = c.payDate;
  }
  const checkRows = Array.from(grouped.values())
    .sort((a, b) => a.id.localeCompare(b.id) || a.apVendor.localeCompare(b.apVendor));
  const m = { recs, active: out.active, closed: out.closed, checks: checkRows, checkPays: checks.length, notLoaded, src };
  _mgCache = { pr: src.pr, srf: src.srf, pls: src.pls, ap: MgAp.rows, m };
  return m;
}

/* -------------------------------------------------------------------------
   EXCEL
   ------------------------------------------------------------------------- */
/* Written by hand (JSZip) so it looks like the hand-built report (2.9.49): Office theme,
   Aptos Narrow 11, blue banded Excel table (TableStyleMedium2) with filters, first row +
   column frozen, $ and d-mmm-yy formats, the same column widths. Payment Terms wraps;
   terms taken from Vendor Cancellation Terms are highlighted yellow. */
const MG_HEAD = ["Request ID", "Service", "CT Program Manager", "Funding Program", "Funding Country", "Charge Code", "Workflow/Status",
  "Date Submitted", "Rate Type", "Qty", "UOM", "Vendor Name", "Payment Terms", "Burdened Total USD", "Paid to Date", "Remaining Balance", "Notes"];
const MG_WIDTHS = [25.15, 9.54, 21.77, 17.46, 17.3, 75.84, 25, 16.61, 11.54, 7.92, 9.77, 45.69, 30.38, 20.3, 13.38, 19.46, 90];
const MG_ST = { head: 0, text: 1, date: 2, usd: 3, paid: 4, wrap: 5, flag: 6, num: 7 };   // cellXfs order below
const MG_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const MG_RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MG_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

function mgXmlTxt(s) { return esc(String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")); }
function mgStylesXml() {
  const fmts = { 164: "d-mmm-yy", 165: `"$"#,##0.00_);[Red]\\("$"#,##0.00\\)`, 166: `"$"#,##0.00` };
  const xf = (fmt, fill, al) => `<xf numFmtId="${fmt}" fontId="0" fillId="${fill}" borderId="0" xfId="0"` +
    `${fmt ? ` applyNumberFormat="1"` : ""}${fill ? ` applyFill="1"` : ""}${al ? ` applyAlignment="1"><alignment ${al}/></xf>` : "/>"}`;
  const top = `vertical="top"`, wrap = `vertical="top" wrapText="1"`;
  const xfs = [xf(0, 0), xf(0, 0, top), xf(164, 0, top), xf(165, 0, top), xf(166, 0, top), xf(0, 0, wrap), xf(0, 2, wrap), xf(4, 0, top)];
  return MG_XML + `<styleSheet xmlns="${MG_NS}">` +
    `<numFmts count="3">${Object.keys(fmts).map((id) => `<numFmt numFmtId="${id}" formatCode="${esc(fmts[id])}"/>`).join("")}</numFmts>` +
    `<fonts count="1"><font><sz val="11"/><color theme="1"/><name val="Aptos Narrow"/><family val="2"/><scheme val="minor"/></font></fonts>` +
    `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}
function mgThemeXml() {                          // Office theme (2023): accent 1 = the table's blue, Aptos fonts
  const c = (n, v) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const ph = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`;
  return MG_XML + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements>` +
    `<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    c("dk2", "0E2841") + c("lt2", "E8E8E8") + c("accent1", "156082") + c("accent2", "E97132") + c("accent3", "196B24") +
    c("accent4", "0F9ED5") + c("accent5", "A02B93") + c("accent6", "4EA72E") + c("hlink", "467886") + c("folHlink", "96607D") + `</a:clrScheme>` +
    `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="Aptos Narrow"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Office"><a:fillStyleLst>${ph}${ph}${ph}</a:fillStyleLst>` +
    `<a:lnStyleLst>${[12700, 19050, 25400].map((w) => `<a:ln w="${w}">${ph}</a:ln>`).join("")}</a:lnStyleLst>` +
    `<a:effectStyleLst>${`<a:effectStyle><a:effectLst/></a:effectStyle>`.repeat(3)}</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${ph}${ph}${ph}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
}
/** Row height for wrapped text in a column of `chars` characters (Aptos Narrow 11 ≈ 14.6 pt a line). */
function mgRowHt(text, chars) {
  const lines = String(text).split("\n").reduce((n, s) => n + Math.max(1, Math.ceil(s.length / chars)), 0);
  return lines > 1 ? Math.round(lines * 14.6 * 10) / 10 : 0;
}
/** One sheet + its table. sh = { name, table, head, widths, rows:[[cell]], heights:{ excelRow: pt } };
    cell = "text" | number | { v, s, f }. */
function mgSheetXml(sh, idx, sst) {
  const col = (i) => XLSX.utils.encode_col(i);
  const str = (s) => { let i = sst.map.get(s); if (i == null) { i = sst.list.length; sst.list.push(s); sst.map.set(s, i); } return i; };
  const cell = (ref, c, defStyle) => {
    const o = c != null && typeof c === "object" ? c : { v: c };
    const s = o.s != null ? o.s : defStyle;
    const blank = o.v == null || o.v === "";
    if (o.f) return `<c r="${ref}" s="${s}"><f>${mgXmlTxt(o.f)}</f>${blank ? "" : `<v>${o.v}</v>`}</c>`;
    if (blank) return `<c r="${ref}" s="${s}"/>`;
    if (typeof o.v === "number") return `<c r="${ref}" s="${s}"><v>${o.v}</v></c>`;
    return `<c r="${ref}" s="${s}" t="s"><v>${str(String(o.v))}</v></c>`;
  };
  const last = col(sh.head.length - 1), end = Math.max(sh.rows.length, 1) + 1;
  const rows = [sh.head].concat(sh.rows.length ? sh.rows : [[]]).map((row, i) => {
    const r = i + 1, ht = (sh.heights || {})[r];
    const cells = sh.head.map((h, ci) => cell(`${col(ci)}${r}`, i ? row[ci] : h, i ? MG_ST.text : MG_ST.head)).join("");
    return `<row r="${r}"${ht ? ` ht="${ht}" customHeight="1"` : ""}>${cells}</row>`;
  }).join("");
  const sheet = MG_XML + `<worksheet xmlns="${MG_NS}" xmlns:r="${MG_RNS}"><dimension ref="A1:${last}${end}"/>` +
    `<sheetViews><sheetView ${idx ? "" : `tabSelected="1" `}workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/>` +
    `<selection pane="topRight"/><selection pane="bottomLeft"/><selection pane="bottomRight" activeCell="B2" sqref="B2"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="14.4"/>` +
    `<cols>${sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>${rows}</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `<tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>`;
  const table = MG_XML + `<table xmlns="${MG_NS}" id="${idx + 1}" name="${sh.table}" displayName="${sh.table}" ref="A1:${last}${end}" totalsRowShown="0">` +
    `<autoFilter ref="A1:${last}${end}"/><tableColumns count="${sh.head.length}">` +
    sh.head.map((h, i) => `<tableColumn id="${i + 1}" name="${mgXmlTxt(h)}"/>`).join("") +
    `</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`;
  return { sheet, table };
}
/** Workbook as base64 (for pmrDownloadXlsxB64). */
async function mgXlsxB64(sheets) {
  if (typeof JSZip === "undefined") throw new Error("The Excel engine (JSZip) isn't loaded — reload the page while online once.");
  const sst = { list: [], map: new Map() };
  const parts = sheets.map((sh, i) => mgSheetXml(sh, i, sst));
  const ct = "application/vnd.openxmlformats-officedocument.";
  const rel = (id, type, target) => `<Relationship Id="${id}" Type="${MG_RNS}/${type}" Target="${target}"/>`;
  const rels = (body) => MG_XML + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
  const n = sheets.length;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", MG_XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="${ct}spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="${ct}spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/theme/theme1.xml" ContentType="${ct}theme+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="${ct}spreadsheetml.sharedStrings+xml"/>` +
    parts.map((p, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${ct}spreadsheetml.worksheet+xml"/>` +
      `<Override PartName="/xl/tables/table${i + 1}.xml" ContentType="${ct}spreadsheetml.table+xml"/>`).join("") + `</Types>`);
  zip.file("_rels/.rels", rels(rel("rId1", "officeDocument", "xl/workbook.xml")));
  zip.file("xl/workbook.xml", MG_XML + `<workbook xmlns="${MG_NS}" xmlns:r="${MG_RNS}"><bookViews><workbookView/></bookViews><sheets>` +
    sheets.map((sh, i) => `<sheet name="${mgXmlTxt(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
    `</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", rels(parts.map((p, i) => rel(`rId${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`)).join("") +
    rel(`rId${n + 1}`, "styles", "styles.xml") + rel(`rId${n + 2}`, "theme", "theme/theme1.xml") + rel(`rId${n + 3}`, "sharedStrings", "sharedStrings.xml")));
  zip.file("xl/styles.xml", mgStylesXml());
  zip.file("xl/theme/theme1.xml", mgThemeXml());
  parts.forEach((p, i) => {
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, p.sheet);
    zip.file(`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, rels(rel("rId1", "table", `../tables/table${i + 1}.xml`)));
    zip.file(`xl/tables/table${i + 1}.xml`, p.table);
  });
  zip.file("xl/sharedStrings.xml", MG_XML + `<sst xmlns="${MG_NS}" count="${sst.list.length}" uniqueCount="${sst.list.length}">` +
    sst.list.map((s) => `<si><t xml:space="preserve">${mgXmlTxt(s)}</t></si>`).join("") + `</sst>`);
  return zip.generateAsync({ type: "base64", compression: "DEFLATE" });
}

function mgReportSheet(name, table, rows) {
  const heights = {};
  const termsChars = Math.round(MG_WIDTHS[12] * 1.3);
  const data = rows.map(({ r, l, paid, notes }, i) => {
    const n = i + 2, total = Math.round(l.total * 100) / 100;
    const ht = mgRowHt(l.terms, termsChars);
    if (ht) heights[n] = ht;
    return [r.id, r.svc, r.pm, r.program, r.country, r.charge, r.status, { v: mgSerial(r.submitted), s: MG_ST.date },
      l.rate, l.qty, l.uom, l.vendor, { v: l.terms, s: l.termsFlag ? MG_ST.flag : MG_ST.wrap },
      { v: total, s: MG_ST.usd }, { v: paid, s: MG_ST.paid }, { f: `N${n}-O${n}`, v: Math.round((total - paid) * 100) / 100, s: MG_ST.usd }, notes];
  });
  return { name, table, head: MG_HEAD, widths: MG_WIDTHS, rows: data, heights };
}
function mgFileDate() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
}
async function mgDownloadReport(m) {
  const b64 = await mgXlsxB64([mgReportSheet("Active", "Active", m.active), mgReportSheet("Closed out", "Closed_out", m.closed)]);
  const name = `Over 200K Report_${mgFileDate()}.xlsx`;
  pmrDownloadXlsxB64(b64, name);
  return name;
}
/** Vendor Names: ATLAS vs. RIMS workbook — every row, or one TTI POC's ("" = no POC on the request). */
async function mgDownloadVendors(v, poc) {
  const one = poc != null;
  const mine = (list) => (one ? list.filter((r) => r.poc === poc) : list);
  const head = ["TTI POC", "TTI POC Email", "Request ID", "Service", "Status", "Where in ATLAS", "Vendor in ATLAS", "RIMS Name", "RIMS Status", "Issue", "Lines"];
  const widths = [22, 30, 25.15, 9.54, 25, 38, 45.69, 45.69, 13, 70, 7.92];
  const line = (r) => [r.poc || "(no TTI POC)", r.email, r.id, r.svc, r.status, r.where, r.vendor, r.rims, r.rimsStatus, r.issue, r.n];
  const sheets = [{ name: "Vendor names", table: "Vendor_names", head, widths, rows: mine(v.rows).map(line) }];
  const stip = mine(v.stipend);
  if (stip.length) sheets.push({ name: "Stipend participants", table: "Stipend_participants", head, widths, rows: stip.map(line) });
  const onsite = mine(v.onsite), visa = mine(v.visa);
  if (onsite.length) sheets.push({ name: "Onsite Support", table: "Onsite_Support", head, widths, rows: onsite.map(line) });
  if (visa.length) sheets.push({ name: "Visa Arrangement", table: "Visa_Arrangement", head, widths, rows: visa.map(line) });
  if (!one) {
    sheets.push({ name: "RIMS extra spaces", table: "RIMS_extra_spaces", head: ["Company Name in RIMS (as entered)", "Should be", "What's wrong", "Approval Status", "Supplier Type"],
      widths: [50, 50, 34, 16, 30], rows: v.rimsFix.map((e) => [e.name, e.clean, e.issue, e.status, e.type]) });
    sheets.push({ name: "By TTI POC", table: "By_TTI_POC", head: ["TTI POC", "TTI POC Email", "Requests", "Names to fix"], widths: [28, 36, 11, 14],
      rows: v.pocs.map((p) => [p.poc || "(no TTI POC)", p.email, p.reqs.size, p.n]) });
  }
  const who = one ? `_${(poc || "No TTI POC").replace(/[\\/:*?"<>|]+/g, " ").trim()}` : "";
  const name = `Vendor Names - ATLAS vs. RIMS${who}_${mgFileDate()}.xlsx`;
  pmrDownloadXlsxB64(await mgXlsxB64(sheets), name);
  return name;
}

/* -------------------------------------------------------------------------
   RENDER — Dashboard › Management
   ------------------------------------------------------------------------- */
const MG_CSS = `
.mg-src{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}
.mg-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--ax-line);border-radius:999px;padding:2px 10px;font-size:11.5px;color:var(--ax-muted)}
.mg-chip.on{color:var(--ax-ink);border-color:color-mix(in srgb,var(--ax-green) 45%,var(--ax-line))}
.mg-chip.on::before{content:"\\2713";color:var(--ax-green);font-weight:700}
.mg-sum{display:flex;flex-wrap:wrap;gap:6px 22px;font-size:13px;margin:0 0 12px}
.mg-sum b{font-size:15px}
.mg-tbl td.num{text-align:right;white-space:nowrap}
`;
const MG_INFO = `<b>Over $200K report</b><br>One row per vendor cost line over $200,000: PR / SRF Cost List <b>Total in USD</b> + <b>Total in USD (Other Cost)</b>; PLS service lines <b>Line Item Total (USD)</b>.<br><b>Active</b> = every status except Draft, Completed, Ready To Invoice, Invoiced and Cancelled. <b>Closed out</b> = Completed, Ready To Invoice, Invoiced and Cancelled with charges.<br><b>Paid to Date</b> = the A/P export's <b>Paid</b> receipts for that request and vendor (other currencies converted at the rate on the ATLAS line).<br>PLS lines with a blank <b>Payment Terms</b> use the terms written in <b>Vendor Cancellation Terms</b>, highlighted yellow to check.`;

function renderMgmtWorkspace(container) {
  if (typeof pmTip === "function") pmTip(null);
  const root = el(`<div class="copx pmx"><style>${typeof COPX_CSS !== "undefined" ? COPX_CSS : ""}${PMX_CSS}${MG_CSS}</style></div>`);
  container.appendChild(root);
  root.appendChild(mgReportCard());
  root.appendChild(mgVendorCard());
  root.appendChild(mgSlideCard());
  pmWireTips(root);
  mgApAutoPull();
}

function mgReportCard() {
  const m = mgModel();
  const busy = (typeof PmPull !== "undefined" && PmPull.busy) || (typeof CopPull !== "undefined" && CopPull.busy);
  const chip = (label, on, tip) => `<span class="mg-chip ${on ? "on" : ""}" title="${esc(tip)}">${esc(label)}</span>`;
  const haveUdq = !!(m.src.pr || m.src.srf || m.src.pls);
  const sum = (rows, k) => rows.reduce((s, x) => s + (k === "paid" ? x.paid : x.l.total), 0);
  const missing = [!m.src.pr && "PR", !m.src.srf && "SRF (Metrics)", !m.src.pls && "PLS"].filter(Boolean);
  const card = el(`<section class="copx-card">
    <div class="copx-hd"><h2>Over $200K report${pmInfo(MG_INFO)}</h2>
      <div class="acts"><button class="copx-btn green" id="mgDl" type="button" ${haveUdq ? "" : "disabled"}>Download Over $200K report</button></div></div>
    <div class="copx-rule"></div>
    <div class="mg-src">${chip("PR", !!m.src.pr, "PR UDQ")}${chip("SRF", !!m.src.srf, "SRF / Metrics UDQ")}${chip("PLS", !!m.src.pls, "PLS UDQ")}${chip("A/P", !!MgAp.rows, MgAp.rows ? MgAp.fileName : "A/P export — not loaded")}</div>
    ${haveUdq ? `<div class="mg-sum">
      <span><b>${m.active.length}</b> active lines · ${mgMoneyTxt(sum(m.active))}${MgAp.rows ? ` · ${mgMoneyTxt(sum(m.active, "paid"))} paid` : ""}</span>
      <span><b>${m.closed.length}</b> closed out · ${mgMoneyTxt(sum(m.closed))}</span></div>` : ""}
    ${busy ? `<p class="copx-msg">Pulling the UDQs from ATLAS…</p>` : missing.length ? `<p class="copx-msg">${haveUdq ? "Not loaded yet" : "Needs the UDQs"}: ${esc(missing.join(", "))}. ${haveUdq ? "Their requests won't be in the report." : "Inside ATLAS they pull when the Dashboard opens; elsewhere drop the exports in the box above."}</p>` : ""}
    ${MgPull.busy ? `<p class="copx-msg">Pulling the A/P UDQ from ATLAS…</p>` : MgAp.rows ? "" : `<p class="copx-msg">Paid to Date comes from the A/P ${mgApId() ? "UDQ (pulled inside ATLAS) or the A/P export" : "export"} — drop the export in the box above (with the UDQs or on its own). Without it, every line shows $0 paid.</p>`}
    <div class="pmx-status ${MgAp.err ? "err" : ""}" id="mgStatus">${esc(MgAp.status)}${MgAp.rows && m.notLoaded ? ` ${m.notLoaded.toLocaleString()} paid receipts are for requests not in the loaded UDQs.` : ""}</div>
  </section>`);
  card.querySelector("#mgDl").addEventListener("click", async () => {
    const st = card.querySelector("#mgStatus");
    try { st.className = "pmx-status"; st.textContent = `Downloaded ${await mgDownloadReport(mgModel())}`; }
    catch (e) { console.error(e); st.className = "pmx-status err"; st.textContent = e.message || String(e); }
  });
  return card;
}

const MG_VEND_INFO = `<b>Vendor Names: ATLAS vs. RIMS</b><br>Every vendor name in ATLAS must match a RIMS Company Name exactly, character for character.<br>Checked: the Cost List vendor (PR, SRF), every PLS service list's Vendor Name, and the A/P receipts' vendor. Not checked: Inventory List vendors, the Shipping Activity carrier / freight forwarder, and airline carriers on PLS itineraries.<br>PLS Onsite Support and Visa Arrangement lists are on their own tabs — they only need to match RIMS when a vendor is paid for the service (not TTI staff, not reimbursed visas).<br>PLS Interpretation and Translation lists and A/P receipts also count a name from the RIMS <b>Linguist List</b> (company / display name, or First Last) as a match — drop it in the box above as a file or tab named "Linguist…".<br>Stipend / Per Diem / Honoraria participants don't need to be in RIMS — they're on their own tab. RIMS names are compared as they should read (no extra spaces); the RIMS names that do have extra spaces are on their own tab, to fix in RIMS.<br><b>Closest RIMS name</b> is a suggestion — check it before changing ATLAS.`;
const MG_LIST_MAX = 400;
function mgVendorCard() {
  const v = mgVendorModel();
  const card = el(`<section class="copx-card">
    <div class="copx-hd"><h2>Vendor Names: ATLAS vs. RIMS${pmInfo(MG_VEND_INFO)}</h2></div>
    <div class="copx-rule"></div></section>`);
  if (!MgRims.names) {
    card.appendChild(el(`<p class="copx-msg">Drop the RIMS export in the box above (with the UDQs or on its own) to check every vendor name in ATLAS against RIMS.</p>`));
    return card;
  }
  if (!v.loaded.length && !MgAp.rows) {
    card.appendChild(el(`<p class="copx-msg">${esc(MgRims.status)} Needs the UDQs too — inside ATLAS they pull when the Dashboard opens; elsewhere drop the exports in the box above.</p>`));
    return card;
  }
  if (MgUi.poc && !v.pocs.some((p) => p.poc === MgUi.poc)) MgUi.poc = "";
  const reqs = new Set(v.rows.map((r) => r.id)).size;
  const pocOpts = v.pocs.map((p) => `<option value="${esc(p.poc || "__none__")}" ${(p.poc || "__none__") === MgUi.poc ? "selected" : ""}>${esc(p.poc || "(no TTI POC)")} — ${p.n} on ${p.reqs.size} request${p.reqs.size === 1 ? "" : "s"}</option>`).join("");
  const body = el(`<div>
    <div class="mg-sum"><span><b>${v.rows.length.toLocaleString()}</b> names to fix on <b>${reqs.toLocaleString()}</b> requests · ${v.pocs.length} TTI POCs</span>
      <span>${v.ok.toLocaleString()} of ${v.spots.toLocaleString()} vendor entries match RIMS exactly</span></div>
    <div class="mg-sum" style="font-size:12.5px;color:var(--ax-muted)"><span>Own tabs in the export: ${v.stipend.length.toLocaleString()} Stipend / Per Diem participant names (don't need to be in RIMS) · ${v.onsite.length.toLocaleString()} Onsite Support · ${v.visa.length.toLocaleString()} Visa Arrangement (must match RIMS only when a vendor is paid for it) · ${v.rimsFix.length.toLocaleString()} RIMS ${MgLing.names ? "and Linguist List " : ""}names with extra spaces (fix in RIMS)</span></div>
    ${v.rows.length ? `<div class="mg-src" style="align-items:center">
      <label style="font-size:12.5px">TTI POC <select id="mgPoc" class="copx-sel"><option value="">All TTI POCs</option>${pocOpts}</select></label>
      <button class="copx-btn" id="mgVShow" type="button">${MgUi.vendOpen ? "Hide list" : "Show list"}</button>
      <button class="copx-btn green" id="mgVDl" type="button">${MgUi.poc ? "Export this POC's list" : "Export to Excel"}</button></div>` : ""}
    <div class="pmx-status" id="mgVStatus">${esc(MgRims.status)} ${esc(MgLing.names ? MgLing.status : "No Linguist List — PLS Interpretation / Translation names are checked against the RIMS export only.")} Checked: ${esc(v.loaded.concat(MgAp.rows ? ["A/P"] : []).join(", "))}.</div></div>`);
  card.appendChild(body);
  if (!v.rows.length) return card;
  const sel = MgUi.poc ? (MgUi.poc === "__none__" ? "" : MgUi.poc) : null;
  if (MgUi.vendOpen) {
    const rows = sel == null ? v.rows : v.rows.filter((r) => r.poc === sel);
    const shown = rows.slice(0, MG_LIST_MAX);
    card.appendChild(el(`<div class="pmx-wrap"><table class="pmx-tbl mg-tbl"><thead><tr><th>TTI POC</th><th>Request</th><th>Where</th><th>Vendor in ATLAS</th><th>RIMS name</th><th>Issue</th></tr></thead><tbody>
      ${shown.map((r) => `<tr><td>${esc(r.poc || "—")}</td><td class="w">${esc(r.id)}</td><td>${esc(r.where)}</td><td>${esc(r.vendor)}${r.n > 1 ? ` <span style="color:var(--ax-muted)">(${r.n})</span>` : ""}</td><td>${esc(r.rims)}</td><td>${esc(r.issue)}</td></tr>`).join("")}
    </tbody></table></div>`));
    if (rows.length > shown.length) card.appendChild(el(`<p class="copx-msg">Showing the first ${MG_LIST_MAX} of ${rows.length.toLocaleString()} — export to Excel for all of them.</p>`));
  }
  card.querySelector("#mgPoc").addEventListener("change", (e) => { MgUi.poc = e.target.value; renderWorkspace(); });
  card.querySelector("#mgVShow").addEventListener("click", () => { MgUi.vendOpen = !MgUi.vendOpen; renderWorkspace(); });
  card.querySelector("#mgVDl").addEventListener("click", async () => {
    const st = card.querySelector("#mgVStatus");
    try { st.className = "pmx-status"; st.textContent = `Downloaded ${await mgDownloadVendors(mgVendorModel(), sel)}`; }
    catch (e) { console.error(e); st.className = "pmx-status err"; st.textContent = e.message || String(e); }
  });
  return card;
}

function mgSlideCard() {
  if (PmUi.slide) {
    const card = pmSlideCard(pmData());
    const acts = card.querySelector(".copx-hd .acts");
    const close = el(`<button class="copx-btn" type="button">Close</button>`);
    close.addEventListener("click", () => { PmUi.slide = false; renderWorkspace(); });
    if (acts) acts.appendChild(close);
    return card;
  }
  const card = el(`<section class="copx-card">
    <div class="copx-hd"><h2>Weekly update slide${pmInfo(PM_INFO.slide)}</h2>
      <div class="acts"><button class="copx-btn green" id="mgSlide" type="button">Weekly slide</button></div></div></section>`);
  card.querySelector("#mgSlide").addEventListener("click", () => { PmUi.slide = true; renderWorkspace(); });
  return card;
}
