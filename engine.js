/* engine.js — FIFO Realized P&L, Log-Space XIRR Solver (Option C), Heatmap & Open Positions */
(function (global) {
  "use strict";

  const EPS = 1e-4;
  const MS_DAY = 86400000;

  function toDayMs(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  }

  function daysBetween(d1, d2) {
    return Math.round((toDayMs(d2) - toDayMs(d1)) / MS_DAY);
  }

  function getFYBounds(fy) {
    if (!fy || fy === "all") return null;
    const m = fy.match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    return { start: `${y}-04-01`, end: `${y + 1}-03-31`, startYear: y };
  }

  // Robust log-space XIRR solver: solves sum(cf_i * exp(-u * (t_i - tPivot))) = 0 where r = exp(u) - 1
  // Handles extreme short-term annualized rates (e.g., 3-day +27% => +421T%) without NaN overflow.
  function calcXIRR(cashFlows) {
    if (!cashFlows || cashFlows.length < 2) return null;

    // Aggregate same-day cash flows
    const byDate = new Map();
    for (const cf of cashFlows) {
      if (!cf || !cf.date || !Number.isFinite(cf.amount)) continue;
      byDate.set(cf.date, (byDate.get(cf.date) || 0) + cf.amount);
    }

    const entries = [...byDate.entries()]
      .filter(([, amt]) => Math.abs(amt) > 1e-6)
      .sort((a, b) => a[0].localeCompare(b[0]));

    if (entries.length < 2) return null;
    const hasNeg = entries.some(([, a]) => a < 0);
    const hasPos = entries.some(([, a]) => a > 0);
    if (!hasNeg || !hasPos) return null;

    const spanDays = daysBetween(entries[0][0], entries[entries.length - 1][0]);
    if (spanDays < 1) return null; // Intraday (0-day) => undefined

    // Exact closed-form for 2 cash flows (single buy date, single sell date)
    if (entries.length === 2 && entries[0][1] < 0 && entries[1][1] > 0) {
      const ratio = entries[1][1] / -entries[0][1];
      if (ratio <= 0) return -1;
      const val = Math.pow(ratio, 365 / spanDays) - 1;
      return Number.isFinite(val) ? val : Infinity;
    }

    const t0 = toDayMs(entries[0][0]);
    const times = entries.map(([d]) => (toDayMs(d) - t0) / (365 * MS_DAY));
    const amts = entries.map(([, a]) => a);
    const tMax = times[times.length - 1];
    const tPivot = tMax * 0.5;

    function npvLog(u) {
      let sum = 0;
      for (let i = 0; i < amts.length; i++) {
        const expArg = -u * (times[i] - tPivot);
        if (expArg > 650) return amts[i] > 0 ? 1e300 : -1e300;
        if (expArg < -650) continue;
        sum += amts[i] * Math.exp(expArg);
      }
      return sum;
    }

    // Build dense search grid centered near 0, spanning u in [-15, 45]
    const grid = [];
    for (let u = -15; u < -2; u += 0.5) grid.push(u);
    for (let u = -2; u <= 2; u += 0.05) grid.push(u);
    for (let u = 2.25; u <= 15; u += 0.25) grid.push(u);
    for (let u = 16; u <= 45; u += 1) grid.push(u);

    const brackets = [];
    let prevU = grid[0];
    let prevF = npvLog(prevU);
    if (Math.abs(prevF) < 1e-10) return Math.exp(prevU) - 1;

    for (let i = 1; i < grid.length; i++) {
      const u = grid[i];
      const f = npvLog(u);
      if (Math.abs(f) < 1e-10) return Math.exp(u) - 1;
      if ((prevF > 0 && f < 0) || (prevF < 0 && f > 0)) {
        brackets.push([prevU, u, prevF, f]);
      }
      prevU = u;
      prevF = f;
    }

    if (brackets.length === 0) return null;

    // Choose bracket closest to 0% annualized return
    brackets.sort((a, b) => Math.abs((a[0] + a[1]) / 2) - Math.abs((b[0] + b[1]) / 2));
    let [lo, hi, fLo] = brackets[0];

    // Bisection (guaranteed convergence)
    for (let iter = 0; iter < 80; iter++) {
      const mid = (lo + hi) * 0.5;
      const fMid = npvLog(mid);
      if (Math.abs(fMid) < 1e-9 || Math.abs(hi - lo) < 1e-10) {
        const res = Math.exp(mid) - 1;
        return Number.isFinite(res) ? res : Infinity;
      }
      if ((fLo > 0 && fMid > 0) || (fLo < 0 && fMid < 0)) {
        lo = mid; fLo = fMid;
      } else {
        hi = mid;
      }
    }
    const finalRes = Math.exp((lo + hi) * 0.5) - 1;
    return Number.isFinite(finalRes) ? finalRes : Infinity;
  }

  // Run FIFO strictly isolated inside one client's full trade history
  function runClientFIFO(clientDoc, crossBroker) {
    const clientId = clientDoc.client.id;
    const clientName = clientDoc.client.displayName || clientId;
    const sorted = [...(clientDoc.trades || [])].sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      const ae = a.executedAt || "";
      const be = b.executedAt || "";
      if (ae !== be && a.side === b.side) return ae.localeCompare(be);
      if (a.side !== b.side) return a.side === "BUY" ? -1 : 1; // buys before same-day sells
      return (a.uid || "").localeCompare(b.uid || "");
    });

    const queues = new Map();
    const closedLots = [];
    const unmatchedSells = [];

    for (const t of sorted) {
      const instKey = t.isin ? t.isin.toUpperCase() : global.TradeParser.normInstrumentKey(t.symbol);
      const groupKey = crossBroker
        ? `${t.assetClass}|${instKey}`
        : `${t.broker}|${t.assetClass}|${instKey}`;

      if (!queues.has(groupKey)) queues.set(groupKey, []);
      const q = queues.get(groupKey);
      const tradeChg = t.charges ? (t.charges.total || 0) : 0;

      if (t.side === "BUY") {
        q.push({
          symbol: t.symbol,
          isin: t.isin || "",
          broker: t.broker,
          assetClass: t.assetClass,
          instKey,
          date: t.date,
          origQty: t.qty,
          remQty: t.qty,
          val: t.value,
          chg: tradeChg,
          price: t.price
        });
      } else {
        let rem = t.qty;
        while (rem > EPS && q.length > 0) {
          const lot = q[0];
          const take = Math.min(rem, lot.remQty);
          const fracB = lot.origQty > 0 ? take / lot.origQty : 0;
          const fracS = t.qty > 0 ? take / t.qty : 0;

          const buyVal = lot.val * fracB;
          const buyChg = lot.chg * fracB;
          const sellVal = t.value * fracS;
          const sellChg = tradeChg * fracS;
          const totalCost = buyVal + buyChg;
          const netProceeds = sellVal - sellChg;
          const grossPnl = sellVal - buyVal;
          const charges = buyChg + sellChg;
          const netPnl = grossPnl - charges;
          const holdDays = daysBetween(lot.date, t.date);
          const absRet = totalCost > 0 ? netPnl / totalCost : null;
          const xirr = holdDays >= 1 ? calcXIRR([
            { date: lot.date, amount: -totalCost },
            { date: t.date, amount: netProceeds }
          ]) : null;

          closedLots.push({
            clientId, clientName,
            broker: t.broker,
            assetClass: t.assetClass,
            symbol: t.symbol || lot.symbol,
            isin: t.isin || lot.isin,
            instKey,
            buyDate: lot.date,
            sellDate: t.date,
            qty: take,
            buyPrice: take > 0 ? buyVal / take : 0,
            sellPrice: take > 0 ? sellVal / take : 0,
            buyVal, sellVal,
            buyCost: totalCost,
            sellProceeds: netProceeds,
            grossPnl, charges, netPnl,
            holdDays, absRet, xirr
          });

          lot.remQty -= take;
          rem -= take;
          if (lot.remQty <= EPS) q.shift();
        }

        if (rem > EPS) {
          const fracU = t.qty > 0 ? rem / t.qty : 0;
          unmatchedSells.push({
            clientId, clientName,
            broker: t.broker,
            assetClass: t.assetClass,
            symbol: t.symbol,
            isin: t.isin || "",
            instKey,
            sellDate: t.date,
            qty: rem,
            sellPrice: t.price,
            proceeds: t.value * fracU
          });
        }
      }
    }

    // Aggregate remaining open lots
    const todayIso = new Date().toISOString().slice(0, 10);
    const openPositions = [];
    for (const [gk, lots] of queues.entries()) {
      const live = lots.filter((l) => l.remQty > EPS);
      if (live.length === 0) continue;
      let qty = 0, invested = 0, earliest = live[0].date;
      for (const l of live) {
        const frac = l.origQty > 0 ? l.remQty / l.origQty : 0;
        qty += l.remQty;
        invested += (l.val + l.chg) * frac;
        if (l.date < earliest) earliest = l.date;
      }
      const sample = live[live.length - 1];
      openPositions.push({
        groupKey: gk,
        clientId, clientName,
        broker: crossBroker ? [...new Set(live.map((l) => l.broker))].join("+") : sample.broker,
        assetClass: sample.assetClass,
        symbol: sample.symbol,
        isin: sample.isin,
        instKey: sample.instKey,
        qty,
        avgPrice: qty > 0 ? invested / qty : 0,
        invested,
        earliestDate: earliest,
        holdDays: Math.max(0, daysBetween(earliest, todayIso)),
        lotCount: live.length
      });
    }

    return { closedLots, openPositions, unmatchedSells };
  }

  function computeView(clientDocs, opts) {
    const { selectedClientIds, fy, broker, asset, crossBroker } = opts;
    const bounds = getFYBounds(fy);

    const closedLots = [];
    const openPositions = [];
    const unmatchedSells = [];
    const availableFYs = new Set([global.TradeParser.getCurrentFY()]);

    const activeDocs = clientDocs.filter((d) => selectedClientIds.has(d.client.id));

    for (const doc of activeDocs) {
      const res = runClientFIFO(doc, crossBroker);

      for (const lot of res.closedLots) {
        if (broker !== "all" && lot.broker !== broker) continue;
        if (asset !== "all" && lot.assetClass !== asset) continue;
        const lotFy = global.TradeParser.getFYFromDate(lot.sellDate);
        if (lotFy) availableFYs.add(lotFy);
        if (!bounds || (lot.sellDate >= bounds.start && lot.sellDate <= bounds.end)) {
          closedLots.push(lot);
        }
      }

      for (const op of res.openPositions) {
        if (broker !== "all" && !op.broker.includes(broker)) continue;
        if (asset !== "all" && op.assetClass !== asset) continue;
        openPositions.push(op);
      }

      for (const us of res.unmatchedSells) {
        if (broker !== "all" && us.broker !== broker) continue;
        if (asset !== "all" && us.assetClass !== asset) continue;
        const usFy = global.TradeParser.getFYFromDate(us.sellDate);
        if (usFy) availableFYs.add(usFy);
        if (!bounds || (us.sellDate >= bounds.start && us.sellDate <= bounds.end)) {
          unmatchedSells.push(us);
        }
      }
    }

    // Also include raw trade FYs in selector so users can see all years
    for (const doc of clientDocs) {
      for (const t of doc.trades || []) {
        const tfy = global.TradeParser.getFYFromDate(t.date);
        if (tfy) availableFYs.add(tfy);
      }
    }

    // Aggregate KPIs & overall cash flows
    let totalGross = 0, totalCharges = 0, totalNet = 0, totalCost = 0;
    let wins = 0, losses = 0;
    const allCF = [];
    const byInstMap = new Map();
    const byBrokerMap = new Map();
    const dailyMap = new Map();

    for (const lot of closedLots) {
      totalGross += lot.grossPnl;
      totalCharges += lot.charges;
      totalNet += lot.netPnl;
      totalCost += lot.buyCost;
      if (lot.netPnl >= 0) wins++; else losses++;
      allCF.push({ date: lot.buyDate, amount: -lot.buyCost });
      allCF.push({ date: lot.sellDate, amount: lot.sellProceeds });

      // Group by instrument (keep client isolation in key when multiple clients checked)
      const ik = `${lot.clientId}|${lot.broker}|${lot.assetClass}|${lot.instKey}`;
      if (!byInstMap.has(ik)) {
        byInstMap.set(ik, {
          clientId: lot.clientId, clientName: lot.clientName,
          broker: lot.broker, assetClass: lot.assetClass,
          symbol: lot.symbol, isin: lot.isin,
          qty: 0, buyCost: 0, sellProceeds: 0, grossPnl: 0, charges: 0, netPnl: 0,
          minBuy: lot.buyDate, maxSell: lot.sellDate, lots: 0, cfs: [],
          weightedHoldSum: 0
        });
      }
      const g = byInstMap.get(ik);
      g.qty += lot.qty;
      g.buyCost += lot.buyCost;
      g.sellProceeds += lot.sellProceeds;
      g.grossPnl += lot.grossPnl;
      g.charges += lot.charges;
      g.netPnl += lot.netPnl;
      g.lots++;
      if (lot.buyDate < g.minBuy) g.minBuy = lot.buyDate;
      if (lot.sellDate > g.maxSell) g.maxSell = lot.sellDate;
      g.weightedHoldSum += lot.holdDays * lot.buyCost;
      g.cfs.push({ date: lot.buyDate, amount: -lot.buyCost });
      g.cfs.push({ date: lot.sellDate, amount: lot.sellProceeds });

      // By broker
      if (!byBrokerMap.has(lot.broker)) {
        byBrokerMap.set(lot.broker, { broker: lot.broker, netPnl: 0, charges: 0, buyCost: 0, lots: 0, cfs: [] });
      }
      const b = byBrokerMap.get(lot.broker);
      b.netPnl += lot.netPnl;
      b.charges += lot.charges;
      b.buyCost += lot.buyCost;
      b.lots++;
      b.cfs.push({ date: lot.buyDate, amount: -lot.buyCost });
      b.cfs.push({ date: lot.sellDate, amount: lot.sellProceeds });

      // Daily heatmap map
      if (!dailyMap.has(lot.sellDate)) {
        dailyMap.set(lot.sellDate, { date: lot.sellDate, netPnl: 0, lots: 0, symbols: new Set() });
      }
      const dm = dailyMap.get(lot.sellDate);
      dm.netPnl += lot.netPnl;
      dm.lots++;
      dm.symbols.add(lot.symbol);
    }

    const grouped = [...byInstMap.values()].map((g) => ({
      ...g,
      avgBuy: g.qty > 0 ? g.buyCost / g.qty : 0,
      avgSell: g.qty > 0 ? g.sellProceeds / g.qty : 0,
      avgHoldDays: g.buyCost > 0 ? Math.round(g.weightedHoldSum / g.buyCost) : daysBetween(g.minBuy, g.maxSell),
      absRet: g.buyCost > 0 ? g.netPnl / g.buyCost : null,
      xirr: calcXIRR(g.cfs)
    }));

    const brokers = [...byBrokerMap.values()].map((b) => ({
      ...b,
      absRet: b.buyCost > 0 ? b.netPnl / b.buyCost : null,
      xirr: calcXIRR(b.cfs)
    })).sort((a, b) => b.netPnl - a.netPnl);

    const kpis = {
      grossPnl: totalGross,
      charges: totalCharges,
      netPnl: totalNet,
      totalCost,
      absRet: totalCost > 0 ? totalNet / totalCost : null,
      xirr: calcXIRR(allCF),
      wins, losses,
      lotCount: closedLots.length,
      winRate: closedLots.length > 0 ? wins / closedLots.length : null,
      openInvested: openPositions.reduce((s, o) => s + o.invested, 0),
      openCount: openPositions.length,
      unmatchedCount: unmatchedSells.length,
      unmatchedProceeds: unmatchedSells.reduce((s, u) => s + u.proceeds, 0)
    };

    return {
      kpis,
      closedLots,
      grouped,
      brokers,
      openPositions,
      unmatchedSells,
      dailyMap,
      availableFYs: [...availableFYs].sort().reverse(),
      fyBounds: bounds
    };
  }

  global.TradeEngine = {
    calcXIRR,
    computeView,
    getFYBounds,
    daysBetween
  };
})(window);
