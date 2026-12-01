/* =========================================================================
   ATLAS Utility Web \u2014 tools/drvvet.js
   General Tools \u203a Driver Vetting Check (2.9.58).

   Every driver, vendor and vehicle on the PLS and IR Ground Transportation
   Lists, checked against TTI's Driver Safety Program spreadsheet (the
   "Drivers Vetting Sheet"). Lists every discrepancy; the main concern is a
   driver in ATLAS who isn't on the sheet.

   DATA
     - PLS + IR: pulled from ATLAS when the tool opens. Each tries its
       driver-vetting UDQ first (Settings \u203a ATLAS data source \u203a
       "Driver vetting PLS / IR UDQ" = atlasIds().dvPls / dvIr) and falls back
       to the normal PLS / IR UDQ. Outside ATLAS (the pull never works on
       atlas-utility.net) the PLS / IR exports can be dropped in the tool's box.
     - Vetting sheet: dropped by hand for each check, kept for this session
       only (it holds licence numbers). Read by HEADER NAME on every tab
       (dvReadVetting), so moved / renamed / extra columns, extra tabs and a
       title block above the header are all fine.
   ========================================================================= */

const DvUi = {
  sheet: null,                        // { fileName, entries[], tabs[{ name, n, cols }], skipped[] }
  src: { PLS: null, IR: null },       // { lines[], recs, from, at, dropped, notes[] }
  pull: { busy: false, done: false, notes: { PLS: [], IR: [] } },
  status: "", err: false,
  from: `${new Date().getFullYear()}-01-01`,   // trips from (yyyy-mm-dd; "" = all)
  inclClosed: false,                  // include Cancelled / Draft requests
  off: {},                            // issue kinds switched off { kind: true }
  poc: "",                            // TTI POC filter ("" = all, "__none__" = no POC)
  view: "req",                        // "req" (by request) | "drv" (unvetted drivers)
  kindsOpen: false,                   // the Issue types drop-down is open
};
const DV_LIST_MAX = 500;
/* Issue details shown under the label; the rest repeat what the row already shows, so they're hover text. */
const DV_SHOW_TEXT = new Set(["lic", "drvco", "vehco", "vehdrv"]);

/* Issue kinds, worst first. lvl: red = not vetted, amber = check / fix, info = worth knowing. */
const DV_KINDS = [
  { k: "nodrv",    lvl: "red",   label: "Driver not on the sheet" },
  { k: "novend",   lvl: "red",   label: "Vendor not on the sheet" },
  { k: "noveh",    lvl: "red",   label: "Vehicle not on the sheet" },
  { k: "lic",      lvl: "red",   label: "Licence expired before the trip" },
  { k: "notnamed", lvl: "amber", label: "No driver named in ATLAS" },
  { k: "drvname",  lvl: "amber", label: "Driver spelled differently" },
  { k: "drvpart",  lvl: "amber", label: "Only part of the name matches" },
  { k: "drvco",    lvl: "amber", label: "Driver on the sheet under another company" },
  { k: "vehtypo",  lvl: "amber", label: "Plate differs slightly from the sheet" },
  { k: "vehco",    lvl: "amber", label: "Vehicle on the sheet under another company" },
  { k: "noplate",  lvl: "info",  label: "No plate in ATLAS" },
  { k: "vehdrv",   lvl: "info",  label: "Vehicle on the sheet for another driver" },
  { k: "vehmodel", lvl: "info",  label: "Make / model differs from the sheet" },
  { k: "vendname", lvl: "info",  label: "Vendor named differently" },
];
const DV_KIND = Object.fromEntries(DV_KINDS.map((x, i) => [x.k, Object.assign({ i }, x)]));
const DV_LVL_RANK = { red: 0, amber: 1, info: 2 };

/* ---------------- Text helpers ---------------- */

const dvStr = (v) => (v == null ? "" : String(v).replace(/[\u00a0\u2000-\u200b\u202f\u3000]/g, " ").replace(/[ \t]+/g, " ").trim());
const dvSq = (k) => String(k || "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** Lower-case, accents off (ı ł ø ß too), so "Bulearcă" = "Bulearca". */
function dvFold(s) {
  return dvStr(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u0131\u0130]/g, "i").replace(/[\u0142\u0141]/g, "l").replace(/[\u00f8\u00d8]/g, "o").replace(/\u00df/g, "ss").toLowerCase();
}
/** TBD / TBA / N/A / "provided 24 hours prior" … — nothing real typed in. */
function dvPlaceholder(s) {
  const t = dvFold(s).replace(/[^a-z0-9 ]+/g, " ").trim();
  if (!t) return true;
  if (/\b(tbd|tba|tbc)\b/.test(t)) return true;
  return /^(n a|na|none|nil|null|unknown|pending|to be\b|will be\b|later|same|see\b|various|multiple|yes|no|x+|0+|driver|vehicle|plate|tag|tag number|name|cancell?ed)$/.test(t) ||
    /^(to be (confirmed|determined|advised|provided)|will be (provided|confirmed|advised))/.test(t);
}
/** Edit distance, stopping early once it passes `cap`. */
function dvLev(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}
/** Two words: 2 = same, 1 = close (typo, short form "Alex" / "Alexandru", initial "G" / "Gitau"), 0 = different. */
function dvTokEq(a, b) {
  if (a === b) return 2;
  if (a.length === 1 || b.length === 1) return a[0] === b[0] ? 1 : 0;
  const s = a.length < b.length ? a : b, l = a.length < b.length ? b : a;
  if (s.length >= 4 && l.startsWith(s)) return 1;
  const lim = s.length >= 7 ? 2 : s.length >= 4 ? 1 : 0;
  return lim && dvLev(a, b, lim) <= lim ? 1 : 0;
}

/* ---------------- Names ---------------- */

const DV_TITLES = new Set("mr mrs ms miss mister dr m mme mlle sr sra srta jr sir driver chauffeur name cell phone mobile tel whatsapp poc contact".split(" "));
const DV_PARTICLES = new Set("al el de da del la van der von bin ibn abu dos das di le".split(" "));
function dvNameTokens(s) {
  const all = dvFold(s).split(/[^\p{L}]+/u).filter((t) => t && !DV_TITLES.has(t));
  const core = all.filter((t) => !DV_PARTICLES.has(t));
  return core.length ? core : all;
}
/** One ATLAS driver cell can hold several drivers ("Robert Wainaina & Elias Ndungu", "A / B"). */
function dvSplitNames(s) {
  return dvStr(s).split(/\s*(?:&|\/|\||,|;|\n|\+|\band\b|\bor\b)\s*/i)
    .map((x) => x.replace(/\+?\d[\d\s()-]{5,}/g, " ").trim())          // a phone number typed in with the name
    .filter((x) => x && !dvPlaceholder(x) && /\p{L}{2}/u.test(x));
}
/** 3 = same person, 2 = spelled differently, 1 = only one name matches (one side has a single name), 0 = no match. */
function dvNameCmp(A, B) {
  if (!A.length || !B.length) return 0;
  if (A.join("") === B.join("")) return 3;                           // "AlRamahi" = "Al Ramahi"
  const [s, l] = A.length <= B.length ? [A, B] : [B, A];
  const used = new Set();
  let exact = 0, close = 0;
  for (const t of s) {
    let best = 0, bi = -1;
    l.forEach((u, i) => { if (used.has(i)) return; const q = dvTokEq(t, u); if (q > best) { best = q; bi = i; } });
    if (!best) continue;
    used.add(bi);
    if (best === 2) exact++; else close++;
  }
  const hit = exact + close;
  if (s.length >= 2 && hit === s.length) return close ? 2 : 3;        // "Prince Vargas" = "Prince Reynold Vargas"
  if (s.length === 1 && hit === 1) return l.length === 1 ? (exact ? 3 : 2) : (exact ? 1 : 0);
  return 0;
}

/* ---------------- Companies ---------------- */

const DV_CO_STOP = new Set(("inc llc ltd co corp corporation company the and of sa gmbh plc pte jsc fze lp llp limited dba srl sarl pvt pty sdn bhd " +
  "sp z o k cv de s r l a sas spa bv nv ag as ab oy ooo tov fop pt cc nip").split(" "));
const DV_CO_GENERIC = new Set(("travel travels tour tours tourism transport transportation transfers transfer services service shuttle taxi limousine limo " +
  "car cars rental rentals rent hire chauffeur chauffeurs logistics solutions group international global holidays holiday incentives business").split(" "));
