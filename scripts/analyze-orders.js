#!/usr/bin/env node
// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const gunzip = promisify(zlib.gunzip);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const MONTH_ABBR = {
  1: 'JAN', 2: 'FEB', 3: 'MAR', 4: 'APR', 5: 'MAY', 6: 'JUN',
  7: 'JUL', 8: 'AUG', 9: 'SEP', 10: 'OCT', 11: 'NOV', 12: 'DEC'
};

const NIFTY_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'];
const SENSEX_UNDERLYINGS = ['SENSEX', 'BANKEX'];

function getLotSize(instrumentName) {
  const upper = instrumentName.toUpperCase();
  for (const u of SENSEX_UNDERLYINGS) {
    if (upper.startsWith(u)) return 20;
  }
  return 65;
}

function isNiftyFamily(instrumentName) {
  const upper = instrumentName.toUpperCase();
  return NIFTY_UNDERLYINGS.some(u => upper.startsWith(u));
}

// Reverse lookup: month abbreviation → month number
const MONTH_ABBR_TO_NUM = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12
};

const MONTH_ABBRS_RE = '(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)';

function parseRawInstrument(raw) {
  // Format A — monthly with abbreviation: PREFIX+YY+MONABBR+STRIKE+TYPE (e.g. NIFTY26JUL24000CE)
  const monthlyMatch = raw.match(
    new RegExp(`^([A-Z]+)(\\d{2})${MONTH_ABBRS_RE}(\\d+)(CE|PE)$`)
  );
  if (monthlyMatch) {
    const prefix = monthlyMatch[1];
    const yy = monthlyMatch[2];
    const monthAbbr = monthlyMatch[3];
    const strike = monthlyMatch[4];
    const type = monthlyMatch[5];
    const monthNum = MONTH_ABBR_TO_NUM[monthAbbr];

    return { prefix, yy, monthAbbr, dd: null, strike, type, monthNum };
  }

  // Format B — fully numeric: PREFIX+YY+M+DD+STRIKE+TYPE (e.g. NIFTY2671424050CE)
  const match = raw.match(/^([A-Z]+)(\d+)(CE|PE)$/);
  if (!match) throw new Error(`Cannot parse instrument: "${raw}"`);

  const prefix = match[1];
  const numbers = match[2];
  const type = match[3];
  const yy = numbers.substring(0, 2);
  const remaining = numbers.substring(2);

  for (let strikeLen = 3; strikeLen <= 7; strikeLen++) {
    if (remaining.length < strikeLen + 3) continue;

    const strikeStr = remaining.slice(-strikeLen);
    const beforeStrike = remaining.slice(0, -strikeLen);

    if (beforeStrike.length < 3) continue;

    const dd = beforeStrike.slice(-2);
    const m = beforeStrike.slice(0, -2);

    if (m.length < 1 || m.length > 2) continue;

    const monthNum = parseInt(m, 10);
    const dayNum = parseInt(dd, 10);
    const strike = parseInt(strikeStr, 10);

    if (monthNum >= 1 && monthNum <= 12 && dayNum >= 1 && dayNum <= 31 && strike > 0) {
      return { prefix, yy, m, dd, strike: strikeStr, type, monthNum };
    }
  }

  throw new Error(`Could not determine strike boundary in: "${raw}" (remaining: "${remaining}")`);
}

function rawToCsvFormat(parsed) {
  const monAbbr = MONTH_ABBR[parsed.monthNum];
  if (parsed.dd === null) {
    // Monthly format — no day in symbol (e.g. NIFTY26JUL24000CE)
    return `${parsed.prefix}${parsed.yy}${monAbbr}${parsed.strike}${parsed.type}`;
  }
  return `${parsed.prefix}${parsed.yy}${monAbbr}${parsed.dd}${parsed.strike}${parsed.type}`;
}

function parseOrderLine(line) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

