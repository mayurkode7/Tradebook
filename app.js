/* app.js — Local-first controller, Folder Scan + Auto-Rename, Universal JSON, UI & Modes */
(function () {
  "use strict";

  const IDB_NAME = "tradebook_local_v1";
  const IDB_STORE = "kv";
  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const state = {
    registry: {},           // { [clientId]: { displayName, pan, ids: { zerodha:[], dhan:[], groww:[] } } }
    clients: {},            // { [clientId]: { schemaVersion, client, imports, trades } }
    selectedClients: new Set(),
    fy: TradeParser.getCurrentFY(),
    broker: "all",
    asset: "all",
    tab: "overview",
    tradeMode: "grouped",
    crossBrokerFifo: false,
    autoRename: true,
    sort: { key: "netPnl", dir: "desc" },
    openSort: { key: "invested", dir: "desc" },
    searchTrades: "",
    searchOpen: "",
    folderHandle: null,
    savedFolderHandle: null,
    lastView: null,
    isDemo: false
  };

  /* ---------------- Formatting & Escaping ---------------- */
  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtINR(val, decimals = 2) {
    if (!Number.isFinite(val)) return "—";
    const sign = val < 0 ? "-" : "";
    const abs = Math.abs(val);
    return `${sign}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  }

  function fmtCompactINR(val) {
    if (!Number.isFinite(val)) return "—";
    const sign = val < 0 ? "-" : (val > 0 ? "+" : "");
    const abs = Math.abs(val);
    if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)}Cr`;
    if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(2)}L`;
    if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(1)}k`;
    return `${sign}₹${abs.toFixed(0)}`;
  }

  function fmtQty(q) {
    if (!Number.isFinite(q)) return "0";
    if (Math.abs(q - Math.round(q)) < 1e-4) return Math.round(q).toLocaleString("en-IN");
    return q.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  }

  function fmtPct(val) {
    if (val === null || val === undefined || Number.isNaN(val)) return "—";
    if (!Number.isFinite(val)) return val > 0 ? "∞%" : "-∞%";
    const pct = val * 100;
    const sign = pct > 0 ? "+" : "";
    return `${sign}${pct.toFixed(2)}%`;
  }

  // Option C: raw exact XIRR with compact readable notation for extreme short-term values
  function fmtXIRR(val) {
    if (val === null || val === undefined || Number.isNaN(val)) return { text: "—", title: "Intraday (0 days) or insufficient cash flows" };
    if (!Number.isFinite(val)) return { text: ">10^308%", title: "Overflow from extreme 1-day return" };
    const pct = val * 100;
    const abs = Math.abs(pct);
    const sign = pct > 0 ? "+" : "";
    const exactTitle = `${sign}${pct.toLocaleString("en-IN", { maximumFractionDigits: 1 })}% annualized`;
    if (abs >= 1e15) return { text: `${sign}${(pct / 1e15).toFixed(1)}Q%`, title: exactTitle };
    if (abs >= 1e12) return { text: `${sign}${(pct / 1e12).toFixed(1)}T%`, title: exactTitle };
    if (abs >= 1e9)  return { text: `${sign}${(pct / 1e9).toFixed(1)}B%`, title: exactTitle };
    if (abs >= 1e6)  return { text: `${sign}${(pct / 1e6).toFixed(1)}M%`, title: exactTitle };
    if (abs >= 1e4)  return { text: `${sign}${(pct / 1e3).toFixed(1)}K%`, title: exactTitle };
    return { text: `${sign}${pct.toFixed(1)}%`, title: exactTitle };
  }

  function pnlCls(val) { return val > 0 ? "gain" : (val < 0 ? "loss" : ""); }

  /* ---------------- IndexedDB Persistence ---------------- */
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    try {
      const db = await openDB();
      return await new Promise((res) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const r = tx.objectStore(IDB_STORE).get(key);
        r.onsuccess = () => res(r.result);
        r.onerror = () => res(undefined);
      });
    } catch { return undefined; }
  }

  async function idbSet(key, val) {
    try {
      const db = await openDB();
      return await new Promise((res) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = () => res(true);
        tx.onerror = () => res(false);
      });
    } catch { return false; }
  }

  async function saveCache() {
    if (state.isDemo) return;
    await idbSet("registry", state.registry);
    await idbSet("clients", state.clients);
    await idbSet("selectedClients", [...state.selectedClients]);
  }

  /* ---------------- Toast ---------------- */
  function toast(msg, kind = "info") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    document.getElementById("toastContainer").appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity 0.25s"; setTimeout(() => el.remove(), 260); }, 3600);
  }

  /* ---------------- Dropdown Helpers ---------------- */
  function setDropdownOpen(dropId, btnId, open) {
    const dd = document.getElementById(dropId);
    const btn = document.getElementById(btnId);
    if (!dd || !btn) return;
    dd.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function closeDropdowns() {
    setDropdownOpen("clientDropdown", "clientDropdownBtn", false);
    setDropdownOpen("importDropdown", "importDropdownBtn", false);
  }

  function toggleImportDropdown(force) {
    const dd = document.getElementById("importDropdown");
    const next = typeof force === "boolean" ? force : !dd.classList.contains("open");
    setDropdownOpen("clientDropdown", "clientDropdownBtn", false);
    setDropdownOpen("importDropdown", "importDropdownBtn", next);
  }

  function updateReconnectUI(handle) {
    state.savedFolderHandle = handle || null;
    const btn = document.getElementById("reconnectFolderBtn");
    const lbl = document.getElementById("reconnectFolderLabel");
    if (!btn || !lbl) return;
    if (handle && "showDirectoryPicker" in window) {
      lbl.textContent = `Reconnect "${handle.name}"`;
      btn.hidden = false;
    } else {
      lbl.textContent = "Reconnect last folder";
      btn.hidden = true;
    }
  }

  /* ---------------- Universal Client JSON Helpers ---------------- */
  function ensureClientDoc(clientId, displayName, pan = "") {
    if (!state.registry[clientId]) {
      state.registry[clientId] = {
        displayName: displayName || clientId,
        pan: pan || "",
        ids: { zerodha: [], dhan: [], groww: [] }
      };
    } else if (pan && !state.registry[clientId].pan) {
      state.registry[clientId].pan = pan;
    }

    if (!state.clients[clientId]) {
      state.clients[clientId] = {
        schemaVersion: "1.0.0",
        client: {
          id: clientId,
          displayName: state.registry[clientId].displayName,
          pan: state.registry[clientId].pan || "",
          brokers: {}
        },
        imports: [],
        trades: []
      };
    }
    return state.clients[clientId];
  }

  function registerBrokerId(clientId, broker, accountId, pan) {
    const reg = state.registry[clientId];
    if (!reg) return;
    if (!reg.ids[broker]) reg.ids[broker] = [];
    if (accountId && !reg.ids[broker].includes(accountId)) reg.ids[broker].push(accountId);
    if (pan && !reg.pan) reg.pan = pan;

    const doc = state.clients[clientId];
    if (doc) {
      if (pan && !doc.client.pan) doc.client.pan = pan;
      if (accountId) {
        if (!doc.client.brokers[broker]) doc.client.brokers[broker] = {};
        const field = broker === "zerodha" ? "clientId" : "ucc";
        doc.client.brokers[broker][field] = accountId;
      }
    }
  }

  function findClientByMeta(parsed) {
    const { broker, meta } = parsed;
    const accId = (meta.brokerAccountId || "").toUpperCase();
    const pan = (meta.pan || "").toUpperCase();

    // 1. Exact broker account ID match
    if (accId) {
      for (const [cid, info] of Object.entries(state.registry)) {
        const list = (info.ids && info.ids[broker]) || [];
        if (list.some((x) => String(x).toUpperCase() === accId)) return cid;
      }
    }
    // 2. Exact PAN match
    if (pan) {
      for (const [cid, info] of Object.entries(state.registry)) {
        if ((info.pan || "").toUpperCase() === pan) return cid;
      }
    }
    // 3. Descriptive name match (ignore generic labels like "HUF")
    const name = (meta.name || "").trim();
    const generic = new Set(["huf", "user", "client", "self", "individual", "account"]);
    if (name && name.length >= 6 && !generic.has(name.toLowerCase())) {
      const slug = TradeParser.slugify(name);
      if (state.registry[slug]) return slug;
    }
    return null;
  }

  function mergeParsedIntoClient(clientId, parsed, finalFileName, fingerprint) {
    const doc = ensureClientDoc(clientId, state.registry[clientId]?.displayName || clientId, parsed.meta.pan);
    registerBrokerId(clientId, parsed.broker, parsed.meta.brokerAccountId, parsed.meta.pan);

    const existingUids = new Set((doc.trades || []).map((t) => t.uid));
    let added = 0, dups = 0;

    for (const t of parsed.trades) {
      if (existingUids.has(t.uid)) { dups++; continue; }
      existingUids.add(t.uid);
      doc.trades.push({ ...t, sourceFile: finalFileName });
      added++;
    }

    // Keep audit log clean (avoid duplicate log spam on unchanged re-scan)
    const alreadyLogged = fingerprint && doc.imports.some((imp) => imp.fingerprint === fingerprint && imp.fileName === finalFileName);
    if (!alreadyLogged) {
      doc.imports.unshift({
        fileName: finalFileName,
        broker: parsed.broker,
        assetClass: parsed.assetClass,
        fy: parsed.meta.fy || "",
        importedAt: new Date().toISOString(),
        rowsRead: parsed.trades.length,
        rowsAdded: added,
        duplicatesSkipped: dups,
        fingerprint: fingerprint || ""
      });
    }
    return { added, dups, read: parsed.trades.length };
  }

  /* ---------------- File System Access API (Folder Sync & Safe Rename) ---------------- */
  async function writeTextToDir(dirHandle, fileName, text) {
    const fh = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fh.createWritable();
    await writable.write(text);
    await writable.close();
  }

  async function syncDataDirToFolder(rootHandle) {
    if (!rootHandle || state.isDemo) return;
    const dataDir = await rootHandle.getDirectoryHandle("_data", { create: true });
    await writeTextToDir(dataDir, "clients.json", JSON.stringify(state.registry, null, 2));
    for (const [cid, doc] of Object.entries(state.clients)) {
      await writeTextToDir(dataDir, `${cid}.json`, JSON.stringify(doc, null, 2));
    }
  }

  async function loadDataDirFromFolder(rootHandle) {
    try {
      const dataDir = await rootHandle.getDirectoryHandle("_data", { create: false });
      try {
        const regFile = await (await dataDir.getFileHandle("clients.json")).getFile();
        const reg = JSON.parse(await regFile.text());
        if (reg && typeof reg === "object") state.registry = { ...state.registry, ...reg };
      } catch {}

      for await (const [name, handle] of dataDir.entries()) {
        if (handle.kind !== "file" || !name.endsWith(".json") || name === "clients.json") continue;
        try {
          const doc = JSON.parse(await (await handle.getFile()).text());
          if (doc && doc.client && doc.client.id && Array.isArray(doc.trades)) {
            state.clients[doc.client.id] = doc;
            if (!state.registry[doc.client.id]) {
              state.registry[doc.client.id] = {
                displayName: doc.client.displayName || doc.client.id,
                pan: doc.client.pan || "",
                ids: { zerodha: [], dhan: [], groww: [] }
              };
            }
          }
        } catch {}
      }
    } catch {
      // _data doesn't exist yet — fine
    }
  }

  async function collectSpreadsheets(dirHandle, out = [], relPath = "") {
    for await (const [name, handle] of dirHandle.entries()) {
      if (name.startsWith(".") || name.startsWith("~$")) continue;
      if (handle.kind === "directory") {
        if (name === "_data" || name === "node_modules") continue;
        await collectSpreadsheets(handle, out, relPath ? `${relPath}/${name}` : name);
      } else {
        const ext = name.split(".").pop().toLowerCase();
        if (["xlsx", "xls", "csv"].includes(ext)) {
          out.push({ name, handle, parentDir: dirHandle, relPath });
        }
      }
    }
    return out;
  }

  function promptMapperModal(parsed, fileName) {
    return new Promise((resolve) => {
      const modal = document.getElementById("mapperModal");
      const desc = document.getElementById("mapperDesc");
      const metaBox = document.getElementById("mapperMetaBox");
      const existingField = document.getElementById("existingClientField");
      const existingSelect = document.getElementById("mapperExistingSelect");
      const newName = document.getElementById("mapperNewName");
      const slugPreview = document.getElementById("mapperSlugPreview");
      const confirmBtn = document.getElementById("mapperConfirmBtn");
      const skipBtn = document.getElementById("mapperSkipBtn");

      desc.textContent = `First time seeing this ${parsed.broker.toUpperCase()} account. Link it once and future files will auto-match.`;
      metaBox.innerHTML = [
        `<div><strong>File:</strong> ${escHtml(fileName)}</div>`,
        `<div><strong>Broker / Asset:</strong> ${escHtml(parsed.broker.toUpperCase())} · ${parsed.assetClass === "equity" ? "Equity" : "Mutual Funds"}</div>`,
        parsed.meta.name ? `<div><strong>Name in file:</strong> ${escHtml(parsed.meta.name)}</div>` : "",
        parsed.meta.brokerAccountId ? `<div><strong>Account ID / UCC:</strong> <code>${escHtml(parsed.meta.brokerAccountId)}</code></div>` : "",
        parsed.meta.pan ? `<div><strong>PAN:</strong> <code>${escHtml(parsed.meta.pan)}</code></div>` : "",
        parsed.meta.fy ? `<div><strong>Detected FY:</strong> FY ${escHtml(parsed.meta.fy)}</div>` : ""
      ].filter(Boolean).join("");

      const cids = Object.keys(state.registry);
      if (cids.length > 0) {
        existingField.hidden = false;
        existingSelect.innerHTML = `<option value="">— Create a new client below —</option>` +
          cids.map((id) => `<option value="${escHtml(id)}">${escHtml(state.registry[id].displayName)} (${escHtml(id)})</option>`).join("");
        existingSelect.value = "";
      } else {
        existingField.hidden = true;
      }

      const defaultName = (parsed.meta.name && parsed.meta.name.length > 3) ? parsed.meta.name : "";
      newName.value = defaultName;
      slugPreview.textContent = TradeParser.slugify(defaultName || parsed.meta.brokerAccountId || "client");

      const onInput = () => {
        if (newName.value.trim()) existingSelect.value = "";
        slugPreview.textContent = TradeParser.slugify(newName.value || "client");
      };
      newName.oninput = onInput;

      const cleanup = () => {
        modal.hidden = true;
        confirmBtn.onclick = null;
        skipBtn.onclick = null;
        newName.oninput = null;
      };

      skipBtn.onclick = () => { cleanup(); resolve(null); };
      confirmBtn.onclick = () => {
        const pickedExisting = existingSelect.value;
        if (pickedExisting) {
          cleanup();
          resolve({ clientId: pickedExisting, displayName: state.registry[pickedExisting].displayName });
          return;
        }
        const dn = newName.value.trim();
        if (!dn) { newName.focus(); return; }
        const cid = TradeParser.slugify(dn);
        cleanup();
        resolve({ clientId: cid, displayName: dn });
      };

      modal.hidden = false;
    });
  }

  async function processParsedBatch(entries, isFolderScan) {
    const progress = document.getElementById("importProgress");
    progress.hidden = false;

    const sessionMap = new Map(); // cache answers within one scan batch
    let processed = 0, totalAdded = 0, totalDups = 0, renamed = 0, skipped = 0, errors = 0;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      progress.textContent = `Reading ${i + 1} / ${entries.length}: ${entry.file.name}…`;

      let parsed;
      try {
        parsed = await TradeParser.parseFile(entry.file);
      } catch (err) {
        errors++;
        toast(err.message || `Failed to parse ${entry.file.name}`, "error");
        continue;
      }

      const mapKey = `${parsed.broker}|${parsed.meta.brokerAccountId || ""}|${parsed.meta.pan || ""}|${parsed.meta.name || ""}`;
      let clientId = findClientByMeta(parsed) || sessionMap.get(mapKey) || null;

      if (!clientId) {
        const answer = await promptMapperModal(parsed, entry.file.name);
        if (!answer) { skipped++; continue; }
        clientId = answer.clientId;
        ensureClientDoc(clientId, answer.displayName, parsed.meta.pan);
        sessionMap.set(mapKey, clientId);
      }

      const targetName = (isFolderScan && state.autoRename && parsed.meta.fy)
        ? TradeParser.buildStandardFileName(clientId, parsed.broker, parsed.assetClass, parsed.meta.fy, parsed.ext)
        : entry.file.name;

      const fingerprint = `${entry.file.size}:${entry.file.lastModified}`;
      // 1. SAFE ORDER: Parse, merge & deduplicate into universal JSON FIRST
      const res = mergeParsedIntoClient(clientId, parsed, targetName, fingerprint);
      totalAdded += res.added;
      totalDups += res.dups;
      processed++;

      if (isFolderScan && state.folderHandle) {
        await syncDataDirToFolder(state.folderHandle);
      }

      // 2. THEN rename / replace older file inside scanned folder
      if (isFolderScan && state.autoRename && entry.parentDir && parsed.meta.fy && targetName !== entry.file.name) {
        try {
          const destHandle = await entry.parentDir.getFileHandle(targetName, { create: true });
          const writable = await destHandle.createWritable();
          await writable.write(parsed.rawBytes);
          await writable.close();
          await entry.parentDir.removeEntry(entry.file.name);
          renamed++;
        } catch (err) {
          toast(`Data saved, but could not rename ${entry.file.name}: ${err.message}`, "error");
        }
      }
    }

    state.isDemo = false;
    // Ensure newly added clients are selected
    const allCids = Object.keys(state.clients);
    if (state.selectedClients.size === 0) allCids.forEach((id) => state.selectedClients.add(id));
    else allCids.forEach((id) => { if (entries.length > 0 && !state.selectedClients.has(id)) state.selectedClients.add(id); });

    await saveCache();
    progress.hidden = true;
    closeModal("importModal");
    renderAll();

    const parts = [`${processed} file${processed === 1 ? "" : "s"}`, `${totalAdded} trades added`];
    if (totalDups) parts.push(`${totalDups} dups skipped`);
    if (renamed) parts.push(`${renamed} renamed`);
    if (skipped) parts.push(`${skipped} skipped`);
    if (errors) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
    toast(parts.join(" · "), errors ? "error" : "success");
  }

  async function scanFolderWithHandle(handle) {
    const perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm !== "granted") {
      toast("Folder read/write permission denied.", "error");
      return;
    }
    state.folderHandle = handle;
    await idbSet("folderHandle", handle);
    updateReconnectUI(handle);

    openModal("importModal");
    const progress = document.getElementById("importProgress");
    progress.hidden = false;
    progress.textContent = "Loading existing _data/*.json files…";

    await loadDataDirFromFolder(handle);
    const filesMeta = await collectSpreadsheets(handle);
    const entries = [];
    for (const fm of filesMeta) {
      entries.push({ file: await fm.handle.getFile(), parentDir: fm.parentDir });
    }
    if (entries.length === 0) {
      progress.hidden = true;
      closeModal("importModal");
      if (Object.keys(state.clients).length > 0) {
        Object.keys(state.clients).forEach((id) => state.selectedClients.add(id));
        await saveCache();
        renderAll();
        toast("Loaded cached client JSON files from _data/.", "success");
      } else {
        toast("No .xlsx, .xls, or .csv files found in that folder.", "info");
      }
      return;
    }
    await processParsedBatch(entries, true);
  }

  async function handleScanFolderClick() {
    if (!("showDirectoryPicker" in window)) {
      toast("Folder scan requires Chrome or Edge on desktop. Use 'Upload XLS / CSV / JSON' instead.", "info");
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: "readwrite" });
      await scanFolderWithHandle(handle);
    } catch (err) {
      if (err.name !== "AbortError") toast(`Folder error: ${err.message}`, "error");
    }
  }

  async function handleUploadedFiles(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    openModal("importModal");

    const jsonFiles = files.filter((f) => f.name.toLowerCase().endsWith(".json"));
    const sheetFiles = files.filter((f) => /\.(xlsx|xls|csv)$/i.test(f.name));

    let jsonLoaded = 0;
    for (const jf of jsonFiles) {
      try {
        const obj = JSON.parse(await jf.text());
        if (obj && obj.client && obj.client.id && Array.isArray(obj.trades)) {
          state.clients[obj.client.id] = obj;
          ensureClientDoc(obj.client.id, obj.client.displayName, obj.client.pan);
          state.selectedClients.add(obj.client.id);
          jsonLoaded++;
        } else if (obj && typeof obj === "object") {
          // Assume clients.json registry
          Object.assign(state.registry, obj);
          jsonLoaded++;
        }
      } catch (err) {
        toast(`Invalid JSON: ${jf.name}`, "error");
      }
    }
    if (jsonLoaded && !sheetFiles.length) {
      state.isDemo = false;
      await saveCache();
      closeModal("importModal");
      renderAll();
      toast(`Loaded ${jsonLoaded} JSON file${jsonLoaded === 1 ? "" : "s"}.`, "success");
      return;
    }
    if (sheetFiles.length) {
      await processParsedBatch(sheetFiles.map((file) => ({ file, parentDir: null })), false);
    }
  }

  async function resetBrowserCache() {
    if (!confirm("Clear cached browser data? Your local Excel/CSV and _data/*.json files will NOT be deleted.")) return;
    state.registry = {};
    state.clients = {};
    state.selectedClients.clear();
    state.folderHandle = null;
    state.isDemo = false;
    await idbSet("registry", {});
    await idbSet("clients", {});
    await idbSet("selectedClients", []);
    await idbSet("folderHandle", null);
    updateReconnectUI(null);
    closeDropdowns();
    closeModal("importModal");
    renderAll();
    toast("Browser cache cleared.", "info");
  }

  /* ---------------- Demo Data (Synthetic) ---------------- */
  function loadDemoData() {
    state.isDemo = true;
    state.registry = {
      demo_personal: { displayName: "Demo Personal", pan: "ABCDE1234F", ids: { zerodha: ["DM001"], groww: ["90001"] } },
      demo_huf: { displayName: "Demo HUF", pan: "AABHD5678G", ids: { dhan: ["80002"] } }
    };
    const mk = (uid, broker, assetClass, symbol, isin, side, qty, price, date, chg = 0) => ({
      uid, broker, assetClass, symbol, isin, exchange: assetClass === "equity" ? "NSE" : "MF",
      side, qty, price, value: qty * price,
      charges: { total: chg, brokerage: 0, stt: chg, gst: 0, stampDuty: 0, sebiFees: 0, txnCharges: 0, other: 0 },
      date, executedAt: date, tradeId: uid, orderId: uid, sourceFile: "demo"
    });

    state.clients = {
      demo_personal: {
        schemaVersion: "1.0.0",
        client: { id: "demo_personal", displayName: "Demo Personal", pan: "ABCDE1234F", brokers: {} },
        imports: [],
        trades: [
          mk("d1", "zerodha", "equity", "INFY", "INE009A01021", "BUY", 40, 1420, "2026-04-06"),
          mk("d2", "zerodha", "equity", "INFY", "INE009A01021", "SELL", 40, 1590, "2026-07-15"),
          mk("d3", "zerodha", "equity", "TCS", "INE467B01029", "BUY", 10, 3920, "2026-05-04"),
          mk("d4", "zerodha", "equity", "TCS", "INE467B01029", "SELL", 10, 3780, "2026-06-18"),
          mk("d5", "groww", "mutual_fund", "Nifty 50 Index Fund Direct Growth", "", "BUY", 1000, 195.4, "2026-02-10"),
          mk("d6", "groww", "mutual_fund", "Nifty 50 Index Fund Direct Growth", "", "SELL", 600, 214.8, "2026-09-22"),
          mk("d7", "zerodha", "equity", "HDFCBANK", "INE040A01034", "BUY", 25, 1680, "2026-08-03"),
          mk("d8", "zerodha", "equity", "HDFCBANK", "INE040A01034", "SELL", 25, 1792, "2026-10-14"),
          mk("d9", "zerodha", "equity", "RELIANCE", "INE002A01018", "BUY", 15, 2940, "2026-11-05")
        ]
      },
      demo_huf: {
        schemaVersion: "1.0.0",
        client: { id: "demo_huf", displayName: "Demo HUF", pan: "AABHD5678G", brokers: {} },
        imports: [],
        trades: [
          mk("h1", "dhan", "equity", "GOLDBEES", "", "BUY", 300, 68.5, "2026-04-14", 22),
          mk("h2", "dhan", "equity", "GOLDBEES", "", "SELL", 300, 74.9, "2026-08-25", 25),
          mk("h3", "dhan", "equity", "NIFTYBEES", "", "BUY", 120, 258, "2026-09-02", 18),
          mk("h4", "dhan", "equity", "NIFTYBEES", "", "SELL", 120, 271.5, "2026-11-19", 21),
          mk("h5", "dhan", "equity", "ITBEES", "", "BUY", 200, 41.2, "2026-10-01", 8),
          mk("h6", "dhan", "equity", "ITBEES", "", "SELL", 200, 39.4, "2026-10-09", 9)
        ]
      }
    };
    state.selectedClients = new Set(["demo_personal", "demo_huf"]);
    state.fy = TradeParser.getCurrentFY();
    renderAll();
    toast("Loaded synthetic demo data. Upload your files anytime to replace it.", "info");
  }

  /* ---------------- Rendering ---------------- */
  function renderClientDropdown() {
    const cids = Object.keys(state.clients);
    const list = document.getElementById("clientDropdownList");
    const label = document.getElementById("clientDropdownLabel");

    list.innerHTML = cids.map((cid) => {
      const info = state.registry[cid] || { displayName: cid };
      const checked = state.selectedClients.has(cid) ? "checked" : "";
      const count = (state.clients[cid].trades || []).length;
      return `
        <label class="dropdown-item">
          <input type="checkbox" value="${escHtml(cid)}" ${checked} />
          <span>
            ${escHtml(info.displayName)}
            <span class="dropdown-item-meta">${count} trades${info.pan ? ` · ${escHtml(info.pan)}` : ""}</span>
          </span>
        </label>`;
    }).join("");

    list.querySelectorAll("input[type='checkbox']").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.selectedClients.add(cb.value);
        else state.selectedClients.delete(cb.value);
        saveCache();
        renderAll();
      });
    });

    const selCount = state.selectedClients.size;
    if (selCount === 0) label.textContent = "None";
    else if (selCount === 1) {
      const only = [...state.selectedClients][0];
      label.textContent = state.registry[only]?.displayName || only;
    } else if (selCount === cids.length) {
      label.textContent = `All (${selCount})`;
    } else {
      label.textContent = `${selCount} Clients`;
    }
  }

  function renderFYSelect(availableFYs) {
    const sel = document.getElementById("fySelect");
    const options = [...availableFYs, "all"];
    if (!options.includes(state.fy)) state.fy = TradeParser.getCurrentFY();
    sel.innerHTML = availableFYs.map((fy) => `<option value="${escHtml(fy)}">FY ${escHtml(fy)}</option>`).join("") +
      `<option value="all">All FY</option>`;
    sel.value = state.fy;
  }

  function renderHeatmap(view) {
    const container = document.getElementById("heatmapMonths");
    const strip = document.getElementById("monthlyStrip");
    const sub = document.getElementById("heatmapSubtitle");

    // Indian FY: Apr of startYear -> Mar of startYear+1
    let startYear;
    if (view.fyBounds) {
      startYear = view.fyBounds.startYear;
      sub.textContent = `Apr ${startYear} – Mar ${startYear + 1} · Realized P&L by sell date`;
    } else {
      const latest = [...view.dailyMap.keys()].sort().pop() || new Date().toISOString().slice(0, 10);
      const fy = TradeParser.getFYFromDate(latest);
      startYear = parseInt(fy.split("-")[0], 10);
      sub.textContent = `Apr ${startYear} – Mar ${startYear + 1} · Latest FY window (filter FY to switch)`;
    }

    const absVals = [...view.dailyMap.values()].map((d) => Math.abs(d.netPnl)).filter((v) => v > 0);
    const maxAbs = absVals.length ? Math.max(...absVals) : 1;

    function levelClass(val) {
      if (Math.abs(val) < 0.01) return "z-0";
      const ratio = Math.min(1, Math.abs(val) / maxAbs);
      const step = ratio > 0.65 ? 4 : ratio > 0.35 ? 3 : ratio > 0.12 ? 2 : 1;
      return `${val > 0 ? "g" : "l"}-${step}`;
    }

    const monthHtml = [];
    const stripHtml = [];
    for (let i = 0; i < 12; i++) {
      const moIdx = (3 + i) % 12; // 3 = Apr
      const yr = moIdx >= 3 ? startYear : startYear + 1;
      const daysInMonth = new Date(yr, moIdx + 1, 0).getDate();
      const firstDow = new Date(yr, moIdx, 1).getDay();

      let cells = "";
      for (let p = 0; p < firstDow; p++) cells += `<div class="hm-cell pad"></div>`;

      let mSum = 0, mLots = 0;
      for (let d = 1; d <= daysInMonth; d++) {
        const iso = `${yr}-${String(moIdx + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        const entry = view.dailyMap.get(iso);
        if (entry) {
          mSum += entry.netPnl; mLots += entry.lots;
          cells += `<div class="hm-cell has-data ${levelClass(entry.netPnl)}" data-date="${iso}"></div>`;
        } else {
          cells += `<div class="hm-cell" data-date="${iso}"></div>`;
        }
      }
      monthHtml.push(`<div class="hm-month"><div class="hm-month-label">${SHORT_MONTHS[moIdx]} '${String(yr).slice(-2)}</div><div class="hm-days">${cells}</div></div>`);
      stripHtml.push(`<div class="month-pill"><div class="mp-name">${SHORT_MONTHS[moIdx]}</div><div class="mp-val money-val ${mLots ? pnlCls(mSum) : "muted"}">${mLots ? fmtCompactINR(mSum) : "—"}</div></div>`);
    }

    container.innerHTML = monthHtml.join("");
    strip.innerHTML = stripHtml.join("");

    // Bind tooltip
    const tt = document.getElementById("hmTooltip");
    container.querySelectorAll(".hm-cell.has-data").forEach((cell) => {
      const show = (e) => {
        const entry = view.dailyMap.get(cell.dataset.date);
        if (!entry) return;
        const syms = [...entry.symbols].slice(0, 3).join(", ");
        const extra = entry.symbols.size > 3 ? ` +${entry.symbols.size - 3}` : "";
        tt.innerHTML = `
          <div class="tt-date">${escHtml(entry.date)}</div>
          <div class="tt-pnl money-val ${pnlCls(entry.netPnl)}">${fmtINR(entry.netPnl)}</div>
          <div class="tt-meta">${entry.lots} lot${entry.lots === 1 ? "" : "s"} · ${escHtml(syms + extra)}</div>`;
        tt.hidden = false;
        const x = Math.min(window.innerWidth - 180, (e.clientX || cell.getBoundingClientRect().left) + 12);
        const y = Math.min(window.innerHeight - 90, (e.clientY || cell.getBoundingClientRect().top) + 12);
        tt.style.left = `${Math.max(8, x)}px`;
        tt.style.top = `${Math.max(8, y)}px`;
      };
      cell.addEventListener("mousemove", show);
      cell.addEventListener("click", show);
      cell.addEventListener("mouseleave", () => { tt.hidden = true; });
    });
  }

  function renderOverview(view) {
    const k = view.kpis;
    const netEl = document.getElementById("kpiNetPnl");
    netEl.textContent = fmtINR(k.netPnl);
    netEl.className = `kpi-value money-val ${pnlCls(k.netPnl)}`;
    document.getElementById("kpiPnlMeta").innerHTML =
      `Gross <span class="money-val">${fmtINR(k.grossPnl, 0)}</span> · Charges <span class="money-val">${fmtINR(k.charges, 0)}</span>`;

    const xirrFmt = fmtXIRR(k.xirr);
    const xirrEl = document.getElementById("kpiXirr");
    xirrEl.textContent = xirrFmt.text;
    xirrEl.title = xirrFmt.title;
    xirrEl.className = `kpi-value ${k.xirr !== null ? pnlCls(k.xirr) : ""}`;
    document.getElementById("kpiXirrMeta").textContent = k.xirr !== null ? xirrFmt.title : "Intraday or no closed trades";

    const absEl = document.getElementById("kpiAbsRet");
    absEl.textContent = fmtPct(k.absRet);
    absEl.className = `kpi-value ${k.absRet !== null ? pnlCls(k.absRet) : ""}`;
    document.getElementById("kpiAbsMeta").innerHTML = `On <span class="money-val">${fmtINR(k.totalCost, 0)}</span> cost basis`;

    document.getElementById("kpiWinRate").textContent = k.winRate !== null ? `${(k.winRate * 100).toFixed(1)}%` : "—";
    document.getElementById("kpiWinMeta").textContent = `${k.wins}W / ${k.losses}L · ${k.lotCount} lots`;

    renderHeatmap(view);

    // Zen Context & Minimal Closed Trades List
    const clientLabel = document.getElementById("clientDropdownLabel").textContent;
    const fyLabel = state.fy === "all" ? "All FY" : `FY ${state.fy}`;
    document.getElementById("zenContext").textContent = `${clientLabel} · ${fyLabel}`;

    const sortedGrouped = [...view.grouped].sort((a, b) => Math.abs(b.netPnl) - Math.abs(a.netPnl));
    document.getElementById("zenTradesCount").textContent = `${sortedGrouped.length} instrument${sortedGrouped.length === 1 ? "" : "s"}`;
    document.getElementById("zenTradesList").innerHTML = sortedGrouped.length
      ? sortedGrouped.map((g) => {
          const xf = fmtXIRR(g.xirr);
          return `<div class="zen-trade-row">
            <div class="zt-sym">${escHtml(g.symbol)}</div>
            <div class="zt-pnl money-val ${pnlCls(g.netPnl)}">${fmtINR(g.netPnl)}</div>
            <div class="zt-xirr ${g.xirr !== null ? pnlCls(g.xirr) : ""}" title="${escHtml(xf.title)}">${xf.text}</div>
          </div>`;
        }).join("")
      : `<div class="empty-inline">No closed trades in ${escHtml(fyLabel)}.</div>`;

    // Overview Top Instruments
    const multiClient = state.selectedClients.size > 1;
    document.getElementById("overviewTopList").innerHTML = sortedGrouped.slice(0, 8).map((g) => {
      const xf = fmtXIRR(g.xirr);
      return `<div class="compact-row">
        <div class="compact-left">
          <div class="compact-title">${escHtml(g.symbol)}</div>
          <div class="compact-sub">
            <span class="badge ${escHtml(g.broker)}">${escHtml(g.broker)}</span>
            ${multiClient ? `<span class="badge client">${escHtml(g.clientName)}</span>` : ""}
            ${g.assetClass === "mutual_fund" ? "MF" : "EQ"} · ${g.avgHoldDays}d avg
          </div>
        </div>
        <div class="compact-right">
          <div class="compact-pnl money-val ${pnlCls(g.netPnl)}">${fmtINR(g.netPnl)}</div>
          <div class="compact-xirr" title="${escHtml(xf.title)}">${fmtPct(g.absRet)} · XIRR ${xf.text}</div>
        </div>
      </div>`;
    }).join("") || `<div class="empty-inline">No closed trades for this selection.</div>`;

    // Overview Broker Breakdown
    document.getElementById("overviewBrokerList").innerHTML = view.brokers.map((b) => {
      const xf = fmtXIRR(b.xirr);
      return `<div class="compact-row">
        <div class="compact-left">
          <div class="compact-title"><span class="badge ${escHtml(b.broker)}">${escHtml(b.broker)}</span></div>
          <div class="compact-sub">${b.lots} lots · Charges <span class="money-val">${fmtINR(b.charges)}</span></div>
        </div>
        <div class="compact-right">
          <div class="compact-pnl money-val ${pnlCls(b.netPnl)}">${fmtINR(b.netPnl)}</div>
          <div class="compact-xirr" title="${escHtml(xf.title)}">${fmtPct(b.absRet)} · XIRR ${xf.text}</div>
        </div>
      </div>`;
    }).join("") || `<div class="empty-inline">No broker activity in ${escHtml(fyLabel)}.</div>`;

    document.getElementById("overviewUnmatchedHint").textContent = k.unmatchedCount
      ? `${k.unmatchedCount} unmatched sell${k.unmatchedCount === 1 ? "" : "s"}`
      : "";
  }

  function renderTrades(view) {
    const isGrouped = state.tradeMode === "grouped";
    const thead = document.getElementById("tradesThead");
    const tbody = document.getElementById("tradesTbody");
    const cards = document.getElementById("tradesCards");
    const empty = document.getElementById("tradesEmpty");
    const multi = state.selectedClients.size > 1;
    const q = state.searchTrades.trim().toLowerCase();

    const cols = isGrouped
      ? [
          { key: "symbol", label: "Symbol" },
          { key: "clientName", label: "Client", cls: "col-client-hdr" },
          { key: "broker", label: "Broker" },
          { key: "qty", label: "Qty", num: true },
          { key: "buyCost", label: "Buy Cost", num: true },
          { key: "sellProceeds", label: "Proceeds", num: true },
          { key: "netPnl", label: "Net P&L", num: true },
          { key: "absRet", label: "Abs %", num: true },
          { key: "xirr", label: "XIRR", num: true },
          { key: "avgHoldDays", label: "Hold", num: true }
        ]
      : [
          { key: "sellDate", label: "Sell Date" },
          { key: "symbol", label: "Symbol" },
          { key: "clientName", label: "Client", cls: "col-client-hdr" },
          { key: "broker", label: "Broker" },
          { key: "qty", label: "Qty", num: true },
          { key: "buyDate", label: "Buy Date" },
          { key: "netPnl", label: "Net P&L", num: true },
          { key: "absRet", label: "Abs %", num: true },
          { key: "xirr", label: "XIRR", num: true },
          { key: "holdDays", label: "Days", num: true }
        ];

    thead.innerHTML = `<tr>${cols.map((c) => {
      const arrow = state.sort.key === c.key ? (state.sort.dir === "asc" ? " ▲" : " ▼") : "";
      return `<th class="${c.num ? "num " : ""}${c.cls || ""}" data-sort="${c.key}">${c.label}${arrow}</th>`;
    }).join("")}</tr>`;

    thead.querySelectorAll("th").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sort.key === k) state.sort.dir = state.sort.dir === "asc" ? "desc" : "asc";
        else state.sort = { key: k, dir: "desc" };
        renderTrades(view);
      });
    });

    let rows = (isGrouped ? view.grouped : view.closedLots).filter((r) => {
      if (!q) return true;
      return (r.symbol || "").toLowerCase().includes(q) || (r.isin || "").toLowerCase().includes(q) || (r.clientName || "").toLowerCase().includes(q);
    });

    const sk = state.sort.key, mul = state.sort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      let va = a[sk], vb = b[sk];
      if (va === null || va === undefined) va = -Infinity;
      if (vb === null || vb === undefined) vb = -Infinity;
      if (typeof va === "string") return va.localeCompare(String(vb)) * mul;
      return (va - vb) * mul;
    });

    empty.hidden = rows.length > 0;
    tbody.innerHTML = rows.map((r) => {
      const xf = fmtXIRR(r.xirr);
      if (isGrouped) {
        return `<tr>
          <td class="sym-cell"><div class="sym-name" title="${escHtml(r.symbol)}">${escHtml(r.symbol)}</div><div class="sym-sub">${r.lots} lot${r.lots === 1 ? "" : "s"}${r.isin ? ` · ${escHtml(r.isin)}` : ""}</div></td>
          <td class="col-client-cell">${escHtml(r.clientName)}</td>
          <td><span class="badge ${escHtml(r.broker)}">${escHtml(r.broker)}</span></td>
          <td class="num">${fmtQty(r.qty)}</td>
          <td class="num money-val">${fmtINR(r.buyCost)}</td>
          <td class="num money-val">${fmtINR(r.sellProceeds)}</td>
          <td class="num money-val ${pnlCls(r.netPnl)}"><strong>${fmtINR(r.netPnl)}</strong></td>
          <td class="num ${pnlCls(r.absRet)}">${fmtPct(r.absRet)}</td>
          <td class="num ${r.xirr !== null ? pnlCls(r.xirr) : "muted"}" title="${escHtml(xf.title)}">${xf.text}</td>
          <td class="num muted">${r.avgHoldDays}d</td>
        </tr>`;
      }
      return `<tr>
        <td class="muted">${escHtml(r.sellDate)}</td>
        <td class="sym-cell"><div class="sym-name" title="${escHtml(r.symbol)}">${escHtml(r.symbol)}</div><div class="sym-sub">${r.charges ? `Charges ${fmtINR(r.charges)}` : (r.isin || "")}</div></td>
        <td class="col-client-cell">${escHtml(r.clientName)}</td>
        <td><span class="badge ${escHtml(r.broker)}">${escHtml(r.broker)}</span></td>
        <td class="num">${fmtQty(r.qty)}</td>
        <td class="muted">${escHtml(r.buyDate)}</td>
        <td class="num money-val ${pnlCls(r.netPnl)}"><strong>${fmtINR(r.netPnl)}</strong></td>
        <td class="num ${pnlCls(r.absRet)}">${fmtPct(r.absRet)}</td>
        <td class="num ${r.xirr !== null ? pnlCls(r.xirr) : "muted"}" title="${escHtml(xf.title)}">${xf.text}</td>
        <td class="num muted">${r.holdDays}d</td>
      </tr>`;
    }).join("");

    cards.innerHTML = rows.map((r) => {
      const xf = fmtXIRR(r.xirr);
      return `<div class="trade-card">
        <div class="tc-top">
          <div class="tc-sym">${escHtml(r.symbol)}</div>
          <div class="tc-pnl money-val ${pnlCls(r.netPnl)}">${fmtINR(r.netPnl)}</div>
        </div>
        <div class="tc-grid">
          <div class="tc-item"><label>Abs %</label><span class="${pnlCls(r.absRet)}">${fmtPct(r.absRet)}</span></div>
          <div class="tc-item"><label>XIRR</label><span class="${r.xirr !== null ? pnlCls(r.xirr) : "muted"}" title="${escHtml(xf.title)}">${xf.text}</span></div>
          <div class="tc-item"><label>Hold</label><span>${isGrouped ? r.avgHoldDays : r.holdDays}d</span></div>
        </div>
        <div class="tc-badges">
          <span class="badge ${escHtml(r.broker)}">${escHtml(r.broker)}</span>
          ${multi ? `<span class="badge client">${escHtml(r.clientName)}</span>` : ""}
          <span class="badge">${fmtQty(r.qty)} qty</span>
          ${!isGrouped ? `<span class="badge">${escHtml(r.buyDate)} → ${escHtml(r.sellDate)}</span>` : ""}
        </div>
      </div>`;
    }).join("");
  }

  function renderOpen(view) {
    const q = state.searchOpen.trim().toLowerCase();
    let rows = view.openPositions.filter((o) => !q || o.symbol.toLowerCase().includes(q) || (o.isin || "").toLowerCase().includes(q));
    const sk = state.openSort.key, mul = state.openSort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const va = a[sk], vb = b[sk];
      if (typeof va === "string") return va.localeCompare(String(vb)) * mul;
      return (va - vb) * mul;
    });

    document.getElementById("openSummaryMeta").innerHTML =
      `${rows.length} position${rows.length === 1 ? "" : "s"} · Total invested <span class="money-val">${fmtINR(view.kpis.openInvested, 0)}</span>`;
    document.getElementById("openEmpty").hidden = rows.length > 0;

    document.getElementById("openTbody").innerHTML = rows.map((o) => `<tr>
      <td class="sym-cell"><div class="sym-name">${escHtml(o.symbol)}</div><div class="sym-sub">${o.lotCount} open lot${o.lotCount === 1 ? "" : "s"}${o.isin ? ` · ${escHtml(o.isin)}` : ""}</div></td>
      <td class="col-client-cell">${escHtml(o.clientName)}</td>
      <td><span class="badge ${escHtml(o.broker.split("+")[0])}">${escHtml(o.broker)}</span></td>
      <td class="num">${fmtQty(o.qty)}</td>
      <td class="num money-val">${fmtINR(o.avgPrice)}</td>
      <td class="num money-val"><strong>${fmtINR(o.invested)}</strong></td>
      <td class="num muted">${escHtml(o.earliestDate)}</td>
      <td class="num muted">${o.holdDays}d</td>
    </tr>`).join("");

    const multi = state.selectedClients.size > 1;
    document.getElementById("openCards").innerHTML = rows.map((o) => `<div class="trade-card">
      <div class="tc-top">
        <div class="tc-sym">${escHtml(o.symbol)}</div>
        <div class="tc-pnl money-val">${fmtINR(o.invested)}</div>
      </div>
      <div class="tc-grid">
        <div class="tc-item"><label>Open Qty</label><span>${fmtQty(o.qty)}</span></div>
        <div class="tc-item"><label>Avg Buy</label><span class="money-val">${fmtINR(o.avgPrice)}</span></div>
        <div class="tc-item"><label>Age</label><span>${o.holdDays}d</span></div>
      </div>
      <div class="tc-badges">
        <span class="badge ${escHtml(o.broker.split("+")[0])}">${escHtml(o.broker)}</span>
        ${multi ? `<span class="badge client">${escHtml(o.clientName)}</span>` : ""}
      </div>
    </div>`).join("");
  }

  function renderUnmatched(view) {
    const rows = [...view.unmatchedSells].sort((a, b) => b.sellDate.localeCompare(a.sellDate));
    document.getElementById("unmatchedSummaryMeta").innerHTML =
      `${rows.length} row${rows.length === 1 ? "" : "s"} · Proceeds <span class="money-val">${fmtINR(view.kpis.unmatchedProceeds, 0)}</span>`;
    document.getElementById("unmatchedEmpty").hidden = rows.length > 0;

    document.getElementById("unmatchedTbody").innerHTML = rows.map((u) => `<tr>
      <td class="muted">${escHtml(u.sellDate)}</td>
      <td class="sym-cell"><div class="sym-name">${escHtml(u.symbol)}</div></td>
      <td class="col-client-cell">${escHtml(u.clientName)}</td>
      <td><span class="badge ${escHtml(u.broker)}">${escHtml(u.broker)}</span></td>
      <td class="num">${fmtQty(u.qty)}</td>
      <td class="num money-val">${fmtINR(u.sellPrice)}</td>
      <td class="num money-val">${fmtINR(u.proceeds)}</td>
    </tr>`).join("");

    const multi = state.selectedClients.size > 1;
    document.getElementById("unmatchedCards").innerHTML = rows.map((u) => `<div class="trade-card">
      <div class="tc-top">
        <div class="tc-sym">${escHtml(u.symbol)}</div>
        <div class="tc-pnl money-val">${fmtINR(u.proceeds)}</div>
      </div>
      <div class="tc-grid">
        <div class="tc-item"><label>Sell Date</label><span>${escHtml(u.sellDate)}</span></div>
        <div class="tc-item"><label>Qty</label><span>${fmtQty(u.qty)}</span></div>
        <div class="tc-item"><label>Price</label><span class="money-val">${fmtINR(u.sellPrice)}</span></div>
      </div>
      <div class="tc-badges">
        <span class="badge ${escHtml(u.broker)}">${escHtml(u.broker)}</span>
        ${multi ? `<span class="badge client">${escHtml(u.clientName)}</span>` : ""}
      </div>
    </div>`).join("");
  }

  function renderImports() {
    const cids = Object.keys(state.clients);
    const mgr = document.getElementById("clientsManagerList");
    mgr.innerHTML = cids.map((cid) => {
      const doc = state.clients[cid];
      const reg = state.registry[cid] || { displayName: cid, ids: {} };
      const brokerBadges = Object.entries(reg.ids || {}).flatMap(([b, arr]) =>
        (arr || []).map((id) => `<span class="badge ${escHtml(b)}">${escHtml(b)}: ${escHtml(id)}</span>`)
      ).join("");
      return `<div class="client-card">
        <div class="cc-head">
          <div>
            <div class="cc-name">${escHtml(doc.client.displayName)}</div>
            <div class="cc-id">${escHtml(cid)}.json</div>
          </div>
          <span class="badge">${doc.trades.length} trades</span>
        </div>
        <div class="cc-meta">
          ${reg.pan ? `<span class="badge">PAN: ${escHtml(reg.pan)}</span>` : ""}
          ${brokerBadges || `<span class="muted">No broker IDs mapped</span>`}
        </div>
        <div class="cc-actions">
          <button class="btn-secondary btn-compact" data-dl-client="${escHtml(cid)}" type="button">Download .json</button>
          <button class="link-btn danger" data-del-client="${escHtml(cid)}" type="button">Remove</button>
        </div>
      </div>`;
    }).join("");

    mgr.querySelectorAll("[data-dl-client]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cid = btn.dataset.dlClient;
        downloadText(`${cid}.json`, JSON.stringify(state.clients[cid], null, 2), "application/json");
      });
    });
    mgr.querySelectorAll("[data-del-client]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cid = btn.dataset.delClient;
        if (!confirm(`Remove ${cid} from browser cache? Local files in your folder are untouched.`)) return;
        delete state.clients[cid];
        delete state.registry[cid];
        state.selectedClients.delete(cid);
        await saveCache();
        renderAll();
      });
    });

    const audit = [];
    for (const [cid, doc] of Object.entries(state.clients)) {
      for (const imp of doc.imports || []) audit.push({ ...imp, clientName: doc.client.displayName || cid });
    }
    audit.sort((a, b) => (b.importedAt || "").localeCompare(a.importedAt || ""));
    document.getElementById("auditEmpty").hidden = audit.length > 0;
    document.getElementById("auditLogSubtitle").textContent = `${audit.length} import record${audit.length === 1 ? "" : "s"}`;

    document.getElementById("auditTbody").innerHTML = audit.map((a) => `<tr>
      <td class="muted">${escHtml((a.importedAt || "").slice(0, 10))}</td>
      <td><code>${escHtml(a.fileName)}</code></td>
      <td>${escHtml(a.clientName)}</td>
      <td><span class="badge ${escHtml(a.broker)}">${escHtml(a.broker)}</span></td>
      <td>${a.assetClass === "equity" ? "Equity" : "MF"}</td>
      <td class="num">${a.rowsRead}</td>
      <td class="num gain">${a.rowsAdded}</td>
      <td class="num muted">${a.duplicatesSkipped}</td>
    </tr>`).join("");

    document.getElementById("auditCards").innerHTML = audit.map((a) => `<div class="trade-card">
      <div class="tc-top"><div class="tc-sym">${escHtml(a.fileName)}</div></div>
      <div class="tc-grid">
        <div class="tc-item"><label>Read</label><span>${a.rowsRead}</span></div>
        <div class="tc-item"><label>Added</label><span class="gain">${a.rowsAdded}</span></div>
        <div class="tc-item"><label>Dups</label><span>${a.duplicatesSkipped}</span></div>
      </div>
      <div class="tc-badges">
        <span class="badge ${escHtml(a.broker)}">${escHtml(a.broker)}</span>
        <span class="badge client">${escHtml(a.clientName)}</span>
      </div>
    </div>`).join("");
  }

  function renderAll() {
    const hasClients = Object.keys(state.clients).length > 0;
    document.getElementById("welcomeView").hidden = hasClients;
    document.getElementById("dashboardView").hidden = !hasClients;
    document.getElementById("clientDropdown").hidden = !hasClients;
    document.getElementById("fySelect").hidden = !hasClients;

    if (!hasClients) {
      document.body.classList.remove("zen-mode");
      document.getElementById("openBadge").classList.remove("show");
      document.getElementById("unmatchedBadge").classList.remove("show");
      return;
    }

    renderClientDropdown();
    const view = TradeEngine.computeView(Object.values(state.clients), {
      selectedClientIds: state.selectedClients,
      fy: state.fy,
      broker: state.broker,
      asset: state.asset,
      crossBroker: state.crossBrokerFifo
    });
    state.lastView = view;

    renderFYSelect(view.availableFYs);
    document.getElementById("dashboardView").classList.toggle("hide-client-col", state.selectedClients.size <= 1);

    const openBadge = document.getElementById("openBadge");
    openBadge.textContent = view.kpis.openCount;
    openBadge.classList.toggle("show", view.kpis.openCount > 0);

    const unmBadge = document.getElementById("unmatchedBadge");
    unmBadge.textContent = view.kpis.unmatchedCount;
    unmBadge.classList.toggle("show", view.kpis.unmatchedCount > 0);

    document.getElementById("syncStatus").textContent = state.isDemo
      ? "Demo preview"
      : (state.folderHandle ? `Synced: ${state.folderHandle.name}` : "Local cache");

    renderOverview(view);
    renderTrades(view);
    renderOpen(view);
    renderUnmatched(view);
    renderImports();
  }

  /* ---------------- Export Helpers ---------------- */
  function downloadText(filename, content, mime = "text/plain;charset=utf-8") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCurrentTradesCSV() {
    if (!state.lastView) return;
    const isGrouped = state.tradeMode === "grouped";
    const rows = isGrouped ? state.lastView.grouped : state.lastView.closedLots;
    const header = isGrouped
      ? ["Client", "Broker", "Asset", "Symbol", "ISIN", "Qty", "BuyCost", "SellProceeds", "GrossPnl", "Charges", "NetPnl", "AbsPct", "XIRR", "AvgHoldDays"]
      : ["Client", "Broker", "Asset", "Symbol", "ISIN", "BuyDate", "SellDate", "Qty", "BuyCost", "SellProceeds", "GrossPnl", "Charges", "NetPnl", "AbsPct", "XIRR", "HoldDays"];
    const lines = [header.join(",")];
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    for (const r of rows) {
      const x = r.xirr !== null && Number.isFinite(r.xirr) ? (r.xirr * 100).toFixed(2) : "";
      const a = r.absRet !== null ? (r.absRet * 100).toFixed(2) : "";
      const arr = isGrouped
        ? [r.clientName, r.broker, r.assetClass, r.symbol, r.isin, r.qty, r.buyCost.toFixed(2), r.sellProceeds.toFixed(2), r.grossPnl.toFixed(2), r.charges.toFixed(2), r.netPnl.toFixed(2), a, x, r.avgHoldDays]
        : [r.clientName, r.broker, r.assetClass, r.symbol, r.isin, r.buyDate, r.sellDate, r.qty, r.buyCost.toFixed(2), r.sellProceeds.toFixed(2), r.grossPnl.toFixed(2), r.charges.toFixed(2), r.netPnl.toFixed(2), a, x, r.holdDays];
      lines.push(arr.map(q).join(","));
    }
    downloadText(`tradebook_${state.fy}_${state.tradeMode}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  }

  /* ---------------- UI Actions & Shortcuts ---------------- */
  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".nav-tab").forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  }

  function setTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    document.getElementById("metaThemeColor").setAttribute("content", theme === "dark" ? "#161b22" : "#ffffff");
    localStorage.setItem("tb_theme", theme);
  }

  function toggleTheme() {
    setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
  }

  function togglePrivacy() {
    const on = document.body.classList.toggle("privacy-mode");
    document.getElementById("privacyBtn").setAttribute("aria-pressed", on ? "true" : "false");
    localStorage.setItem("tb_privacy", on ? "1" : "0");
  }

  function toggleZen(force) {
    if (!Object.keys(state.clients).length) return;
    const next = typeof force === "boolean" ? force : !document.body.classList.contains("zen-mode");
    closeDropdowns();
    document.body.classList.toggle("zen-mode", next);
    if (next) setTab("overview");
  }

  function openModal(id) {
    closeDropdowns();
    document.getElementById(id).hidden = false;
  }
  function closeModal(id) { document.getElementById(id).hidden = true; }

  function bindEvents() {
    // Tabs
    document.querySelectorAll(".nav-tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
    document.getElementById("brandBtn").addEventListener("click", () => setTab("overview"));
    document.getElementById("viewAllTradesBtn").addEventListener("click", () => setTab("trades"));

    // Client Dropdown (mutually exclusive with Import Dropdown)
    const clientDd = document.getElementById("clientDropdown");
    const importDd = document.getElementById("importDropdown");
    document.getElementById("clientDropdownBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = !clientDd.classList.contains("open");
      setDropdownOpen("importDropdown", "importDropdownBtn", false);
      setDropdownOpen("clientDropdown", "clientDropdownBtn", willOpen);
    });
    document.getElementById("importDropdownBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      toggleImportDropdown();
    });
    document.addEventListener("click", (e) => {
      if (!clientDd.contains(e.target) && !importDd.contains(e.target)) closeDropdowns();
    });

    document.getElementById("selectAllClientsBtn").addEventListener("click", () => {
      Object.keys(state.clients).forEach((id) => state.selectedClients.add(id));
      saveCache(); renderAll();
    });
    document.getElementById("selectNoneClientsBtn").addEventListener("click", () => {
      state.selectedClients.clear();
      saveCache(); renderAll();
    });

    // FY Select
    document.getElementById("fySelect").addEventListener("change", (e) => { state.fy = e.target.value; renderAll(); });

    // Chips
    document.querySelectorAll("#brokerChips .chip").forEach((c) => {
      c.addEventListener("click", () => {
        document.querySelectorAll("#brokerChips .chip").forEach((x) => x.classList.remove("active"));
        c.classList.add("active");
        state.broker = c.dataset.broker;
        renderAll();
      });
    });
    document.querySelectorAll("#assetChips .chip").forEach((c) => {
      c.addEventListener("click", () => {
        document.querySelectorAll("#assetChips .chip").forEach((x) => x.classList.remove("active"));
        c.classList.add("active");
        state.asset = c.dataset.asset;
        renderAll();
      });
    });

    // Mode toggles
    document.getElementById("privacyBtn").addEventListener("click", togglePrivacy);
    document.getElementById("zenPrivacyBtn").addEventListener("click", togglePrivacy);
    document.getElementById("themeBtn").addEventListener("click", toggleTheme);
    document.getElementById("zenThemeBtn").addEventListener("click", toggleTheme);
    document.getElementById("zenBtn").addEventListener("click", () => toggleZen(true));
    document.getElementById("zenExitBtn").addEventListener("click", () => toggleZen(false));

    // Import Submenu Actions
    document.getElementById("emptyOpenImportBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      toggleImportDropdown(true);
    });
    document.getElementById("menuScanFolderBtn").addEventListener("click", () => {
      closeDropdowns();
      handleScanFolderClick();
    });
    document.getElementById("reconnectFolderBtn").addEventListener("click", () => {
      closeDropdowns();
      if (state.savedFolderHandle) scanFolderWithHandle(state.savedFolderHandle);
    });
    document.getElementById("menuUploadBtn").addEventListener("click", () => {
      closeDropdowns();
      document.getElementById("fileInput").click();
    });
    document.getElementById("menuDropzoneBtn").addEventListener("click", () => openModal("importModal"));
    document.getElementById("loadDemoBtn").addEventListener("click", () => {
      closeDropdowns();
      loadDemoData();
    });
    document.getElementById("menuResetDataBtn").addEventListener("click", resetBrowserCache);

    // Import Modal Actions
    document.getElementById("importsAddBtn").addEventListener("click", () => openModal("importModal"));
    document.getElementById("closeImportModalBtn").addEventListener("click", () => closeModal("importModal"));
    document.getElementById("importModal").addEventListener("click", (e) => {
      if (e.target.id === "importModal") closeModal("importModal");
    });
    document.getElementById("modalScanFolderBtn").addEventListener("click", handleScanFolderClick);
    document.getElementById("modalPickFilesBtn").addEventListener("click", () => document.getElementById("fileInput").click());
    document.getElementById("resetDataBtn").addEventListener("click", resetBrowserCache);

    const dropzone = document.getElementById("dropzone");
    const fileInput = document.getElementById("fileInput");
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault(); dropzone.classList.remove("dragover");
      handleUploadedFiles(e.dataTransfer.files);
    });
    fileInput.addEventListener("change", () => {
      handleUploadedFiles(fileInput.files);
      fileInput.value = "";
    });

    document.getElementById("autoRenameToggle").addEventListener("change", (e) => {
      state.autoRename = e.target.checked;
      localStorage.setItem("tb_autorename", e.target.checked ? "1" : "0");
    });

    document.getElementById("crossBrokerFifoToggle").addEventListener("change", (e) => {
      state.crossBrokerFifo = e.target.checked;
      localStorage.setItem("tb_crossfifo", e.target.checked ? "1" : "0");
      renderAll();
    });

    document.getElementById("exportClientsRegistryBtn").addEventListener("click", () => {
      downloadText("clients.json", JSON.stringify(state.registry, null, 2), "application/json");
    });
    document.getElementById("exportCsvBtn").addEventListener("click", exportCurrentTradesCSV);

    // Trades segmentation & search
    document.querySelectorAll(".seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll(".seg-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        state.tradeMode = b.dataset.tmode;
        if (state.lastView) renderTrades(state.lastView);
      });
    });
    document.getElementById("tradesSearch").addEventListener("input", (e) => {
      state.searchTrades = e.target.value;
      if (state.lastView) renderTrades(state.lastView);
    });
    document.getElementById("openSearch").addEventListener("input", (e) => {
      state.searchOpen = e.target.value;
      if (state.lastView) renderOpen(state.lastView);
    });
    document.querySelectorAll("[data-sort-open]").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sortOpen;
        if (state.openSort.key === k) state.openSort.dir = state.openSort.dir === "asc" ? "desc" : "asc";
        else state.openSort = { key: k, dir: "desc" };
        if (state.lastView) renderOpen(state.lastView);
      });
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (e.target.matches("input, select, textarea")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "z") toggleZen();
      else if (k === "p") togglePrivacy();
      else if (k === "t") toggleTheme();
      else if (k === "u") {
        if (document.body.classList.contains("zen-mode")) openModal("importModal");
        else toggleImportDropdown();
      } else if (k === "escape") {
        if (!document.getElementById("importModal").hidden) closeModal("importModal");
        else if (clientDd.classList.contains("open") || importDd.classList.contains("open")) closeDropdowns();
        else if (document.body.classList.contains("zen-mode")) toggleZen(false);
      }
    });
  }

  async function init() {
    setTheme(localStorage.getItem("tb_theme") || "light");
    if (localStorage.getItem("tb_privacy") === "1") togglePrivacy();
    state.autoRename = localStorage.getItem("tb_autorename") !== "0";
    document.getElementById("autoRenameToggle").checked = state.autoRename;
    state.crossBrokerFifo = localStorage.getItem("tb_crossfifo") === "1";
    document.getElementById("crossBrokerFifoToggle").checked = state.crossBrokerFifo;

    bindEvents();

    const cachedReg = await idbGet("registry");
    const cachedClients = await idbGet("clients");
    const cachedSel = await idbGet("selectedClients");
    const savedHandle = await idbGet("folderHandle");

    if (cachedReg) state.registry = cachedReg;
    if (cachedClients) state.clients = cachedClients;
    if (Array.isArray(cachedSel) && cachedSel.length) {
      state.selectedClients = new Set(cachedSel.filter((id) => state.clients[id]));
    } else {
      state.selectedClients = new Set(Object.keys(state.clients));
    }

    updateReconnectUI(savedHandle);
    renderAll();
  }

  init();
})();