/** Company name → its words without legal endings, punctuation or "(Georgia)"-style notes. */
function dvCoTokens(s) {
  return dvFold(String(s || "").replace(/\([^)]*\)/g, " ")).replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u).filter((t) => t && !DV_CO_STOP.has(t));
}
/** 3 = same company (only capitals, punctuation, legal endings or a note in brackets differ), 2 = spelled differently, 0 = different. */
function dvCoCmp(A, B) {
  if (!A.length || !B.length) return 0;
  if (A.join(" ") === B.join(" ") || A.join("") === B.join("")) return 3;
  const [s, l] = A.length <= B.length ? [A, B] : [B, A];
  const used = new Set();
  let exact = 0, close = 0, real = 0;
  for (const t of s) {
    let best = 0, bi = -1;
    l.forEach((u, i) => { if (used.has(i)) return; const q = t.length >= 3 && u.length >= 3 ? dvTokEq(t, u) : (t === u ? 2 : 0); if (q > best) { best = q; bi = i; } });
    if (!best) continue;
    used.add(bi);
    if (best === 2) exact++; else close++;
    if (!DV_CO_GENERIC.has(t) && t.length >= 3) real++;
  }
  if (exact + close === s.length && (real || (exact === s.length && s.length >= 2))) return 2;   // every word of the shorter name, one distinctive (or all exact)
  const js = s.join(""), jl = l.join("");
  if (js.length >= 8 && jl.includes(js)) return 2;                  // "Grandview Hotel" in "Grand View Hotel & Suites"
  return 0;
}

/* ---------------- Vehicles ---------------- */

const DV_CYR = { "\u0410": "A", "\u0412": "B", "\u0415": "E", "\u041a": "K", "\u041c": "M", "\u041d": "H", "\u041e": "O", "\u0420": "P", "\u0421": "C", "\u0422": "T", "\u0423": "Y", "\u0425": "X", "\u0406": "I", "\u0407": "I" };
/** Plate key: capitals, no spaces / dashes, Cyrillic look-alikes as Latin ("КА 5740 КІ" = "KA5740KI"). */
function dvPlateKey(s) {
  return String(s || "").toUpperCase().replace(/[\u0410\u0412\u0415\u041a\u041c\u041d\u041e\u0420\u0421\u0422\u0423\u0425\u0406\u0407]/g, (c) => DV_CYR[c] || c)
    .replace(/\b(PLATE|PLATES|REG(ISTRATION)?|NUMBER|NO|TAG|LICEN[CS]E|VEHICLE|TEMPO?RA?RY)\b/g, " ")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
/** Every plate in a cell (one cell can list several, split by lines, commas or wide gaps). Years ("2023") aren't plates. */
function dvPlates(s) {
  const out = [];
  for (const part of String(s || "").split(/\n|,|;|\/|\s{2,}|\band\b|\bor\b|&/i)) {
    if (dvPlaceholder(part)) continue;
    const k = dvPlateKey(part);
    if (k.length >= 3 && !/^(19|20)\d\d$/.test(k) && out.indexOf(k) === -1) out.push(k);
  }
  return out;
}
const DV_VEH_GENERIC = new Set(("van minivan mini large small big bus coach car sedan suv class klasse seria series vip pax seater seats seat extra long " +
  "lwb swb model the and with for auto vehicle new tourer people carrier daily arrival departure ev hybrid classe klasse " +
  "gray grey silver black white red blue green gold beige brown colour color").split(" "));
function dvVehTokens(s) {
  const t = dvFold(s).replace(/mercedes[\s-]*benz|\bmb\b|\bbenz\b/g, "mercedes").replace(/\bvw\b/g, "volkswagen")
    .replace(/\bl\.?\s*cruiser|land\s*cruiser|landcruser/g, "landcruiser").replace(/\bhi\s*ace\b/g, "hiace");
  return t.split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 2 && !/^\d+$/.test(x) && !DV_VEH_GENERIC.has(x));
}
/** true = same make/model somewhere, false = clearly different, null = one side too vague to say. */
function dvVehSame(a, b) {
  const A = dvVehTokens(a), B = dvVehTokens(b);
  if (!A.length || !B.length) return null;
  const ja = A.join(""), jb = B.join("");
  return A.some((t) => B.some((u) => Math.min(t.length, u.length) >= 3 && dvTokEq(t, u) > 0)) ||
    A.some((t) => t.length >= 4 && jb.includes(t)) || B.some((u) => u.length >= 4 && ja.includes(u));   // "El grand" = "Elgrand"
}

/* ---------------- Dates ---------------- */

const DV_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function dvSerial(n) { const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 864e5); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
/** A date from ATLAS: ISO ("2026-12-07T00:00:00") from the pull, "12/7/2026 12:00:00 AM" from an export. */
function dvDate(v) {
  const s = dvStr(v);
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  return typeof xtParseDate === "function" ? xtParseDate(s) : null;
}
/** Licence expiry from the sheet, in any of the forms it turns up in: a real Excel date, "07/26/2028",
    "13/01/2030", "07.24.2029", "Jan 2030", "2029", "indefinite"\u2026 { date, never, text }; null = blank / unreadable. */
