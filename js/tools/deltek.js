/* =========================================================================
   ATLAS Utility Web — tools/deltek.js
   Deltek PO export: a Property (PR) request as the .xlsx the purchasing team
   copies into Deltek CostPoint's Manage Purchase Orders — the PO header table
   (rows 1–2) and the Lines table (header row 4, one line per inventory item
   from row 5).

   PO header (row 2): Type, Buyer (picker), Order Date (date picker), PO Status
   (picker), Project (the request's Charge Code), Account, Organization
   (CONUS / OCONUS, must be chosen), Ship ID, Taxable Status, Print Buyer
   Signature (False).
   Each line: PO Line (1, 2, 3…), Status (picker, per line), Item, Description,
   U/M, Due / Desired / Order / Original Due Date (the picked date), Quantity,
   Gross Unit Cost, Ship ID, Ord Ref Type, Notes. Fixed values and picker
   choices live in constants.js (DELTEK_*).
     U/M             = Unit Of Measure Ordered, else Unit Of Measure Requested,
                       through DELTEK_UM_MAP / DELTEK_UM_AS_EA
     Quantity        = Quantity Ordered, else Quantity Requested (number)
     Gross Unit Cost = Value(USD) — a unit price (number)
     Notes           = Description (full text, trimmed)
   Rows with no Description are skipped; zero-value rows are kept.

   Reads AppState.grid by header name (udq.js helpers), so a dropped PR export
   and a PR fetched from ATLAS (json_udq.js atlasPropertyRecordToGrid — JSON
   fields ChargeCode, description, qtyOrdered, qtyRequested,
   unitOfMeasureOrderedText, unitOfMeasureText, valueUsd) read the same way.

   One PR can become several POs (one per vendor): ATLAS puts the PO's number
   in each line's "PR Group #" once the line is assigned to a PO.
   Workbook tabs: "PO Header" (header labels row 1, then one row per PO in tab
   order — row 2 = the first PO tab; none for "No PO Group"), then one tab per PR
   Group # ("PO Group 1", …; Lines headers in row 1, lines from row 2, PO Line
   restarting at 1). Lines with no PR Group # go on a "No PO Group" tab; a
   request with no PR Group # column gets a single "PO Lines" tab.

   Output: the embedded template (deltek_template.js — CostPoint's PO header
   headers in row 1, Lines headers in row 4) edited at the XML level with
   JSZip, like the CoreIMS / IPC / PL tools. Target columns are found by
   reading those header rows.
   ========================================================================= */

/* UDQ inventory headers to try, first present wins. */
const DELTEK_SOURCES = {
  desc:   ["Description"],
  qtyOrd: ["Quantity Ordered"],
  qtyReq: ["Quantity Requested"],
  umOrd:  ["Unit Of Measure Ordered"],
  umReq:  ["Unit Of Measure Requested"],
  value:  ["Value(USD)", "Value (USD)"],
  group:  ["PR Group #", "PR Group#"],
};
/* Sources that must exist for the export (the "Ordered" pair may be absent). */
const DELTEK_REQUIRED = ["desc", "qtyReq", "umReq", "value"];

/* CostPoint's U/M code is at most 3 characters (PO_LN.PO_LN_UM_CD, Character 3
   in the Import Purchase Orders preprocessor's PO Line record format). */
const DELTEK_UM_MAX = 3;

/* Template layout: PO header headers in row 1 (values row 2); Lines headers in
   row 4 (lines from row 5). */
const DELTEK_HDR_ROW = 1;
const DELTEK_LINES_HDR_ROW = 4;
const DELTEK_DATE_STYLE = 2;   // template cellXfs index with a date format (m/d/yyyy)

/** Unit price / quantity text -> number, or null when blank. */
function _deltekNum(v) {
  const s = norm(v);
  if (!s) return null;
  return toFloat(s);
}