async function parseOrderCsv(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  const lines = content.trim().split('\n');
  if (lines.length < 2) return [];

  const orders = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const row = parseOrderLine(line);
    if (row.length < 7) continue;

    const [time, type, instrument, product, qtyRaw, avgPrice, status] = row;
    const filledQty = parseInt((qtyRaw || '0/0').split('/')[0], 10);

    if (status !== 'COMPLETE' || filledQty === 0) continue;

    orders.push({
      time: time.replace(' ', 'T'),
      type: type.toUpperCase(),
      instrument,
      qty: filledQty,
      avgPrice: parseFloat(avgPrice)
    });
  }

  return orders;
}

function groupOrders(orders) {
  const groups = new Map();

  for (const o of orders) {
    const key = `${o.instrument}|${o.time}|${o.type}`;
    if (groups.has(key)) {
      const g = groups.get(key);
      g.totalQty += o.qty;
      g.weightedPriceSum += o.qty * o.avgPrice;
    } else {
      groups.set(key, {
        instrument: o.instrument,
        time: o.time,
        type: o.type,
        totalQty: o.qty,
        weightedPriceSum: o.qty * o.avgPrice
      });
    }
  }

  const grouped = [];
  for (const g of groups.values()) {
    grouped.push({
      instrument: g.instrument,
      time: g.time,
      type: g.type,
      qty: g.totalQty,
      avgPrice: parseFloat((g.weightedPriceSum / g.totalQty).toFixed(2))
    });
  }

  return grouped;
}

function pairOrders(rawOrders) {
  const orders = groupOrders(rawOrders);

  const byInstrument = {};
  for (const o of orders) {
    if (!byInstrument[o.instrument]) byInstrument[o.instrument] = [];
    byInstrument[o.instrument].push(o);
  }

  const trades = [];
  for (const [inst, instOrders] of Object.entries(byInstrument)) {
    const buys = instOrders.filter(o => o.type === 'BUY').sort((a, b) => a.time.localeCompare(b.time));
    const sells = instOrders.filter(o => o.type === 'SELL').sort((a, b) => a.time.localeCompare(b.time));

    const pairs = Math.min(buys.length, sells.length);
    for (let i = 0; i < pairs; i++) {
      trades.push({
        instrument: inst,
        entry: buys[i],
        exit: sells[i],
        lotSize: getLotSize(inst)
      });
    }

    if (buys.length > sells.length) {
      console.warn(`  ⚠ ${inst}: ${buys.length - sells.length} unpaired BUY order(s) — possibly still open`);
    }
    if (sells.length > buys.length) {
      console.warn(`  ⚠ ${inst}: ${sells.length - buys.length} unpaired SELL order(s) — check data`);
    }
  }

  trades.sort((a, b) => a.entry.time.localeCompare(b.entry.time));
  return trades;
}

function parseInstrumentCsv(text) {
  const map = [];  // array of {token, name, expiry, strike, type, symbol} objects
  const lines = text.trim().split('\n');
  if (lines.length < 2) return map;

  const headers = parseOrderLine(lines[0]);
  const idx = {
    instrumentToken: headers.indexOf('instrument_token'),
    tradingsymbol: headers.indexOf('tradingsymbol'),
    name: headers.indexOf('name'),
    expiry: headers.indexOf('expiry'),
    strike: headers.indexOf('strike'),
    instrumentType: headers.indexOf('instrument_type'),
    segment: headers.indexOf('segment'),
    exchange: headers.indexOf('exchange')
  };

  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const row = parseOrderLine(lines[i]);
    if (row.length < headers.length) continue;

    const segment = row[idx.segment] || '';
    if (!segment.endsWith('-OPT')) continue;  // options only

    const token = row[idx.instrumentToken];
    if (!token) continue;

    map.push({
      token,
      symbol: row[idx.tradingsymbol] || '',
      name: (row[idx.name] || '').replace(/"/g, ''),
      expiry: row[idx.expiry] || '',
      strike: parseFloat(row[idx.strike]) || 0,
      type: row[idx.instrumentType] || '',
      exchange: row[idx.exchange] || ''
    });
  }

  return map;
}