function dvExpiry(cell) {
  if (!cell) return null;
  const v = cell.v, text = dvStr(cell.w != null ? cell.w : v);
  if (!text) return null;
  if (/^(indefinite|unlimit|open|life|permanent|no expiry|does not expire|n\/?a)/i.test(text)) return { never: true, text };
  const num = typeof v === "number" ? v : /^\d{5}(\.\d+)?$/.test(text) ? +text : NaN;
  if (num > 20000 && num < 80000) return { date: dvSerial(num), text };
  const end = (y, mo) => new Date(y, mo + 1, 0);
  let m;
  if ((m = text.match(/^(19|20)\d\d$/))) return { date: end(+text, 11), text };
  if ((m = text.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})/))) return { date: new Date(+m[1], +m[2] - 1, +m[3]), text };
  if ((m = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/))) {
    const a = +m[1], b = +m[2], y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const dm = new Date(y, b - 1, a), md = new Date(y, a - 1, b);
    const date = a > 12 ? dm : b > 12 ? md : (dm > md ? dm : md);     // day/month unclear: the later of the two
    return { date, text };
  }
  if ((m = text.match(/(\d{1,2})[\s-]+([a-z]{3})[a-z]*\.?[\s,-]+(\d{4})/i)) && DV_MONTHS[m[2].toLowerCase()] != null)
    return { date: new Date(+m[3], DV_MONTHS[m[2].toLowerCase()], +m[1]), text };
  if ((m = text.match(/([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i)) && DV_MONTHS[m[1].toLowerCase()] != null)
    return { date: new Date(+m[3], DV_MONTHS[m[1].toLowerCase()], +m[2]), text };
  if ((m = text.match(/^([a-z]{3})[a-z]*\.?\s*[/ -]?\s*(\d{4})$/i)) && DV_MONTHS[m[1].toLowerCase()] != null)
    return { date: end(+m[2], DV_MONTHS[m[1].toLowerCase()]), text };
  if ((m = text.match(/^(\d{1,2})[./-](\d{4})$/))) return { date: end(+m[2], +m[1] - 1), text };
  return null;
}
function dvFmt(d) {
  if (!d) return "";
  return `${d.getDate()} ${"Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[d.getMonth()]} ${d.getFullYear()}`;
}
function dvIso(d) { return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : ""; }

/* -------------------------------------------------------------------------
   THE VETTING SHEET \u2014 every tab, header found by name.
   ------------------------------------------------------------------------- */

/* Header recognisers, by what each column is for. A tab's header row is the row (in the first 40)
   that names a driver column plus at least one other kind. Arabic-only headers are skipped. */
const DV_HDR = [
  ["driver",   (h) => /driv/.test(h) && /name/.test(h)],
  ["fullname", (h) => /full\s*name/.test(h)],
  ["name",     (h) => /^(name|names|driver|drivers|driver'?s|chauffeur|chauffeur name)$/.test(h)],
  ["first",    (h) => /^(first|fisrt|given)\s*name/.test(h)],
  ["last",     (h) => /^(family|last|sur)\s*name|^surname/.test(h)],
  ["company",  (h) => /(company|vendor|supplier|provider|firm|organi[sz]ation|operator|partner)/.test(h) && !/insurance/.test(h)],
  ["employer", (h) => /(employee|contractor|employer|subcontract)/.test(h)],
  ["plate",    (h) => /(regist|plate|\btag\b|reg\.?\s*(no|#|number))/.test(h) && !/date/.test(h)],
  ["vehicle",  (h) => /(vehicle|\bcar\b|make|model)/.test(h) && !/(insurance|regist|plate|\btag\b|number|#|\bno\b|date|year)/.test(h)],
  ["license",  (h) => /(licen[cs]e|d\/l|driving permit|permit|\bid\b)/.test(h) && !/(copy|plate|expir|date|birth|valid)/.test(h)],
  ["expiry",   (h) => /(expir|valid (until|to|thru|through)|validity)/.test(h)],
  ["city",     (h) => /(city|location|country|region|based)/.test(h)],
  ["position", (h) => /(position|job title|\brole\b)/.test(h)],
];
const DV_NAME_KINDS = ["driver", "fullname", "name", "first"];
function dvHeaderMap(cells) {
  const map = {};
  cells.forEach((raw, c) => {
    const h = dvStr(raw).toLowerCase().replace(/\s+/g, " ");
    if (!h || h.length > 120 || !/[a-z]/.test(h)) return;               // blank, a paragraph, or Arabic-only
    for (const [k, test] of DV_HDR) if (map[k] == null && test(h)) { map[k] = c; break; }
  });
  return map;
}
function dvHeaderOk(map) {
  const kinds = Object.keys(map);
  return DV_NAME_KINDS.some((k) => map[k] != null) && kinds.length >= 2;
}

/** Read the vetting workbook. Returns { entries, tabs, skipped }; entries carry
    { tab, row, company, alias, driver, vehicle, plateText, plates[], license, expiry, city }. */
function dvReadVetting(wb) {
  const entries = [], tabs = [], skipped = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws || !ws["!ref"]) continue;
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    const cell = (r, c) => ws[XLSX.utils.encode_cell({ r, c })] || null;
    const txt = (r, c) => { const x = c == null ? null : cell(r, c); return x ? dvStr(x.w != null ? x.w : x.v) : ""; };
    const raw = (r, c) => { const x = c == null ? null : cell(r, c); return x ? String(x.w != null ? x.w : x.v) : ""; };
    const rowCells = (r) => { const a = []; for (let c = rg.s.c; c <= Math.min(rg.e.c, rg.s.c + 60); c++) a[c] = txt(r, c); return a; };
    let H = null, bestScore = 0;
    for (let r = rg.s.r; r <= Math.min(rg.e.r, rg.s.r + 40); r++) {
      const m = dvHeaderMap(rowCells(r));
      const sc = Object.keys(m).length;
      if (dvHeaderOk(m) && sc > bestScore) { H = { r, m }; bestScore = sc; }
    }
    if (!H) { skipped.push(name); continue; }
    let map = H.m, company = "", n = 0;
    for (let r = H.r + 1; r <= rg.e.r; r++) {
      const cells = rowCells(r);
      const again = dvHeaderMap(cells);
      if (dvHeaderOk(again) && Object.keys(again).length >= 3) { map = again; company = ""; continue; }   // a second table on the same tab
      let driver = map.driver != null ? txt(r, map.driver) : map.fullname != null ? txt(r, map.fullname) : map.name != null ? txt(r, map.name) : "";
      if (!driver && map.first != null) driver = [txt(r, map.first), txt(r, map.last)].filter(Boolean).join(" ");
      const plateText = raw(r, map.plate).trim(), vehicle = txt(r, map.vehicle);
      const co = txt(r, map.company).replace(/\s*\n\s*/g, " / ");
      if (co) company = co;
      if (!driver && !plateText && !vehicle) continue;
      if (dvPlaceholder(driver)) driver = "";
      if (!driver && !dvPlates(plateText).length) continue;
      const pos = txt(r, map.position);
      if (pos && !/driv|chauff|\u0633\u0627\u0626\u0642/i.test(pos)) continue;               // not a driver (Position column)
      const emp = txt(r, map.employer);
      const alias = emp && !/^(employee|contractor|owner|self|yes|no|y|n|both|staff|sub-?contractor|freelance|driver|full|part)\b/i.test(emp) && emp.length >= 3 ? emp : "";
      entries.push({
        tab: name, row: r + 1, company: map.company != null ? company : "", alias, driver, vehicle,
        plateText, plates: dvPlates(plateText), license: txt(r, map.license),
        expiry: map.expiry != null ? dvExpiry(cell(r, map.expiry)) : null, expiryText: txt(r, map.expiry),
        city: txt(r, map.city),
        tok: dvNameTokens(driver),
      });
      n++;
    }
    tabs.push({ name, n, cols: Object.keys(H.m) });
  }
  return { entries, tabs, skipped };
}

/** Lookups built once per sheet: companies (with aliases), plates, every named driver. */
function dvIndex(sheet) {
  if (sheet._ix) return sheet._ix;
  const cos = new Map();                                    // company key -> { name, tok, aliases[], entries[] }
  const coOf = (e) => {
    const key = dvCoTokens(e.company).join(" ") || `__tab:${e.tab}`;
    let c = cos.get(key);
    if (!c) { c = { key, name: e.company || `(${e.tab} tab \u2014 no company column)`, tok: dvCoTokens(e.company), aliases: [], entries: [], noCo: !e.company }; cos.set(key, c); }
    return c;
  };
  const plates = new Map();
  for (const e of sheet.entries) {
    const c = coOf(e);
    c.entries.push(e);
    e.co = c;
    for (const part of String(e.company || "").split(" / ")) { const t = dvCoTokens(part); if (t.length && t.join(" ") !== c.tok.join(" ")) c.aliases.push(t); }
    // A trade name in brackets: "SC RELATIV IMPACT SRL (Grandview Hotel)" is also "Grandview Hotel".
    for (const m of String(e.company || "").matchAll(/\(([^)]{4,})\)/g)) { const t = dvCoTokens(m[1]); if (t.length) c.aliases.push(t); }
    if (e.alias) { const t = dvCoTokens(e.alias); if (t.length) c.aliases.push(t); }
    for (const p of e.plates) { if (!plates.has(p)) plates.set(p, []); plates.get(p).push(e); }
  }
  sheet._ix = { cos: Array.from(cos.values()), plates, named: sheet.entries.filter((e) => e.tok.length) };
  return sheet._ix;
}

/** ATLAS vendor → the sheet's company: { lvl 3|2|0, co }. */
function dvMatchVendor(vendor, ix) {
  const T = dvCoTokens(vendor);
  if (!T.length) return { lvl: 0, co: null };
  let best = { lvl: 0, co: null };
  for (const c of ix.cos) {
    if (c.noCo) continue;
    for (const tok of [c.tok].concat(c.aliases)) {
      const l = dvCoCmp(T, tok);
      if (l > best.lvl) best = { lvl: l, co: c };
      if (l === 3) return best;
    }
  }
  return best;
}

/** ATLAS driver → the sheet: { lvl, e, where: "co" | "other" }. Inside the vendor's company first
    (any level); elsewhere on the sheet only a same / spelled-differently match counts. */
function dvMatchDriver(name, vend, ix) {
  const T = dvNameTokens(name);
  if (!T.length) return { lvl: 0 };
  const best = (list) => {
    let b = { lvl: 0, e: null };
    for (const e of list) { const l = dvNameCmp(T, e.tok); if (l > b.lvl) b = { lvl: l, e }; if (l === 3) break; }
    return b;
  };
  const inCo = vend.co ? best(vend.co.entries.filter((e) => e.tok.length)) : { lvl: 0 };
  if (inCo.lvl >= 2) return Object.assign(inCo, { where: "co" });
  // Elsewhere on the sheet a single name ("Robert") proves nothing — both sides need two or more names.
  const pool = T.length < 2 ? [] : ix.named.filter((e) => e.co !== vend.co && e.tok.length >= 2);
  const other = best(pool);
  if (other.lvl >= 2) return Object.assign(other, { where: other.e.co.noCo ? "nocol" : "other" });
  if (inCo.lvl === 1) return Object.assign(inCo, { where: "co" });
  return { lvl: 0 };
}

/* -------------------------------------------------------------------------
   PLS / IR \u2014 Ground Transportation lines, from a UDQ export grid or the ATLAS pull.
   line = { svc, id, status, poc, email, title, start, lineId, vendor, driver, vehicle, plate, date }
   ------------------------------------------------------------------------- */

/** From a dropped PLS / IR export. hasList: the export has a Ground Transportation List with a driver column. */
function dvLinesFromGrid(grid, svc) {
  const idRe = svc === "PLS" ? /^PLS-/i : /^IR-/i;
  const head = grid[0] || [];
  const H = {};
  head.forEach((h, i) => { const k = dvSq(h); if (k && H[k] == null) H[k] = i + 1; });
  const col = (...ks) => { for (const k of ks) if (H[k]) return H[k]; return 0; };
  const cStatus = col("status"), cPoc = col("ttipocname"), cMail = col("ttipocemail"), cStart = col("startdate");
  const cTitle = col("teameventname", "eventtitle", "projecttitle");
  const lines = [];
  let recs = 0, lists = 0, driverCol = false;
  const blocks = typeof pmBlocks === "function" ? pmBlocks(grid, idRe) : [];
  for (const { rr, rEnd } of blocks) {
    recs++;
    const S = (c) => (c ? dvStr(gridCell(grid, rr, c)) : "");
    const rec = { svc, id: dvStr(gridCell(grid, rr, 1)), status: S(cStatus), poc: S(cPoc), email: S(cMail), title: S(cTitle), start: dvDate(S(cStart)) };
    for (let r = rr + 1; r < rEnd; r++) {
      const row = grid[r - 1] || [];
      if (!/^ground transportation( list)?$/i.test(dvStr(row[1])) || row.some((v, i) => i !== 1 && dvStr(v))) continue;
      lists++;
      const hdr = grid[r] || [];
      const C = {};
      hdr.forEach((h, i) => { const k = dvSq(h); if (k && C[k] == null) C[k] = i; });
      const ci = (...ks) => { for (const k of ks) if (C[k] != null) return C[k]; return -1; };
      const iDrv = ci("drivername", "driver"), iVen = ci("vendorname", "vendor"), iVeh = ci("vehiclemakemodel", "vehiclemodel", "vehicle");
      const iTag = ci("vehicletagnumber", "vehicletag", "tagnumber", "platenumber", "registration"), iFrom = ci("fromdate", "startdate", "date"), iId = ci("lineitemid");
      if (iDrv >= 0) driverCol = true;
      for (r = r + 2; r < rEnd; r++) {
        const v = grid[r - 1] || [];
        const b = dvStr(v[1]);
        const rest = v.some((x, i) => i > 1 && dvStr(x));
        if (b && !rest) { r--; break; }                     // next section title
        if (!b) continue;                                   // a nested sub-table row
        const g = (i) => (i >= 0 ? dvStr(v[i]) : "");
        const rawAt = (i) => (i >= 0 && v[i] != null ? String(v[i]) : "");      // keeps line breaks (several plates / drivers)
        lines.push(Object.assign({}, rec, { lineId: g(iId), vendor: g(iVen), driver: rawAt(iDrv), vehicle: g(iVeh), plate: rawAt(iTag), date: dvDate(g(iFrom)) }));
      }
    }
  }
  return { lines, recs, hasList: lists > 0 && driverCol, lists };
}

/* ATLAS JSON keys are matched loosely (spacing / capitals / "List" suffix ignored), so a
   trimmed driver-vetting UDQ with renamed or fewer fields still reads. */
function dvPick(o, res) {
  if (!o || typeof o !== "object") return undefined;
  const keys = Object.keys(o);
  for (const re of res) { const k = keys.find((x) => re.test(dvSq(x))); if (k !== undefined) return o[k]; }
  return undefined;
}
function dvLinesFromJson(records, svc) {
  const idRe = svc === "PLS" ? /^PLS-\d/i : /^IR-\d/i;
  const lines = [];
  let recs = 0, lists = 0, driverKey = false;
  for (const r of records || []) {
    if (!r || typeof r !== "object") continue;
    let id = dvStr(dvPick(r, [svc === "PLS" ? /^plsnumber$/ : /^irnumber$/, /^requestnumber$/, /number$/]));
    if (!idRe.test(id)) id = dvStr(Object.values(r).find((v) => typeof v === "string" && idRe.test(v.trim())));
    if (!idRe.test(id)) continue;
    recs++;
    const rec = {
      svc, id,
      status: dvStr(dvPick(r, [/^currentstatus$/, /^status$/, /^statusname$/, /status/])),
      poc: dvStr(dvPick(r, [/^ttipocname$/])), email: dvStr(dvPick(r, [/^ttipocemail$/])),
      title: dvStr(dvPick(r, [/^teamoreventname$/, /^eventtitle$/, /^teamevent/, /title$/])),
      start: dvDate(dvPick(r, [/^startdate$/])),
    };
    const list = dvPick(r, [/^groundtransportation(list)?$/, /^groundtransport/]);
    if (!Array.isArray(list)) continue;
    lists++;
    for (const x of list) {
      if (!x || typeof x !== "object") continue;
      const drv = dvPick(x, [/^drivername$/, /^driver$/, /^driver(?!phone|contact|mobile|cell|email|number)/]);
      if (drv !== undefined) driverKey = true;
      lines.push(Object.assign({}, rec, {
        lineId: dvStr(dvPick(x, [/^lineitem(number|id)$/])),
        vendor: dvStr(dvPick(x, [/^vendorname$/, /^vendor$/])),
        driver: drv == null ? "" : String(drv),
        vehicle: dvStr(dvPick(x, [/^vehiclemake(and|or)?model$/, /^vehicle(make|model|type|name)/, /^vehicle$/, /^makemodel$/])),
        plate: (() => { const p = dvPick(x, [/^vehicletag(number|no)?$/, /^(tag|plate|registration)(number|no)?$/, /(tag|plate|registration)/]); return p == null ? "" : String(p); })(),
        date: dvDate(dvPick(x, [/^fromdate$/, /^startdate$/, /^servicedate$/, /^dates?$/])),
      }));
    }
  }
  return { lines, recs, hasList: lists > 0 && (driverKey || !lines.length), lists };
}

/* ---------------- Pulling from ATLAS ---------------- */

function dvIds(svc) {
  const ids = typeof atlasIds === "function" ? atlasIds() : {};
  return svc === "PLS"
    ? [[ids.dvPls, "driver-vetting PLS UDQ"], [ids.pls, "PLS UDQ"]]
    : [[ids.dvIr, "driver-vetting IR UDQ"], [ids.ir, "IR UDQ"]];
}
/** One service: the driver-vetting UDQ, then the normal one; then copies already in the Utility. */
async function dvPullOne(svc) {
  const notes = [];
  for (const [idRaw, label] of dvIds(svc)) {
    const id = String(idRaw || "").trim();
    if (!id) continue;
    try {
      const recs = await atlasFetchUdqJson(id);
      const r = dvLinesFromJson(recs, svc);
      if (!r.recs) { notes.push(`The ${label} returned no ${svc} records.`); continue; }
      if (!r.hasList) { notes.push(`The ${label} has no Ground Transportation List with driver names.`); continue; }
      return Object.assign(r, { from: `ATLAS ${label}`, at: Date.now(), notes });
    } catch (e) { notes.push(`${label}: ${e.message || e}`); }
  }
  // Copies already in the Utility: the Dashboard's last full PLS pull (raw ATLAS records), or a dropped export.
  if (svc === "PLS" && typeof PmPls !== "undefined" && Array.isArray(PmPls.full) && PmPls.full.length) {
    const r = dvLinesFromJson(PmPls.full, "PLS");
    if (r.hasList) return Object.assign(r, { from: "the Dashboard's PLS pull", at: Date.now(), notes });
  }
  const dropped = svc === "PLS" ? (typeof PmPls !== "undefined" && PmPls.slot && !PmPls.slot.at ? PmPls.slot : null)
    : (typeof MxLang !== "undefined" ? MxLang.ir : null);
  if (dropped && dropped.grid) {
    const r = dvLinesFromGrid(dropped.grid, svc);
    if (r.hasList) return Object.assign(r, { from: `${dropped.fileName || "export"} (dropped on the Dashboard)`, dropped: true, notes });
  }
  return { fail: true, notes };
}
async function dvPull(force) {
  if (DvUi.pull.busy) return;
  const want = ["PLS", "IR"].filter((s) => force || !DvUi.src[s]);
  if (!want.length) return;
  DvUi.pull.busy = true;
  dvRedraw();
  const got = await Promise.all(want.map((s) => dvPullOne(s).catch((e) => ({ fail: true, notes: [e.message || String(e)] }))));
  want.forEach((s, i) => {
    DvUi.pull.notes[s] = got[i].notes || [];
    if (!got[i].fail) DvUi.src[s] = got[i];
    else if (force && DvUi.src[s] && !DvUi.src[s].dropped) DvUi.src[s] = null;
  });
  DvUi.pull.busy = false; DvUi.pull.done = true;
  dvRedraw();
}
function dvRedraw() { if (AppState.activeTool === "drvvet") renderWorkspace(); }

/* ---------------- Dropped files ---------------- */

async function dvIngest(files) {
  const list = Array.from(files || []).filter((f) => /\.xls[xm]?$/i.test(f.name));
  if (!list.length) { DvUi.status = "Drop an Excel file (.xlsx)."; DvUi.err = true; return dvRedraw(); }
  const msgs = [];
  let err = false;
  for (const f of list) {
    try {
      const buf = await f.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", cellDates: false });
      const first = udqMoveRequestIdLast(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: null })
        .map((row) => row.map((v) => (v == null ? null : String(v)))));
      const a1 = dvSq(first[0] && first[0][0]);
      if (a1 === "plsnumber" || a1 === "irnumber") {
        const svc = a1 === "plsnumber" ? "PLS" : "IR";
        const r = dvLinesFromGrid(first, svc);
        if (!r.recs) { msgs.push(`No ${svc} records in ${f.name}.`); err = true; continue; }
        DvUi.src[svc] = Object.assign(r, { from: f.name, dropped: true, notes: [] });
        msgs.push(`${svc}: ${r.recs.toLocaleString()} requests from ${f.name}${r.hasList ? "" : " \u2014 no Ground Transportation List with driver names in it"}.`);
        if (!r.hasList) err = true;
        continue;
      }
      const v = dvReadVetting(wb);
      if (!v.entries.length) {
        msgs.push(`Couldn't find a driver list in ${f.name} \u2014 no tab has a header row naming a driver column (e.g. "Driver Name").`);
        err = true; continue;
      }
      DvUi.sheet = Object.assign(v, { fileName: f.name, at: Date.now() });
      msgs.push(`Vetting sheet: ${v.entries.length.toLocaleString()} entries from ${f.name}.`);
    } catch (e) { console.error(e); msgs.push(`Couldn't read ${f.name}: ${e.message || e}`); err = true; }
  }
  DvUi.status = err ? msgs.join(" ") : ""; DvUi.err = err;     // what loaded shows in the chips
  dvRedraw();
}

/* -------------------------------------------------------------------------
   THE CHECK
   ------------------------------------------------------------------------- */

function dvClosed(status) { return /^(cancel|draft)/i.test(dvStr(status)); }

/** Every discrepancy, grouped: one row per request + vendor + driver + vehicle. */
function dvCompute() {
  const sheet = DvUi.sheet;
  const lines = [].concat(DvUi.src.PLS ? DvUi.src.PLS.lines : [], DvUi.src.IR ? DvUi.src.IR.lines : []);
  const from = DvUi.from ? new Date(+DvUi.from.slice(0, 4), +DvUi.from.slice(5, 7) - 1, +DvUi.from.slice(8, 10)) : null;
  const res = { rows: [], drivers: [], lines: 0, reqs: new Set(), named: 0, out: { closed: 0, old: 0 }, kinds: {} };
  if (!sheet || !lines.length) return res;
  const ix = dvIndex(sheet);
  const groups = new Map(), unv = new Map();
  for (const L of lines) {
    if (!DvUi.inclClosed && dvClosed(L.status)) { res.out.closed++; continue; }
    const when = L.date || L.start;
    if (from && when && when < from) { res.out.old++; continue; }
    res.lines++; res.reqs.add(L.id);
    const vend = dvMatchVendor(L.vendor, ix);
    const names = dvSplitNames(L.driver);
    const plates = dvPlates(L.plate);
    for (const nm of names.length ? names : [null]) {
      const iss = [];
      const add = (k, text) => { if (!iss.some((x) => x.k === k && x.text === text)) iss.push({ k, text }); };
      // Vendor
      if (!dvStr(L.vendor)) add("novend", "No vendor name in ATLAS");
      else if (!vend.lvl) add("novend", "Company isn't on the vetting sheet");
      else if (vend.lvl === 2) add("vendname", `Sheet: "${vend.co.name}"`);
      // Driver
      let drv = { lvl: 0 };
      if (!nm) add("notnamed", dvStr(L.driver) ? `"${dvStr(L.driver)}"` : "Driver Name is blank");
      else {
        res.named++;
        drv = dvMatchDriver(nm, vend, ix);
        if (!drv.lvl) add("nodrv", "Not on the vetting sheet");
        else {
          if (drv.where === "other") add("drvco", `On the sheet under "${drv.e.co.name}"`);
          if (drv.lvl === 2) add("drvname", `Sheet: "${drv.e.driver}"`);
          else if (drv.lvl === 1) add("drvpart", `Sheet: "${drv.e.driver}" \u2014 confirm it's the same driver`);
        }
        if (!drv.lvl) {
          const key = `${dvNameTokens(nm).join(" ")}|${dvCoTokens(L.vendor).join(" ")}`;
          let u = unv.get(key);
          if (!u) { u = { driver: nm, vendor: dvStr(L.vendor), vendorOk: !!vend.lvl, reqs: new Set(), lines: 0, last: null, pocs: new Set() }; unv.set(key, u); }
          u.reqs.add(L.id); u.lines++; if (L.poc) u.pocs.add(L.poc);
          if (when && (!u.last || when > u.last)) u.last = when;
        }
        // Licence
        const ex = drv.e && drv.e.expiry;
        if (drv.lvl && ex && ex.date && when && ex.date < when) add("lic", `Sheet: licence expires ${dvFmt(ex.date)}`);
      }
      // Vehicle
      let vehSheet = "";
      if (!plates.length) {
        add("noplate", dvPlaceholder(L.vehicle) ? "No vehicle or plate in ATLAS" : `Vehicle "${dvStr(L.vehicle)}", no plate`);
        if (drv.e && drv.e.vehicle) vehSheet = [drv.e.vehicle, drv.e.plateText].filter(Boolean).join(" \u00b7 ");
      }
      for (const p of plates) {
        const on = ix.plates.get(p) || [];
        if (!on.length) {
          let near = null;
          if (p.length >= 5) for (const [k, es] of ix.plates) { if (k.length >= 5 && dvLev(p, k, 1) <= 1) { near = es[0]; break; } }
          if (near) { add("vehtypo", `Sheet: "${near.plateText.trim()}" (${near.driver || near.company})`); vehSheet = [near.vehicle, near.plateText].filter(Boolean).join(" \u00b7 "); }
          else add("noveh", `Plate ${p} isn't on the vetting sheet`);
          continue;
        }
        const mine = drv.e && on.indexOf(drv.e) !== -1 ? drv.e : null;
        const e = mine || on[0];
        vehSheet = [e.vehicle, e.plateText.trim()].filter(Boolean).join(" \u00b7 ") + (mine || !e.driver ? "" : ` (${e.driver})`);
        if (!mine) {
          if (vend.co && on.every((x) => x.co !== vend.co)) add("vehco", `Plate is on the sheet under "${e.co.name}"`);
          else if (nm && drv.e && e.driver) add("vehdrv", `Sheet lists it for ${on.filter((x) => x.driver).map((x) => x.driver).join(", ")}`);
        }
        if (dvVehSame(L.vehicle, e.vehicle) === false) add("vehmodel", `Sheet: "${e.vehicle}" for this plate`);
      }
      if (!iss.length) continue;
      const key = [L.svc, L.id, dvStr(L.vendor), nm || dvStr(L.driver), dvStr(L.vehicle), dvStr(L.plate)].join("\u0001");
      let g = groups.get(key);
      if (!g) {
        g = { svc: L.svc, id: L.id, status: L.status, poc: L.poc, email: L.email, title: L.title, date: when, vendor: dvStr(L.vendor),
          vendSheet: vend.co ? vend.co.name : "", driver: nm || dvStr(L.driver), drvSheet: drv.e ? drv.e.driver : "",
          vehicle: [dvStr(L.vehicle), dvStr(L.plate)].filter(Boolean).join(" \u00b7 "), vehSheet, iss: [], n: 0 };
        groups.set(key, g);
      }
      g.n++;
      if (when && (!g.date || when < g.date)) g.date = when;
      for (const x of iss) if (!g.iss.some((y) => y.k === x.k && y.text === x.text)) g.iss.push(x);
    }
  }
  const worst = (g) => Math.min(...g.iss.map((x) => DV_LVL_RANK[DV_KIND[x.k].lvl] * 100 + DV_KIND[x.k].i));
  res.rows = Array.from(groups.values());
  res.rows.forEach((g) => {
    g.iss.sort((a, b) => DV_KIND[a.k].i - DV_KIND[b.k].i); g.rank = worst(g);
    for (const k of new Set(g.iss.map((x) => x.k))) res.kinds[k] = (res.kinds[k] || 0) + 1;    // rows with each kind
  });
  res.rows.sort((a, b) => a.rank - b.rank || ((b.date ? b.date.getTime() : 0) - (a.date ? a.date.getTime() : 0)) || a.id.localeCompare(b.id));
  res.drivers = Array.from(unv.values()).sort((a, b) => b.reqs.size - a.reqs.size || b.lines - a.lines || a.driver.localeCompare(b.driver));
  return res;
}

/** Rows after the issue chips and TTI POC filter. Issues of switched-off kinds are left out of each row. */
function dvVisible(res) {
  const poc = DvUi.poc === "__none__" ? "" : DvUi.poc;
  const out = [];
  for (const g of res.rows) {
    if (DvUi.poc && g.poc !== poc) continue;
    const iss = g.iss.filter((x) => !DvUi.off[x.k]);
    if (iss.length) out.push(Object.assign({}, g, { iss }));
  }
  return out;
}

/* ---------------- Excel ---------------- */

async function dvDownload(res) {
  const rows = dvVisible(res);
  const lvlWord = { red: "Not vetted", amber: "Check", info: "Info" };
  const head = ["TTI POC", "Request", "Status", "Trip date", "Severity", "Issues", "Vendor in ATLAS", "Company on the sheet",
    "Driver in ATLAS", "Driver on the sheet", "Vehicle in ATLAS", "Vehicle on the sheet", "Lines"];
  const widths = [22, 24, 18, 11, 11, 70, 38, 38, 26, 26, 30, 34, 7];
  const ser = (d) => (d ? { v: Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 864e5), s: MG_ST.date } : "");
  const issText = (g) => g.iss.map((x) => `${DV_KIND[x.k].label}${x.text ? ": " + x.text : ""}`).join("\n");
  const heights = {};
  const data = rows.map((g, i) => {
    const t = issText(g);
    const ht = typeof mgRowHt === "function" ? mgRowHt(t, 80) : 0;
    if (ht) heights[i + 2] = ht;
    return [g.poc || "(no TTI POC)", g.id, g.status, ser(g.date), lvlWord[DV_KIND[g.iss[0].k].lvl], { v: t, s: MG_ST.wrap },
      g.vendor, g.vendSheet, g.driver, g.drvSheet, g.vehicle, g.vehSheet, { v: g.n }];
  });
  const sheets = [{ name: "Discrepancies", table: "Discrepancies", head, widths, rows: data, heights }];
  sheets.push({
    name: "Unvetted drivers", table: "Unvetted_drivers",
    head: ["Driver in ATLAS", "Vendor in ATLAS", "Vendor on the sheet?", "Requests", "Request numbers", "Lines", "Latest trip", "TTI POCs"],
    widths: [30, 40, 12, 10, 60, 7, 12, 40],
    rows: res.drivers.map((u) => [u.driver, u.vendor, u.vendorOk ? "Yes" : "No", { v: u.reqs.size }, Array.from(u.reqs).join(", "),
      { v: u.lines }, ser(u.last), Array.from(u.pocs).join(", ")]),
  });
  sheets.push({
    name: "Vetting sheet as read", table: "Vetting_sheet",
    head: ["Tab", "Row", "Company", "Driver", "Vehicle", "Registration", "Licence expiry (as typed)", "Licence expiry (read as)", "Location"],
    widths: [14, 6, 38, 30, 30, 18, 16, 14, 24],
    rows: DvUi.sheet.entries.map((e) => [e.tab, { v: e.row }, e.company, e.driver, e.vehicle, e.plateText.trim(), e.expiryText,
      e.expiry && e.expiry.never ? "No expiry" : e.expiry && e.expiry.date ? ser(e.expiry.date) : "", e.city]),
  });
  const src = ["PLS", "IR"].map((s) => `${s}: ${DvUi.src[s] ? `${DvUi.src[s].from} (${DvUi.src[s].recs.toLocaleString()} requests)` : "not loaded"}`);
  const how = [
    ["Vetting sheet", `${DvUi.sheet.fileName} \u2014 ${DvUi.sheet.tabs.map((t) => `${t.name} (${t.n})`).join(", ")}`],
    ["ATLAS data", src.join("; ")],
    ["Requests checked", `${DvUi.inclClosed ? "All statuses" : "Every status except Cancelled and Draft"}; trips ${DvUi.from ? "from " + dvFmt(new Date(+DvUi.from.slice(0, 4), +DvUi.from.slice(5, 7) - 1, +DvUi.from.slice(8, 10))) : "of any date"} (the line's From Date, else the request's Start Date).`],
    ["Filters on this export", `${DvUi.poc ? `TTI POC: ${DvUi.poc === "__none__" ? "(none)" : DvUi.poc}. ` : ""}${DV_KINDS.filter((x) => DvUi.off[x.k]).map((x) => x.label).join(", ") ? "Left out: " + DV_KINDS.filter((x) => DvUi.off[x.k]).map((x) => x.label).join(", ") : "Every issue type included."}`],
    ["What's read in ATLAS", "Every Ground Transportation List line on the PLS and IR requests: Vendor Name, Driver Name, Vehicle Make/Model, Vehicle Tag Number, From Date."],
    ["Vendor", "Matches the sheet's Company Name ignoring capitals, punctuation, accents, \"&\" vs \"and\", legal endings (LLC, Ltd, SRL\u2026) and notes in brackets such as (Georgia). A company named in the sheet's Employee/Contractor column (a subcontractor's client) counts too. Close spellings are flagged \"Vendor spelled differently\"."],
    ["Driver", "Looked for among the vendor's drivers first, then anywhere on the sheet. Same person = same names in any order, accents ignored, extra middle names allowed (\"Prince Vargas\" = \"Prince Reynold Vargas\"). Spelled differently = small typos or short forms (\"Alex\" / \"Alexandru\", \"Giorgi\" / \"George\"). Only part matches = the sheet (or ATLAS) has a single name that matches one of the other's. Several drivers in one cell (\"A & B\", \"A / B\") are checked one by one. TBD / blank = \"No driver named in ATLAS\"."],
    ["Vehicle", "Matched by plate (Vehicle Tag Number vs Registration #), spaces and dashes ignored, Cyrillic look-alike letters read as Latin. A plate one character off a sheet plate is flagged as a probable typo. Make / model is compared only when the plate matches."],
    ["Licence", "When the sheet has the matched driver's licence expiry date and it's before the trip date. Dates the sheet types as dd/mm or mm/dd are read whichever way is valid; when both are, the later date is used."],
    ["Severity", "Not vetted = driver, vendor or vehicle not on the sheet, or licence expired. Check = probably the same but named differently, or a driver not named. Info = worth knowing."],
  ];
  sheets.push({ name: "How checked", table: "How_checked", head: ["Item", "How"], widths: [22, 120], rows: how.map(([a, b]) => [a, { v: b, s: MG_ST.wrap }]),
    heights: Object.fromEntries(how.map(([, b], i) => [i + 2, typeof mgRowHt === "function" ? mgRowHt(b, 130) : 0]).filter(([, h]) => h)) });
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  const name = `Driver Vetting Check_${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}.xlsx`;
  pmrDownloadXlsxB64(await mgXlsxB64(sheets), name);
  return name;
}

/* ---------------- Workspace UI ---------------- */

const DV_CSS = `
.dv-src{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:12px 0 0}
.dv-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);border-radius:999px;padding:2px 9px;font-size:11.5px;color:var(--steel);background:var(--card)}
.dv-chip.on{color:var(--ink)}
.dv-chip.on::before{content:"\\2713";color:var(--cleared);font-weight:700}
.dv-chip.bad{border-color:var(--warn);color:var(--warn)}
.dv-src .btn.icon{padding:4px 7px;margin-left:2px}
.dv-stats{display:flex;flex-wrap:wrap;gap:10px;margin:20px 0 0}
.dv-stat{border:1px solid var(--line);border-radius:10px;padding:8px 14px;min-width:130px;background:var(--card)}
.dv-stat b{display:block;font:650 18px/1.25 Inter,"Segoe UI",system-ui,sans-serif;color:var(--ink)}
.dv-stat.red b{color:var(--warn)}
.dv-stat span{font-size:11px;color:var(--steel)}
.dv-bar{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:16px 0 12px;font-size:12px}
.dv-bar label{display:inline-flex;align-items:center;gap:6px;color:var(--steel)}
.dv-bar select,.dv-bar input[type=date]{font:inherit;font-size:12px;padding:3px 6px;border:1px solid var(--line);border-radius:7px;background:var(--card);color:var(--ink)}
.dv-bar input[type=checkbox]{accent-color:#1e5aa8}
.dv-right{margin-left:auto;display:inline-flex;gap:10px;align-items:center}
.dv-dd{position:relative}
.dv-dd summary{list-style:none;cursor:pointer;border:1px solid var(--line);border-radius:7px;padding:3px 9px;background:var(--card);color:var(--ink);user-select:none}
.dv-dd summary::-webkit-details-marker{display:none}
.dv-dd summary::after{content:" \\25BE";color:var(--steel)}
.dv-dd[open] summary{border-color:#1e5aa8}
.dv-pop{position:absolute;z-index:20;top:calc(100% + 4px);left:0;min-width:310px;background:var(--card);border:1px solid var(--line);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.12);padding:6px 0}
.dv-pop h5{margin:8px 14px 2px;font:650 10.5px/1.3 Inter,"Segoe UI",system-ui,sans-serif;letter-spacing:.05em;text-transform:uppercase;color:var(--steel)}
.dv-pop label{display:flex;align-items:center;gap:8px;padding:4px 14px;color:var(--ink);cursor:pointer;white-space:nowrap}
.dv-pop label input{margin:0}
.dv-pop label b{padding-left:16px}
.dv-pop label:hover{background:color-mix(in srgb,var(--ink) 4%,var(--card))}
.dv-pop label b{margin-left:auto;font:500 11px var(--mono);color:var(--steel)}
.dv-pop .dv-all{display:flex;gap:14px;border-top:1px solid var(--line);margin-top:6px;padding:7px 14px 2px}
.dv-pop .dv-all button{border:0;background:none;padding:0;color:#1e5aa8;font:inherit;font-size:11.5px;cursor:pointer}
.dv-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none}
.dv-dot.red{background:var(--warn)} .dv-dot.amber{background:#D8A200} .dv-dot.info{background:#9AA6B2}
.dv-view{display:inline-flex;border:1px solid var(--line);border-radius:7px;overflow:hidden}
.dv-view button{border:0;background:var(--card);color:var(--steel);padding:4px 11px;font:inherit;font-size:12px;cursor:pointer}
.dv-view button.on{background:color-mix(in srgb,#1e5aa8 10%,var(--card));color:#1e5aa8;font-weight:600}
.scrollwrap.dv-wrap{max-height:calc(100vh - 290px);min-height:320px;border:1px solid var(--line);border-radius:10px}
table.dv-tbl{font-size:12px}
table.dv-tbl th{z-index:2}
table.dv-tbl td{padding:11px 12px;line-height:1.45}
table.dv-tbl tbody tr:hover td{background:color-mix(in srgb,var(--ink) 2.5%,var(--card))}
table.dv-tbl .nw{white-space:nowrap}
table.dv-tbl .dv-iss{margin:0;padding:0;list-style:none}
table.dv-tbl .dv-iss li{display:flex;gap:7px;align-items:baseline;margin:0 0 4px}
table.dv-tbl .dv-iss li:last-child{margin:0}
table.dv-tbl .dv-iss .dv-dot{transform:translateY(-1px)}
table.dv-tbl .dv-iss li > div{white-space:nowrap}
table.dv-tbl .dv-iss small{display:block;color:var(--steel);font-size:11px;white-space:normal;max-width:260px}
table.dv-tbl .dv-sub{color:var(--steel);font-size:11px;margin-top:2px}
`;
let dvDocWired = false;

function renderDrvVetWorkspace(container) {
  const res = dvCompute();
  const have = { sheet: !!DvUi.sheet, PLS: !!DvUi.src.PLS, IR: !!DvUi.src.IR };
  const chip = (label, on, tip, bad) => `<span class="dv-chip ${on ? "on" : ""} ${bad ? "bad" : ""}" title="${esc(tip)}">${esc(label)}</span>`;
  const srcTip = (s) => {
    const x = DvUi.src[s], notes = DvUi.pull.notes[s] || [];
    if (x) return `${x.recs.toLocaleString()} ${s} requests, ${x.lines.length.toLocaleString()} ground transportation lines \u2014 from ${x.from}.${notes.length ? " " + notes.join(" ") : ""}`;
    if (DvUi.pull.busy) return `Pulling the ${s} UDQ from ATLAS\u2026`;
    return notes.length ? notes.join(" ") + ` Drop the ${s} UDQ export in the box.` : `Not loaded \u2014 drop the ${s} UDQ export in the box.`;
  };
  const sheetTip = DvUi.sheet
    ? `${DvUi.sheet.fileName}: ${DvUi.sheet.tabs.map((t) => `${t.name} (${t.n})`).join(", ")}${DvUi.sheet.skipped.length ? ` \u00b7 no driver list found on: ${DvUi.sheet.skipped.join(", ")}` : ""}. Kept for this session only.`
    : "Drop the latest Drivers Vetting Sheet in the box.";
  const pulling = DvUi.pull.busy;
  const pocs = Array.from(new Set(res.rows.map((g) => g.poc))).sort((a, b) => (!a - !b) || a.localeCompare(b));
  if (DvUi.poc && !pocs.some((p) => (p || "__none__") === DvUi.poc)) DvUi.poc = "";
  const panel = el(`
    <div class="panel">
      <style>${DV_CSS}</style>
      <header><h2>Driver Vetting Check</h2><span class="count">General Tools</span></header>
      <div class="body">
        <div class="note">Checks every driver, vendor and vehicle on the PLS and IR Ground Transportation Lists against the Driver Safety Program
          spreadsheet and lists every discrepancy \u2014 first of all, drivers in ATLAS who aren't on the sheet. The sheet is read by its column
          names on every tab, so it can change layout. PLS and IR pull from ATLAS (the driver-vetting UDQs in Settings first, then the normal
          PLS / IR UDQs); away from ATLAS, drop their exports in the box too.</div>
        <div class="dropzone compact" id="dvDrop" tabindex="0" role="button" aria-label="Load the Drivers Vetting Sheet">
          <div>
            <div class="dz-title">${DvUi.sheet ? "Drop a newer Drivers Vetting Sheet here" : "Drop the Drivers Vetting Sheet here"}</div>
            <div class="dz-sub">or click to browse (.xlsx) \u2014 PLS / IR UDQ exports can go here too</div>
          </div>
        </div>
        <input type="file" id="dvInput" accept=".xlsx,.xlsm,.xls" multiple class="hidden">
        <div class="dv-src">
          ${chip(DvUi.sheet ? `Vetting sheet \u00b7 ${DvUi.sheet.entries.length.toLocaleString()} entries` : "Vetting sheet", have.sheet, sheetTip)}
          ${chip(pulling && !have.PLS ? "PLS \u00b7 pulling\u2026" : have.PLS ? `PLS \u00b7 ${DvUi.src.PLS.recs.toLocaleString()}` : "PLS", have.PLS, srcTip("PLS"), !have.PLS && DvUi.pull.done)}
          ${chip(pulling && !have.IR ? "IR \u00b7 pulling\u2026" : have.IR ? `IR \u00b7 ${DvUi.src.IR.recs.toLocaleString()}` : "IR", have.IR, srcTip("IR"), !have.IR && DvUi.pull.done)}
          <button class="btn ghost icon" id="dvPull" type="button" title="${pulling ? "Pulling from ATLAS\u2026" : "Pull the PLS and IR UDQs from ATLAS again"}" aria-label="Refresh from ATLAS" ${pulling ? "disabled" : ""}>${typeof UI_REFRESH_SVG === "string" ? UI_REFRESH_SVG : "Refresh"}</button>
        </div>
        <div class="statusline ${DvUi.err ? "err" : ""}" id="dvStatus">${esc(DvUi.status)}</div>
        <div id="dvOut"></div>
      </div>
    </div>`);
  container.appendChild(panel);

  const drop = panel.querySelector("#dvDrop"), input = panel.querySelector("#dvInput");
  drop.addEventListener("click", () => input.click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  input.addEventListener("change", () => { dvIngest(input.files); input.value = ""; });
  panel.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("dragover"); });
  panel.addEventListener("dragleave", (e) => { if (!panel.contains(e.relatedTarget)) drop.classList.remove("dragover"); });
  panel.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("dragover"); dvIngest(e.dataTransfer && e.dataTransfer.files); });
  panel.querySelector("#dvPull").addEventListener("click", () => dvPull(true));

  const out = panel.querySelector("#dvOut");
  if (!DvUi.sheet || !(have.PLS || have.IR)) {
    out.innerHTML = `<p class="hint">${!DvUi.sheet ? "Drop the latest Drivers Vetting Sheet above to run the check." : pulling ? "Pulling the PLS and IR UDQs from ATLAS\u2026" : "Needs the PLS and / or IR UDQ \u2014 drop their exports above, or Refresh from ATLAS."}</p>`;
    if (!DvUi.pull.done && !pulling) dvPull(false);
    return;
  }
  const vis = dvVisible(res);
  const pocSel = DvUi.poc === "__none__" ? "" : DvUi.poc;
  const cnt = {};
  for (const g of res.rows) if (!DvUi.poc || g.poc === pocSel) for (const k of new Set(g.iss.map((x) => x.k))) cnt[k] = (cnt[k] || 0) + 1;
  const kinds = DV_KINDS.filter((x) => cnt[x.k]);
  const pocOpts = pocs.map((p) => `<option value="${esc(p || "__none__")}" ${(p || "__none__") === DvUi.poc ? "selected" : ""}>${esc(p || "(no TTI POC)")}</option>`).join("");
  const unvReqs = new Set(res.rows.filter((g) => g.iss.some((x) => x.k === "nodrv")).map((g) => g.id)).size;
  const kOn = kinds.filter((x) => !DvUi.off[x.k]).length;
  const grp = { red: "Not vetted", amber: "Check", info: "Worth knowing" };
  const kindsPop = ["red", "amber", "info"].map((lvl) => {
    const ks = kinds.filter((x) => x.lvl === lvl);
    return ks.length ? `<h5>${grp[lvl]}</h5>${ks.map((x) => `<label><input type="checkbox" data-k="${x.k}" ${DvUi.off[x.k] ? "" : "checked"}><span class="dv-dot ${lvl}"></span>${esc(x.label)}<b>${cnt[x.k].toLocaleString()}</b></label>`).join("")}` : "";
  }).join("");
  const stat = (n, label, tip, cls) => `<div class="dv-stat ${cls || ""}" title="${esc(tip)}"><b>${n.toLocaleString()}</b><span>${esc(label)}</span></div>`;
  out.appendChild(el(`<div>
    <div class="dv-stats">
      ${stat(res.drivers.length, "Drivers not on the sheet", `Named in ATLAS but not on the vetting sheet \u2014 on ${unvReqs.toLocaleString()} request${unvReqs === 1 ? "" : "s"}`, "red")}
      ${stat(res.rows.length, "Lines to check", "Request + vendor + driver + vehicle combinations with at least one issue")}
      ${stat(res.reqs.size, "Requests checked", `${res.lines.toLocaleString()} ground transportation lines`)}
    </div>
    <div class="dv-bar">
      <label>Trips from <input type="date" id="dvFrom" value="${esc(DvUi.from)}"></label>
      <label>TTI POC <select id="dvPoc"><option value="">All</option>${pocOpts}</select></label>
      <details class="dv-dd" ${DvUi.kindsOpen ? "open" : ""}><summary>Issue types${kOn < kinds.length ? ` \u00b7 ${kOn} of ${kinds.length}` : ""}</summary>
        <div class="dv-pop">${kindsPop}<div class="dv-all"><button type="button" data-all="1">Show all</button><button type="button" data-all="red">Not vetted only</button></div></div></details>
      <label><input type="checkbox" id="dvClosed" ${DvUi.inclClosed ? "checked" : ""}> Include cancelled &amp; draft</label>
      <span class="dv-right">
        <span class="dv-view" role="group" aria-label="View"><button type="button" data-v="req" class="${DvUi.view === "req" ? "on" : ""}">By request</button><button type="button" data-v="drv" class="${DvUi.view === "drv" ? "on" : ""}">Unvetted drivers</button></span>
        <button class="btn primary" id="dvDl" type="button" ${res.rows.length ? "" : "disabled"}>Export to Excel</button>
      </span>
    </div>
  </div>`));
  if (DvUi.view === "drv") {
    const list = res.drivers.filter((u) => !DvUi.poc || u.pocs.has(DvUi.poc === "__none__" ? "" : DvUi.poc) || (DvUi.poc === "__none__" && !u.pocs.size));
    const shown = list.slice(0, DV_LIST_MAX);
    out.appendChild(el(`<div class="scrollwrap dv-wrap"><table class="data dv-tbl"><thead><tr><th>Driver in ATLAS</th><th>Vendor in ATLAS</th><th class="num">Requests</th><th class="num">Lines</th><th>Latest trip</th><th>Requests</th></tr></thead><tbody>
      ${shown.map((u) => `<tr><td>${esc(u.driver)}</td><td>${esc(u.vendor)}${u.vendorOk ? "" : `<div class="dv-sub">Not on the sheet</div>`}</td><td class="num">${u.reqs.size}</td><td class="num">${u.lines}</td><td class="nw">${esc(dvFmt(u.last))}</td><td class="dv-sub">${esc(Array.from(u.reqs).slice(0, 6).join(", "))}${u.reqs.size > 6 ? ` +${u.reqs.size - 6}` : ""}</td></tr>`).join("") || `<tr><td colspan="6">Every named driver is on the vetting sheet.</td></tr>`}
    </tbody></table></div>`));
    if (list.length > shown.length) out.appendChild(el(`<p class="hint">Showing the first ${DV_LIST_MAX} of ${list.length.toLocaleString()} \u2014 export to Excel for all of them.</p>`));
  } else {
    const shown = vis.slice(0, DV_LIST_MAX);
    out.appendChild(el(`<div class="scrollwrap dv-wrap"><table class="data dv-tbl"><thead><tr><th>Request</th><th>Trip</th><th>Vendor</th><th>Driver</th><th>Vehicle</th><th>Issues</th></tr></thead><tbody>
      ${shown.map((g) => `<tr>
        <td class="nw"><strong>${esc(g.id)}</strong><div class="dv-sub">${esc(g.status)}</div>${g.poc ? `<div class="dv-sub">${esc(g.poc)}</div>` : ""}</td>
        <td class="nw">${esc(dvFmt(g.date))}${g.n > 1 ? `<div class="dv-sub">${g.n} lines</div>` : ""}</td>
        <td>${esc(g.vendor)}${g.vendSheet && dvFold(g.vendSheet) !== dvFold(g.vendor) ? `<div class="dv-sub">Sheet: ${esc(g.vendSheet)}</div>` : ""}</td>
        <td>${esc(g.driver)}${g.drvSheet && dvFold(g.drvSheet) !== dvFold(g.driver) ? `<div class="dv-sub">Sheet: ${esc(g.drvSheet)}</div>` : ""}</td>
        <td>${esc(g.vehicle)}${g.vehSheet ? `<div class="dv-sub">Sheet: ${esc(g.vehSheet)}</div>` : ""}</td>
        <td><ul class="dv-iss">${g.iss.map((x) => `<li${x.text && !DV_SHOW_TEXT.has(x.k) ? ` title="${esc(x.text)}"` : ""}><span class="dv-dot ${DV_KIND[x.k].lvl}"></span><div>${esc(DV_KIND[x.k].label)}${x.text && DV_SHOW_TEXT.has(x.k) ? `<small>${esc(x.text)}</small>` : ""}</div></li>`).join("")}</ul></td>
      </tr>`).join("") || `<tr><td colspan="6">Nothing to show with these filters.</td></tr>`}
    </tbody></table></div>`));
    if (vis.length > shown.length) out.appendChild(el(`<p class="hint">Showing the first ${DV_LIST_MAX} of ${vis.length.toLocaleString()} \u2014 export to Excel for all of them.</p>`));
  }
  out.querySelector("#dvFrom").addEventListener("change", (e) => { DvUi.from = e.target.value || ""; dvRedraw(); });
  out.querySelector("#dvClosed").addEventListener("change", (e) => { DvUi.inclClosed = e.target.checked; dvRedraw(); });
  out.querySelector("#dvPoc").addEventListener("change", (e) => { DvUi.poc = e.target.value; dvRedraw(); });
  out.querySelectorAll(".dv-view button").forEach((b) => b.addEventListener("click", () => { DvUi.view = b.dataset.v; dvRedraw(); }));
  const dd = out.querySelector(".dv-dd");
  dd.addEventListener("toggle", () => { DvUi.kindsOpen = dd.open; });
  dd.querySelectorAll("input[data-k]").forEach((c) => c.addEventListener("change", () => { DvUi.off[c.dataset.k] = !c.checked; dvRedraw(); }));
  dd.querySelectorAll("button[data-all]").forEach((b) => b.addEventListener("click", () => {
    DvUi.off = {};
    if (b.dataset.all === "red") DV_KINDS.forEach((x) => { if (x.lvl !== "red") DvUi.off[x.k] = true; });
    dvRedraw();
  }));
  if (!dvDocWired) {       // a click anywhere else closes the Issue types drop-down
    dvDocWired = true;
    document.addEventListener("click", (e) => {
      const d = document.querySelector(".dv-dd[open]");
      if (d && !d.contains(e.target)) { d.open = false; DvUi.kindsOpen = false; }
    });
  }
  out.querySelector("#dvDl").addEventListener("click", async () => {
    const st = panel.querySelector("#dvStatus");
    try { st.classList.remove("err"); st.textContent = `Downloaded ${await dvDownload(res)}`; }
    catch (e) { console.error(e); st.classList.add("err"); st.textContent = e.message || String(e); }
  });
}
