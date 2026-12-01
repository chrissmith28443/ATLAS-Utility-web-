/* =========================================================================
   ATLAS Utility Web — json_udq.js
   Fetch UDQ data straight from the ATLAS API and feed it through the SAME
   pipeline as a dropped .xlsx export.

   HOW IT WORKS (and why it's low-risk):
     1. ATLAS /api/UDQ/{id} returns a LIST of WMTR records (named JSON fields
        + nested inventory / attachment / shipping-activity / linked-request
        arrays).
     2. atlasRecordsToGrid() rebuilds the EXACT array-of-arrays "grid" layout
        that ATLAS's Excel export produces (row-1 headers, row-2 values, the
        indented Inventory List / Attachment List / Shipping Activity & History
        / Daily Status History / Linked Request List sub-sections).
     3. atlasGridAsRead() gives that grid the exact shape SheetJS returns when
        reading an .xlsx (no actual write/read — that round trip was slow), and
        we hand it to the existing loadFile().
   => Every reader and tool (detectUdqType, readUdq, PMR, ECM, Required
      Attachments, the metrics dashboard, file naming, etc.) behaves byte-for-
      byte the same as it does for a real ATLAS export. No tool code changes.

   ONE COMBINED UDQ serves BOTH uses:
     - "Metrics"  -> build the full multi-WMTR grid (detects as "metrics").
     - "Shipping" -> slice the single WMTR the user enters, build a one-block
                     grid (detects as "srf"), then all SRF document tools run.

   Rebuilt sections: Request Estimate List, Inventory List, Attachment List,
   Cost List (with each line's nested attachments), Shipping Activity & History
   (all 50 columns) + Daily Status History, Activity Tracker List, Linked
   Request List, Workflow Logs. Not rebuilt (no reader): Transshipments.
   ========================================================================= */

/* -------------------------------------------------------------------------
   CONFIG — UDQ IDs are environment-specific. Swap `env` to 'prod' and fill
   the prod IDs at publish time; nothing else needs to change.
   ------------------------------------------------------------------------- */
const ATLAS_UDQ_CONFIG = {
  env: "qa",                 // 'qa' | 'prod'
  baseUrl: "/api/UDQ",       // same-origin: rides the existing ATLAS session cookie.
                             // (Leave relative so there's no cross-origin/CORS issue
                             //  once the utility is published inside ATLAS. To test
                             //  against another host, set absoluteOrigin below.)
  absoluteOrigin: "",        // e.g. "https://qa-atlas.azurewebsites.net" — optional override.

  /* One ID per UDQ (2.9.34) — the same nine as Settings ▸ ATLAS data source. atlasIds()
     hands each one to every tool that needs it (e.g. SRF -> Dashboard, single-shipment
     Fetch and the Christmas Tree; PR -> Property fetch, Procurement and the Christmas Tree). */
  ids: {
    qa: {
      // SRF: every WMTR's full detail. Dashboard (Shipments, Metrics, PMR…), the Christmas
      // Tree, and single-shipment Fetch — narrowed SERVER-SIDE via requestNumberParam
      // ("requestNumber") so it pulls ~1 record; the picker shows on any multi-match.
      srf:     "cfb99354-d596-4a86-b067-7b19eea14708",
      // Fast SRF (2.9.32): the SRF UDQ filtered in ATLAS to recent / active records. Clicking
      // Dashboard pulls it first so Shipments opens quickly; the full SRF UDQ then fills in
      // the older shipments. Blank = the Dashboard pulls only the full one.
      srfFast: "fc32d169-1701-4202-a601-183d43a68c8c",
      // PR (procurement / property requests): the full dataset — the Property fetch filters
      // to the entered number client-side; also Procurement and the Christmas Tree.
      pr:      "75abb665-d493-47ab-be82-20210a09282c",
      pmct:    "3f12340c-0b35-4e1d-a32c-3ae1385d425a",
      ws:      "7ce9dfef-82ee-43f2-9c24-8105a10ee909",
      // PLS (Personnel Logistics Services) — the Dashboard's PLS tab (full PLS dataset).
      pls:     "6ef19319-e7ad-4726-9c41-7d19f1961844",
      // Fast PLS (2.9.33): the PLS UDQ filtered in ATLAS to active trips. Pulled first; the
      // full PLS UDQ then fills in the closed ones. Blank = full only.
      plsFast: "75120834-1c65-46e2-a446-dd713c37f5b3",
      // IR and DTR service modules — recorded for future tools; nothing reads them yet.
      ir:      "f2e4ad3c-cb32-4086-9b29-8e4ffc0f7bfd",
      dtr:     "61198689-9693-4490-843a-e676f00d9030",
      // Fast (active-only) copies of the other modules — saved for later; nothing pulls them
      // yet (only srfFast and plsFast are used). Same idea: quick display first, full after.
      prFast: "", pmctFast: "", wsFast: "", irFast: "", dtrFast: "",
      // A/P (2.9.49): Accounts Payable receipts — Paid to Date on the Management tab's Over $200K
      // report. Not created in ATLAS yet; until then drop the A/P export in the Dashboard drop box.
      ap: "",
      // Driver vetting (2.9.58): PLS / IR UDQs trimmed to what General Tools › Driver Vetting Check
      // reads (Ground Transportation List). Blank = it pulls the full PLS / IR UDQs above, which are
      // also its fallback when one of these fails.
      dvPls: "", dvIr: "",
    },
    prod: {                  // TODO: fill production UDQ IDs at publish
      srf: "", srfFast: "", pr: "", prFast: "", pmct: "", pmctFast: "", ws: "", wsFast: "",
      pls: "", plsFast: "", ir: "", irFast: "", dtr: "", dtrFast: "", ap: "", dvPls: "", dvIr: "",
    },
  },

  // Server-side single-record filter. ATLAS (v2026.07) accepts ?requestNumber=<n>
  // on /api/UDQ/{id}; it's a CONTAINS match on the request number, which is the
  // numeric segment of the WMTR (e.g. requestNumber=10223 -> WMTR-26-1-P-RO-10223-SRF,
  // requestNumber=10226 -> WMTR-26-1-P-RO-10226/PR). Confirmed to work across ALL
  // service modules (SRF / PR / PMCT / WS). A BLANK value returns the FULL dataset
  // (verified byte-identical to omitting the param), so we only ever append it when
  // a value is present. The filtered record carries full nested detail
  // (inventory / attachments / activity / linked requests), so it flows through the
  // grid builders identically to a client-side slice — but pulls ~1 record (~19 KB)
  // instead of the whole UDQ (~5 MB / 187 records). Shipping AND Property both append
  // ?<param>=<wmtr>; results are still re-checked client-side and, if the filter is
  // broad enough to return more than one record, the WMTR picker is shown. Set to
  // null to revert both to the full-pull + client-slice paths.
  requestNumberParam: "requestNumber",

  // "Only what changed" refresh for the Metrics UDQ — OFF until the ATLAS team
  // adds it. Asked for: GET /api/UDQ/{id}?<param>=<token> returns only the
  // records changed since that token (any change, incl. nested daily updates,
  // attachments, workflow), and every UDQ response carries a fresh token from
  // ATLAS's own clock (header `stampHeader`, or field `stampField` when the body
  // is {data:[...], <stampField>: "..."}). The Utility saves the token with its
  // copy and hands it back untouched — it never uses its own clock — and merges
  // the changed records into the copy by WMTR. A full pull still happens at
  // least every `fullEveryHours` (picks up deleted / no-longer-visible requests).
  changes: {
    param: "",           // e.g. "changedSince"
    stampHeader: "",     // e.g. "X-Changes-Token"
    stampField: "",      // e.g. "changesToken"
    fullEveryHours: 12,
  },

  // COP daily-update write-back — the ONLY thing the Utility writes to ATLAS:
  // Daily Status History entries (Date + Notes/Comments) — add a new one, or
  // edit an existing one. Saving is on when both `url` and `requestIdField`
  // are filled in; editing also needs `editUrl`.
  // Only works inside ATLAS (same-origin, the ATLAS session cookie) — on
  // atlas-utility.net the COP stays read-only.
  // 2.9.29: filled in from the ATLAS CR 401 API notes (Benson, 2026-11-24). The
  // user needs Shipping & Delivery "Modify" + "Daily Status Add" (or "Edit/Archive"),
  // plus "Restricted Access" once a request is past DTRA Compliance Review.
  // Errors come back as { "message": "..." }, shown in the "Not saved" line.
  dailyStatus: {
    url: "/api/wmtr/{requestId}/daily-status",                // POST (add); body { "date": "YYYY-MM-DD", "notes": "..." }; the new entry's "id" is read back.
    editUrl: "/api/wmtr/{requestId}/daily-status/{entryId}",  // PUT (edit); same body. {entryId} = the entry's "id" in dailyPOCList.
    requestIdField: "Id",                                     // the request's unique ID on each UDQ record ("Request ID" column)
    requestUrl: "/wmtr/request/edit/{requestId}/SRF",   // request page the WMTR number links to
  },
};

/* True once any UDQ fetch from ATLAS has worked in this session — i.e. the
   Utility is running inside ATLAS (fetch never works from atlas-utility.net). */
const AtlasLive = { ok: false };

/* Effective daily-update settings: ATLAS_UDQ_CONFIG.dailyStatus, with any
   non-blank override from Settings ▸ ATLAS data source (this browser, per env). */
function atlasDailyStatusCfg() {
  const base = ATLAS_UDQ_CONFIG.dailyStatus || {};
  let ov = {};
  try {
    if (typeof AtlasSettings !== "undefined") {
      const all = AtlasSettings.get().dailyStatus || {};
      ov = (all[ATLAS_UDQ_CONFIG.env] && typeof all[ATLAS_UDQ_CONFIG.env] === "object") ? all[ATLAS_UDQ_CONFIG.env] : {};
    }
  } catch (e) { ov = {}; }
  const pick = (k) => String(ov[k] || "").trim() || String(base[k] || "").trim();
  return { url: pick("url"), editUrl: pick("editUrl"), requestIdField: pick("requestIdField"), requestUrl: base.requestUrl };
}

/* Shipment-level columns for the fetched grid: the export's columns, plus
   "Request ID" when the request ID field is set. */
function atlasScalarColumns() {
  const idf = atlasDailyStatusCfg().requestIdField;
  return idf ? ATLAS_SCALAR_COLUMNS.concat([[idf, "Request ID"]]) : ATLAS_SCALAR_COLUMNS;
}

/* Daily-update saving is on: inside ATLAS and both settings filled in. */
function atlasDailyStatusOn() {
  const c = atlasDailyStatusCfg();
  return AtlasLive.ok && !!c.url && !!c.requestIdField;
}

/* Editing past entries is on: saving is on and the edit address is set. */
function atlasDailyStatusEditOn() {
  return atlasDailyStatusOn() && !!atlasDailyStatusCfg().editUrl;
}

/* Send one Daily Status History write ({date, notes}) to ATLAS. Returns the
   response JSON (or null). Throws a plain-English error on failure. */