function deltekBuildModel(grid) {
  const shipMap = buildHeaderMap(grid, SHIP_HDR_ROW);
  const invMap = buildHeaderMap(grid, inventoryHeaderRow(grid));
  const startRow = inventoryStartRow(grid);
  const endRow = inventoryEndRow(grid);
  const wmtr = shipValue(grid, shipMap, "WMTR Number");
  const chargeCode = shipValue(grid, shipMap, "Charge Code");
  const ttiPoc = shipValue(grid, shipMap, "TTI POC Name");

  const cols = {};
  for (const [key, names] of Object.entries(DELTEK_SOURCES)) {
    for (const name of names) {
      const c = invMap[normWs(name)];
      if (c) { cols[key] = c; break; }
    }
  }
  const missing = DELTEK_REQUIRED.filter((k) => !cols[k]).map((k) => DELTEK_SOURCES[k][0]);

  const lines = [];
  const fell = { qty: 0, um: 0 };
  let blankQty = 0;
  const unmapped = new Set();
  const tooLong = new Set();
  const asEa = {};   // ATLAS unit -> lines sent as EA
  if (!missing.length) {
    const cell = (r, key) => (cols[key] ? gridCell(grid, r, cols[key]) : "");
    for (let r = startRow; r <= endRow; r++) {
      const notes = String(cell(r, "desc")).trim();
      if (!notes) continue;

      let qty = _deltekNum(cell(r, "qtyOrd"));
      if (qty === null) { qty = _deltekNum(cell(r, "qtyReq")); fell.qty++; }
      if (qty === null) blankQty++;

      let umRaw = String(cell(r, "umOrd")).trim();
      if (!umRaw) { umRaw = String(cell(r, "umReq")).trim(); fell.um++; }
      const umKey = umRaw.toUpperCase();
      let um = "";
      if (umKey) {
        if (Object.prototype.hasOwnProperty.call(DELTEK_UM_MAP, umKey)) um = DELTEK_UM_MAP[umKey];
        else if (DELTEK_UM_AS_EA.indexOf(umKey) !== -1) { um = "EA"; asEa[umRaw] = (asEa[umRaw] || 0) + 1; }
        else { um = umKey; unmapped.add(umKey); }
        if (um.length > DELTEK_UM_MAX) tooLong.add(um);
      }

      const cost = _deltekNum(cell(r, "value"));
      const ext = qty !== null && cost !== null ? roundHalfUp(qty * cost, 2) : null;
      const group = String(cell(r, "group")).trim();
      lines.push({ row: r, i: lines.length, group, item: DELTEK_DEFAULT_ITEM, umRaw, um, qty, cost, ext, notes });
    }
  }
  const total = roundHalfUp(lines.reduce((a, l) => a + (l.ext || 0), 0), 2);

  // One PO per PR Group # (numeric order; blank last). The PR Inventory List has
  // no line-number column: each PO's lines number 1, 2, 3… in request order.
  const byGroup = new Map();
  for (const l of lines) {
    if (!byGroup.has(l.group)) byGroup.set(l.group, []);
    byGroup.get(l.group).push(l);
  }
  const keys = Array.from(byGroup.keys()).sort((a, b) =>
    (a === "") - (b === "") || a.localeCompare(b, "en", { numeric: true }));
  const groups = keys.map((key) => {
    const gl = byGroup.get(key);
    gl.forEach((l, n) => { l.lineNo = n + 1; });
    const name = !cols.group ? "PO Lines" : key ? `PO Group ${key}` : "No PO Group";
    return { key, name, lines: gl, total: roundHalfUp(gl.reduce((a, l) => a + (l.ext || 0), 0), 2) };
  });
  const unassigned = cols.group ? (byGroup.get("") || []).length : 0;

  return {
    wmtr, wmtr_last5: wmtrLast5(wmtr), chargeCode, ttiPoc, cols, missing, lines, total, groups, unassigned,
    fell, blankQty, unmapped: Array.from(unmapped).sort(), tooLong: Array.from(tooLong).sort(), asEa,
  };
}