async function loadInstrumentMap(instrumentsCsvPath) {
  console.log('Loading local instruments CSV...');
  const content = await fs.readFile(instrumentsCsvPath, 'utf8');
  const map = parseInstrumentCsv(content);
  console.log(`  Loaded ${map.length} option instruments from local CSV`);
  return map;
}

async function fetchInstrumentCsvFromKite(exchange, apiKey, accessToken, cacheDir) {
  const cacheFile = path.join(cacheDir, `kite_instruments_${exchange}.csv`);
  try {
    const stat = await fs.stat(cacheFile);
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs < 24 * 60 * 60 * 1000) {
      console.log(`  Using cached ${exchange} instruments (${Math.round(ageMs / 3600000)}h old)`);
      return await fs.readFile(cacheFile, 'utf8');
    }
  } catch { /* cache miss */ }

  console.log(`  Fetching ${exchange} instruments from Kite API...`);
  const authHeader = `token ${apiKey}:${accessToken}`;
  const url = `https://api.kite.trade/instruments/${exchange}`;

  const response = await fetch(url, {
    headers: {
      'X-Kite-Version': '3',
      'Authorization': authHeader
    }
  });

  if (!response.ok) {
    throw new Error(`Kite instruments API error ${response.status}`);
  }

  const buf = Buffer.from(await response.arrayBuffer());
  let text;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    text = (await gunzip(buf)).toString('utf8');
  } else {
    text = buf.toString('utf8');
  }

  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(cacheFile, text);
  return text;
}

function findInstrumentToken(instruments, parsed) {
  const yearMonth = `20${parsed.yy}-${String(parsed.monthNum).padStart(2, '0')}`;
  const strikeNum = parseInt(parsed.strike, 10);

  // If we have an exact expiry date (numeric format), match exactly
  const exactExpiry = parsed.dd !== null
    ? `${yearMonth}-${String(parsed.dd).padStart(2, '0')}`
    : null;

  for (const inst of instruments) {
    if (inst.type !== parsed.type) continue;
    if (inst.strike !== strikeNum) continue;

    if (exactExpiry !== null) {
      // Numeric format: exact date match required
      if (inst.expiry !== exactExpiry) continue;
    } else {
      // Monthly format: match on year-month prefix
      if (!inst.expiry.startsWith(yearMonth + '-')) continue;
    }

    const nameUpper = inst.name.toUpperCase();
    const prefixUpper = parsed.prefix.toUpperCase();
    if (nameUpper === prefixUpper || nameUpper.startsWith(prefixUpper) || prefixUpper.startsWith(nameUpper)) {
      return inst.token;
    }

    // Also try matching by symbol prefix as fallback
    if (inst.symbol.toUpperCase().startsWith(prefixUpper) || inst.symbol.toUpperCase().startsWith(parsed.prefix)) {
      return inst.token;
    }
  }

  return null;
}