async function atlasSendDailyStatus(method, pattern, ids, dateIso, notes) {
  let path = pattern;
  for (const k of Object.keys(ids)) path = path.replace("{" + k + "}", encodeURIComponent(ids[k]));
  const url = path.startsWith("/") ? (ATLAS_UDQ_CONFIG.absoluteOrigin || "").replace(/\/$/, "") + path : path;
  let resp;
  try {
    resp = await fetch(url, {
      method, credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ date: dateIso, notes }),
    });
  } catch (e) {
    throw new Error(`Couldn't reach ATLAS (${e.message}).`);
  }
  if (resp.redirected && /login|signin|sign-in/i.test(resp.url)) throw new Error("Your ATLAS session has expired. Refresh ATLAS, sign in, then save again.");
  const text = await resp.text().catch(() => "");
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
  const m = (j && (j.message || j.error || j.title)) || "";
  if (resp.status === 401 || resp.status === 403) throw new Error(`ATLAS denied the save (HTTP ${resp.status})${m ? ": " + m : ". Sign in to ATLAS and try again."}`);
  if (!resp.ok) throw new Error(`ATLAS didn't save it (HTTP ${resp.status})${m ? ": " + m : "."}`);
  return j;
}

/* Add one Daily Status History entry. Returns the new entry's ID if ATLAS sends it back. */
async function atlasPostDailyStatus(requestId, dateIso, notes) {
  const j = await atlasSendDailyStatus("POST", atlasDailyStatusCfg().url, { requestId }, dateIso, notes);
  const e = j && (j.data && typeof j.data === "object" ? j.data : j);
  return (e && (e.id || e.entryId || e.Id)) || "";
}

/* Change an existing Daily Status History entry (its date and/or notes). */
async function atlasPutDailyStatus(requestId, entryId, dateIso, notes) {
  await atlasSendDailyStatus("PUT", atlasDailyStatusCfg().editUrl, { requestId, entryId }, dateIso, notes);
}

/* Minimum number of digits a shipping WMTR/request-number entry must contain
   before we fire a server query. "requestNumber" is a CONTAINS match, so a
   1–2 digit entry could match a large slice of the dataset; 3 keeps searches
   specific while still allowing the "last 3 digits" shorthand (a 3-digit entry
   that still resolves to several records simply drops into the picker). Tune or
   raise to 5 to require the full WMTR sequence. */
const ATLAS_MIN_REQUEST_DIGITS = 3;

/* Built-in IDs for the active environment (hard-coded in ATLAS_UDQ_CONFIG above). */
function atlasBuiltinIds() { return ATLAS_UDQ_CONFIG.ids[ATLAS_UDQ_CONFIG.env] || {}; }

/* Per-environment overrides the user entered in Settings ▸ ATLAS data source,
   if any. Stored per-env so QA and prod overrides never collide. A blank/absent
   field means "use the built-in default", so the hard-coded IDs stay the source
   of truth and Settings is purely a no-redeploy override for this browser. */
function atlasIdOverrides() {
  try {
    if (typeof AtlasSettings === "undefined") return {};
    const all = AtlasSettings.get().udqIds || {};
    const env = all[ATLAS_UDQ_CONFIG.env];
    return (env && typeof env === "object") ? env : {};
  } catch (e) { return {}; }
}

/* Effective IDs = built-in defaults with any non-blank Settings override applied.
   Every consumer (property / shipping / metrics / Christmas Tree) reads through
   here, so a Settings change takes effect on the next fetch — no reload. */
function atlasIds() {
  const base = atlasBuiltinIds();
  const ov = atlasIdOverrides();
  // A Settings override saved before 2.9.34 used the old names (metrics / shipping / property /
  // metricsFast / christmasTree.*) — still honoured until the next Settings save rewrites it.
  const oct = (ov.christmasTree && typeof ov.christmasTree === "object") ? ov.christmasTree : {};
  const pick = (k, ...old) => [ov[k], ...old].map((v) => String(v || "").trim()).find(Boolean) || String(base[k] || "").trim();
  const srf = pick("srf", ov.metrics, ov.shipping, oct.srf), pr = pick("pr", ov.property, oct.pr);
  const pmct = pick("pmct", oct.pmct), ws = pick("ws", oct.ws);
  return {
    srf, srfFast: pick("srfFast", ov.metricsFast), pr, pmct, ws,
    // The names each tool reads (one UDQ can feed several):
    metrics:  srf,              // Dashboard
    shipping: srf,              // single-shipment Fetch
    metricsFast: pick("srfFast", ov.metricsFast),
    property: pr,               // Property fetch
    pls:      pick("pls"),
    plsFast:  pick("plsFast"),
    ir:       pick("ir"),       // Driver Vetting Check; IR / DTR otherwise still dropped as exports
    dtr:      pick("dtr"),
    dvPls:    pick("dvPls"),    // Driver Vetting Check's own PLS / IR UDQs (fall back to pls / ir)
    dvIr:     pick("dvIr"),
    // Fast copies saved for later (only srfFast / plsFast are pulled today):
    prFast: pick("prFast"), pmctFast: pick("pmctFast"), wsFast: pick("wsFast"), irFast: pick("irFast"), dtrFast: pick("dtrFast"),
    ap:       pick("ap"),       // A/P receipts — Management › Over $200K report (2.9.49)
    christmasTree: { srf, pr, pmct, ws },
  };
}
/* Effective API base URL. Built-in default = absoluteOrigin + baseUrl from
   ATLAS_UDQ_CONFIG; a per-env override from Settings ▸ ATLAS data source
   ("Adjust API settings…") replaces the WHOLE base when present. The override
   may be a relative path ("/api/UDQ") or an absolute origin+path
   ("https://qa-atlas.azurewebsites.net/api/UDQ") — same shapes the built-in
   config supports. Blank/absent => built-in, so the hard-coded config stays
   the source of truth and Settings is a no-redeploy override for this browser. */
function atlasApiBase() {
  let ov = "";
  try {
    if (typeof AtlasSettings !== "undefined") {
      const all = AtlasSettings.get().udqApi || {};
      ov = String(all[ATLAS_UDQ_CONFIG.env] || "").trim();
    }
  } catch (e) { ov = ""; }
  const base = ov || ((ATLAS_UDQ_CONFIG.absoluteOrigin || "").replace(/\/$/, "") +
                      ATLAS_UDQ_CONFIG.baseUrl);
  return base.replace(/\/+$/, "");
}
function atlasUdqUrl(id, extraQuery) {
  let url = atlasApiBase() + "/" + encodeURIComponent(id);
  if (extraQuery) url += (url.includes("?") ? "&" : "?") + extraQuery;
  return url;
}

/* -------------------------------------------------------------------------
   FIELD MAPS — verified 1:1 against the example UDQ + its matching Excel
   export (June 2026). Header strings must match the ATLAS export exactly;
   the readers key off them.
   ------------------------------------------------------------------------- */

/* Shipment-level scalar columns, in Excel column order (col A = WMTR Number). */
const ATLAS_SCALAR_COLUMNS = [
  ["GMTRNumber", "WMTR Number"],
  ["TopRequiredDisplay", "Transfer of Property (TOP) Required?"],
  ["TopRequiredComments", "TOP Comments"],
  ["DateSubmitted", "Date Submitted"],
  ["CompletedDate", "Date Completed"],
  ["RequestTitle", "Request Title"],
  ["GmtrStatus", "Status"],
  ["RedFlag", "Red Flag"],
  ["RedFlagComments", "Red Flag Comments"],
  ["RequestorRef", "Requestor Ref.#"],
  ["NLTCompletionDate", "NLT Completion Date"],
  ["ManualStatusChangeDate", "Original RDD"],
  ["CTRProgram", "CTR Program"],
  ["CountryofOrigin", "Country of Origin"],
  ["CTRCountryOrProject", "CTR Country"],
  ["CountryofDestination", "Country of Destination"],
  ["ContractNumText", "Contract #"],
  ["TotalCostofService", "Total Cost in USD"],
  ["ContractCORName", "Contract COR Name"],
  ["ContractCOREmail", "Contract COR Email"],
  ["ContractCORPhone", "Contract COR Phone Number"],
  ["CTRProjectManagerName", "CTR Project Manager Name"],
  ["CTRProjectManagerEmail", "CTR Project Manager Email"],
  ["CTRProjectManagerPhone", "CTR Project Manager Phone Number"],
  ["RequestorName", "Requestor Name"],
  ["RequestorEmail", "Requestor Email"],
  ["RequestorPhone", "Requestor Phone Number"],
  ["TTIPOCName", "TTI POC Name"],
  ["TTIPOCEmail", "TTI POC Email"],
  ["TTIPOCPhone", "TTI POC Phone Number"],
  ["TTIAlternatePOCName", "TTI Alternate POC Name"],
  ["TTIAlternatePOCEmail", "TTI Alternate POC Email"],
  ["TTIAlternatePOCPhone", "TTI Alternate POC Phone Number"],
  ["PurposeOrRequestSummary", "Purpose/Request Summary"],
  ["GeneralComments", "General Comments"],
  ["ProgramReviewComments", "Program Review Comments"],
  ["ExportComplianceComments", "Export Compliance Comments"],
  ["Requirements_GeneralComments", "General Comments (Requirement)"],
  ["PickupLocationOrganization", "Pickup Location Organization"],
  ["PickupLocationOrganizationAddress", "Pickup Location Organization Address"],
  ["PickupLocationOrganizationAddress1", "Pickup Location Organization Address1"],
  ["PickupLocationOrganizationCountry", "Pickup Location Organization Country"],
  ["PickupLocationOrganizationState", "Pickup Location Organization State"],
  ["PickupLocationOrganizationCity", "Pickup Location Organization City"],
  ["PickupLocationOrganizationZip", "Pickup Location Organization Zip"],
  ["PickupLocationOrganizationPOCName", "Pickup Location Organization POC Name"],
  ["PickupLocationOrganizationEmail", "Pickup Location Organization Email"],
  ["PickupLocationOrganizationCell", "Pickup Location Organization Cell"],
  ["ShipmentOriginOrganization", "Shipment Origin Organization"],
  ["SOAddress", "Shipment Origin Organization Address"],
  ["SOAddress1", "Shipment Origin Organization Address1"],
  ["SOCountry", "Shipment Origin Organization Country"],
  ["SOState", "Shipment Origin Organization State"],
  ["SOCity", "Shipment Origin Organization City"],
  ["SOZip", "Shipment Origin Organization Zip"],
  ["SOPOCName", "Shipment Origin Organization POC Name"],
  ["SOEmail", "Shipment Origin Organization Email"],
  ["SOCell", "Shipment Origin Organization Cell"],
  ["DeliveryDestinationOrganization", "Delivery Destination Organization"],
  ["DDOAddress", "Delivery Destination Organization Address"],
  ["DDOAddress1", "Delivery Destination Organization Address1"],
  ["DDOCountry", "Delivery Destination Organization Country"],
  ["DDOState", "Delivery Destination Organization State"],
  ["DDOCity", "Delivery Destination Organization City"],
  ["DDOZip", "Delivery Destination Organization Zip"],
  ["DDOPOCName", "Delivery Destination Organization POC Name"],
  ["DDOEmail", "Delivery Destination Organization Email"],
  ["DDOCell", "Delivery Destination Organization Cell"],
  ["UltimateConsigneeOrganization", "Ultimate Consignee Organization"],
  ["UCDAddress", "Ultimate Consignee Organization Address"],
  ["UCDAddress1", "Ultimate Consignee Organization Address1"],
  ["UCDCountry", "Ultimate Consignee Organization Country"],
  ["UCDState", "Ultimate Consignee Organization State"],
  ["UCDCity", "Ultimate Consignee Organization City"],
  ["UCDZip", "Ultimate Consignee Organization Zip"],
  ["UCDPOCName", "Ultimate Consignee Organization POC Name"],
  ["UCDEmail", "Ultimate Consignee Organization Email"],
  ["UCDCell", "Ultimate Consignee Organization Cell"],
  ["IntermediateConsigneeOrganization", "Intermediate Consignee Organization"],
  ["ICOAddress", "Intermediate Consignee Organization Address"],
  ["ICOAddress1", "Intermediate Consignee Organization Address1"],
  ["ICOCountry", "Intermediate Consignee Organization Country"],
  ["ICOState", "Intermediate Consignee Organization State"],
  ["ICOCity", "Intermediate Consignee Organization City"],
  ["ICOZip", "Intermediate Consignee Organization Zip"],
  ["ICOPOCName", "Intermediate Consignee Organization POC Name"],
  ["ICOEmail", "Intermediate Consignee Organization Email"],
  ["ICOCell", "Intermediate Consignee Organization Cell"],
  ["EndUserOrganization", "End-User Organization"],
  ["EUOAddress", "End-User Organization Address"],
  ["EUOAddress1", "End-User Organization Address1"],
  ["EUOCountry", "End-User Organization Country"],
  ["EUOState", "End-User Organization State"],
  ["EUOCity", "End-User Organization City"],
  ["EUOZip", "End-User Organization Zip"],
  ["EUOPOCName", "End-User Organization POC Name"],
  ["EUOEmail", "End-User Organization Email"],
  ["EUOCell", "End-User Organization Cell"],
  ["EstTotalCargoVolume", "Est. Total Cgo Volume"],
  ["FinalTotalCargoVolume", "Final Total Cgo Volume"],
  ["EstTotalCargoWeight", "Est. Total Cgo Weight"],
  ["FinalTotalCargoWeight", "Final Total Cgo Weight"],
  ["TotalValueOfCargo", "Value of Cargo (USD)"],
  ["ShipmentType", "Shipment Type"],
  ["IdentifyShipmentAs", "Identify Shipment As"],
  ["TemperatureControlRequirements", "Temperature-Control Requirements"],
  ["SpecialHandlingInstructions", "Special Handling Instructions"],
  ["RequestedModeofTransit", "Requested Mode of Transit"],
  ["RequestedShipmentTracingOptions", "Requested Shipment Tracing Options"],
  ["Door2DoorMovement", "Door 2 Door Movement"],
  ["DateOrLocEquAvailforPickupatOrgn", "Date/Location Equipment is Available for Pickup at Origin"],
  ["EstiWarehouseRecptDateAtOrgn", "Estimated Warehouse Receipt Date at Origin"],
  ["PickupLocationatDestination", "Pickup Location at Destination"],
  ["DeliveryLocationatDestin", "Delivery Location at Destination"],
  ["DeliveryInstructions", "Delivery Instructions"],
  ["RevisionNumber", "Revision Number"],
  ["DeliveryDate", "Delivery Date"],
  ["DTRAOnlyImportExportComments", "DTRA-Only Import/Export Comments"],
  ["DeniedPartyScreenResult", "Denied Party Screen Result"],
  ["DeniedPartyScreenResultDate", "Denied Party Screen Result Date"],
  ["DeniedPartyScreenResultComment", "Denied Party Screen Result Comments"],
  ["ChargeCode", "Charge Code"],
];