/** Plain-English notices for the panel (non-blocking). */
function deltekNotices(model) {
  const out = [];
  const n = (k) => `${k} line${k === 1 ? "" : "s"}`;
  if (!model.chargeCode) out.push("No Charge Code on this request — the PO header's Project is left blank.");
  if (!model.missing.length && !model.cols.group) out.push("No PR Group # column on this request — every line goes on one PO Lines tab.");
  if (model.unassigned) out.push(`No PR Group # on ${n(model.unassigned)} — not assigned to a PO yet; ${model.unassigned === 1 ? "it goes" : "they go"} on the "No PO Group" tab.`);
  if (model.fell.qty) out.push(`Qty Ordered blank on ${n(model.fell.qty)} — used Qty Requested.`);
  if (model.fell.um) out.push(`U/M Ordered blank on ${n(model.fell.um)} — used U/M Requested.`);
  if (model.blankQty) out.push(`No quantity at all on ${n(model.blankQty)} — CostPoint will reject ${model.blankQty === 1 ? "it" : "them"}; fill the quantity in ATLAS first.`);
  const ea = Object.keys(model.asEa).sort();
  if (ea.length) out.push(`No CostPoint U/M for ${ea.map((u) => `${u} (${n(model.asEa[u])})`).join(", ")} — sent as EA.`);
  if (model.tooLong.length) out.push(`U/M too long for CostPoint (${DELTEK_UM_MAX} characters max): ${model.tooLong.join(", ")} — CostPoint will reject these lines until they're mapped to a CostPoint code.`);
  const shortUnmapped = model.unmapped.filter((u) => model.tooLong.indexOf(u) === -1);
  if (shortUnmapped.length) out.push(`U/M not mapped: ${shortUnmapped.join(", ")} — exported as shown; check they're valid CostPoint U/M codes.`);
  return out;
}

/* ---- Workbook writer: edit the template's sheet XML with JSZip ---- */

