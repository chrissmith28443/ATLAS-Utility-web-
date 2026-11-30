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
   Logistics Group"); names that aren't spelled the same are listed on the
   Vendor names check for fixing in ATLAS. Payments in another currency are
   converted with the rate on that vendor's ATLAS line (Unburdened Rate (USD)
   ÷ Vendor Rate).
   ========================================================================= */

const MG_BIG = 200000;
const MgAp = { fileName: "", rows: null, status: "", err: false };
const MgUi = { vendOpen: false };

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
      vendor: mgCell(grid, r, H["vendor"]),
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
async function mgDownloadChecks(m) {
  const head = ["Request ID", "Service", "A/P vendor", "ATLAS vendor (Cost List)", "Payments", "Amount paid", "Currency", "Last pay date", "Issue"];
  const rows = m.checks.map((c) => [c.id, c.svc, c.apVendor, c.atlas, c.n, { v: Math.round(c.amount * 100) / 100, s: MG_ST.num }, c.cur,
    { v: mgSerial(c.payDate), s: MG_ST.date }, c.issue]);
  const b64 = await mgXlsxB64([{ name: "Vendor names", table: "Vendor_names", head, widths: [25.15, 9.54, 45.69, 45.69, 10.5, 14, 10.5, 14.5, 90], rows }]);
  const name = `Vendor Name Check_${fileStamp()}.xlsx`;
  pmrDownloadXlsxB64(b64, name);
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
  if (MgAp.rows) root.appendChild(mgCheckCard());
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

function mgCheckCard() {
  const m = mgModel();
  const n = m.checks.length;
  const card = el(`<section class="copx-card">
    <div class="copx-hd"><h2>Vendor names: A/P vs ATLAS</h2>
      <span class="n" title="Paid A/P receipts whose vendor name isn't the same as the vendor on the request's Cost List / PLS line in ATLAS (capitals and punctuation ignored)">${n ? `${n} name${n === 1 ? "" : "s"} to fix (${m.checkPays} payment${m.checkPays === 1 ? "" : "s"})` : "Every paid receipt matches its ATLAS vendor"}</span>
      ${n ? `<div class="acts"><button class="copx-btn" id="mgVShow" type="button">${MgUi.vendOpen ? "Hide list" : "Show list"}</button>
        <button class="copx-btn" id="mgVDl" type="button">Export to Excel</button></div>` : ""}</div>
    <div class="copx-rule"></div></section>`);
  if (!n) return card;
  if (MgUi.vendOpen) {
    const d = (x) => x ? pmFmt(x, true) : "";
    card.appendChild(el(`<div class="pmx-wrap"><table class="pmx-tbl mg-tbl"><thead><tr><th>Request</th><th>A/P vendor</th><th>ATLAS vendor</th><th class="num">Paid</th><th>Last paid</th><th>Issue</th></tr></thead><tbody>
      ${m.checks.map((c) => `<tr><td class="w">${esc(c.id)}</td><td>${esc(c.apVendor)}</td><td>${esc(c.atlas)}</td><td class="num">${esc(mgMoneyTxt(c.amount, c.cur))}${c.n > 1 ? ` <span style="color:var(--ax-muted)">(${c.n})</span>` : ""}</td><td>${esc(d(c.payDate))}</td><td>${esc(c.issue)}</td></tr>`).join("")}
    </tbody></table></div>`));
  }
  card.querySelector("#mgVShow").addEventListener("click", () => { MgUi.vendOpen = !MgUi.vendOpen; renderWorkspace(); });
  card.querySelector("#mgVDl").addEventListener("click", () => mgDownloadChecks(mgModel()).catch((e) => console.error(e)));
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