/* Inventory List columns (start at col B in the export). Order = export order. */
const ATLAS_INVENTORY_COLUMNS = [
  ["serialNumber", "Serial #"],
  ["purchaseOrder", "Purchase Order"],
  ["description", "Description"],
  ["modelNumber", "Model/Catalog Number"],
  ["vendor", "Vendor"],
  ["manufacturer", "Manufacturer"],
  ["quantity", "Quantity"],
  ["quantityReceived", "Qty Received"],
  ["unitOfMeasureText", "Unit Of Measure"],
  ["unitOfIssueText", "Unit Of Issue"],
  ["valueUsd", "Value(USD)"],
  ["weight_Est", "Estimated Weight(lbs)"],
  ["weightKG_Est", "Estimated Weight(kg)"],
  ["estimatedDimentions", "Estimated Dimentions (L x W x H)"],
  ["weight", "Final Weight(lbs)"],
  ["weightKG", "Final Weight(kg)"],
  ["finalDimentions", "Final Dimentions (L x W x H)"],
  ["expContolClassific", "ECCN/USML"],
  ["schNumOrHarCode", "Schedule B/HTS Code"],
  ["meCountryOfOrg", "Material/Equipment Manufacture Country of Origin"],
  ["spcTempControlReq", "Specific Temperature Control Requirements"],
  ["slExpirationDate", "Shelf Life/Expiration Date For Perishable Items"],
  ["hdGoodsClassification", "HAZMAT/Dangerous Goods Classification"],
  ["unCode", "UN Code"],
  ["mhRequirement", "Material Handling Requirements"],
  ["currentCustody", "Current Custody"],
  ["countryText", "Country"],
  ["cityText", "City"],
  ["genComments", "General Comments"],
  ["shipGroup", "Ship Group #"],
  ["licenceOrExceptionExemption", "BIS/DDTC Authorization or Exception"],
];

/* Attachment List columns (start at col B). reqatt reads Type + Attachment Notes. */
const ATLAS_ATTACH_COLUMNS = [
  ["slNo", "SL NO"],
  ["fileName", "File Name"],
  ["type", "Type"],
  ["attachmentNotes", "Attachment Notes"],
  ["createdBy", "Created By"],
  ["createdDate", "Created At"],
];

/* Shipping Activity & History header (start at col B). INCOTERMS + AWB/BoL live here. */
/* All 58 export columns; the first 50 verified Oct 2026 against the Metrics JSON + its Excel
   export: JSON origin_Departure_* = "Warehouse Departure", departure_* =
   "Departure from Origin", arrival_* = "Arrival at Destination", dest_Custom_* =
   "Customs Clearance", dest_Delvry_* = "Destination Delivery". Dates use the
   *_UDQ fields ("17-Mar-2026", as the export shows them); see atlasShipActRow. */
const ATLAS_SHIPACT_COLUMNS = [
  ["carrierFreight", "Carrier / Freight Forwarder"],
  ["awlBol", "AWB/BoL"],
  ["incoterms", "INCOTERMS"],
  ["trackingLink", "Tracking Link"],
  // Shipment milestones (added Nov 2026 — they replace the Ops Tracker). Names
  // verified 22 Nov 2026 against the SRF UDQ JSON + its Excel export.
  ["datePacked_UDQ", "Date Packed"],
  ["rfqSentDate_UDQ", "RFQ Sent Date"],
  ["itN_NoEEI_Citation", "ITN / NOEEI Citation"],
  ["maradSubmittedDate_UDQ", "MARAD Submitted Date"],
  ["warehouseInvoiceReceivedDate_UDQ", "Warehouse Invoice Received"],
  ["finalShippingInvoiceReceivedDate_UDQ", "Final Shipping Invoice Received"],
  ["monitorThisRDD_UDQ", "Monitor this RDD"],
  ["shippingTeamNotes", "Shipping Team Notes"],
  ["origin_FirstItem_EstDate_UDQ", "First Item Warehouse Est. Date"],
  ["origin_FirstItem_ActDate_UDQ", "First Item Warehouse Act. Date"],
  ["origin_FirstItem_CountryText", "First Item Warehouse Country"],
  ["origin_FirstItem_CityText", "First Item Warehouse City"],
  ["origin_FirstItem_Facility", "First Item Warehouse Facility"],
  ["origin_FirstItem_Notes", "First Item Warehouse Notes"],
  ["origin_LastItem_EstDate_UDQ", "Last Item Warehouse Est. Date"],
  ["origin_LastItem_ActDate_UDQ", "Last Item Warehouse Act. Date"],
  ["origin_LastItem_CountryText", "Last Item Warehouse Country"],
  ["origin_LastItem_CityText", "Last Item Warehouse City"],
  ["origin_LastItem_Facility", "Last Item Warehouse Facility"],
  ["origin_LastItem_Notes", "Last Item Warehouse Notes"],
  ["origin_Departure_EstDate_UDQ", "Warehouse Departure Est. Date"],
  ["origin_Departure_ActDate_UDQ", "Warehouse Departure Act. Date"],
  ["origin_Departure_CountryText", "Warehouse Departure Country"],
  ["origin_Departure_CityText", "Warehouse Departure City"],
  ["origin_Departure_Facility", "Warehouse Departure Facility"],
  ["origin_Departure_Notes", "Warehouse Departure Notes"],
  ["departure_EstDate_UDQ", "Departure from Origin Est. Date"],
  ["departure_EstTime_UDQ", "Departure from Origin Est. Time"],
  ["departure_ActDate_UDQ", "Departure from Origin Act. Date"],
  ["departure_ActTime_UDQ", "Departure from Origin Act. Time"],
  ["departure_CountryText", "Departure from Origin Country"],
  ["departure_CityText", "Departure from Origin City"],
  ["departure_Portcode", "Departure from Origin Portcode"],
  ["departure_Notes", "Departure from Origin Notes"],
  ["arrival_EstDate_UDQ", "Arrival at Destination Est. Date"],
  ["arrival_EstTime_UDQ", "Arrival at Destination Est. Time"],
  ["arrival_ActDate_UDQ", "Arrival at Destination Act. Date"],
  ["arrival_ActTime_UDQ", "Arrival at Destination Act. Time"],
  ["arrival_CountryText", "Arrival at Destination Country"],
  ["arrival_CityText", "Arrival at Destination City"],
  ["arrival_Portcode", "Arrival at Destination Portcode"],
  ["arrival_Notes", "Arrival at Destination Notes"],
  ["dest_Custom_EstDate_UDQ", "Customs Clearance Est. Date"],
  ["dest_Custom_ActDate_UDQ", "Customs Clearance Act. Date"],
  ["dest_Custom_CountryText", "Customs Clearance Country"],
  ["dest_Custom_CityText", "Customs Clearance City"],
  ["dest_Custom_PortCode", "Customs Clearance Port Code"],
  ["dest_Custom_Notes", "Customs Clearance Notes"],
  ["dest_Delvry_EstDate_UDQ", "Destination Delivery Est. Date"],
  ["dest_Delvry_ActDate_UDQ", "Destination Delivery Act. Date"],
  ["dest_Delvry_CountryText", "Destination Delivery Country"],
  ["dest_Delvry_CityText", "Destination Delivery City"],
  ["dest_Delvry_Facility", "Destination Delivery Facility"],
  ["dest_Delvry_Notes", "Destination Delivery Notes"],
];

/* Cost List columns (start at col B), export order. Each cost line may carry its
   own attachments (attachList) — written as a nested Attachment List in col C,
   as the export does. The COP reads Rate Type, Burdened Rate, Total in USD and
   the nested "Quotation" attachments. */