async function buildCsvFormatLookup(trades, localInstruments, apiKey, accessToken, cacheDir) {
  const lookup = {};
  const missingByExchange = {};

  for (const trade of trades) {
    const raw = trade.instrument;
    if (lookup[raw]) continue;

    try {
      const parsed = parseRawInstrument(raw);
      const csvSymbol = rawToCsvFormat(parsed);
      const token = findInstrumentToken(localInstruments, parsed);

      if (token) {
        lookup[raw] = { csvSymbol, token, parsed };
      } else {
        const exchange = isNiftyFamily(raw) ? 'NFO' : 'BFO';
        if (!missingByExchange[exchange]) missingByExchange[exchange] = [];
        missingByExchange[exchange].push({ raw, csvSymbol, parsed });
      }
    } catch (e) {
      console.warn(`  ⚠ Could not parse instrument: ${raw} (${e.message})`);
    }
  }

  if (Object.keys(missingByExchange).length > 0) {
    for (const [exchange, missing] of Object.entries(missingByExchange)) {
      try {
        const csvText = await fetchInstrumentCsvFromKite(exchange, apiKey, accessToken, cacheDir);
        const kiteInstruments = parseInstrumentCsv(csvText);

        let found = 0;
        for (const item of missing) {
          const token = findInstrumentToken(kiteInstruments, item.parsed);
          if (token) {
            lookup[item.raw] = { csvSymbol: item.csvSymbol, token, parsed: item.parsed };
            found++;
          }
        }

        console.log(`  Resolved ${found}/${missing.length} tokens from Kite ${exchange} API`);
        if (found < missing.length) {
          const stillMissing = missing.filter(m => !lookup[m.raw]);
          console.warn('  ⚠ Could not resolve tokens for:');
          for (const sm of stillMissing) {
            const p = sm.parsed;
            const expiry = p.dd !== null
              ? `20${p.yy}-${String(p.monthNum).padStart(2, '0')}-${String(p.dd).padStart(2, '0')}`
              : `20${p.yy}-${String(p.monthNum).padStart(2, '0')} (monthly)`;
            console.warn(`    ${sm.raw} → ${sm.csvSymbol} (expiry=${expiry}, strike=${p.strike}, type=${p.type})`);
          }
        }
      } catch (e) {
        console.error(`  ❌ Failed to fetch ${exchange} instruments from Kite: ${e.message}`);
        for (const item of missing) {
          console.warn(`    ${item.raw} → tried ${item.csvSymbol} (no token available)`);
        }
      }
    }
  }

  return lookup;
}

async function fetchHistoricalData(instrumentToken, from, to, apiKey, accessToken) {
  const authHeader = `token ${apiKey}:${accessToken}`;
  const url = `https://api.kite.trade/instruments/historical/${encodeURIComponent(instrumentToken)}/minute?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

  const response = await fetch(url, {
    headers: {
      'X-Kite-Version': '3',
      'Authorization': authHeader
    }
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Kite API error ${response.status}: ${text.substring(0, 200)}`);
  }

  const json = await response.json();
  if (json.status !== 'success' || !json.data || !json.data.candles) {
    throw new Error('Unexpected Kite API response: ' + JSON.stringify(json).substring(0, 200));
  }

  return json.data.candles;
}

async function getCachedOrFetchHistorical(instrumentToken, tradeDate, apiKey, accessToken, cacheDir) {
  const cacheFile = path.join(cacheDir, `${instrumentToken}_${tradeDate}.json`);

  try {
    const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    if (cached.candles && cached.candles.length > 0) {
      return cached.candles;
    }
  } catch {
    // cache miss — fetch from API
  }

  const from = `${tradeDate} 09:15:00`;
  const to = `${tradeDate} 15:30:00`;

  console.log(`  Fetching ${tradeDate} minute candles for token ${instrumentToken}...`);
  const candles = await fetchHistoricalData(instrumentToken, from, to, apiKey, accessToken);
  console.log(`  Got ${candles.length} candles`);

  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify({ candles, fetchedAt: new Date().toISOString() }));

  return candles;
}

function findCandleWindow(candles, entryTimeStr, exitTimeStr) {
  const entry = new Date(entryTimeStr);
  const exit = new Date(exitTimeStr);
  const window = [];

  for (const c of candles) {
    const ts = new Date(c[0]);
    if (ts >= entry && ts <= exit) {
      window.push(c);
    }
  }

  return window;
}

function findCandlesAfterEntry(candles, entryTimeStr) {
  const entry = new Date(entryTimeStr);
  const after = [];

  for (const c of candles) {
    const ts = new Date(c[0]);
    if (ts >= entry) {
      after.push(c);
    }
  }

  return after;
}