function _deltekXmlEsc(s) {
  return String(s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function _deltekXmlUnesc(s) {
  return String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function _deltekColIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** The XML of template row `r`, or "". */
function _deltekRowXml(sheetXml, r) {
  const m = sheetXml.match(new RegExp(`<row r="${r}"[^>]*>[\\s\\S]*?<\\/row>`));
  return m ? m[0] : "";
}

/** {normalized header -> column letters} from template row `r` (inline or shared strings; first wins). */
function _deltekHeaderLetters(sheetXml, shared, r) {
  const map = {};
  const rowXml = _deltekRowXml(sheetXml, r);
  const cRe = new RegExp(`<c r="([A-Z]+)${r}"([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/c>)`, "g");
  let m;
  while ((m = cRe.exec(rowXml)) !== null) {
    const body = m[3] || "";
    let text = "";
    if (/t="s"/.test(m[2])) {
      const v = body.match(/<v>(\d+)<\/v>/);
      text = v ? (shared[parseInt(v[1], 10)] || "") : "";
    } else {
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
      let t;
      while ((t = tRe.exec(body)) !== null) text += _deltekXmlUnesc(t[1]);
    }
    const key = normWs(text);
    if (key && map[key] === undefined) map[key] = m[1];
  }
  return map;
}

/** "YYYY-MM-DD" -> Excel date serial number. */
function _deltekDateSerial(iso) {
  const [y, mo, d] = String(iso).split("-").map(Number);
  return Date.UTC(y, mo - 1, d) / 86400000 + 25569;
}

/** One sheet row from [[header, value, kind]] (kind "s" text, "n" number, "d" date). */
function _deltekRow(r, letters, fields, where) {
  const missing = fields.map(([h]) => h).filter((h) => letters[normWs(h)] === undefined);
  if (missing.length) throw new Error(`Missing CostPoint template header(s) in the ${where}: ` + missing.join(", "));
  const cells = fields
    .filter(([, v]) => v !== "" && v !== null && v !== undefined)
    .map(([h, v, kind]) => ({ col: letters[normWs(h)], v, kind }))
    .sort((a, b) => _deltekColIndex(a.col) - _deltekColIndex(b.col));
  let cx = "";
  for (const c of cells) {
    const ref = c.col + r;
    if (c.kind === "n") cx += `<c r="${ref}"><v>${c.v}</v></c>`;
    else if (c.kind === "d") cx += `<c r="${ref}" s="${DELTEK_DATE_STYLE}"><v>${_deltekDateSerial(c.v)}</v></c>`;
    else cx += `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${_deltekXmlEsc(c.v).replace(/\r?\n/g, "&#10;")}</t></is></c>`;
  }
  return `<row r="${r}">${cx}</row>`;
}

/* opts: { date "YYYY-MM-DD", buyer (code), poStatus, lineStatus(i) -> status, region "CONUS"|"OCONUS" } */
async function deltekWriteWorkbook(model, opts) {
  if (model.missing.length) throw new Error("UDQ is missing inventory column(s): " + model.missing.join(", "));
  if (!DELTEK_ORGS[opts.region]) throw new Error("Choose CONUS or OCONUS first.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date || "")) throw new Error("Pick a date first.");

  const bin = atob(DELTEK_TEMPLATE_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const zip = await JSZip.loadAsync(bytes);

  const SHEET_PATH = "xl/worksheets/sheet1.xml";
  let sheetXml = await zip.file(SHEET_PATH).async("string");
  const ssFile = zip.file("xl/sharedStrings.xml");
  const shared = [];
  if (ssFile) {
    const siRe = /<si>([\s\S]*?)<\/si>/g;
    const ssXml = await ssFile.async("string");
    let m;
    while ((m = siRe.exec(ssXml)) !== null) {
      let parts = "";
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
      let t;
      while ((t = tRe.exec(m[1])) !== null) parts += t[1];
      shared.push(_deltekXmlUnesc(parts));
    }
  }

  const hdrLetters = _deltekHeaderLetters(sheetXml, shared, DELTEK_HDR_ROW);
  const lnLetters = _deltekHeaderLetters(sheetXml, shared, DELTEK_LINES_HDR_ROW);
  const dimM = sheetXml.match(/<dimension ref="A1:([A-Z]+)\d+"\/>/);
  const lastCol = dimM ? dimM[1] : "DN";

  // One PO header row per PO, in the same order as the PO tabs (row 2 = first PO tab).
  const hdrRowAt = (r) => _deltekRow(r, hdrLetters, [
    ["Type", DELTEK_PO_TYPE, "s"],
    ["Buyer", opts.buyer, "s"],
    ["Order Date", opts.date, "d"],
    ["PO Status", opts.poStatus, "s"],
    ["Project", model.chargeCode, "s"],
    ["Account", DELTEK_ACCOUNT, "s"],
    ["Organization", DELTEK_ORGS[opts.region], "s"],
    ["Ship ID", DELTEK_SHIP_ID, "s"],
    ["Taxable Status", DELTEK_TAXABLE_STATUS, "s"],
    ["Print Buyer Signature", DELTEK_PRINT_BUYER_SIGNATURE, "s"],
  ], "PO header");

  const lineRowsFor = (lines) => lines.map((l, n) =>
    _deltekRow(2 + n, lnLetters, [
      ["PO Line", l.lineNo, "n"],
      ["Status", opts.lineStatus(l.i), "s"],
      ["Item", l.item, "s"],
      ["Description", DELTEK_LINE_DESCRIPTION, "s"],
      ["U/M", l.um, "s"],
      ["Due Date", opts.date, "d"],
      ["Desired Date", opts.date, "d"],
      ["Order Date", opts.date, "d"],
      ["Original Due Date", opts.date, "d"],
      ["Quantity", l.qty, "n"],
      ["Gross Unit Cost", l.cost, "n"],
      ["Ship ID", DELTEK_SHIP_ID, "s"],
      ["Ord Ref Type", DELTEK_ORD_REF_TYPE, "s"],
      ["Notes", l.notes, "s"],
    ], "Lines table")).join("");

  // Tab 1 "PO Header": header labels (row 1) + one values row per PO. Then one tab per
  // PO (PR Group #): the template's Lines labels moved up to row 1, lines from row 2.
  const lnHdrRow = _deltekRowXml(sheetXml, DELTEK_LINES_HDR_ROW)
    .replace(`<row r="${DELTEK_LINES_HDR_ROW}"`, '<row r="1"')
    .replace(new RegExp(`(<c r="[A-Z]+)${DELTEK_LINES_HDR_ROW}"`, "g"), (m, c) => `${c}1"`);
  const lnLastCol = (lnHdrRow.match(/<c r="([A-Z]+)1"(?![\s\S]*<c r=)/) || [, lastCol])[1];
  const sheetWith = (rows, ref, selected) => sheetXml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, () => `<sheetData>${rows}</sheetData>`)
    .replace(/<dimension ref="A1:[A-Z]+\d+"\/>/, `<dimension ref="${ref}"/>`)
    .replace(/ tabSelected="1"/, selected ? ' tabSelected="1"' : "");
  // No header row for the "No PO Group" tab (always last): those lines aren't on a PO yet.
  const poCount = Math.max(1, model.groups.filter((g) => !(model.cols.group && g.key === "")).length);
  let hdrRows = "";
  for (let k = 0; k < poCount; k++) hdrRows += hdrRowAt(DELTEK_HDR_ROW + 1 + k);
  const tabs = [{ name: "PO Header", xml: sheetWith(_deltekRowXml(sheetXml, DELTEK_HDR_ROW) + hdrRows, `A1:${lastCol}${1 + poCount}`, true) }];
  const used = new Set(["po header"]);
  for (const g of model.groups) {
    // Excel tab names: ≤31 characters, none of []:*?/\ , unique (any case).
    const base = g.name.replace(/[\[\]:*?\/\\]/g, "-");
    let name = base.slice(0, 31);
    for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base.slice(0, 26)} (${k})`;
    used.add(name.toLowerCase());
    tabs.push({ name, xml: sheetWith(lnHdrRow + lineRowsFor(g.lines), `A1:${lnLastCol}${1 + g.lines.length}`, false) });
  }

  // Tab 1 reuses sheet1.xml; the rest are new parts sheet2.xml, sheet3.xml…
  zip.file(SHEET_PATH, tabs[0].xml);
  let wb = await zip.file("xl/workbook.xml").async("string");
  let wbRels = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  let types = await zip.file("[Content_Types].xml").async("string");
  wb = wb.replace(/<sheet name="[^"]*"/, `<sheet name="${_deltekXmlEsc(tabs[0].name)}"`);
  let sheetEls = "", relEls = "", typeEls = "";
  tabs.slice(1).forEach((t, k) => {
    const n = k + 2;
    zip.file(`xl/worksheets/sheet${n}.xml`, t.xml);
    sheetEls += `<sheet name="${_deltekXmlEsc(t.name)}" sheetId="${n}" r:id="rIdDk${n}"/>`;
    relEls += `<Relationship Id="rIdDk${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`;
    typeEls += `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  });
  zip.file("xl/workbook.xml", wb.replace("</sheets>", () => sheetEls + "</sheets>"));
  zip.file("xl/_rels/workbook.xml.rels", wbRels.replace("</Relationships>", () => relEls + "</Relationships>"));
  zip.file("[Content_Types].xml", types.replace("</Types>", () => typeEls + "</Types>"));
  // docProps/app.xml lists the tab names.
  const app = zip.file("docProps/app.xml");
  if (app) {
    const x = (await app.async("string"))
      .replace(/(<vt:lpstr>Worksheets<\/vt:lpstr><\/vt:variant><vt:variant><vt:i4>)\d+/, `$1${tabs.length}`)
      .replace(/<TitlesOfParts>[\s\S]*?<\/TitlesOfParts>/, () => `<TitlesOfParts><vt:vector size="${tabs.length}" baseType="lpstr">` +
        tabs.map((t) => `<vt:lpstr>${_deltekXmlEsc(t.name)}</vt:lpstr>`).join("") + `</vt:vector></TitlesOfParts>`);
    zip.file("docProps/app.xml", x);
  }

  // No stale calcChain (Excel offers a repair otherwise) — same as DD1149 / PL.
  if (zip.file("xl/calcChain.xml")) {
    zip.remove("xl/calcChain.xml");
    const ct = await zip.file("[Content_Types].xml").async("string");
    zip.file("[Content_Types].xml", ct.replace(/<Override PartName="\/xl\/calcChain\.xml"[^>]*\/>/, ""));
    const relsPath = "xl/_rels/workbook.xml.rels";
    const rels = await zip.file(relsPath).async("string");
    zip.file(relsPath, rels.replace(/<Relationship [^>]*Target="calcChain\.xml"[^>]*\/>/, ""));
  }
  return await zip.generateAsync({ type: "base64" });
}

/* ---- Panel ---- */

/** The DELTEK_BUYERS entry for the request's TTI POC (name match, any case/spacing), or null. */
function deltekBuyerForPoc(poc) {
  const k = normKey(poc);
  return (k && DELTEK_BUYERS.find((b) => normKey(b.name) === k)) || null;
}
function deltekBuyer(name) {
  return DELTEK_BUYERS.find((b) => b.name === name) || DELTEK_BUYERS[0];
}

/* Picker choices for the loaded request; reset when another request loads.
   buyer = a DELTEK_BUYERS name. perLine: line index -> status chosen in the
   table (else lineStatus). */
const DeltekUi = { key: null };
function deltekUiFor(model) {
  const key = `${AppState.fileName}|${model.wmtr}`;
  if (DeltekUi.key !== key) {
    Object.assign(DeltekUi, {
      key, date: todayISO(), buyer: (deltekBuyerForPoc(model.ttiPoc) || DELTEK_BUYERS[0]).name,
      poStatus: DELTEK_PO_STATUSES[0], lineStatus: DELTEK_LINE_STATUSES[0], perLine: {}, region: "",
    });
  }
  return DeltekUi;
}
function deltekOpts(ui) {
  return {
    date: ui.date, buyer: deltekBuyer(ui.buyer).code, poStatus: ui.poStatus, region: ui.region,
    lineStatus: (i) => ui.perLine[i] || ui.lineStatus,
  };
}
/** Buyer notes for the panel: TTI POC not on the list, chosen buyer has no code yet. */
function deltekBuyerNotices(model, ui) {
  const out = [];
  if (model.ttiPoc && !deltekBuyerForPoc(model.ttiPoc) && ui.buyer === DELTEK_BUYERS[0].name) {
    out.push(`TTI POC ${model.ttiPoc} isn't on the buyer list — defaulted to ${ui.buyer}; check the Buyer Name.`);
  }
  const b = deltekBuyer(ui.buyer);
  if (!b.code) out.push(`No Deltek buyer ID for ${b.name} yet — Buyer is left blank; enter it in CostPoint.`);
  return out;
}

function deltekModelForState() {
  return deltekBuildModel(AppState.grid || []);
}

function renderDeltekWorkspace(container) {
  const m = (AppState.data && AppState.data.meta) || {};
  const model = deltekModelForState();
  const ui = deltekUiFor(model);
  const opt = (list, cur) => list.map((v) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(v)}</option>`).join("");
  const panel = el(`
    <div class="panel">
      <header><h2>Deltek PO Lines</h2><span class="count">${esc(m.wmtr || "Property UDQ")}</span></header>
      <div class="body">
        <div class="note">
          Builds the CostPoint <b>Manage Purchase Orders</b> copy/paste workbook: the PO headers on the first tab
          (one row per PO, in tab order), then one tab of lines per PO (the inventory's <b>PR Group #</b>).
        </div>
        <div class="formgrid" style="margin-top:12px">
          <div class="field">
            <label for="dkDate">Date</label>
            <input type="date" id="dkDate" value="${esc(ui.date)}">
            <div class="hint">Every line's Due, Desired, Order and Original Due Date, and the PO's Order Date.</div>
          </div>
          <div class="field">
            <label for="dkBuyer">Buyer Name</label>
            <select id="dkBuyer">${DELTEK_BUYERS.map((b) => `<option value="${esc(b.name)}" ${b.name === ui.buyer ? "selected" : ""}>${esc(b.name)}${b.code ? " / " + esc(b.code) : " (no Deltek ID yet)"}</option>`).join("")}</select>
            <div class="hint">Defaults to the request's TTI POC${model.ttiPoc ? ` (${esc(model.ttiPoc)})` : ""}.</div>
          </div>
          <div class="field">
            <label for="dkPoStatus">PO Status</label>
            <select id="dkPoStatus">${opt(DELTEK_PO_STATUSES, ui.poStatus)}</select>
          </div>
          <div class="field">
            <label for="dkLineStatus">Line Status</label>
            <select id="dkLineStatus">${opt(DELTEK_LINE_STATUSES, ui.lineStatus)}</select>
            <div class="hint">Sets every line; change a single line in the table below.</div>
          </div>
          <div class="field span2">
            <label>Location</label>
            <div class="checkrow">
              ${Object.keys(DELTEK_ORGS).map((k) => `<label class="inline"><input type="radio" name="dkRegion" value="${k}" ${ui.region === k ? "checked" : ""}> ${k}</label>`).join("")}
            </div>
            <div class="hint" id="dkRegionHint"></div>
          </div>
        </div>
        <div class="btnrow">
          <button class="btn primary" id="dkGen">Generate Deltek Export</button>
          <span class="statusline" id="dkStatus"></span>
        </div>
        <div id="dkSummary" class="statusline"></div>
        <div id="dkNotices"></div>
        <div class="scrollwrap" style="margin-top:10px"><table class="data" id="dkTable"></table></div>
      </div>
    </div>`);
  container.appendChild(panel);
  panel.querySelector("#dkDate").addEventListener("change", (e) => { ui.date = e.target.value; updateDeltekPreview(); });
  panel.querySelector("#dkBuyer").addEventListener("change", (e) => { ui.buyer = e.target.value; updateDeltekPreview(); });
  panel.querySelector("#dkPoStatus").addEventListener("change", (e) => { ui.poStatus = e.target.value; updateDeltekPreview(); });
  panel.querySelector("#dkLineStatus").addEventListener("change", (e) => { ui.lineStatus = e.target.value; ui.perLine = {}; updateDeltekPreview(); });
  panel.querySelectorAll('input[name="dkRegion"]').forEach((r) =>
    r.addEventListener("change", (e) => { ui.region = e.target.value; updateDeltekPreview(); }));
  panel.querySelector("#dkTable").addEventListener("change", (e) => {
    const i = e.target && e.target.getAttribute("data-line");
    if (i !== null) { ui.perLine[i] = e.target.value; }
  });
  panel.querySelector("#dkGen").addEventListener("click", generateDeltek);
  updateDeltekPreview();
}

function updateDeltekPreview() {
  const model = deltekModelForState();
  const ui = deltekUiFor(model);
  const summary = document.getElementById("dkSummary");
  const gen = document.getElementById("dkGen");
  const blocked = model.missing.length ? `Cannot generate — the UDQ's Inventory List has no ${model.missing.join(", ")} column.`
    : !ui.region ? "Choose CONUS or OCONUS to generate."
    : !ui.date ? "Pick a date to generate." : "";
  if (gen) gen.disabled = !!blocked || !model.lines.length;
  const hint = document.getElementById("dkRegionHint");
  if (hint) hint.textContent = ui.region ? `Organization ${DELTEK_ORGS[ui.region]}` : "Required — choose one.";
  if (summary) {
    summary.classList.toggle("err", !!blocked);
    const fmtD = (iso) => (iso ? iso.slice(5, 7) + "/" + iso.slice(8, 10) + "/" + iso.slice(0, 4) : "—");
    summary.textContent = (blocked ? blocked + "\n" : "") +
      `${model.lines.length} line${model.lines.length === 1 ? "" : "s"} · extended total ${fmtMoney(model.total)}\n` +
      (model.cols.group && model.groups.length ? `Tabs: PO Header · ` + model.groups.map((g) =>
        `${g.name} (${g.lines.length} line${g.lines.length === 1 ? "" : "s"}, ${fmtMoney(g.total)})`).join(" · ") + "\n" : "") +
      `PO header: Buyer ${deltekBuyer(ui.buyer).code || "(blank)"} · Order Date ${fmtD(ui.date)} · PO Status ${ui.poStatus} · ` +
      `Project ${model.chargeCode || "—"} · Organization ${ui.region ? DELTEK_ORGS[ui.region] + " (" + ui.region + ")" : "—"}`;
  }
  const notes = document.getElementById("dkNotices");
  if (notes) {
    notes.innerHTML = deltekBuyerNotices(model, ui).concat(deltekNotices(model)).map((t) => `<div class="statusline warn">${esc(t)}</div>`).join("");
  }
  const tbl = document.getElementById("dkTable");
  if (tbl) {
    const num = (v, d) => (v === null ? "" : v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: Math.max(d, 4) }));
    const showGroup = !!model.cols.group;
    tbl.innerHTML = `<thead><tr>${showGroup ? "<th>PO Group</th>" : ""}<th>Line #</th><th>Status</th><th>Notes</th><th>U/M</th><th>Qty</th><th>Unit Cost</th><th>Extended</th></tr></thead><tbody>` +
      model.groups.reduce((a, g) => a.concat(g.lines), []).map((l) => {
        const i = l.i;
        const short = l.notes.length > 80 ? l.notes.slice(0, 80) + "…" : l.notes;
        const st = ui.perLine[i] || ui.lineStatus;
        return `<tr>${showGroup ? `<td>${esc(l.group || "—")}</td>` : ""}<td class="num">${l.lineNo}</td>` +
          `<td><select data-line="${i}">${DELTEK_LINE_STATUSES.map((s) => `<option ${s === st ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></td>` +
          `<td title="${esc(l.notes)}">${esc(short)}</td>` +
          `<td class="mono">${esc(l.um)}</td><td class="num">${num(l.qty, 0)}</td>` +
          `<td class="num">${num(l.cost, 2)}</td><td class="num">${num(l.ext, 2)}</td></tr>`;
      }).join("") + `</tbody>`;
  }
}

async function generateDeltek() {
  if (typeof atlasGenerateGate === "function" && !atlasGenerateGate("deltek", generateDeltek)) return;
  const status = document.getElementById("dkStatus");
  status.classList.remove("err");
  status.textContent = "Generating…";
  try {
    const model = deltekModelForState();
    const outB64 = await deltekWriteWorkbook(model, deltekOpts(deltekUiFor(model)));
    const fname = (model.wmtr_last5 ? `Deltek_PO_${model.wmtr_last5}_${fileStamp()}` : `Deltek_PO_${fileStamp()}`) + ".xlsx";
    const a = document.createElement("a");
    a.href = "data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64," + outB64;
    a.download = fname;
    document.body.appendChild(a); a.click();
    setTimeout(() => document.body.removeChild(a), 1000);
    status.textContent = `✅ Downloaded ${fname}`;
  } catch (e) {
    console.error(e);
    status.textContent = `Couldn't generate the Deltek export: ${e.message}`;
    status.classList.add("err");
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { deltekBuildModel, deltekNotices, deltekWriteWorkbook };
}