const ATLAS_COST_COLUMNS = [
  ["serialNumber", "Serial #"],
  ["notes", "Notes"],
  ["group", "Ship Group #"],
  ["serviceDescription", "Service Description"],
  ["fromCountryCity", "From Country/City"],
  ["toCountryCity", "To Country/City"],
  ["modeofTransportation", "Mode Of Transportation"],
  ["vendorName", "Vendor Name"],
  ["address", "Address"],
  ["poc", "POC"],
  ["pocContactInfo", "POC Contact Info"],
  ["quantity", "Quantity"],
  ["paymentTermsText", "Payment Terms"],
  ["methodOfPaymentText", "Method of Payment"],
  ["ttiCancellationTerms", "TTI Cancellation Terms"],
  ["rateTypeText", "Rate Type"],
  ["vendorCancellationTerms", "Vendor Cancellation Terms"],
  ["unitText", "Unit of Measure"],
  ["vendorRate", "Vendor Rate"],
  ["vendorFees", "Vendor Fees"],
  ["vendorTotal", "Vendor Total"],
  ["currencyText", "Currency"],
  ["rateinUSD", "Unburdened Rate(USD)"],
  ["feesinUSD", "Unburdened Fees(USD)"],
  ["multiplier", "Multiplier(%)"],
  ["burdenedRate", "Burdened Rate(USD)"],
  ["burdenedFees", "Burdened Fees(USD)"],
  ["totalinUSD", "Total in USD"],
  ["deliveryServiceDescription", "Delivery Service Description"],
  ["dsdQuantity", "Quantity (Other Cost)"],
  ["dsdUnitText", "Unit Of Measure (Other Cost)"],
  ["dsdVendorRate", "Vendor Rate (Other Cost)"],
  ["dsdVendorFees", "Vendor Fees (Other Cost)"],
  ["dsdVendorTotal", "Vendor Total (Other Cost)"],
  ["dsdCurrencyText", "Currency (Other Cost)"],
  ["dsdFromCountryCity", "From Country/City (Other Cost)"],
  ["dsdToCountryCity", "To Country/City (Other Cost)"],
  ["dsdModeofTransportation", "Mode of Transportation (Other Cost)"],
  ["oacRateinUSD", "Unburdened Rate(USD) (Other Cost)"],
  ["oacFeesinUSD", "Unburdened Fees(USD) (Other Cost)"],
  ["oacMultiplier", "Multiplier(%) (Other Cost)"],
  ["oacBurdenedRate", "Burdened Rate(USD) (Other Cost)"],
  ["oacBurdenedFees", "Burdened Fees(USD) (Other Cost)"],
  ["oacTotalinUSD", "Total in USD (Other Cost)"],
];
const ATLAS_COST_ATTACH_COLUMNS = [
  ["fileName", "File Name"],
  ["typeDescription", "Type"],
  ["createdDate", "Created At"],
];

/* Request Estimate List (start at col B) — directly under the record row. */
const ATLAS_ESTIMATE_COLUMNS = [
  ["revision", "Revision"],
  ["requestFileName", "Request"],
  ["requestDate", "Request Date"],
  ["estimateFileName", "Estimate"],
  ["estimateDate", "Estimate Date"],
  ["layoutDate", "Layout Date"],
  ["layoutFileName", "Layout"],
];

/* Workflow Logs columns (start at col B), newest-first as ATLAS sends them.
   The *Display fields carry exactly what the Excel export shows — e.g.
   "DTRA Estimate Review (Approved)" and "$4,388.24" only on the approved
   estimate row (totalCostHist is filled on many rows the export leaves blank).
   Drives the Christmas Tree review/estimate/invoice dates and Record Audit. */
const ATLAS_WORKFLOW_COLUMNS = [
  ["statusDisplay", "Status"],
  ["createdDateDisplay", "Date/Time"],
  ["userDisplay", "User"],
  ["rejectedReasonDisplay", "Rejected Reason"],
  ["totalCostDisplay", "Total Cost"],
];

/* Activity Tracker List columns (start at col B) — PR / PMCT / WS records.
   Same order as the export, so Stage lands in col D and Date in col E, where
   the Christmas Tree's "TTI POC Status Check" reader looks. */
const ATLAS_ACTIVITY_COLUMNS = [
  ["group", "PR Group#"],
  ["trackingLink", "Tracking#/Link"],
  ["stageText", "Stage"],
  ["date", "Date"],
  ["time", "Time"],
  ["countryText", "Country"],
  ["city", "City"],
  ["facility", "Facility"],
  ["notes", "Notes"],
];

/* Linked Request List columns (start at col B). Drives consolidation analysis. */
const ATLAS_LINKED_COLUMNS = [
  ["mappedRequestCategory", "Request Type"],
  ["mappedRequestNumber", "Request Number"],
  ["linkTypeText", "Linkage Type"],
  ["comments", "Linkage Comment"],
  ["statusName", "Status"],
  ["requestTitle", "Request Title"],
  ["ctrProgramName", "CTR Program"],
  ["ctRequestorName", "Requestor Name"],
  ["ctProjectManagerName", "CTR Project Manager Name"],
  ["ttipocName", "TTI POC"],
  ["countryofOriginText", "Origin Country"],
  ["countryofDestinationText", "Destination Country"],
  ["nltCompletionDate", "NLT Completion Date"],
  ["createdByName", "Link Created By"],
  ["createdDate", "Link Created At"],
];

/* -------------------------------------------------------------------------
   PROPERTY MANAGEMENT UDQ — a DIFFERENT schema (verified June 2026 against the
   Property UDQ + its matching Excel export):
     - 101 scalar columns (no Pickup party; UCO* keys; "Oraganization" typo).
     - Inventory array is `ProcurementInventory` with property-specific columns
       ("Recommended Vendor/Manufacturer", "Property Type", "PR Group #", …),
       NOT ShipDeliveryInventory.
   The Property document tools (TOP, DD1149, CoreIMS) work on ONE WMTR, so the
   Property fetch slices a single WMTR and builds a one-block property grid that
   detectUdqType recognises as "property" (the inventory header row lands on
   row 4, carrying "Recommended Vendor"/"Recommended Manufacturer").
   ------------------------------------------------------------------------- */

/* Shipment-level scalar columns (Property), in Excel column order. */
const ATLAS_PROP_SCALAR_COLUMNS = [
  ["GMTRNumber", "WMTR Number"],
  ["TopRequiredDisplay", "Transfer of Property (TOP) Required?"],
  ["TopRequiredComments", "TOP Comments"],
  ["DateSubmitted", "Date Submitted"],
  ["CompletedDate", "Date Completed"],
  ["RequestTitle", "Request Title"],
  ["GmtrStatus", "Status"],
  ["RedFlag", "Red Flag"],
  ["RedFlagComments", "Red Flag Comments"],
  ["RequestorRef", "Requestor Ref.#"],
  ["NLTCompletionDate", "NLT Completion Date"],
  ["ManualStatusChangeDate", "Original RDD"],
  ["CTRProgram", "CTR Program"],
  ["CountryofOrigin", "Country of Origin"],
  ["CTRCountryOrProject", "CTR Country"],
  ["CountryofDestination", "Country of Destination"],
  ["ContractNumText", "Contract #"],
  ["TotalCostofService", "Total Cost in USD"],
  ["ContractCORName", "Contract COR Name"],
  ["ContractCOREmail", "Contract COR Email"],
  ["ContractCORPhone", "Contract COR Phone Number"],
  ["CTRProjectManagerName", "CTR Project Manager Name"],
  ["CTRProjectManagerEmail", "CTR Project Manager Email"],
  ["CTRProjectManagerPhone", "CTR Project Manager Phone Number"],
  ["RequestorName", "Requestor Name"],
  ["RequestorEmail", "Requestor Email"],
  ["RequestorPhone", "Requestor Phone Number"],
  ["TTIPOCName", "TTI POC Name"],
  ["TTIPOCEmail", "TTI POC Email"],
  ["TTIPOCPhone", "TTI POC Phone Number"],
  ["TTIAlternatePOCName", "TTI Alternate POC Name"],
  ["TTIAlternatePOCEmail", "TTI Alternate POC Email"],
  ["TTIAlternatePOCPhone", "TTI Alternate POC Phone Number"],
  ["PurposeOrRequestSummary", "Purpose/Request Summary"],
  ["GeneralComments", "General Comments"],
  ["ProgramReviewComments", "Program Review Comments"],
  ["ExportComplianceComments", "Export Compliance Comments"],
  ["Requirements_GeneralComments", "General Comments (Requirement)"],
  ["ShipmentOriginOrganization", "Shipment Origin Organization"],
  ["SOAddress", "Shipment Origin Organization Address"],
  ["SOAddress1", "Shipment Origin Organization Address1"],
  ["SOCountry", "Shipment Origin Organization Country"],
  ["SOState", "Shipment Origin Organization State"],
  ["SOCity", "Shipment Origin Organization City"],
  ["SOZip", "Shipment Origin Organization Zip"],
  ["SOPOCName", "Shipment Origin Organization POC Name"],
  ["SOEmail", "Shipment Origin Organization Email"],
  ["SOCell", "Shipment Origin Organization Cell"],
  ["DeliveryDestinationOraganization", "Delivery Destination Organization"],
  ["DDOAddress", "Delivery Destination Organization Address"],
  ["DDOAddress1", "Delivery Destination Organization Address1"],
  ["DDOCountry", "Delivery Destination Organization Country"],
  ["DDOState", "Delivery Destination Organization State"],
  ["DDOCity", "Delivery Destination Organization City"],
  ["DDOZip", "Delivery Destination Organization Zip"],
  ["DDOPOCName", "Delivery Destination Organization POC Name"],
  ["DDOEmail", "Delivery Destination Organization Email"],
  ["DDOCell", "Delivery Destination Organization Cell"],
  ["UltimateConsigneeOrganization", "Ultimate Consignee Organization"],
  ["UCOAddress", "Ultimate Consignee Organization Address"],
  ["UCOAddress1", "Ultimate Consignee Organization Address1"],
  ["UCOCountry", "Ultimate Consignee Organization Country"],
  ["UCOState", "Ultimate Consignee Organization State"],
  ["UCOCity", "Ultimate Consignee Organization City"],
  ["UCOZip", "Ultimate Consignee Organization Zip"],
  ["UCOPOCName", "Ultimate Consignee Organization POC Name"],
  ["UCOEmail", "Ultimate Consignee Organization Email"],
  ["UCOCell", "Ultimate Consignee Organization Cell"],
  ["IntermediateConsigneeOrganization", "Intermediate Consignee Organization"],
  ["ICOAddress", "Intermediate Consignee Organization Address"],
  ["ICOAddress1", "Intermediate Consignee Organization Address1"],
  ["ICOCountry", "Intermediate Consignee Organization Country"],
  ["ICOState", "Intermediate Consignee Organization State"],
  ["ICOCity", "Intermediate Consignee Organization City"],
  ["ICOZip", "Intermediate Consignee Organization Zip"],
  ["ICOPOCName", "Intermediate Consignee Organization POC Name"],
  ["ICOEmail", "Intermediate Consignee Organization Email"],
  ["ICOCell", "Intermediate Consignee Organization Cell"],
  ["EndUserOrganization", "End-User Organization"],
  ["EUOAddress", "End-User Organization Address"],
  ["EUOAddress1", "End-User Organization Address1"],
  ["EUOCountry", "End-User Organization Country"],
  ["EUOState", "End-User Organization State"],
  ["EUOCity", "End-User Organization City"],
  ["EUOZip", "End-User Organization Zip"],
  ["EUOPOCName", "End-User Organization POC Name"],
  ["EUOEmail", "End-User Organization Email"],
  ["EUOCell", "End-User Organization Cell"],
  ["EstTotalCargoVolume", "Est. Total Cgo Volume"],
  ["FinalTotalCargoVolume", "Final Total Cgo Volume"],
  ["EstTotalCargoWeight", "Est. Total Cgo Weight"],
  ["FinalTotalCargoWeight", "Final Total Cgo Weight"],
  ["TotalValueOfCargo", "Value of Cargo (USD)"],
  ["PurchasingInstructions", "Purchasing Instructions"],
  ["RevisionNumber", "Revision Number"],
  ["DeliveryDate", "Delivery Date"],
  ["DTRAOnlyImportExportComments", "DTRA-Only Import/Export Comments"],
  ["DeniedPartyScreenResult", "Denied Party Screen Result"],
  ["DeniedPartyScreenResultDate", "Denied Party Screen Result Date"],
  ["DeniedPartyScreenResultComment", "Denied Party Screen Result Comments"],
  ["ChargeCode", "Charge Code"],
];