function calculateTradeAnalysis(candleWindow, candlesAfterEntry, entryPrice) {
  if (candleWindow.length === 0) {
    return {
      maxDrawdown: null,
      maxRunUp: null,
      drawdownPts: null,
      runUpPts: null,
      dayHigh: null,
      dayLow: null,
      maxProfitPts: null,
      maxLossPts: null
    };
  }

  let minLow = Infinity;
  let maxHigh = -Infinity;

  for (const c of candleWindow) {
    const high = c[2];
    const low = c[3];
    if (low < minLow) minLow = low;
    if (high > maxHigh) maxHigh = high;
  }

  let dayHigh = null;
  let dayLow = null;
  if (candlesAfterEntry.length > 0) {
    dayHigh = -Infinity;
    dayLow = Infinity;
    for (const c of candlesAfterEntry) {
      const high = c[2];
      const low = c[3];
      if (high > dayHigh) dayHigh = high;
      if (low < dayLow) dayLow = low;
    }
    if (dayHigh === -Infinity) dayHigh = null;
    if (dayLow === Infinity) dayLow = null;
  }

  const maxDrawdown = minLow === Infinity ? null : minLow;
  const maxRunUp = maxHigh === -Infinity ? null : maxHigh;

  return {
    maxDrawdown,
    maxRunUp,
    drawdownPts: maxDrawdown !== null ? entryPrice - maxDrawdown : null,
    runUpPts: maxRunUp !== null ? maxRunUp - entryPrice : null,
    dayHigh,
    dayLow,
    maxProfitPts: dayHigh !== null ? dayHigh - entryPrice : null,
    maxLossPts: (dayLow !== null && dayLow < entryPrice) ? entryPrice - dayLow : null
  };
}

