/* parser.js — Browser-side parser for Zerodha, Dhan & Groww (Equity + MF) */
(function (global) {
  "use strict";

  const MONTHS = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
  };

  function pad2(n) { return String(n).padStart(2, "0"); }

  function cleanStr(v) {
    if (v === null || v === undefined) return "";
    return String(v).replace(/\u00a0/g, " ").trim();
  }

  function parseNum(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    const s = cleanStr(v).replace(/,/g, "").replace(/₹/g, "").trim();
    if (!s || s === "-" || s === "—") return 0;
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  function roundTo(n, d) {
    const p = Math.pow(10, d);
    return Math.round((n + Number.EPSILON) * p) / p;
  }

  function excelSerialToISO(serial) {
    // Excel epoch 1899-12-30
    const ms = Math.round((serial - 25569) * 86400 * 1000);
    const dt = new Date(ms);
    if (isNaN(dt.getTime())) return null;
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  }

  function parseDateInfo(val) {
    if (val === null || val === undefined || val === "") return { date: null, executedAt: "" };
    if (val instanceof Date && !isNaN(val.getTime())) {
      const d = `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())}`;
      return { date: d, executedAt: d };
    }
    if (typeof val === "number" && val > 20000 && val < 80000) {
      const d = excelSerialToISO(val);
      return { date: d, executedAt: d || "" };
    }
    const s = cleanStr(val);
    if (!s) return { date: null, executedAt: "" };

    // ISO: 2026-07-01 or 2026-07-01T11:41:01
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?/);
    if (m) {
      const date = `${m[1]}-${m[2]}-${m[3]}`;
      return { date, executedAt: m[4] ? `${date}T${m[4]}` : date };
    }

    // DD-MM-YYYY [hh:mm AM/PM] (Groww Equity)
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
    if (m) {
      const date = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
      if (m[4]) {
        let hh = parseInt(m[4], 10);
        const mm = m[5];
        const ss = m[6] || "00";
        const ap = (m[7] || "").toUpperCase();
        if (ap === "PM" && hh < 12) hh += 12;
        if (ap === "AM" && hh === 12) hh = 0;
        return { date, executedAt: `${date}T${pad2(hh)}:${mm}:${ss}` };
      }
      return { date, executedAt: date };
    }

    // DD MMM YYYY [HH:mm:ss] (Dhan Eq, Dhan MF, Groww MF)
    m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?/);
    if (m) {
      const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (mon) {
        const date = `${m[3]}-${pad2(mon)}-${pad2(m[1])}`;
        return { date, executedAt: m[4] ? `${date}T${m[4]}` : date };
      }
    }

    // MMM DD YYYY (Groww MF header range)
    m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/);
    if (m) {
      const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
      if (mon) {
        const date = `${m[3]}-${pad2(mon)}-${pad2(m[2])}`;
        return { date, executedAt: date };
      }
    }

    return { date: null, executedAt: "" };
  }

  function getFYFromDate(isoDate) {
    if (!isoDate) return null;
    const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const startYear = mo >= 4 ? y : y - 1;
    const endShort = String(startYear + 1).slice(-2);
    return `${startYear}-${endShort}`;
  }

  function getCurrentFY() {
    const d = new Date();
    const y = d.getFullYear();
    const mo = d.getMonth() + 1;
    const startYear = mo >= 4 ? y : y - 1;
    return `${startYear}-${String(startYear + 1).slice(-2)}`;
  }

  function extractReportRange(text) {
    if (!text) return null;
    const m = text.match(/from\s+(.+?)\s+to\s+([A-Za-z0-9,\-\/ ]{8,24})/i);
    if (!m) return null;
    const s = parseDateInfo(m[1].trim()).date;
    const e = parseDateInfo(m[2].trim()).date;
    if (!s && !e) return null;
    return { start: s, end: e };
  }

  function normInstrumentKey(name) {
    return cleanStr(name)
      .toLowerCase()
      .replace(/\bdirect\s*-?\s*plan\b/g, "direct")
      .replace(/\bgrowth\s*-?\s*plan\b/g, "growth")
      .replace(/\bregular\s*-?\s*plan\b/g, "regular")
      .replace(/[^a-z0-9]+/g, "");
  }

  function slugify(str) {
    return cleanStr(str)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "client";
  }

  // RFC-4180 CSV parser (preserves strings without date mangling)
  function parseCSV(text) {
    const cleaned = text.replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inQuotes) {
        if (ch === '"') {
          if (cleaned[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { row.push(field); field = ""; }
        else if (ch === "\r") {
          if (cleaned[i + 1] === "\n") i++;
          row.push(field); rows.push(row); row = []; field = "";
        } else if (ch === "\n") {
          row.push(field); rows.push(row); row = []; field = "";
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  function readMetaKV(rows, endIdx) {
    const meta = { name: "", pan: "", clientId: "", ucc: "", email: "", mobile: "", rangeStart: null, rangeEnd: null, fy: null };
    for (let i = 0; i < Math.min(endIdx, rows.length); i++) {
      const r = rows[i] || [];
      for (let c = 0; c < r.length; c++) {
        const cell = cleanStr(r[c]);
        if (!cell) continue;
        const low = cell.toLowerCase();
        const nextVal = c + 1 < r.length ? cleanStr(r[c + 1]) : "";

        if (!meta.rangeStart) {
          const rng = extractReportRange(cell);
          if (rng) { meta.rangeStart = rng.start; meta.rangeEnd = rng.end; }
          else if (nextVal && low.includes("report")) {
            const rng2 = extractReportRange(nextVal);
            if (rng2) { meta.rangeStart = rng2.start; meta.rangeEnd = rng2.end; }
          }
        }
        if ((low === "name" || low === "client name") && nextVal && !meta.name) meta.name = nextVal;
        else if (low === "pan" && nextVal) meta.pan = nextVal.toUpperCase();
        else if (low === "client id" && nextVal) meta.clientId = nextVal.toUpperCase();
        else if ((low === "ucc" || low === "unique client code") && nextVal) meta.ucc = nextVal.toUpperCase();
        else if ((low === "email" || low === "email id") && nextVal) meta.email = nextVal;
        else if ((low === "mobile" || low === "mobile number") && nextVal) meta.mobile = nextVal;
      }
    }
    // Derive FY from report range (prefer end/start when same FY)
    const fyStart = getFYFromDate(meta.rangeStart);
    const fyEnd = getFYFromDate(meta.rangeEnd);
    if (fyStart && fyEnd) meta.fy = fyStart === fyEnd ? fyStart : `${fyStart}_to_${fyEnd}`;
    else meta.fy = fyEnd || fyStart || null;
    return meta;
  }

  function findHeader(rows) {
    const limit = Math.min(35, rows.length);
    for (let i = 0; i < limit; i++) {
      const cols = (rows[i] || []).map((c) => cleanStr(c).toLowerCase());
      const nonEmpty = cols.filter(Boolean);
      if (nonEmpty.length < 5) continue;

      const has = (kw) => cols.some((c) => c === kw || c.includes(kw));

      // Dhan Equity CSV
      if (has("scrip name") && has("buy qty") && has("sell qty")) {
        return { idx: i, broker: "dhan", assetClass: "equity", cols };
      }
      // Dhan MF XLSX
      if (has("order date") && has("scheme name") && (has("b / s") || has("b/s"))) {
        return { idx: i, broker: "dhan", assetClass: "mutual_fund", cols };
      }
      // Groww Equity XLSX
      if (has("stock name") && has("isin") && has("execution date")) {
        return { idx: i, broker: "groww", assetClass: "equity", cols };
      }
      // Groww MF XLSX
      if (has("scheme name") && has("transaction type") && has("units") && has("nav")) {
        return { idx: i, broker: "groww", assetClass: "mutual_fund", cols };
      }
      // Zerodha Equity / MF XLSX
      if (has("symbol") && has("isin") && has("trade date") && has("trade type") && has("trade id")) {
        return { idx: i, broker: "zerodha", assetClass: "auto", cols };
      }
    }
    return null;
  }

  function colIndex(cols, ...aliases) {
    for (const a of aliases) {
      const exact = cols.findIndex((c) => c === a);
      if (exact !== -1) return exact;
    }
    for (const a of aliases) {
      const part = cols.findIndex((c) => c.includes(a));
      if (part !== -1) return part;
    }
    return -1;
  }

  function zeroCharges() {
    return { total: 0, brokerage: 0, stt: 0, gst: 0, stampDuty: 0, sebiFees: 0, txnCharges: 0, other: 0 };
  }

  function isNumericCode(s) {
    return /^\d+(\.\d+)?$/.test(cleanStr(s));
  }

  function parseRows(rows, sheetName, fileName) {
    const det = findHeader(rows);
    if (!det) return null;

    const { idx, cols } = det;
    let { broker, assetClass } = det;
    const meta = readMetaKV(rows, idx);

    // Determine Zerodha asset class from header text, sheet name, or segment column
    if (broker === "zerodha" && assetClass === "auto") {
      const titleText = rows.slice(0, idx).flat().map(cleanStr).join(" ").toLowerCase();
      const sLow = (sheetName || "").toLowerCase();
      const fLow = (fileName || "").toLowerCase();
      if (titleText.includes("mutual fund") || sLow.includes("mutual") || fLow.includes("_mf_")) {
        assetClass = "mutual_fund";
      } else {
        assetClass = "equity";
      }
    }

    const occ = new Map();
    const nextOcc = (baseKey) => {
      const n = occ.get(baseKey) || 0;
      occ.set(baseKey, n + 1);
      return n;
    };

    const trades = [];
    const assetCode = assetClass === "equity" ? "eq" : "mf";

    if (broker === "dhan" && assetClass === "equity") {
      const iDate = colIndex(cols, "date");
      const iScrip = colIndex(cols, "scrip name");
      const iExch = colIndex(cols, "exchange");
      const iBill = colIndex(cols, "bill no.");
      const iBQ = colIndex(cols, "buy qty.");
      const iBV = colIndex(cols, "buy value");
      const iSQ = colIndex(cols, "sell qty.");
      const iSV = colIndex(cols, "sell value");
      const iBrk = colIndex(cols, "brokerage");
      const iGst = colIndex(cols, "gst");
      const iStt = colIndex(cols, "stt");
      const iSebi = colIndex(cols, "sebi fees");
      const iStamp = colIndex(cols, "stamp duty");
      const iTxn = colIndex(cols, "txn. charges");
      const iOth = colIndex(cols, "oth. charges");

      for (let r = idx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row || row.length < 8) continue;
        const { date, executedAt } = parseDateInfo(row[iDate]);
        if (!date) continue; // skips empty rows, Net P&L summary, NOTE footer

        const symbol = cleanStr(row[iScrip]);
        if (!symbol) continue;
        const exchange = cleanStr(row[iExch]).toUpperCase();
        const billNo = cleanStr(row[iBill]);
        const bq = parseNum(row[iBQ]);
        const bv = parseNum(row[iBV]);
        const sq = parseNum(row[iSQ]);
        const sv = parseNum(row[iSV]);

        const rawChg = {
          brokerage: iBrk !== -1 ? parseNum(row[iBrk]) : 0,
          gst: iGst !== -1 ? parseNum(row[iGst]) : 0,
          stt: iStt !== -1 ? parseNum(row[iStt]) : 0,
          sebiFees: iSebi !== -1 ? parseNum(row[iSebi]) : 0,
          stampDuty: iStamp !== -1 ? parseNum(row[iStamp]) : 0,
          txnCharges: iTxn !== -1 ? parseNum(row[iTxn]) : 0,
          other: iOth !== -1 ? parseNum(row[iOth]) : 0
        };
        rawChg.total = roundTo(
          rawChg.brokerage + rawChg.gst + rawChg.stt + rawChg.sebiFees +
          rawChg.stampDuty + rawChg.txnCharges + rawChg.other, 4
        );

        const both = bq > 0 && sq > 0;
        const sides = [];
        if (bq > 0) sides.push({ side: "BUY", qty: bq, val: bv, share: both ? bv / (bv + sv || 1) : 1 });
        if (sq > 0) sides.push({ side: "SELL", qty: sq, val: sv, share: both ? sv / (bv + sv || 1) : 1 });

        const nk = normInstrumentKey(symbol);
        for (const s of sides) {
          const chg = {
            brokerage: roundTo(rawChg.brokerage * s.share, 4),
            gst: roundTo(rawChg.gst * s.share, 4),
            stt: roundTo(rawChg.stt * s.share, 4),
            sebiFees: roundTo(rawChg.sebiFees * s.share, 4),
            stampDuty: roundTo(rawChg.stampDuty * s.share, 4),
            txnCharges: roundTo(rawChg.txnCharges * s.share, 4),
            other: roundTo(rawChg.other * s.share, 4),
            total: roundTo(rawChg.total * s.share, 4)
          };
          const base = `${broker}|${assetCode}|${billNo}|${date}|${nk}|${s.side}|${s.qty}|${roundTo(s.val, 2)}`;
          const n = nextOcc(base);
          trades.push({
            uid: `${base}|occ:${n}`,
            broker, assetClass, symbol, isin: "", exchange,
            side: s.side, qty: s.qty,
            price: s.qty ? roundTo(s.val / s.qty, 6) : 0,
            value: roundTo(s.val, 4),
            charges: chg,
            date, executedAt,
            tradeId: billNo, orderId: billNo,
            sourceFile: fileName
          });
        }
      }
    } else if (broker === "dhan" && assetClass === "mutual_fund") {
      const iDate = colIndex(cols, "order date", "date");
      const iScheme = colIndex(cols, "scheme name");
      const iBS = colIndex(cols, "b / s", "b/s", "type");
      const iUnits = colIndex(cols, "units");
      const iNav = colIndex(cols, "nav");
      const iAmt = colIndex(cols, "amount");

      for (let r = idx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const { date, executedAt } = parseDateInfo(row[iDate]);
        if (!date) continue; // skips Fresh Purchase, Withdrawn, NOTE rows
        const bs = cleanStr(row[iBS]).toLowerCase();
        if (bs !== "buy" && bs !== "sell" && bs !== "purchase" && bs !== "redeem") continue;
        const side = (bs === "buy" || bs === "purchase") ? "BUY" : "SELL";
        const symbol = cleanStr(row[iScheme]);
        const qty = parseNum(row[iUnits]);
        const nav = parseNum(row[iNav]);
        const amt = iAmt !== -1 ? parseNum(row[iAmt]) : qty * nav;
        if (!symbol || qty <= 0) continue;

        const nk = normInstrumentKey(symbol);
        const base = `${broker}|${assetCode}|${date}|${nk}|${side}|${qty}|${nav}`;
        const n = nextOcc(base);
        trades.push({
          uid: `${base}|occ:${n}`,
          broker, assetClass, symbol, isin: "", exchange: "MF",
          side, qty,
          price: roundTo(amt / qty, 6),
          value: roundTo(amt, 4),
          charges: zeroCharges(),
          date, executedAt, tradeId: "", orderId: "",
          sourceFile: fileName
        });
      }
    } else if (broker === "groww" && assetClass === "equity") {
      const iName = colIndex(cols, "stock name");
      const iSym = colIndex(cols, "symbol");
      const iIsin = colIndex(cols, "isin");
      const iType = colIndex(cols, "type");
      const iQty = colIndex(cols, "quantity");
      const iVal = colIndex(cols, "value");
      const iExch = colIndex(cols, "exchange");
      const iOid = colIndex(cols, "exchange order id", "order id");
      const iDt = colIndex(cols, "execution date and time", "execution date");
      const iStatus = colIndex(cols, "order status", "status");

      for (let r = idx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const stockName = cleanStr(row[iName]);
        if (!stockName) continue;
        const status = iStatus !== -1 ? cleanStr(row[iStatus]).toLowerCase() : "executed";
        if (status && status !== "executed" && status !== "complete" && status !== "completed") continue;

        const rawSym = cleanStr(row[iSym]);
        const symbol = !rawSym || isNumericCode(rawSym) ? stockName : rawSym;
        const isin = cleanStr(row[iIsin]).toUpperCase();
        const rawType = cleanStr(row[iType]).toUpperCase();
        if (rawType !== "BUY" && rawType !== "SELL") continue;
        const qty = parseNum(row[iQty]);
        const val = parseNum(row[iVal]);
        if (qty <= 0) continue;

        const { date, executedAt } = parseDateInfo(row[iDt]);
        if (!date) continue;
        const oid = cleanStr(row[iOid]);
        const key = isin || normInstrumentKey(symbol);
        const base = `${broker}|${assetCode}|oid:${oid}|${key}|${rawType}|${qty}|${roundTo(val, 2)}`;
        const n = nextOcc(base);

        trades.push({
          uid: `${base}|occ:${n}`,
          broker, assetClass, symbol, isin,
          exchange: cleanStr(row[iExch]).toUpperCase(),
          side: rawType, qty,
          price: roundTo(val / qty, 6),
          value: roundTo(val, 4),
          charges: zeroCharges(),
          date, executedAt, tradeId: "", orderId: oid,
          sourceFile: fileName
        });
      }
    } else if (broker === "groww" && assetClass === "mutual_fund") {
      const iScheme = colIndex(cols, "scheme name");
      const iType = colIndex(cols, "transaction type");
      const iUnits = colIndex(cols, "units");
      const iNav = colIndex(cols, "nav");
      const iAmt = colIndex(cols, "amount");
      const iDate = colIndex(cols, "date");

      for (let r = idx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue; // handles blank rows right after header
        const symbol = cleanStr(row[iScheme]);
        if (!symbol) continue;
        const { date, executedAt } = parseDateInfo(row[iDate]);
        if (!date) continue;
        const t = cleanStr(row[iType]).toUpperCase();
        let side = null;
        if (t.includes("PURCHASE") || t.includes("BUY") || t === "SIP" || t.includes("SWITCH IN")) side = "BUY";
        else if (t.includes("REDEEM") || t.includes("SELL") || t.includes("SWITCH OUT")) side = "SELL";
        if (!side) continue;

        const qty = parseNum(row[iUnits]);
        const nav = parseNum(row[iNav]);
        const amt = iAmt !== -1 ? parseNum(row[iAmt]) : qty * nav;
        if (qty <= 0) continue;

        const nk = normInstrumentKey(symbol);
        // CRITICAL: Within-file occurrence index keeps legitimate identical same-day redemptions
        const base = `${broker}|${assetCode}|${date}|${nk}|${side}|${qty}|${nav}`;
        const n = nextOcc(base);
        trades.push({
          uid: `${base}|occ:${n}`,
          broker, assetClass, symbol, isin: "", exchange: "MF",
          side, qty,
          price: roundTo(amt / qty, 6),
          value: roundTo(amt, 4),
          charges: zeroCharges(),
          date, executedAt, tradeId: "", orderId: "",
          sourceFile: fileName
        });
      }
    } else if (broker === "zerodha") {
      const iSym = colIndex(cols, "symbol");
      const iIsin = colIndex(cols, "isin");
      const iDate = colIndex(cols, "trade date");
      const iExch = colIndex(cols, "exchange");
      const iSeg = colIndex(cols, "segment");
      const iType = colIndex(cols, "trade type");
      const iQty = colIndex(cols, "quantity");
      const iPrice = colIndex(cols, "price");
      const iTid = colIndex(cols, "trade id");
      const iOid = colIndex(cols, "order id");
      const iExec = colIndex(cols, "order execution time");

      // Double-check segment column on first non-empty row
      if (iSeg !== -1 && rows[idx + 1]) {
        const seg = cleanStr(rows[idx + 1][iSeg]).toUpperCase();
        if (seg === "MF") assetClass = "mutual_fund";
        else if (seg === "EQ") assetClass = "equity";
      }
      const zCode = assetClass === "equity" ? "eq" : "mf";

      for (let r = idx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const symbol = cleanStr(row[iSym]);
        if (!symbol) continue;
        const { date } = parseDateInfo(row[iDate]);
        if (!date) continue;
        const execInfo = iExec !== -1 ? parseDateInfo(row[iExec]) : { executedAt: date };
        const rawType = cleanStr(row[iType]).toLowerCase();
        if (rawType !== "buy" && rawType !== "sell") continue;
        const side = rawType.toUpperCase();
        const isin = cleanStr(row[iIsin]).toUpperCase();
        const qty = parseNum(row[iQty]);
        const price = parseNum(row[iPrice]);
        if (qty <= 0) continue;

        const tid = cleanStr(row[iTid]);
        const oid = cleanStr(row[iOid]);
        const uid = tid
          ? `${broker}|${zCode}|tid:${tid}`
          : `${broker}|${zCode}|${date}|${isin || normInstrumentKey(symbol)}|${side}|${qty}|${price}|occ:${nextOcc(`${date}|${isin}|${side}|${qty}|${price}`)}`;

        trades.push({
          uid, broker, assetClass, symbol, isin,
          exchange: cleanStr(row[iExch]).toUpperCase(),
          side, qty, price,
          value: roundTo(qty * price, 4),
          charges: zeroCharges(),
          date, executedAt: execInfo.executedAt || date,
          tradeId: tid, orderId: oid,
          sourceFile: fileName
        });
      }
    }

    // Fallback FY detection from filename or latest trade date
    if (!meta.fy) {
      const fm = (fileName || "").match(/fy[_-]?(\d{4}-\d{2})/i);
      if (fm) meta.fy = fm[1];
      else if (trades.length > 0) {
        const latest = trades.reduce((max, t) => (t.date > max ? t.date : max), trades[0].date);
        meta.fy = getFYFromDate(latest);
      }
    }

    const brokerAccountId = broker === "zerodha" ? meta.clientId : meta.ucc;
    return { broker, assetClass, meta: { ...meta, brokerAccountId }, trades, fileName };
  }

  async function parseFile(file) {
    const name = file.name;
    const ext = name.split(".").pop().toLowerCase();
    const buf = await file.arrayBuffer();

    if (ext === "csv") {
      const text = new TextDecoder("utf-8").decode(buf);
      const rows = parseCSV(text);
      const parsed = parseRows(rows, "csv", name);
      if (!parsed) throw new Error(`Unrecognized CSV format: ${name}`);
      return { ...parsed, rawBytes: buf, ext };
    }

    if (ext === "xlsx" || ext === "xls") {
      if (typeof XLSX === "undefined") {
        throw new Error("SheetJS library failed to load. Check your internet connection.");
      }
      const wb = XLSX.read(buf, { type: "array", cellDates: false });
      for (const sn of wb.SheetNames) {
        const ws = wb.Sheets[sn];
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
        const parsed = parseRows(rows, sn, name);
        if (parsed) return { ...parsed, rawBytes: buf, ext };
      }
      throw new Error(`No supported tradebook table found in ${name}`);
    }

    throw new Error(`Unsupported file extension: .${ext}`);
  }

  function buildStandardFileName(clientId, broker, assetClass, fy, ext) {
    const code = assetClass === "equity" ? "eq" : "mf";
    const safeFy = (fy || getCurrentFY()).replace(/[^0-9a-zA-Z_-]/g, "");
    return `${clientId}_${broker}_${code}_fy_${safeFy}.${ext}`;
  }

  global.TradeParser = {
    parseFile,
    parseDateInfo,
    getFYFromDate,
    getCurrentFY,
    normInstrumentKey,
    slugify,
    buildStandardFileName
  };
})(window);