/* Procurement Inventory columns (Property), start at col B. Explicit map: the
   JSON carries extra decomposed-dimension keys the export doesn't column out. */
const ATLAS_PROP_INVENTORY_COLUMNS = [
  ["serialNumber", "Serial #"],
  ["purchaseOrder", "Purchase Order"],
  ["description", "Description"],
  ["modelNumber", "Model/Catalog Number"],
  ["rcVendor", "Recommended Vendor"],
  ["rcManufacturer", "Recommended Manufacturer"],
  ["bneAccept", "Brand name only?"],
  ["oeManufacturer", "Original Equipment Manufacturer"],
  ["emCountyOrgin", "Equipment Manufacture Country Of Origin"],
  ["unitOfMeasureText", "Unit Of Measure Requested"],
  ["unitOfIssueText", "Unit Of Issue"],
  ["valueUsd", "Value(USD)"],
  ["weight_Est", "Estimated Weight(lbs)"],
  ["weightKG_Est", "Estimated Weight(kg)"],
  ["estimatedDimentions", "Estimated Dimentions (L x W x H)"],
  ["weight", "Final Weight(lbs)"],
  ["weightKG", "Final Weight(kg)"],
  ["finalDimentions", "Final Dimentions (L x W x H)"],
  ["qtyRequested", "Quantity Requested"],
  ["quantityReceived", "Quantity Received"],
  ["eccnCategory", "ECCN/USML"],
  ["schNumOrHarCode", "Schedule B/HTS Code"],
  ["propertyType", "Property Type"],
  ["installationRequirements", "Installation Requirements"],
  ["mhRequirement", "Material Handling Requirements"],
  ["interimEnRouteTSR", "Interim,En-Route,or Term Storage Requirements"],
  ["tempControlReq", "Temperature Control Requirements"],
  ["slExpirationDate", "Shelf Life/Expiration Date For Perishable Items"],
  ["hazmatClassification", "HAZMAT Classification"],
  ["actualVendor", "Actual Vendor"],
  ["actualManufacturer", "Actual Manufacturer"],
  ["qtyOrdered", "Quantity Ordered"],
  ["unitOfMeasureOrderedText", "Unit Of Measure Ordered"],
  ["estShipingCostTRLSWH", "Estimated Shipping Cost to TRLS Warehouse"],
  ["leadTime", "LeadTime/Estimated Deliver to TRLS Warehouse after receipt of an approved PR"],
  ["actualTRLSWHDate", "Actual TRLS Warehouse Delivery Date"],
  ["currentCustody", "Current Custody"],
  ["countryText", "Country"],
  ["cityText", "City"],
  ["genComments", "General Comments"],
  ["group", "PR Group #"],
  ["licenceOrExceptionExemption", "BIS/DDTC Authorization or Exception"],
];

/* -------------------------------------------------------------------------
   VALUE FORMATTING — match how values appear in the ATLAS Excel export so the
   readers/date-parsers behave identically.
   ------------------------------------------------------------------------- */

/** ISO datetime ("2025-09-02T00:00:00[.fff]") -> "M/D/YYYY h:mm:ss AM/PM". */
function atlasFmtDate(iso) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/);
  if (!m) return String(iso);
  const y = +m[1], mo = +m[2], d = +m[3];
  let h = m[4] ? +m[4] : 0;
  const mi = m[5] ? +m[5] : 0, s = m[6] ? +m[6] : 0;
  const ampm = h < 12 ? "AM" : "PM";
  let h12 = h % 12; if (h12 === 0) h12 = 12;
  const pad = (n) => (n < 10 ? "0" + n : "" + n);
  return `${mo}/${d}/${y} ${h12}:${pad(mi)}:${pad(s)} ${ampm}`;
}

/** Convert one JSON scalar to its export-cell string (null -> blank cell). */
function atlasCell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return String(v);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) return atlasFmtDate(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return atlasFmtDate(s + "T00:00:00");
  return s;
}

/* -------------------------------------------------------------------------
   GRID BUILDER — JSON records -> array-of-arrays grid (1 block per WMTR).
   A single record yields a one-block grid that detects as "srf"; many records
   yield a multi-block grid that detects as "metrics".
   ------------------------------------------------------------------------- */

/** Build one row with values placed at given 1-based columns. */
function atlasRow(pairs) {
  // pairs: [[colIndex1Based, value], ...]
  let maxC = 0;
  for (const [c] of pairs) if (c > maxC) maxC = c;
  const row = new Array(maxC).fill(null);
  for (const [c, v] of pairs) row[c - 1] = v;
  return row;
}

function atlasHeaderRow(columns, startCol) {
  return atlasRow(columns.map((pair, i) => [startCol + i, pair[1]]));
}
function atlasValueRow(obj, columns, startCol) {
  return atlasRow(columns.map((pair, i) => [startCol + i, atlasCell(obj ? obj[pair[0]] : null)]));
}

/** The 122 shipment headers, in order (row 1 of the grid). */
function atlasShipmentHeaderRow() {
  return atlasScalarColumns().map((p) => p[1]);
}

/** Append a titled sub-section (title at `titleCol`, header + data at `startCol`). */
function atlasPushSection(rows, title, titleCol, columns, startCol, items) {
  rows.push(atlasRow([[titleCol, title]]));
  rows.push(atlasHeaderRow(columns, startCol));
  for (const it of items) rows.push(atlasValueRow(it, columns, startCol));
}

/**
 * Convert ATLAS API records to the export-equivalent grid.
 * Records with a blank WMTR number are skipped (they can't anchor a block).
 */
function atlasRecordsToGrid(records) {
  const grid = [];
  grid.push(atlasShipmentHeaderRow());          // row 1: shipment headers

  for (const rec of records) {
    const wmtr = rec && rec.GMTRNumber ? String(rec.GMTRNumber).trim() : "";
    if (!wmtr) continue;                          // skip blank-WMTR anomalies

    // --- record row (col A = WMTR) ---
    grid.push(atlasScalarColumns().map((p) => atlasCell(rec[p[0]])));

    // --- Request Estimate List (directly under the record row, as in the export) ---
    const est = Array.isArray(rec.RequestEstimateList) ? rec.RequestEstimateList : [];
    if (est.length) atlasPushSection(grid, "Request Estimate List", 2, ATLAS_ESTIMATE_COLUMNS, 2, est);

    // --- Inventory List (always emit header so SRF required columns exist) ---
    const inv = Array.isArray(rec.ShipDeliveryInventory) ? rec.ShipDeliveryInventory : [];
    atlasPushSection(grid, "Inventory List", 2, ATLAS_INVENTORY_COLUMNS, 2, inv);

    // --- Attachment List (Required Attachments tool) ---
    const att = Array.isArray(rec.ShipDeliveryAttach) ? rec.ShipDeliveryAttach : [];
    if (att.length) atlasPushSection(grid, "Attachment List", 2, ATLAS_ATTACH_COLUMNS, 2, att);

    // --- Cost List (COP estimate checks), each line followed by its own
    //     attachments as a nested col-C Attachment List, like the export ---
    const cost = Array.isArray(rec.CostList) ? rec.CostList : [];
    if (cost.length) {
      grid.push(atlasRow([[2, "Cost List"]]));
      grid.push(atlasHeaderRow(ATLAS_COST_COLUMNS, 2));
      for (const line of cost) {
        grid.push(atlasValueRow(line, ATLAS_COST_COLUMNS, 2));
        const la = Array.isArray(line.attachList) ? line.attachList : [];
        if (la.length) atlasPushSection(grid, "Attachment List", 3, ATLAS_COST_ATTACH_COLUMNS, 3, la);
      }
    }

    // --- Shipping Activity & History (all export columns) + nested Daily Status History ---
    const sah = Array.isArray(rec.ShippingActivityHistory) ? rec.ShippingActivityHistory : [];
    if (sah.length) {
      const first = sah[0];
      grid.push(atlasRow([[2, "Shipping Activity & History"]]));
      grid.push(atlasHeaderRow(ATLAS_SHIPACT_COLUMNS, 2));
      grid.push(atlasValueRow(atlasShipActRow(first), ATLAS_SHIPACT_COLUMNS, 2));
      // Daily Status History — title in col C, Date/Notes in cols C/D (PMR daily check).
      // Cols E/F (not in the Excel export): each entry's ID and when it was entered —
      // the COP uses them to edit an entry; every other reader stops at col D.
      const daily = Array.isArray(first.dailyPOCList) ? first.dailyPOCList : [];
      if (daily.length) {
        grid.push(atlasRow([[3, "Daily Status History"]]));
        grid.push(atlasRow([[3, "Date"], [4, "Notes/Comments"], [5, "Entry ID"], [6, "Entered"]]));
        for (const dp of daily) {
          const dStr = dp.pocDate_UDQ || atlasCell(dp.pocDate);
          grid.push(atlasRow([[3, dStr], [4, dp.pocNotesComments == null ? null : String(dp.pocNotesComments)],
            [5, dp.id == null ? null : String(dp.id)], [6, dp.createdDate == null ? null : String(dp.createdDate)]]));
        }
      }
    }

    // --- Activity Tracker List (PR / PMCT / WS; Christmas Tree PR status checks) ---
    const atl = Array.isArray(rec.ActivityTrackerList) ? rec.ActivityTrackerList : [];
    if (atl.length) atlasPushSection(grid, "Activity Tracker List", 2, ATLAS_ACTIVITY_COLUMNS, 2, atl);

    // --- Linked Request List (consolidation analysis) ---
    const lr = Array.isArray(rec.LinkedRequests) ? rec.LinkedRequests : [];
    if (lr.length) atlasPushSection(grid, "Linked Request List", 2, ATLAS_LINKED_COLUMNS, 2, lr);

    // --- Workflow Logs (Christmas Tree dates/approved amount, Record Audit) ---
    // Sits after the Linked Request List, as in the export. A blank Total Cost
    // ("") becomes an empty cell so it reads like the export's blank.
    const wfl = (Array.isArray(rec.WorkflowLogs) ? rec.WorkflowLogs : [])
      .map((w) => ({ ...w, totalCostDisplay: w.totalCostDisplay || null }));
    if (wfl.length) atlasPushSection(grid, "Workflow Logs", 2, ATLAS_WORKFLOW_COLUMNS, 2, wfl);

  }
  return grid;
}

/** Shipping-activity record with every *_UDQ date/time filled: when ATLAS sends
    only the raw ISO value, format that instead so the cell isn't left blank. */
function atlasShipActRow(sa) {
  const out = Object.assign({}, sa);
  for (const [key] of ATLAS_SHIPACT_COLUMNS) {
    if (!/_UDQ$/.test(key) || (out[key] !== null && out[key] !== undefined && out[key] !== "")) continue;
    const raw = sa[key.slice(0, -4)];
    if (raw !== null && raw !== undefined && raw !== "") out[key] = atlasCell(raw);
  }
  return out;
}

/**
 * Build a single-WMTR PROPERTY grid:
 *   row 1  = 101 property headers
 *   row 2  = property scalar values
 *   row 3  = "Inventory List" (col B)
 *   row 4  = property inventory headers (col B..)  <- detectUdqType keys on this
 *   row 5+ = ProcurementInventory item rows
 * One record only (the inventory header must land on row 4 for detection).
 */