function formatDuration(entryTimeStr, exitTimeStr) {
  const entry = new Date(entryTimeStr);
  const exit = new Date(exitTimeStr);
  const diffMs = exit - entry;
  if (diffMs < 0) return 'N/A';

  const totalSec = Math.floor(diffMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

function formatDate(dateStr) {
  const d = new Date(dateStr);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

function formatTime(dateStr) {
  const d = new Date(dateStr);
  const hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const h12 = hours % 12 || 12;
  return `${String(h12).padStart(2, '0')}:${minutes}:${seconds} ${ampm}`;
}

function escapeCsv(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function generateAnalysisCsv(trades, lookup, historicalCache) {
  const headers = [
    'Serial No.',
    'Entry Date',
    'Entry Time',
    'Exit Date',
    'Exit Time',
    'Trade Time',
    'Instrument',
    'Quantity',
    'Lots',
    'Entry Price',
    'Exit Price',
    'Profit/Loss',
    'P/L Amount',
    'Max Drawdown',
    'DD (pts)',
    'Max Run-Up',
    'RU (pts)',
    'Day High',
    'Day Low',
    'Max Profit (pts)',
    'Max Loss (pts)',
    'Disciplined',
    'Final Direction Correct',
    'Remarks'
  ];

  const rows = [];
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    const info = lookup[t.instrument];
    const csvSymbol = info ? info.csvSymbol : t.instrument;
    const lots = t.entry.qty / t.lotSize;
    const pl = t.entry.type === 'BUY'
      ? t.exit.avgPrice - t.entry.avgPrice
      : t.entry.avgPrice - t.exit.avgPrice;
    const plAmount = pl * t.entry.qty;

    let analysis = {
      maxDrawdown: null, maxRunUp: null,
      drawdownPts: null, runUpPts: null,
      dayHigh: null, dayLow: null,
      maxProfitPts: null, maxLossPts: null
    };

    if (info && historicalCache[info.token]) {
      const candles = historicalCache[info.token];
      const window = findCandleWindow(candles, t.entry.time, t.exit.time);
      const afterEntry = findCandlesAfterEntry(candles, t.entry.time);
      analysis = calculateTradeAnalysis(window, afterEntry, t.entry.avgPrice);
    }

    rows.push([
      i + 1,
      formatDate(t.entry.time),
      formatTime(t.entry.time),
      formatDate(t.exit.time),
      formatTime(t.exit.time),
      formatDuration(t.entry.time, t.exit.time),
      csvSymbol,
      t.entry.qty,
      lots % 1 === 0 ? lots : lots.toFixed(2),
      t.entry.avgPrice,
      t.exit.avgPrice,
      pl.toFixed(2),
      plAmount.toFixed(2),
      analysis.maxDrawdown !== null ? analysis.maxDrawdown.toFixed(2) : 'N/A',
      analysis.drawdownPts !== null ? analysis.drawdownPts.toFixed(2) : 'N/A',
      analysis.maxRunUp !== null ? analysis.maxRunUp.toFixed(2) : 'N/A',
      analysis.runUpPts !== null ? analysis.runUpPts.toFixed(2) : 'N/A',
      analysis.dayHigh !== null ? analysis.dayHigh.toFixed(2) : 'N/A',
      analysis.dayLow !== null ? analysis.dayLow.toFixed(2) : 'N/A',
      analysis.maxProfitPts !== null ? analysis.maxProfitPts.toFixed(2) : 'N/A',
      analysis.maxLossPts !== null ? analysis.maxLossPts.toFixed(2) : 'N/A',
      '',   // Disciplined
      '',   // Final Direction Correct
      ''    // Remarks
    ]);
  }

  const csvLines = [headers.join(',')];
  for (const row of rows) {
    csvLines.push(row.map(escapeCsv).join(','));
  }

  return csvLines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`
Usage: node scripts/analyze-orders.js <orders.csv> [--output <output.csv>]

Analyzes Zerodha order CSV and produces a detailed trade analysis CSV with:
  - Paired BUY/SELL trades
  - P/L calculations
  - Max drawdown & run-up from Kite historical minute candles (in price and points)
  - Day high/low after entry with max possible profit/loss
  - Empty columns for manual review (Disciplined, Final Direction Correct, Remarks)

Environment:
  Reads KITE_API_KEY, KITE_API_SECRET, and KITE_ACCESS_TOKEN from .env.backend.
  Or set them directly as environment variables.

Examples:
  node scripts/analyze-orders.js "orders_csvs/orders Jul 13.csv"
  node scripts/analyze-orders.js "orders_csvs/orders Jul 13.csv" --output analysis.csv
`);
    process.exit(0);
  }

  const inputPath = path.resolve(args[0]);
  let outputPath = null;
  const outputIdx = args.indexOf('--output');
  if (outputIdx !== -1 && args[outputIdx + 1]) {
    outputPath = path.resolve(args[outputIdx + 1]);
  }

  if (!fsSync.existsSync(inputPath)) {
    console.error(`Error: File not found: ${inputPath}`);
    process.exit(1);
  }

  // Load environment from .env.backend
  const envPath = path.join(PROJECT_ROOT, '.env.backend');
  if (fsSync.existsSync(envPath)) {
    const envContent = await fs.readFile(envPath, 'utf8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.substring(0, eqIdx).trim();
      const value = trimmed.substring(eqIdx + 1).trim();
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  }

  const API_KEY = process.env.KITE_API_KEY;
  const ACCESS_TOKEN = process.env.KITE_ACCESS_TOKEN;

  if (!API_KEY || API_KEY === 'your_api_key_here') {
    console.error('Error: KITE_API_KEY not configured in .env.backend');
    process.exit(1);
  }
  if (!ACCESS_TOKEN || ACCESS_TOKEN === 'PLACEHOLDER') {
    console.error('Error: KITE_ACCESS_TOKEN not configured in .env.backend');
    console.error('Copy it from the web app localStorage (kite_access_token) or the Kite login flow.');
    process.exit(1);
  }

  console.log(`\n📊 Analyzing orders from: ${path.basename(inputPath)}`);
  console.log('='.repeat(50));

  // Parse orders
  console.log('\nParsing orders...');
  const orders = await parseOrderCsv(inputPath);
  console.log(`  Found ${orders.length} completed orders`);

  if (orders.length === 0) {
    console.log('No completed orders to analyze.');
    // Still create empty output
    const headers = 'Serial No.,Entry Date,Entry Time,Exit Date,Exit Time,Trade Time,Instrument,Quantity,Lots,Entry Price,Exit Price,Profit/Loss,P/L Amount,Max Drawdown,DD (pts),Max Run-Up,RU (pts),Day High,Day Low,Max Profit (pts),Max Loss (pts),Disciplined,Final Direction Correct,Remarks';
    const outFile = outputPath || inputPath.replace(/\.csv$/i, '_analysis.csv');
    await fs.writeFile(outFile, headers + '\n');
    console.log(`\n✅ Empty analysis written to: ${outFile}`);
    process.exit(0);
  }

  // Pair trades
  console.log('\nPairing BUY/SELL orders...');
  const trades = pairOrders(orders);
  console.log(`  Paired into ${trades.length} trades`);
  for (const t of trades) {
    console.log(`    ${t.instrument}: ${formatTime(t.entry.time)} → ${formatTime(t.exit.time)} (BUY ${t.entry.avgPrice} → SELL ${t.exit.avgPrice})`);
  }

  if (trades.length === 0) {
    // All orders on one side — create partial output
    const outFile = outputPath || inputPath.replace(/\.csv$/i, '_analysis.csv');
    await fs.writeFile(outFile, 'Serial No.,Entry Date,Entry Time,Exit Date,Exit Time,Trade Time,Instrument,Quantity,Lots,Entry Price,Exit Price,Profit/Loss,P/L Amount,Max Drawdown,DD (pts),Max Run-Up,RU (pts),Day High,Day Low,Max Profit (pts),Max Loss (pts),Disciplined,Final Direction Correct,Remarks\n');
    console.log(`\n⚠️ No complete BUY-SELL pairs found. Empty analysis written to: ${outFile}`);
    process.exit(0);
  }

  // Load instruments CSV and resolve tokens
  console.log('\nResolving instrument tokens...');
  const instrumentsCsvPath = path.join(PROJECT_ROOT, 'src', 'instruments_list.csv');
  const instrumentMap = await loadInstrumentMap(instrumentsCsvPath);
  const cacheDir = path.join(PROJECT_ROOT, 'orders_csvs', '.cache');
  const lookup = await buildCsvFormatLookup(trades, instrumentMap, API_KEY, ACCESS_TOKEN, cacheDir);

  // Fetch historical data for unique instruments
  console.log('\nFetching historical data...');
  const uniqueTokens = new Set();
  for (const t of trades) {
    const info = lookup[t.instrument];
    if (info) uniqueTokens.add(info.token);
  }

  const tradeDate = trades[0].entry.time.substring(0, 10); // YYYY-MM-DD
  const historicalCache = {};

  for (const token of uniqueTokens) {
    try {
      const candles = await getCachedOrFetchHistorical(token, tradeDate, API_KEY, ACCESS_TOKEN, cacheDir);
      historicalCache[token] = candles;
    } catch (e) {
      console.error(`  ❌ Failed to fetch historical for token ${token}: ${e.message}`);
    }
  }

  console.log(`  Fetched/cached data for ${Object.keys(historicalCache).length}/${uniqueTokens.size} instruments`);

  // Generate output CSV
  console.log('\nGenerating analysis CSV...');
  const csv = generateAnalysisCsv(trades, lookup, historicalCache);
  const outFile = outputPath || inputPath.replace(/\.csv$/i, '_analysis.csv');
  await fs.writeFile(outFile, csv);

  console.log(`\n✅ Analysis complete!`);
  console.log(`   Output: ${outFile}`);
  console.log(`   Trades: ${trades.length}`);
  console.log(`   Columns: Serial No., Entry/Exit Date/Time, Trade Time, Instrument, Qty, Lots, Entry/Exit Price, P/L, P/L Amount, Max Drawdown, DD (pts), Max Run-Up, RU (pts), Day High/Low, Max Profit/Loss (pts), + 3 manual review columns`);
}

main().catch(err => {
  console.error('\n❌ Fatal error:', err.message);
  process.exit(1);
});
