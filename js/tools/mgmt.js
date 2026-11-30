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
      const terms = mgCell(grid, r, H["payment terms"]);
      lines.push({
        section: s.title, vendor,
        total: toFloat(tot) + toFloat(mgCell(grid, r, oC)),
        rate: mgCell(grid, r, H["rate type"]),
        qty: qty === "" ? "" : toFloat(qty),
        uom: mgCell(grid, r, mgPick(H, ["unit of measure", "uom"])),
        terms: /^none$/i.test(terms) ? "" : terms,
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
   A/P EXPORT — dropped by hand (Management tab, or the Dashboard drop box)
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
  MgAp.fileName = fileName || "A/P export"; MgAp.rows = rows;
  const paid = rows.filter((x) => /^paid$/i.test(x.status)).length;
  MgAp.status = `A/P: ${MgAp.fileName} · ${rows.length.toLocaleString()} rows, ${paid.toLocaleString()} paid.`; MgAp.err = false;
  _mgCache = null;
  return rows.length || 1;
}
async function mgApIngest(files) {
  const list = Array.from(files || []).filter((f) => /\.xls[xm]?$/i.test(f.name));
  const rest = [];
  for (const f of list) {
    let grid = null;
    try { grid = workbookToGrid(await f.arrayBuffer()); } catch (e) { rest.push(f); continue; }
    if (!mgApTake(grid, f.name)) rest.push(f);
  }
  if (rest.length && typeof copHubIngest === "function") { await copHubIngest(rest); return; }   // UDQs go where they belong
  if (!list.length) { MgAp.status = "That isn't an .xlsx file — drop the A/P export from ATLAS."; MgAp.err = true; }
  renderWorkspace();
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
const MG_HEAD = ["Request ID", "Service", "CT Program Manager", "Funding Program", "Funding Country", "Charge Code", "Workflow/Status",
  "Date Submitted", "Rate Type", "Qty", "UOM", "Vendor Name", "Payment Terms", "Burdened Total USD", "Paid to Date", "Remaining Balance", "Notes"];
function mgSheet(rows) {
  const aoa = [MG_HEAD].concat(rows.map(({ r, l, paid, notes }) => [r.id, r.svc, r.pm, r.program, r.country, r.charge, r.status,
    mgSerial(r.submitted), l.rate, l.qty, l.uom, l.vendor, l.terms, Math.round(l.total * 100) / 100, paid, null, notes]));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const money = "#,##0.00";
  for (let i = 2; i <= rows.length + 1; i++) {
    ws[`P${i}`] = { t: "n", f: `N${i}-O${i}`, z: money };
    if (ws[`N${i}`]) ws[`N${i}`].z = money;
    if (ws[`O${i}`]) ws[`O${i}`].z = money;
    if (ws[`H${i}`] && ws[`H${i}`].t === "n") ws[`H${i}`].z = "m/d/yyyy";
  }
  ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(rows.length, 1), c: MG_HEAD.length - 1 } });
  ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(rows.length, 1), c: MG_HEAD.length - 1 } }) };
  ws["!cols"] = MG_HEAD.map((h) => ({ wch: /Request ID|Vendor Name|Charge Code/.test(h) ? 30 : /Payment Terms|Funding Country|Workflow/.test(h) ? 26 : /Notes/.test(h) ? 60 : /USD|Paid|Remaining|Manager/.test(h) ? 18 : 11 }));
  return ws;
}
function mgDownloadReport(m) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, mgSheet(m.active), "Active");
  XLSX.utils.book_append_sheet(wb, mgSheet(m.closed), "Closed out");
  const name = `Over 200K Report_${fileStamp()}.xlsx`;
  pmrDownloadXlsxB64(XLSX.write(wb, { type: "base64", bookType: "xlsx" }), name);
  return name;
}
function mgDownloadChecks(m) {
  const head = ["Request ID", "Service", "A/P vendor", "ATLAS vendor (Cost List)", "Payments", "Amount paid", "Currency", "Last pay date", "Issue"];
  const aoa = [head].concat(m.checks.map((c) => [c.id, c.svc, c.apVendor, c.atlas, c.n, Math.round(c.amount * 100) / 100, c.cur, mgSerial(c.payDate), c.issue]));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let i = 2; i <= m.checks.length + 1; i++) {
    if (ws[`F${i}`]) ws[`F${i}`].z = "#,##0.00";
    if (ws[`H${i}`] && ws[`H${i}`].t === "n") ws[`H${i}`].z = "m/d/yyyy";
  }
  ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(m.checks.length, 1), c: head.length - 1 } }) };
  ws["!cols"] = head.map((h) => ({ wch: /vendor/i.test(h) ? 40 : /Issue/.test(h) ? 60 : /Request/.test(h) ? 28 : 13 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Vendor names");
  const name = `Vendor Name Check_${fileStamp()}.xlsx`;
  pmrDownloadXlsxB64(XLSX.write(wb, { type: "base64", bookType: "xlsx" }), name);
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
.mg-drop{padding:12px;font-size:12.5px}
.mg-tbl td.num{text-align:right;white-space:nowrap}
`;
const MG_INFO = `<b>Over $200K report</b><br>One row per vendor cost line over $200,000: PR / SRF Cost List <b>Total in USD</b> + <b>Total in USD (Other Cost)</b>; PLS service lines <b>Line Item Total (USD)</b>.<br><b>Active</b> = every status except Draft, Completed, Ready To Invoice, Invoiced and Cancelled. <b>Closed out</b> = Completed, Ready To Invoice, Invoiced and Cancelled with charges.<br><b>Paid to Date</b> = the A/P export's <b>Paid</b> receipts for that request and vendor (other currencies converted at the rate on the ATLAS line).`;

function renderMgmtWorkspace(container) {
  if (typeof pmTip === "function") pmTip(null);
  const root = el(`<div class="copx pmx"><style>${typeof COPX_CSS !== "undefined" ? COPX_CSS : ""}${PMX_CSS}${MG_CSS}</style></div>`);
  container.appendChild(root);
  root.appendChild(mgReportCard());
  if (MgAp.rows) root.appendChild(mgCheckCard());
  root.appendChild(mgSlideCard());
  pmWireTips(root);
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
    ${MgAp.rows ? "" : `<p class="copx-msg">Paid to Date comes from the A/P export. Without it, every line shows $0 paid.</p>`}
    <div class="pmx-drop mg-drop" id="mgDrop" tabindex="0" role="button">${MgAp.rows ? "Drop a newer A/P export here to replace it, or click to browse" : "Drop the A/P export (AccountPayable-….xlsx) here, or click to browse"}</div>
    <input type="file" id="mgFile" accept=".xlsx,.xls" multiple hidden>
    <div class="pmx-status ${MgAp.err ? "err" : ""}" id="mgStatus">${esc(MgAp.status)}${MgAp.rows && m.notLoaded ? ` ${m.notLoaded.toLocaleString()} paid receipts are for requests not in the loaded UDQs.` : ""}</div>
  </section>`);
  const drop = card.querySelector("#mgDrop"), input = card.querySelector("#mgFile");
  const take = (files) => { if (files && files.length) mgApIngest(files); };
  drop.addEventListener("click", () => input.click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  input.addEventListener("change", () => { take(Array.from(input.files || [])); input.value = ""; });
  for (const ev of ["dragover", "dragenter"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("dragover"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("dragover"); });
  drop.addEventListener("drop", (e) => take(e.dataTransfer && e.dataTransfer.files));
  card.querySelector("#mgDl").addEventListener("click", () => {
    const st = card.querySelector("#mgStatus");
    try { st.className = "pmx-status"; st.textContent = `Downloaded ${mgDownloadReport(mgModel())}`; }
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
  card.querySelector("#mgVDl").addEventListener("click", () => mgDownloadChecks(mgModel()));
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