function atlasPropertyRecordToGrid(rec) {
  const grid = [];
  grid.push(ATLAS_PROP_SCALAR_COLUMNS.map((p) => p[1]));        // row 1: headers
  grid.push(ATLAS_PROP_SCALAR_COLUMNS.map((p) => atlasCell(rec[p[0]]))); // row 2: values
  grid.push(atlasRow([[2, "Inventory List"]]));                 // row 3: title (col B)
  grid.push(atlasHeaderRow(ATLAS_PROP_INVENTORY_COLUMNS, 2));   // row 4: inv headers
  const inv = Array.isArray(rec.ProcurementInventory) ? rec.ProcurementInventory : [];
  for (const it of inv) grid.push(atlasValueRow(it, ATLAS_PROP_INVENTORY_COLUMNS, 2));
  return grid;
}

/** Write a grid to an in-memory .xlsx (so it flows through the existing loadFile). */
function atlasGridToXlsxBuffer(grid) {
  const aoa = grid.map((row) => (row || []).map((c) => (c === null || c === undefined ? "" : c)));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "UserDefinedQuery");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" });
}

/* -------------------------------------------------------------------------
   WMTR matching (for the Shipping single-WMTR slice)
   ------------------------------------------------------------------------- */
function atlasLast5(s) {
  const m = String(s || "").match(/(\d{5})(?!.*\d)/);
  return m ? m[1] : "";
}
function atlasFindRecords(records, query) {
  const q = String(query || "").trim();
  if (!q) return [];
  const qUpper = q.toUpperCase();
  const qLast5 = atlasLast5(q);
  const seen = new Set();
  const out = [];
  for (const r of records) {
    const g = String(r.GMTRNumber || "");
    if (!g || seen.has(g)) continue;
    const hit = (qLast5 && atlasLast5(g) === qLast5) || g.toUpperCase().includes(qUpper);
    if (hit) { seen.add(g); out.push(r); }
  }
  return out;
}

/* -------------------------------------------------------------------------
   FETCH — rides the ATLAS session cookie (same-origin). Detects the common
   "logged-out returns the HTML login page" case and reports it clearly.
   ------------------------------------------------------------------------- */
async function atlasFetchUdqJson(id, extraQuery, meta) {
  const url = atlasUdqUrl(id, extraQuery);
  let resp;
  try {
    resp = await fetch(url, { credentials: "include", headers: { Accept: "application/json" } });
  } catch (e) {
    throw new Error(`Couldn't reach ATLAS (${e.message}). Make sure you're signed in to ATLAS and on the network.`);
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new Error(`ATLAS denied the request (HTTP ${resp.status}). Sign in to ATLAS and try again.`);
  }
  if (resp.redirected && /login|signin|sign-in/i.test(resp.url)) {
    throw new Error("Your ATLAS session looks expired (it redirected to the login page). Refresh ATLAS, sign in, then try again.");
  }
  const ctype = (resp.headers.get("content-type") || "").toLowerCase();
  const text = await resp.text();
  if (!resp.ok) throw new Error(`ATLAS returned HTTP ${resp.status}.`);
  if (ctype.includes("text/html") || /^\s*<(?:!doctype|html)/i.test(text)) {
    throw new Error("ATLAS returned a web page instead of data — usually an expired session. Refresh ATLAS, sign in, then try again.");
  }
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new Error(`Couldn't read the ATLAS response as JSON (${e.message}).`); }
  if (meta) {
    const ch = ATLAS_UDQ_CONFIG.changes || {};
    meta.stamp = (ch.stampHeader && resp.headers.get(ch.stampHeader)) ||
      (ch.stampField && data && !Array.isArray(data) && data[ch.stampField] != null ? String(data[ch.stampField]) : "");
  }
  if (!Array.isArray(data)) {
    if (data && Array.isArray(data.data)) data = data.data;       // tolerate {data:[...]}
    else throw new Error("Unexpected ATLAS response shape — expected a list of UDQ records.");
  }
  AtlasLive.ok = true;
  return data;
}

/* -------------------------------------------------------------------------
   ORCHESTRATION — fetch -> (slice) -> grid -> xlsx -> existing loadFile()
   ------------------------------------------------------------------------- */

/** The grid exactly as writing it to .xlsx and reading it back would give it
    (cells inside a row -> text, blanks -> "", every row padded with null to the
    widest row) — without the slow round trip. Checked cell-for-cell against
    the real SheetJS round trip. */
function atlasGridAsRead(grid) {
  let w = 0;
  for (const row of grid) if (row && row.length > w) w = row.length;
  return grid.map((row) => {
    const r = row || [], out = new Array(w);
    for (let c = 0; c < w; c++) out[c] = c < r.length ? (r[c] == null ? "" : String(r[c])) : null;
    return out;
  });
}

/** Load a grid through the normal pipeline (detect type, read, render). */
async function atlasLoadGridAsFile(grid, label) {
  await loadFile({ name: label }, atlasGridAsRead(grid));
}

function atlasSetStatus(msg, isErr) {
  const status = document.getElementById("loadStatus");
  if (!status) return;
  status.classList.toggle("err", !!isErr);
  status.textContent = msg;
}

/* -------------------------------------------------------------------------
   ONE "Shipping or Property" lookup. WMTR numbers are unique across services
   (the numeric segment never repeats between an SRF and a PR), so the user
   just types the number and the utility finds which UDQ holds it.
   ------------------------------------------------------------------------- */

const ATLAS_DS_LABEL = { shipping: "SRF", property: "PR" };

/** Which single-WMTR UDQ a typed WMTR names by its suffix: "shipping" for …-SRF,
 *  "property" for …/PR, "other" for …/PMCT or …/WS (not fetchable here), else "". */
function atlasWmtrService(wmtr) {
  const s = String(wmtr || "").trim().toUpperCase();
  if (/[-\/\s]SRF$/.test(s)) return "shipping";
  if (/[-\/\s]PR$/.test(s)) return "property";
  if (/[-\/\s](PMCT|WS)$/.test(s)) return "other";
  return "";
}

/** The server-side filter value for an entry. ATLAS's requestNumber is a
 *  CONTAINS match on the request number only — the WMTR's numeric segment
 *  (10223 in WMTR-26-1-P-RO-10223-SRF) — so a full WMTR or "10223/PR" must be
 *  reduced to its last run of digits or the server returns nothing. The full
 *  text is still used for the suffix routing and the client-side re-check. */
function atlasRequestNumberQuery(wmtr) {
  if (!ATLAS_UDQ_CONFIG.requestNumberParam) return undefined;
  const m = String(wmtr || "").match(/(\d+)(?!.*\d)/);
  const num = m ? m[1] : String(wmtr || "").trim();
  return `${encodeURIComponent(ATLAS_UDQ_CONFIG.requestNumberParam)}=${encodeURIComponent(num)}`;
}

/** Fetch one single-WMTR UDQ and return its records matching the entry, as
 *  [{ ds, rec }]. Server-filtered (requestNumberParam) when configured; else a
 *  full pull sliced client-side. Throws on a missing ID or fetch failure. */
async function atlasFetchWmtrMatches(ds, wmtr) {
  const id = atlasIds()[ds];
  if (!id) throw new Error(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} ${ATLAS_DS_LABEL[ds]} UDQ ID configured. Set it in Settings ▸ ATLAS data source, or in ATLAS_UDQ_CONFIG.`);
  const q = atlasRequestNumberQuery(wmtr);
  const recs = await atlasFetchUdqJson(id, q);
  const matches = atlasFindRecords(recs, wmtr);
  // Server already filtered: trust what it returned when the client re-check
  // finds nothing more specific. A full pull is only ever trusted via matches.
  const chosen = matches.length ? matches : (q ? recs : []);
  return chosen.filter((r) => r && String(r.GMTRNumber || "").trim()).map((rec) => ({ ds, rec }));
}

/** Load one fetched record through the normal pipeline. */
async function atlasLoadWmtrRecord(hit, wmtr) {
  const last5 = atlasLast5(hit.rec.GMTRNumber) || wmtr;
  if (hit.ds === "property") {
    await atlasLoadGridAsFile(atlasPropertyRecordToGrid(hit.rec), `ATLAS API — Property WMTR ${last5}`);
  } else {
    await atlasLoadGridAsFile(atlasRecordsToGrid([hit.rec]), `ATLAS API — WMTR ${last5}`);
  }
}

/** Shipping or Property by WMTR: one entry, the right UDQ found automatically. */
async function atlasLoadRequest(wmtrIn) {
  const wmtr = String(wmtrIn || "").trim();
  if (!wmtr) { atlasSetStatus("Enter a WMTR number to fetch a shipping or property request.", true); return; }
  if ((wmtr.replace(/\D/g, "").length) < ATLAS_MIN_REQUEST_DIGITS) {
    atlasSetStatus(`Enter at least ${ATLAS_MIN_REQUEST_DIGITS} digits of the WMTR/request number so the search is specific enough.`, true);
    return;
  }
  const svc = atlasWmtrService(wmtr);
  if (svc === "other") {
    atlasSetStatus(`"${wmtr}" is a PMCT / WS request — only Shipping (SRF) and Property (PR) requests can be fetched here.`, true);
    return;
  }
  // A suffix names the UDQ; a bare number searches both (in parallel).
  const ids = atlasIds();
  const want = svc ? [svc] : ["shipping", "property"].filter((ds) => ids[ds]);
  if (!want.length) {
    atlasSetStatus(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} SRF or PR UDQ ID configured. Set them in Settings ▸ ATLAS data source, or in ATLAS_UDQ_CONFIG.`, true);
    return;
  }
  atlasSetStatus(`Fetching WMTR ${wmtr} from ATLAS…`);
  const results = await Promise.all(want.map((ds) =>
    atlasFetchWmtrMatches(ds, wmtr).then((hits) => ({ ds, hits }), (err) => ({ ds, err }))));
  const hits = results.flatMap((r) => r.hits || []);
  const errs = results.filter((r) => r.err);
  if (errs.length) console.error(errs.map((r) => r.err));
  try {
    if (!hits.length) {
      if (errs.length) { atlasSetStatus(errs[0].err.message || String(errs[0].err), true); return; }
      atlasSetStatus(`WMTR "${wmtr}" wasn't found in ${want.length > 1 ? "Shipping or Property" : ATLAS_DS_LABEL[want[0]]}. Check the number, or your ATLAS permissions for that request.`, true);
      return;
    }
    // One UDQ couldn't be searched: the request may be in the one that failed,
    // so never auto-load what the other returned — say so, and let the user pick.
    if (errs.length) {
      atlasRenderWmtrPicker(hits);
      const why = String(errs[0].err.message || errs[0].err).replace(/\.\s*$/, "");
      atlasSetStatus(`Couldn't search ${errs.map((r) => ATLAS_DS_LABEL[r.ds]).join(" or ")}: ${why}. ` +
        `Pick from what ${ATLAS_DS_LABEL[hits[0].ds]} returned (Fetch / UDQ menu) only if it's the right request.`, true);
      return;
    }
    // More than one record in play (a partial number, or a broad contains-match)
    // -> let the user pick rather than silently loading the first.
    if (hits.length > 1) {
      atlasRenderWmtrPicker(hits);
      atlasSetStatus(`${hits.length} requests match "${wmtr}" — pick one in the Fetch / UDQ menu.`);
      return;
    }
    await atlasLoadWmtrRecord(hits[0], wmtr);
  } catch (e) {
    console.error(e);
    atlasSetStatus(e.message || String(e), true);
  }
}

/**
 * Fetch + load.
 *   opts.dataset : "metrics" | "request" (Shipping or Property, found by WMTR)
 *                  | "shipping" | "property" (one UDQ — used by the pick list)
 *   opts.wmtr    : WMTR number (last-5 or full) — required except for "metrics"
 */
async function loadFromAtlasUdq(opts) {
  const ids = atlasIds();
  const dataset = opts.dataset;

  if (dataset === "request") { await atlasLoadRequest(opts.wmtr); return; }

  if (dataset === "property") {
    const wmtr = String(opts.wmtr || "").trim();
    if (!wmtr) { atlasSetStatus("Enter a WMTR number to fetch a property request.", true); return; }
    if ((wmtr.replace(/\D/g, "").length) < ATLAS_MIN_REQUEST_DIGITS) {
      atlasSetStatus(`Enter at least ${ATLAS_MIN_REQUEST_DIGITS} digits of the WMTR/request number so the search is specific enough.`, true);
      return;
    }
    const id = ids.property;
    if (!id) { atlasSetStatus(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} PR UDQ ID configured. Set it in Settings ▸ ATLAS data source, or in ATLAS_UDQ_CONFIG.`, true); return; }
    try {
      // Server-side filter (same ?requestNumber= as Shipping; confirmed on the PR
      // UDQ). Falls back to a full pull + client slice if the param is cleared.
      const q = atlasRequestNumberQuery(wmtr);   // numeric segment only
      atlasSetStatus(q ? `Fetching Property WMTR ${wmtr} from ATLAS…` : "Fetching Property UDQ from ATLAS…");
      const recs = await atlasFetchUdqJson(id, q);
      const matches = atlasFindRecords(recs, wmtr);
      const chosen = matches.length ? matches : recs;   // server already filtered
      if (!chosen.length) {
        atlasSetStatus(`WMTR "${wmtr}" wasn't found in the Property UDQ. Check the number, or your ATLAS permissions for that request.`, true);
        return;
      }
      // More than one record in play -> disambiguate rather than silently loading
      // the first (mirrors the Shipping guard).
      if (chosen.length > 1) { atlasRenderWmtrPicker(matches.length ? matches : chosen, "property"); return; }
      await atlasLoadGridAsFile(atlasPropertyRecordToGrid(chosen[0]), `ATLAS API — Property WMTR ${atlasLast5(chosen[0].GMTRNumber) || wmtr}`);
    } catch (e) {
      console.error(e);
      atlasSetStatus(e.message || String(e), true);
    }
    return;
  }

  const id = ids[dataset];
  if (!id) {
    atlasSetStatus(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} UDQ ID configured for "${dataset}". Set it in Settings ▸ ATLAS data source, or in ATLAS_UDQ_CONFIG.`, true);
    return;
  }

  try {
    if (dataset === "shipping") {
      const wmtr = String(opts.wmtr || "").trim();
      if (!wmtr) { atlasSetStatus("Enter a WMTR number to fetch a single shipment.", true); return; }
      if ((wmtr.replace(/\D/g, "").length) < ATLAS_MIN_REQUEST_DIGITS) {
        atlasSetStatus(`Enter at least ${ATLAS_MIN_REQUEST_DIGITS} digits of the WMTR/request number so the search is specific enough.`, true);
        return;
      }

      // Server-side filter wired: pull just the matching record(s).
      if (ATLAS_UDQ_CONFIG.requestNumberParam) {
        atlasSetStatus(`Fetching WMTR ${wmtr} from ATLAS…`);
        const recs = await atlasFetchUdqJson(id, atlasRequestNumberQuery(wmtr));   // numeric segment only
        const matches = atlasFindRecords(recs, wmtr);
        const chosen = matches.length ? matches : recs;   // server already filtered
        if (!chosen.length) { atlasSetStatus(`ATLAS returned no records for "${wmtr}". Check the number, or your ATLAS permissions for that request.`, true); return; }
        // More than one record in play (e.g. a broad contains-match, or the combined
        // Metrics UDQ holding the same number across services) -> disambiguate rather
        // than silently loading the first. Prefer the client-matched subset when we
        // have one; otherwise show whatever the server returned.
        if (chosen.length > 1) { atlasRenderWmtrPicker(matches.length ? matches : chosen); return; }
        await atlasLoadGridAsFile(atlasRecordsToGrid([chosen[0]]), `ATLAS API — WMTR ${atlasLast5(chosen[0].GMTRNumber) || wmtr}`);
        return;
      }

      // Client-side slice of the combined UDQ.
      atlasSetStatus("Fetching from ATLAS…");
      const recs = await atlasFetchUdqJson(id);
      const matches = atlasFindRecords(recs, wmtr);
      if (!matches.length) {
        atlasSetStatus(`WMTR "${wmtr}" wasn't found in the UDQ (it returned ${recs.length} record${recs.length === 1 ? "" : "s"}). Check the number, or your ATLAS permissions for that request.`, true);
        return;
      }
      if (matches.length > 1) { atlasRenderWmtrPicker(matches); return; }
      await atlasLoadGridAsFile(atlasRecordsToGrid([matches[0]]), `ATLAS API — WMTR ${atlasLast5(matches[0].GMTRNumber) || wmtr}`);
      return;
    }

    // dataset === "metrics"
    await atlasLoadMetrics();
  } catch (e) {
    console.error(e);
    atlasSetStatus(e.message || String(e), true);
  }
}

/* -------------------------------------------------------------------------
   SAVED COPY — the last Metrics pull is kept in this browser (IndexedDB, ~5 MB)
   ONLY while "changed since" pulls are switched on (atlasChangesOn), so that
   pull has something to merge into. It is never shown on its own: the
   Dashboard stays blank until a pull from ATLAS has finished (2.9.0 — a saved
   copy on screen looked like fresh data). With "changed since" off, nothing is
   saved and any copy an older version left behind is deleted. Keyed by env +
   UDQ ID. Any storage failure just means no saved copy.
   ------------------------------------------------------------------------- */
function atlasCacheDb() {
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open("atlas-udq-cache", 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore("udq");
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });
}
async function atlasCacheGet(key) {
  try {
    const db = await atlasCacheDb();
    return await new Promise((resolve) => {
      const rq = db.transaction("udq").objectStore("udq").get(key);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => resolve(null);
    });
  } catch (e) { return null; }
}
async function atlasCachePut(key, val) {
  try {
    const db = await atlasCacheDb();
    await new Promise((resolve) => {
      const tx = db.transaction("udq", "readwrite");
      tx.objectStore("udq").put(val, key);
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    });
  } catch (e) { /* no saved copy this time */ }
}
function atlasMetricsCacheKey() { return `metrics|${ATLAS_UDQ_CONFIG.env}|${atlasIds().metrics}`; }

/** "Only what changed" pulls are set up (ATLAS_UDQ_CONFIG.changes). */
function atlasChangesOn() {
  const ch = ATLAS_UDQ_CONFIG.changes || {};
  return !!(ch.param && (ch.stampHeader || ch.stampField));
}

/** The saved copy of the last Metrics pull: { records, at, fullAt, stamp } or null. */
async function atlasSavedMetrics() {
  if (!atlasIds().metrics) return null;
  const saved = await atlasCacheGet(atlasMetricsCacheKey());
  return saved && Array.isArray(saved.records) && saved.records.length ? saved : null;
}

/** Pull the Metrics UDQ from ATLAS — only what changed since the saved copy
    when ATLAS supports it, else everything — save it, and return the usable
    records. Throws on failure. opts.quiet: leave the status line alone. */
async function atlasPullMetricsRecords(opts) {
  const say = (m) => { if (!(opts && opts.quiet)) atlasSetStatus(m); };
  // opts.fast: the fast Dashboard UDQ (recent / active records only) — always a
  // plain full pull of that UDQ, never saved (the saved copy is the full UDQ's).
  if (opts && opts.fast) {
    const fid = atlasIds().metricsFast;
    if (!fid) throw new Error("No Fast SRF UDQ ID configured.");
    say("Fetching the active shipments from ATLAS…");
    const fast = (await atlasFetchUdqJson(fid)).filter((r) => r && String(r.GMTRNumber || "").trim());
    if (!fast.length) throw new Error("ATLAS returned no usable records.");
    return fast;
  }
  const id = atlasIds().metrics;
  if (!id) throw new Error(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} SRF UDQ ID configured. Set it in Settings ▸ ATLAS data source, or in ATLAS_UDQ_CONFIG.`);
  const ch = ATLAS_UDQ_CONFIG.changes || {};
  const saved = atlasChangesOn() ? await atlasSavedMetrics() : null;
  const delta = !!(saved && saved.stamp && Date.now() - (saved.fullAt || 0) < (ch.fullEveryHours || 12) * 3600000);
  const meta = {};
  let recs;
  if (delta) {
    say("Getting the latest changes from ATLAS…");
    const changed = await atlasFetchUdqJson(id, `${encodeURIComponent(ch.param)}=${encodeURIComponent(saved.stamp)}`, meta);
    const byWmtr = new Map(saved.records.map((r) => [String(r.GMTRNumber).trim(), r]));
    for (const r of changed) if (r && String(r.GMTRNumber || "").trim()) byWmtr.set(String(r.GMTRNumber).trim(), r);
    recs = Array.from(byWmtr.values());
  } else {
    say("Fetching Metrics UDQ from ATLAS…");
    recs = await atlasFetchUdqJson(id, undefined, meta);
  }
  const usable = recs.filter((r) => r && String(r.GMTRNumber || "").trim());
  if (!usable.length) throw new Error("ATLAS returned no usable records.");
  const now = Date.now();
  if (atlasChangesOn()) {
    await atlasCachePut(atlasMetricsCacheKey(),
      { records: usable, at: now, fullAt: delta ? saved.fullAt : now, stamp: meta.stamp || "" });
  } else {
    try { indexedDB.deleteDatabase("atlas-udq-cache"); } catch (e) { /* nothing saved */ }
  }
  return usable;
}

/** Load Metrics records into the Utility (opens the COP). */
async function atlasLoadMetricsRecords(recs, label) {
  await atlasLoadGridAsFile(atlasRecordsToGrid(recs), label || `ATLAS API — Metrics (${recs.length} records)`);
}

/** Pull the Metrics UDQ and load it. Throws on failure; returns the record count. */
async function atlasLoadMetrics() {
  const recs = await atlasPullMetricsRecords();
  if (typeof CopPull !== "undefined") { CopPull.partial = false; CopPull.full = recs; }   // the full UDQ is in
  await atlasLoadMetricsRecords(recs);
  return recs.length;
}

/* -------------------------------------------------------------------------
   Christmas Tree — fetch all FOUR per-service UDQs in one action.
   Returns a friendly "not configured" message when a service's UDQ ID is blank
   for its UDQ (atlasIds().christmasTree = the SRF / PR / PMCT / WS UDQs).
   ------------------------------------------------------------------------- */

/**
 * Build a Christmas-Tree-ready grid from ATLAS JSON records.
 * atlasRecordsToGrid() emits the scalar row, Inventory, Attachments, (SRF)
 * Daily Status History, (PR/PMCT/WS) Activity Tracker List and Workflow Logs.
 */
function atlasXmasTreeGrid(records) {
  return atlasRecordsToGrid(records);
}

async function loadFromAtlasXmasTree(opts) {
  const cfg = atlasIds().christmasTree || {};
  const all = [["SRF", "srf"], ["PR", "pr"], ["PMCT", "pmct"], ["WS", "ws"]];
  const want = opts && opts.service ? String(opts.service).toUpperCase() : null;
  // opts.services: a list (Procurement / Property tabs pull just ["PR", "PMCT"]).
  const wantList = opts && Array.isArray(opts.services) ? opts.services.map((s) => String(s).toUpperCase()) : null;
  const services = want ? all.filter(([svc]) => svc === want) : wantList ? all.filter(([svc]) => wantList.indexOf(svc) !== -1) : all;
  const configured = services.filter(([, key]) => String(cfg[key] || "").trim());

  const status = (m, err) => (typeof xtSetStatus === "function" ? xtSetStatus(m, err) : atlasSetStatus(m, err));

  if (!configured.length) {
    const which = want ? `the ${want} UDQ ID is` : wantList ? `the ${wantList.join(" / ")} UDQ IDs are` : "any of the SRF / PR / PMCT / WS UDQ IDs are";
    status(`No ${ATLAS_UDQ_CONFIG.env.toUpperCase()} ${which} configured. Set the SRF / PR / PMCT / WS IDs in Settings \u25b8 ATLAS data source (or in ATLAS_UDQ_CONFIG). For now, drag the UDQ exports onto the drop zone above.`, true);
    return;
  }

  // All services pull at once. opts.srfRecords: Metrics records just pulled —
  // the same search as the SRF Christmas Tree UDQ — used instead of pulling SRF again.
  status(`Fetching ${configured.map(([svc]) => svc).join(", ")} UDQ${configured.length === 1 ? "" : "s"} from ATLAS…`, false);
  const pulled = await Promise.all(configured.map(([svc, key]) =>
    (svc === "SRF" && opts && Array.isArray(opts.srfRecords) ? Promise.resolve(opts.srfRecords)
      : atlasFetchUdqJson(String(cfg[key]).trim()))
      .then((recs) => ({ svc, recs }), (err) => ({ svc, err }))));
  let ok = 0;
  const probs = [];
  for (const { svc, recs, err } of pulled) {
    try {
      if (err) throw err;
      const usable = (recs || []).filter((r) => r && String(r.GMTRNumber || "").trim());
      if (!usable.length) { probs.push(`ATLAS returned no records for the ${svc} UDQ.`); continue; }
      const grid = atlasXmasTreeGrid(usable);
      const { records, untagged } = xtParseRecords(grid, svc);
      XTree.slots[svc] = { fileName: `ATLAS ${svc} UDQ`, records, untagged, grid, at: Date.now() };   // at: Procurement / Property tabs' freshness check
      ok++;
    } catch (e) {
      console.error(e);
      probs.push(`Couldn't fetch the ${svc} UDQ: ${e.message || e}`);
    }
  }
  if (probs.length) status(probs.join(" "), true);
  if (ok) {
    if (!probs.length) status(`Fetched ${ok} service UDQ${ok === 1 ? "" : "s"} from ATLAS.`, false);
    // opts.quiet (the COP's background pull): only redraw if the Christmas Tree (or the
    // Procurement / Property tabs, which read the same PR / PMCT slots) is on screen.
    const quiet = opts && opts.quiet && AppState.activeTool !== "xmastree" &&
      !(typeof pmIsTool === "function" && pmIsTool(AppState.activeTool));
    if (!quiet && typeof renderWorkspace === "function") renderWorkspace();
  }
  return ok;
}

/* -------------------------------------------------------------------------
   UI — a "Fetch from ATLAS" popover anchored under the topbar button.

   ATLAS is becoming the primary data path, so Fetch lives in the header and the
   manual UDQ drop zone is de-emphasised (see loaderView). The popover has one
   "Shipping or Property" WMTR entry that searches both single-WMTR UDQs and
   loads whichever holds that number (atlasLoadRequest), a UDQ drop target,
   Consolidated shipment and Manual entry. (No "Metrics" button since 2.9.9 —
   the Dashboard pulls the whole UDQ itself when it opens.)
   ------------------------------------------------------------------------- */

/** Where the multi-match WMTR picker renders (inside the header popover). */
function atlasPickHost() { return document.getElementById("atlasFetchPop"); }

/** items: [{ ds, rec }] (from the Shipping-or-Property lookup), or raw records
 *  from one UDQ named by `dataset`. A choice loads the record already fetched —
 *  no second query (re-querying with the full WMTR would miss: the server's
 *  requestNumber filter matches the numeric segment only). */
function atlasRenderWmtrPicker(items, dataset) {
  const host = atlasPickHost();
  if (!host) return;
  const list = host.querySelector(".atlas-pick-list");
  if (!list) return;
  const hits = items.map((x) => (x && x.rec ? x : { ds: dataset || "shipping", rec: x }));
  const mixed = new Set(hits.map((h) => h.ds)).size > 1;
  const rows = hits.map((h, i) => {
    const g = String(h.rec.GMTRNumber || "");
    const t = String(h.rec.RequestTitle || "");
    const tag = mixed ? `<b>${h.ds === "property" ? "PR" : "SR"}</b> · ` : "";
    return `<button class="btn ghost atlas-pick" data-i="${i}" style="display:block;width:100%;text-align:left;margin:4px 0">${tag}${esc(g)} — ${esc(t)}</button>`;
  }).join("");
  const head = hits.length > 1 ? "Several WMTRs match — pick one:" : "Is this the right request?";
  list.innerHTML = `<div class="dz-sub" style="margin:6px 0">${head}</div>${rows}`;
  list.querySelectorAll(".atlas-pick").forEach((b) => {
    b.addEventListener("click", async () => {
      list.innerHTML = "";
      const hit = hits[Number(b.getAttribute("data-i"))];
      try {
        await atlasLoadWmtrRecord(hit, String(hit.rec.GMTRNumber || ""));
      } catch (e) {
        console.error(e);
        atlasSetStatus(e.message || String(e), true);
      }
    });
  });
}

function atlasBuildPop() {
  const host = document.getElementById("atlasFetchPop");
  if (!host) return;
  const showDrop = (typeof AtlasSettings === "undefined") ||
    (AtlasSettings.get().loaderView !== "hide");   // default: checked/visible
  host.innerHTML = `
    <span class="ap-label">Fetch from ATLAS / UDQ</span>
    <div class="ap-wmtr" id="apWmtr">
      <label for="apWmtrInput" id="apWmtrLabel">Shipping or Property — WMTR number</label>
      <div class="ap-wmtr-row">
        <input id="apWmtrInput" type="text" placeholder="e.g. 10097, or the full WMTR" autocomplete="off">
        <button class="btn primary" id="apGo" type="button">Fetch</button>
      </div>
    </div>
    <div class="atlas-pick-list"></div>
    <div class="ap-drop" id="apDrop" tabindex="0" role="button" aria-label="Drop a UDQ Excel file, or click to browse">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>
      <div class="ap-drop-title">Drop a UDQ</div>
      <div class="ap-drop-sub">or click to browse (.xlsx)</div>
    </div>
    <div class="ap-manual" style="margin-top:10px;">
      <button class="btn ghost" type="button" id="apConsol" style="width:100%;font-size:12px;padding:7px 10px;"
              title="Consolidate multiple WMTRs into one shipment">Consolidated shipment&hellip;</button>
    </div>
    <div class="ap-manual" style="margin-top:6px;">
      <button class="btn ghost" type="button" id="apManual" style="width:100%;font-size:12px;padding:7px 10px;"
              title="Build any Shipping or Property document by typing in the details — no UDQ needed">No UDQ? Manual entry</button>
    </div>
    <div class="ap-foot">
      <input type="checkbox" id="apShowDrop" ${showDrop ? "checked" : ""}>
      <label for="apShowDrop">Keep UDQ drop zone visible</label>
    </div>`;

  // The WMTR entry is always showing: one Shipping-or-Property lookup finds
  // whether the number is an SR or a PR, so there's nothing to pick first.
  const wmtrInput = host.querySelector("#apWmtrInput");
  const pickList = host.querySelector(".atlas-pick-list");

  const fireWmtr = () => {
    pickList.innerHTML = "";
    loadFromAtlasUdq({ dataset: "request", wmtr: wmtrInput.value });
  };

  host.querySelectorAll(".ap-type").forEach((btn) => {
    btn.addEventListener("click", () => {
      // Metrics — no WMTR needed; fetch immediately and close.
      pickList.innerHTML = "";
      atlasClosePop();
      loadFromAtlasUdq({ dataset: btn.getAttribute("data-ds") });
    });
  });

  host.querySelector("#apGo").addEventListener("click", fireWmtr);
  wmtrInput.addEventListener("keydown", (e) => { if (e.key === "Enter") fireWmtr(); });

  // In-popover manual UDQ drop zone — reuses the main #fileInput plumbing for
  // browse, and the global loadFile() pipeline for drops.
  const drop = host.querySelector("#apDrop");
  const browse = () => { const fi = document.getElementById("fileInput"); if (fi) fi.click(); };
  drop.addEventListener("click", browse);
  drop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); browse(); }
  });
  for (const evt of ["dragover", "dragenter"]) {
    drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.add("dragover"); });
  }
  for (const evt of ["dragleave", "drop"]) {
    drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.remove("dragover"); });
  }
  drop.addEventListener("drop", (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f && typeof loadFile === "function") { loadFile(f); atlasClosePop(); }
  });

  // Consolidated shipment (consol.js) — moved here from its own top-bar icon.
  host.querySelector("#apConsol").addEventListener("click", () => {
    atlasClosePop();
    if (typeof openConsol === "function") openConsol();
  });

  // Manual entry — build Shipping / Property documents with no UDQ (manual_details.js).
  host.querySelector("#apManual").addEventListener("click", () => {
    atlasClosePop();
    if (typeof mdStartManual === "function") mdStartManual();
  });

  // View setting: checked -> compact drop zone visible in the main window;
  // unchecked -> main drop zone removed (drop into this popover instead).
  host.querySelector("#apShowDrop").addEventListener("change", (e) => {
    const view = e.target.checked ? "show" : "hide";
    if (typeof AtlasSettings !== "undefined") AtlasSettings.save({ loaderView: view });
    if (typeof applyLoaderView === "function") applyLoaderView(view);
  });
}

function atlasClosePop() {
  const btn = document.getElementById("atlasFetchBtn");
  const pop = document.getElementById("atlasFetchPop");
  if (pop) pop.classList.add("hidden");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function atlasInitFetchUi() {
  const btn = document.getElementById("atlasFetchBtn");
  const pop = document.getElementById("atlasFetchPop");
  if (!btn || !pop) return;
  let built = false;

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const showing = !pop.classList.contains("hidden");
    if (showing) { atlasClosePop(); return; }
    if (!built) { atlasBuildPop(); built = true; }
    // Reset transient state each open (picker); the WMTR box stays up, ready to type in.
    const pl = pop.querySelector(".atlas-pick-list"); if (pl) pl.innerHTML = "";
    const cb = pop.querySelector("#apShowDrop");
    if (cb && typeof AtlasSettings !== "undefined") cb.checked = (AtlasSettings.get().loaderView !== "hide");
    pop.classList.remove("hidden");
    btn.setAttribute("aria-expanded", "true");
    const wi = pop.querySelector("#apWmtrInput"); if (wi) wi.focus();
  });

  // Click-away / Esc closes the popover.
  document.addEventListener("click", (e) => {
    if (pop.classList.contains("hidden")) return;
    if (e.target === btn || btn.contains(e.target) || pop.contains(e.target)) return;
    atlasClosePop();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.classList.contains("hidden")) atlasClosePop();
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", atlasInitFetchUi);
}

/* Node/Jest export hook (browser ignores this) for offline testing. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    atlasRecordsToGrid, atlasGridToXlsxBuffer, atlasGridAsRead, atlasFindRecords,
    atlasCell, atlasFmtDate, atlasLast5, ATLAS_SCALAR_COLUMNS,
    // UDQ-ID resolution (built-in defaults + Settings overrides):
    ATLAS_UDQ_CONFIG, atlasBuiltinIds, atlasIdOverrides, atlasIds,
  };
}
