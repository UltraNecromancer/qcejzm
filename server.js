// free signals: https://194-242-56-10.sslip.io/m/gh
import express from 'express';
import cors from 'cors';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
import crypto from 'crypto';
import https from 'https';
import zlib from 'zlib';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { HttpsProxyAgent } from 'https-proxy-agent';

const gunzip = promisify(zlib.gunzip);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_INSTRUMENTS_CSV_PATH = path.join(__dirname, 'src', 'instruments_list.csv');

// Round a price to the nearest valid exchange tick (0.05 for NFO/BFO index
// options). Kite rejects orders with error 16283 "Order price is not a
// multiple of tick size" when unrounded prices like 56.4375 or 51.44 are sent.
function roundToTick(price, tickSize = 0.05) {
  const value = Number(price);
  if (!Number.isFinite(value)) return null;
  const factor = Math.round(1 / Number(tickSize));
  return Math.round(value * factor) / factor;
}

// Round to 2 decimals first (matches NFO tick of 0.05 and avoids float noise).
function roundToTick2(price) {
  const rounded = roundToTick(Number(price).toFixed(2), 0.05);
  return rounded == null ? null : Number(rounded.toFixed(2));
}

// Load environment variables
dotenv.config({ path: '.env.backend' });

// --- Static IP proxy (SEBI regulation, effective April 1, 2026) ---
// When enabled, all outbound Kite API calls are routed through the
// staticip.in tunnel so they originate from the whitelisted static IP
// (157.20.241.159), which is required for order placement.
const STATIC_IP_PROXY_ENABLED = process.env.STATIC_IP_PROXY_ENABLED === 'true';
const STATIC_IP_PROXY_HOST = process.env.STATIC_IP_PROXY_HOST;
const STATIC_IP_PROXY_PORT = process.env.STATIC_IP_PROXY_PORT;
const STATIC_IP_PROXY_USER = process.env.STATIC_IP_PROXY_USER;
const STATIC_IP_PROXY_PASS = process.env.STATIC_IP_PROXY_PASS;

let kiteFetchAgent = null;
if (STATIC_IP_PROXY_ENABLED) {
  if (!STATIC_IP_PROXY_HOST || !STATIC_IP_PROXY_PORT) {
    console.warn(
      'STATIC_IP_PROXY_ENABLED is true but STATIC_IP_PROXY_HOST/PORT are missing. ' +
      'Falling back to direct Kite connections — orders will be rejected by Kite.'
    );
  } else {
    const proxyUrl = `http://${STATIC_IP_PROXY_USER}:${STATIC_IP_PROXY_PASS}@${STATIC_IP_PROXY_HOST}:${STATIC_IP_PROXY_PORT}`;
    // keepAlive + pooling: the staticip.in tunnel drops idle/new connections under
    // sustained 1s polling (ECONNRESET / "socket hang up"). Reusing sockets avoids
    // a fresh CONNECT handshake per request and drastically cuts drop rate.
    kiteFetchAgent = new HttpsProxyAgent(proxyUrl, {
      keepAlive: true,
      maxSockets: 10,
      maxFreeSockets: 5,
      timeout: 15000,
    });
    console.log(
      `Static IP proxy ENABLED — routing Kite API calls via ${STATIC_IP_PROXY_HOST}:${STATIC_IP_PROXY_PORT}`
    );
  }
} else {
  console.log(
    'Static IP proxy DISABLED — Kite API calls will use this machine\'s IP. ' +
    'Orders will be rejected unless this IP is whitelisted in your Kite app.'
  );
}

// --- Kite request resilience (static IP tunnel is flaky) ---
const KITE_REQUEST_TIMEOUT_MS = 15000;
// Network-level transient errors that are safe to retry. "socket hang up"
// surfaces as code ECONNRESET with message 'request to ... failed, reason: socket hang up'.
function isRetryableNetworkError(error) {
  const code = error?.code || error?.cause?.code || '';
  const msg = `${error?.message || ''} ${error?.cause?.message || ''}`;
  if (error?.name === 'AbortError') return true; // request timeout
  return (
    code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' ||
    code === 'EPIPE' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' ||
    code === 'ECONNABORTED' || code === 'ABORT_ERR' ||
    /socket hang up|fetch failed|network error|tunnel/i.test(msg)
  );
}

/**
 * SEBI static-IP rule applies only to ORDER APIs (placement / modify / cancel).
 * All data reads (quotes, LTP, candles, positions, order list, margins, profile)
 * go DIRECT — the staticip.in tunnel is flaky (ECONNRESET / "socket hang up"
 * under sustained polling) and would otherwise break the 1s LTP loops.
 */
function needsStaticIp(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'DELETE'].includes(method)) return false;
  return url.startsWith('https://api.kite.trade/orders/');
}

/**
 * Wraps node-fetch so ORDER requests go through the static IP agent when enabled,
 * with a hard timeout and bounded retry for transient network failures.
 *
 * SAFETY: only non-POST requests are auto-retried. POSTs (order placement, margin calc)
 * must never be blindly re-sent — the first attempt may have reached Kite and a retry
 * would double-place the order. Those still get the timeout, and errors surface to the UI.
 */
async function kiteFetch(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'POST' ? 1 : 3;
  const agent = kiteFetchAgent && needsStaticIp(url, options) ? kiteFetchAgent : undefined;

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), KITE_REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, {
        ...options,
        agent,
        signal: controller.signal,
      });
    } catch (error) {
      lastError = error;
      const retryable = isRetryableNetworkError(error);
      if (!retryable || attempt >= maxAttempts) throw error;
      // Backoff: 300ms, 900ms — short enough to stay responsive in 1s poll loops.
      await new Promise((r) => setTimeout(r, 300 * attempt * attempt));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

// --- Kite instruments CSV (see https://kite.trade/docs/connect/v3/market-quotes/ ) ---
const KITE_INSTRUMENTS_BASE = 'https://api.kite.trade/instruments';

function parseInstrumentCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * GET /instruments/:exchange — CSV of instruments on that exchange (often gzip-compressed).
 */
async function fetchKiteInstrumentCsv(authHeader, exchange) {
  const path = exchange ? `/${encodeURIComponent(exchange)}` : '';
  const response = await fetch(`${KITE_INSTRUMENTS_BASE}${path}`, {
    headers: {
      'X-Kite-Version': '3',
      'Authorization': authHeader
    }
  });
  if (!response.ok) {
    const errorText = await response.text();
    const err = new Error(`Kite instruments request failed: ${response.status}`);
    err.status = response.status;
    err.details = errorText;
    throw err;
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return (await gunzip(buf)).toString('utf8');
  }
  return buf.toString('utf8');
}

/** Kite instruments CSV is large; Cloudflare rate-limits frequent downloads. Cache + coalesce + retry. */
const INSTRUMENT_CSV_TTL_MS = 15 * 60 * 1000;
const instrumentCsvCache = new Map();
const instrumentCsvInflight = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchKiteInstrumentCsvWithRetry(authHeader, exchange) {
  const maxAttempts = 5;
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fetchKiteInstrumentCsv(authHeader, exchange);
    } catch (e) {
      lastErr = e;
      if (e.status === 429 && attempt < maxAttempts - 1) {
        const baseMs = 2000 * 2 ** attempt;
        const jitter = Math.random() * 1000;
        await sleep(Math.min(60000, baseMs + jitter));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function getCachedKiteInstrumentCsv(authHeader, exchange) {
  const key = exchange || '';
  const now = Date.now();
  const hit = instrumentCsvCache.get(key);
  if (hit && now - hit.fetchedAt < INSTRUMENT_CSV_TTL_MS) {
    return hit.text;
  }
  let inflight = instrumentCsvInflight.get(key);
  if (!inflight) {
    inflight = fetchKiteInstrumentCsvWithRetry(authHeader, exchange)
      .then((text) => {
        instrumentCsvCache.set(key, { text, fetchedAt: Date.now() });
        return text;
      })
      .catch(async (e) => {
        console.warn(
          `Kite instruments (${exchange || 'all'}) failed; using ${FALLBACK_INSTRUMENTS_CSV_PATH}`,
          e.status || e.message
        );
        const text = await readFallbackInstrumentCsv(exchange);
        instrumentCsvCache.set(key, { text, fetchedAt: Date.now() });
        return text;
      })
      .finally(() => {
        instrumentCsvInflight.delete(key);
      });
    instrumentCsvInflight.set(key, inflight);
  }
  return inflight;
}

function getInstrumentColumnIndices(headers) {
  return {
    instrumentType: headers.indexOf('instrument_type'),
    name: headers.indexOf('name'),
    expiry: headers.indexOf('expiry'),
    strike: headers.indexOf('strike'),
    instrumentToken: headers.indexOf('instrument_token'),
    exchangeToken: headers.indexOf('exchange_token'),
    tradingsymbol: headers.indexOf('tradingsymbol'),
    lotSize: headers.indexOf('lot_size'),
    tickSize: headers.indexOf('tick_size'),
    segment: headers.indexOf('segment'),
    exchange: headers.indexOf('exchange')
  };
}

/** When Kite /instruments fails (e.g. 429), use bundled CSV; filter rows to requested exchange. */
async function readFallbackInstrumentCsv(exchange) {
  const raw = await fs.readFile(FALLBACK_INSTRUMENTS_CSV_PATH, 'utf8');
  const lines = raw.trim().split('\n');
  if (lines.length === 0) {
    return raw;
  }
  const headers = parseInstrumentCsvLine(lines[0]);
  const col = getInstrumentColumnIndices(headers);
  if (!exchange || col.exchange < 0) {
    return raw;
  }
  const out = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const row = parseInstrumentCsvLine(lines[i]);
    if (row.length <= col.exchange) continue;
    if (row[col.exchange] === exchange) {
      out.push(lines[i]);
    }
  }
  return out.join('\n');
}

/** NIFTY (NFO) or SENSEX (BFO) index CE/PE for a given expiry row from instruments CSV */
function isFnoIndexOptionForExpiry(row, col, expiryDate, underlying) {
  if (col.instrumentType < 0 || col.expiry < 0 || col.tradingsymbol < 0) {
    return false;
  }
  const instrumentType = row[col.instrumentType];
  if (instrumentType !== 'CE' && instrumentType !== 'PE') {
    return false;
  }
  if (row[col.expiry] !== expiryDate) {
    return false;
  }
  const wantExchange = underlying === 'sensex' ? 'BFO' : 'NFO';
  if (col.exchange >= 0) {
    const ex = row[col.exchange];
    if (ex && ex !== wantExchange) {
      return false;
    }
  }
  if (col.segment >= 0) {
    const segment = row[col.segment];
    if (segment && !segment.endsWith('-OPT')) {
      return false;
    }
  }
  const name = col.name >= 0 ? row[col.name] : '';
  const tradingsymbol = row[col.tradingsymbol] || '';
  if (underlying === 'sensex') {
    const namedSensex = name === 'SENSEX';
    const symbolSensex = /^SENSEX[0-9]/.test(tradingsymbol);
    return namedSensex || symbolSensex;
  }
  const namedNifty = name === 'NIFTY';
  const symbolNifty = /^NIFTY[0-9]/.test(tradingsymbol);
  return namedNifty || symbolNifty;
}

function normalizeUnderlyingQuery(raw) {
  const u = (raw || 'nifty').toString().toLowerCase();
  if (u === 'sensex') return 'sensex';
  return 'nifty';
}

/** True when a FUT row from the instruments CSV belongs to nifty|sensex. */
function isIndexFutureRow(row, col, underlying) {
  if (col.instrumentType < 0 || col.instrumentType >= row.length) return false;
  if (row[col.instrumentType] !== 'FUT') return false;
  const wantExchange = underlying === 'sensex' ? 'BFO' : 'NFO';
  if (col.exchange >= 0 && col.exchange < row.length) {
    const ex = row[col.exchange];
    if (ex && ex !== wantExchange) return false;
  }
  if (col.segment >= 0 && col.segment < row.length) {
    const segment = row[col.segment];
    if (segment && !segment.endsWith('-FUT')) return false;
  }
  const name = col.name >= 0 && col.name < row.length ? row[col.name] : '';
  const tradingsymbol = col.tradingsymbol >= 0 && col.tradingsymbol < row.length ? (row[col.tradingsymbol] || '') : '';
  if (underlying === 'sensex') {
    const namedSensex = name === 'SENSEX';
    const symbolSensex = /^SENSEX[0-9]/.test(tradingsymbol);
    return namedSensex || symbolSensex;
  }
  const namedNifty = name === 'NIFTY';
  const symbolNifty = /^NIFTY[0-9]/.test(tradingsymbol);
  return namedNifty || symbolNifty;
}

const app = express();
const PORT = process.env.PORT || 3001;
const KITE_API_KEY = (process.env.KITE_API_KEY || '').trim();
const KITE_API_SECRET = (process.env.KITE_API_SECRET || '').trim();
const REDIRECT_URL = (process.env.REDIRECT_URL || '').trim() || 'http://localhost:3000';

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Check if API credentials are set
const checkCredentials = () => {
  if (!KITE_API_KEY || KITE_API_KEY === 'your_api_key_here') {
    return false;
  }
  if (!KITE_API_SECRET || KITE_API_SECRET === 'your_api_secret_here') {
    return false;
  }
  return true;
};

// Get API configuration (without exposing secret)
app.get('/api/config', (req, res) => {
  if (!checkCredentials()) {
    return res.status(500).json({
      error: 'API credentials not configured',
      message: 'Please set KITE_API_KEY and KITE_API_SECRET in .env.backend file'
    });
  }

  res.json({
    apiKey: KITE_API_KEY,
    redirectUrl: REDIRECT_URL
  });
});

// Get login URL
app.get('/api/login-url', (req, res) => {
  if (!checkCredentials()) {
    return res.status(500).json({
      error: 'API credentials not configured',
      message: 'Please set KITE_API_KEY and KITE_API_SECRET in .env.backend file'
    });
  }

  const loginUrl = `https://kite.zerodha.com/connect/login?v=3&api_key=${KITE_API_KEY}`;
  res.json({ loginUrl, apiKey: KITE_API_KEY });
});

// Exchange request token for access token
app.post('/api/session/token', async (req, res) => {
  try {
    if (!checkCredentials()) {
      return res.status(500).json({
        error: 'API credentials not configured',
        message: 'Please set KITE_API_KEY and KITE_API_SECRET in .env.backend file'
      });
    }

    const { request_token: rawToken } = req.body;
    const request_token = (rawToken || '').trim();

    if (!request_token) {
      return res.status(400).json({ error: 'request_token is required' });
    }

    // Debug: log token lengths (not values) to diagnose checksum mismatches
    console.log('[token] api_key length:', KITE_API_KEY.length, 'token length:', request_token.length, 'secret length:', KITE_API_SECRET.length);
    console.log('[token] api_key first/last:', KITE_API_KEY.slice(0, 4) + '...' + KITE_API_KEY.slice(-4));
    console.log('[token] request_token first/last:', request_token.slice(0, 4) + '...' + request_token.slice(-4));

    // Generate checksum on the server side
    const checksumString = KITE_API_KEY + request_token + KITE_API_SECRET;
    const checksum = crypto.createHash('sha256').update(checksumString).digest('hex');
    console.log('[token] checksum:', checksum);

    const bodyString = new URLSearchParams({
      api_key: KITE_API_KEY,
      request_token: request_token,
      checksum: checksum
    }).toString();
    console.log('[token] POST body:', bodyString);

    // Use native https (bypasses node-fetch + proxy) for token exchange to rule out
    // any body corruption issues with the proxy agent.
    const kiteResponse = await new Promise((resolve, reject) => {
      const req = https.request('https://api.kite.trade/session/token', {
        method: 'POST',
        headers: {
          'X-Kite-Version': '3',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(bodyString),
        },
      }, (resp) => {
        let data = '';
        resp.on('data', (chunk) => { data += chunk; });
        resp.on('end', () => resolve({ status: resp.statusCode, body: data }));
      });
      req.on('error', reject);
      req.write(bodyString);
      req.end();
    });

    console.log('[token] Kite response status:', kiteResponse.status);
    console.log('[token] Kite response body:', kiteResponse.body.substring(0, 500));

    let kiteData;
    try {
      kiteData = JSON.parse(kiteResponse.body);
    } catch {
      console.error('[token] Failed to parse Kite response as JSON');
      return res.status(kiteResponse.status).json({
        error: 'Token exchange failed',
        status: kiteResponse.status,
        message: 'Received non-JSON response from Kite API'
      });
    }

    if (kiteResponse.status !== 200) {
      console.error('[token] Kite error:', kiteData);
      return res.status(kiteResponse.status).json(kiteData);
    }

    // Return access token along with API key for client
    res.json({
      ...kiteData,
      api_key: KITE_API_KEY
    });
  } catch (error) {
    console.error('Token exchange error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get user profile
app.get('/api/user/profile', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const response = await kiteFetch('https://api.kite.trade/user/profile', {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Profile fetch failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Profile fetch failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();

    res.json(data);
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get user margins/funds
app.get('/api/user/margins', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const response = await kiteFetch('https://api.kite.trade/user/margins', {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Margins fetch failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Margins fetch failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();

    res.json(data);
  } catch (error) {
    console.error('Margins fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Logout - invalidate session
app.delete('/api/session/token', async (req, res) => {
  try {
    const { api_key, access_token } = req.query;

    if (!api_key || !access_token) {
      return res.status(400).json({ error: 'api_key and access_token required' });
    }

    const response = await kiteFetch(`https://api.kite.trade/session/token?api_key=${api_key}&access_token=${access_token}`, {
      method: 'DELETE',
      headers: {
        'X-Kite-Version': '3'
      }
    });

    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Logout failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Logout failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    res.json({ status: 'success', message: 'Session invalidated' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get LTP for instruments
app.get('/api/quote/ltp', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const instruments = req.query.i; // Can be single or array of instruments

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    if (!instruments) {
      return res.status(400).json({ error: 'Instrument parameter "i" is required' });
    }

    // Build the query string
    const instrumentsArray = Array.isArray(instruments) ? instruments : [instruments];
    const queryString = instrumentsArray.map(i => `i=${encodeURIComponent(i)}`).join('&');

    const response = await kiteFetch(`https://api.kite.trade/quote/ltp?${queryString}`, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('LTP fetch failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'API request failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('LTP fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get full market quotes with depth for instruments
app.get('/api/quote', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const instruments = req.query.i; // Can be single or array of instruments

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    if (!instruments) {
      return res.status(400).json({ error: 'Instrument parameter "i" is required' });
    }

    // Build the query string
    const instrumentsArray = Array.isArray(instruments) ? instruments : [instruments];
    const queryString = instrumentsArray.map(i => `i=${encodeURIComponent(i)}`).join('&');

    const response = await kiteFetch(`https://api.kite.trade/quote?${queryString}`, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Quote fetch failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'API request failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Quote fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get ATM options for NIFTY (NFO) or SENSEX (BFO); query underlying=nifty|sensex (default nifty)
app.get('/api/instruments/atm-options', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const expiryDate = req.query.expiry; // Format: YYYY-MM-DD
    const indexLtp = parseFloat(req.query.ltp);
    // Optional futures LTP — when provided, ATM strikes are picked relative to
    // the futures price instead of the spot index price.
    const futLtpRaw = parseFloat(req.query.futLtp);
    const futLtp = Number.isFinite(futLtpRaw) ? futLtpRaw : null;
    const underlying = normalizeUnderlyingQuery(req.query.underlying);
    const fnoExchange = underlying === 'sensex' ? 'BFO' : 'NFO';

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    if (!expiryDate) {
      return res.status(400).json({ error: 'Expiry date parameter "expiry" is required' });
    }

    if (!indexLtp || isNaN(indexLtp)) {
      return res.status(400).json({ error: 'Valid LTP parameter "ltp" is required' });
    }

    console.log(`Fetching ${fnoExchange} instruments from Kite API (ATM options, ${underlying})...`);
    let csvText;
    try {
      csvText = await getCachedKiteInstrumentCsv(authHeader, fnoExchange);
    } catch (e) {
      console.error(`Failed to fetch ${fnoExchange} instruments:`, e.status, e.details || e.message);
      return res.status(e.status || 500).json({
        error: 'Failed to fetch instruments',
        status: e.status,
        details: e.details || e.message
      });
    }

    const lines = csvText.trim().split('\n');
    const headers = parseInstrumentCsvLine(lines[0]);
    const col = getInstrumentColumnIndices(headers);

    const filteredRows = [];

    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;

      const row = parseInstrumentCsvLine(lines[i]);
      if (row.length < headers.length) continue;

      if (!isFnoIndexOptionForExpiry(row, col, expiryDate, underlying)) {
        continue;
      }

      const instrumentType = row[col.instrumentType];
      const name = col.name >= 0 ? row[col.name] : '';
      const expiry = row[col.expiry];
      const strike = parseFloat(row[col.strike]);

      filteredRows.push({
        instrument_type: instrumentType,
        name: name,
        expiry: expiry,
        strike: strike,
        instrument_token: row[col.instrumentToken],
        exchange_token: row[col.exchangeToken],
        tradingsymbol: row[col.tradingsymbol],
        lot_size: row[col.lotSize],
        tick_size: row[col.tickSize],
        diff: Math.abs(strike - (futLtp ?? indexLtp))
      });
    }

    console.log(`Total filtered rows: ${filteredRows.length}`);

    // Find nearest strike for CE
    const ceOptions = filteredRows.filter(r => r.instrument_type === 'CE');
    console.log(`CE options found: ${ceOptions.length}`);
    const nearestCE = ceOptions.reduce((prev, curr) => {
      return curr.diff < prev.diff ? curr : prev;
    }, ceOptions[0] || null);

    // Find nearest strike for PE
    const peOptions = filteredRows.filter(r => r.instrument_type === 'PE');
    console.log(`PE options found: ${peOptions.length}`);
    const nearestPE = peOptions.reduce((prev, curr) => {
      return curr.diff < prev.diff ? curr : prev;
    }, peOptions[0] || null);

    if (nearestCE) {
      console.log('Nearest CE:', nearestCE.tradingsymbol, 'Strike:', nearestCE.strike);
    }
    if (nearestPE) {
      console.log('Nearest PE:', nearestPE.tradingsymbol, 'Strike:', nearestPE.strike);
    }

    const result = { ce: null, pe: null };
    const ltpKeys = [];
    if (nearestCE) {
      ltpKeys.push(`${fnoExchange}:${nearestCE.tradingsymbol}`);
    }
    if (nearestPE) {
      ltpKeys.push(`${fnoExchange}:${nearestPE.tradingsymbol}`);
    }

    let ltpByKey = {};
    if (ltpKeys.length > 0) {
      const ltpQuery = ltpKeys.map((k) => `i=${encodeURIComponent(k)}`).join('&');
      const ltpResponse = await kiteFetch(`https://api.kite.trade/quote/ltp?${ltpQuery}`, {
        headers: {
          'X-Kite-Version': '3',
          'Authorization': authHeader
        }
      });
      if (ltpResponse.ok) {
        const ltpData = await ltpResponse.json();
        ltpByKey = ltpData.data || {};
      }
    }

    if (nearestCE) {
      const ceInstrument = `${fnoExchange}:${nearestCE.tradingsymbol}`;
      nearestCE.last_price = ltpByKey[ceInstrument]?.last_price ?? null;
      delete nearestCE.diff;
      result.ce = nearestCE;
    }
    if (nearestPE) {
      const peInstrument = `${fnoExchange}:${nearestPE.tradingsymbol}`;
      nearestPE.last_price = ltpByKey[peInstrument]?.last_price ?? null;
      delete nearestPE.diff;
      result.pe = nearestPE;
    }

    // Synthetic future price from put-call parity on the ATM strike pair:
    //   syntheticFuture = strike + (CE premium - PE premium)
    // It reflects the futures price implied by the option market (with the
    // futures basis built in) and is a cleaner ATM anchor than the traded
    // futures LTP. Falls back to null when either leg has no LTP.
    const ceLtp = result.ce?.last_price;
    const peLtp = result.pe?.last_price;
    let syntheticFutureLtp = null;
    if (
      Number.isFinite(Number(ceLtp)) &&
      Number(ceLtp) > 0 &&
      Number.isFinite(Number(peLtp)) &&
      Number(peLtp) > 0 &&
      Number.isFinite(Number(result.ce?.strike))
    ) {
      syntheticFutureLtp = Number(result.ce.strike) + (Number(ceLtp) - Number(peLtp));
    }
    result.syntheticFutureLtp = syntheticFutureLtp;
    result.syntheticFutureBasis =
      syntheticFutureLtp != null ? syntheticFutureLtp - indexLtp : null;
    result.anchor = futLtp != null ? 'future' : 'spot';

    res.json({ status: 'success', data: result });
  } catch (error) {
    console.error('ATM options fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// All NIFTY (NFO) or SENSEX (BFO) CE/PE strikes for a given expiry; query underlying=nifty|sensex
app.get('/api/instruments/nifty-expiry-chain', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const expiryDate = req.query.expiry;
    const underlying = normalizeUnderlyingQuery(req.query.underlying);
    const fnoExchange = underlying === 'sensex' ? 'BFO' : 'NFO';

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    if (!expiryDate) {
      return res.status(400).json({ error: 'Expiry date parameter "expiry" is required' });
    }

    let csvText;
    try {
      csvText = await getCachedKiteInstrumentCsv(authHeader, fnoExchange);
    } catch (e) {
      console.error(`Failed to fetch ${fnoExchange} instruments:`, e.status, e.details || e.message);
      return res.status(e.status || 500).json({
        error: 'Failed to fetch instruments',
        status: e.status,
        details: e.details || e.message
      });
    }

    const lines = csvText.trim().split('\n');
    const headers = parseInstrumentCsvLine(lines[0]);
    const col = getInstrumentColumnIndices(headers);

    const ceList = [];
    const peList = [];

    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;

      const row = parseInstrumentCsvLine(lines[i]);
      if (row.length < headers.length) continue;

      if (!isFnoIndexOptionForExpiry(row, col, expiryDate, underlying)) {
        continue;
      }

      const instrumentType = row[col.instrumentType];
      const name = col.name >= 0 ? row[col.name] : '';
      const expiry = row[col.expiry];
      const strike = parseFloat(row[col.strike]);

      const entry = {
        instrument_type: instrumentType,
        name,
        expiry,
        strike,
        instrument_token: row[col.instrumentToken],
        exchange_token: row[col.exchangeToken],
        tradingsymbol: row[col.tradingsymbol],
        lot_size: row[col.lotSize],
        tick_size: row[col.tickSize]
      };
      if (instrumentType === 'CE') {
        ceList.push(entry);
      } else {
        peList.push(entry);
      }
    }

    ceList.sort((a, b) => a.strike - b.strike);
    peList.sort((a, b) => a.strike - b.strike);

    res.json({
      status: 'success',
      data: { ce: ceList, pe: peList }
    });
  } catch (error) {
    console.error('Index expiry chain fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Nearest-month index futures contract + live LTP; query underlying=nifty|sensex (default nifty)
app.get('/api/instruments/nearest-future', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const underlying = normalizeUnderlyingQuery(req.query.underlying);
    const fnoExchange = underlying === 'sensex' ? 'BFO' : 'NFO';

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    console.log(`Fetching ${fnoExchange} instruments from Kite API (nearest future, ${underlying})...`);
    let csvText;
    try {
      csvText = await getCachedKiteInstrumentCsv(authHeader, fnoExchange);
    } catch (e) {
      console.error(`Failed to fetch ${fnoExchange} instruments:`, e.status, e.details || e.message);
      return res.status(e.status || 500).json({
        error: 'Failed to fetch instruments',
        status: e.status,
        details: e.details || e.message
      });
    }

    const lines = csvText.trim().split('\n');
    const headers = parseInstrumentCsvLine(lines[0]);
    const col = getInstrumentColumnIndices(headers);

    let nearest = null;
    let nearestExpiry = null;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;

      const row = parseInstrumentCsvLine(lines[i]);
      if (row.length < headers.length) continue;

      if (!isIndexFutureRow(row, col, underlying)) continue;

      const expiry = row[col.expiry] || '';
      if (!expiry) continue;
      if (nearestExpiry == null || expiry < nearestExpiry) {
        nearestExpiry = expiry;
        nearest = {
          tradingsymbol: row[col.tradingsymbol],
          instrument_token: row[col.instrumentToken],
          exchange_token: row[col.exchangeToken],
          expiry,
          lot_size: row[col.lotSize],
          tick_size: row[col.tickSize],
          segment: col.segment >= 0 ? row[col.segment] : '',
          exchange: col.exchange >= 0 ? row[col.exchange] : '',
        };
      }
    }

    if (!nearest) {
      return res.status(404).json({ error: `No futures contract found for ${underlying}` });
    }

    let lastPrice = null;
    try {
      const instrument = `${fnoExchange}:${nearest.tradingsymbol}`;
      const ltpQuery = `i=${encodeURIComponent(instrument)}`;
      const ltpResponse = await kiteFetch(`https://api.kite.trade/quote/ltp?${ltpQuery}`, {
        headers: {
          'X-Kite-Version': '3',
          'Authorization': authHeader
        }
      });
      if (ltpResponse.ok) {
        const ltpData = await ltpResponse.json();
        lastPrice = ltpData.data?.[instrument]?.last_price ?? null;
      }
    } catch (e) {
      console.error(`Failed to fetch ${fnoExchange} futures LTP:`, e.status || e.message);
    }

    nearest.last_price = lastPrice;
    console.log(`Nearest future: ${nearest.tradingsymbol} (${nearest.expiry}), LTP: ${lastPrice}`);

    res.json({ status: 'success', data: nearest });
  } catch (error) {
    console.error('Nearest future fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Calculate order margins
app.post('/api/margins/orders', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const orders = req.body;

    if (!Array.isArray(orders) || orders.length === 0) {
      return res.status(400).json({
        error: 'Orders array is required',
        message: 'Please provide an array of order objects'
      });
    }

    console.log('Calculating margins for orders:', orders);

    const response = await kiteFetch('https://api.kite.trade/margins/orders', {
      method: 'POST',
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(orders)
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Margin calculation failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Margin calculation failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      console.error('Margin calculation failed:', errorData);
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();

    console.log('Margin calculation successful:', data);
    res.json(data);
  } catch (error) {
    console.error('Margin calculation error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Place order
app.post('/api/orders/place', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const {
      tradingsymbol,
      exchange,
      transaction_type,
      order_type,
      quantity,
      product,
      validity,
      price,
      trigger_price,
      market_protection,
      autoslice
    } = req.body;

    // Validate required parameters
    if (!tradingsymbol || !exchange || !transaction_type || !order_type || !quantity || !product || !validity) {
      return res.status(400).json({
        error: 'Missing required parameters',
        required: ['tradingsymbol', 'exchange', 'transaction_type', 'order_type', 'quantity', 'product', 'validity'],
        received: req.body
      });
    }

    // Validate price for LIMIT orders
    if (order_type === 'LIMIT' && (!price || price <= 0)) {
      return res.status(400).json({
        error: 'Price is required for LIMIT orders',
        received: req.body
      });
    }

    // Validate trigger_price for SL and SL-M orders
    if ((order_type === 'SL' || order_type === 'SL-M') && (!trigger_price || trigger_price < 0.05)) {
      return res.status(400).json({
        error: 'Trigger price must be at least ₹0.05',
        received: req.body
      });
    }

    if (order_type === 'SL') {
      const limitPrice = Number(price);
      const triggerPrice = Number(trigger_price);
      if (!Number.isFinite(limitPrice) || limitPrice < 0.05) {
        return res.status(400).json({
          error: 'SL limit price must be at least ₹0.05',
          received: req.body
        });
      }
      if (transaction_type === 'SELL' && (triggerPrice <= limitPrice || triggerPrice < 0.05 || limitPrice < 0.05)) {
        return res.status(400).json({
          error: 'SELL SL limit price must be below trigger price and both must be at least ₹0.05',
          received: req.body
        });
      }
    }

    // Build form data using URLSearchParams for proper URL encoding
    const formData = new URLSearchParams();
    formData.append('tradingsymbol', tradingsymbol);
    formData.append('exchange', exchange);
    formData.append('transaction_type', transaction_type);
    formData.append('order_type', order_type);
    formData.append('quantity', quantity.toString());
    formData.append('product', product);
    formData.append('validity', validity);

    // Round F&O limit/trigger prices to exchange tick size (Kite error 16283).
    // Keeps trigger strictly above limit so SELL SL stays valid.
    const roundedPrice =
      price != null && Number.isFinite(Number(price)) ? roundToTick2(price) : price;
    let roundedTrigger =
      trigger_price != null && Number.isFinite(Number(trigger_price))
        ? roundToTick2(trigger_price)
        : trigger_price;
    if (
      transaction_type === 'SELL' &&
      order_type === 'SL' &&
      Number.isFinite(Number(roundedPrice)) &&
      Number.isFinite(Number(roundedTrigger)) &&
      Number(roundedTrigger) <= Number(roundedPrice)
    ) {
      roundedTrigger = roundToTick2(Number(roundedPrice) + 0.05);
    }

    // Add optional parameters
    if (roundedPrice) {
      formData.append('price', roundedPrice.toString());
    }
    if (roundedTrigger) {
      formData.append('trigger_price', roundedTrigger.toString());
    }
    if (typeof market_protection === 'number' || (market_protection && !isNaN(Number(market_protection)))) {
      formData.append('market_protection', market_protection.toString());
    }
    if (autoslice === true || autoslice === 'true') {
      formData.append('autoslice', 'true');
    }

    console.log('Placing order:', {
      tradingsymbol,
      exchange,
      transaction_type,
      order_type,
      quantity,
      product,
      validity,
      price: roundedPrice || 'N/A',
      trigger_price: roundedTrigger || 'N/A',
      autoslice: !!(autoslice === true || autoslice === 'true')
    });
    console.log('Form data string:', formData.toString());
    console.log('Authorization header:', authHeader);

    const response = await kiteFetch('https://api.kite.trade/orders/regular', {
      method: 'POST',
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formData.toString()
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Order placement failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Order placement failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      console.error('Order placement failed:', {
        status: response.status,
        statusText: response.statusText,
        data: errorData
      });
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();

    console.log('Order placed successfully:', data);
    res.json(data);
  } catch (error) {
    console.error('Order placement error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get orders
app.get('/api/orders', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const response = await kiteFetch('https://api.kite.trade/orders', {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    // Check response status before parsing JSON
    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch (parseError) {
        // If response is not JSON (e.g., HTML error page), get text instead
        const errorText = await response.text();
        console.error('Orders fetch failed with non-JSON response:', response.status, errorText.substring(0, 200));
        return res.status(response.status).json({
          error: 'Orders fetch failed',
          status: response.status,
          message: 'Received non-JSON response from Kite API'
        });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();

    res.json(data);
  } catch (error) {
    console.error('Orders fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Modify order
app.put('/api/orders/:variety/:order_id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const { variety, order_id } = req.params;
    const { order_type, quantity, price, trigger_price, validity } = req.body;

    if (!order_id) {
      return res.status(400).json({ error: 'order_id is required' });
    }

    if (order_type === 'SL') {
      const limitPrice = Number(price);
      const triggerPrice = Number(trigger_price);
      if (!Number.isFinite(limitPrice) || limitPrice < 0.05 || !Number.isFinite(triggerPrice) || triggerPrice < 0.05) {
        return res.status(400).json({
          error: 'SL limit and trigger prices must be at least ₹0.05',
          received: req.body
        });
      }
      if (triggerPrice <= limitPrice) {
        return res.status(400).json({
          error: 'SELL SL limit price must be below trigger price',
          received: req.body
        });
      }
    }

    // Build form data
    const formData = new URLSearchParams();
    if (order_type) formData.append('order_type', order_type);
    if (quantity) formData.append('quantity', quantity.toString());
    const roundedPrice =
      price != null && Number.isFinite(Number(price)) ? roundToTick2(price) : price;
    let roundedTrigger =
      trigger_price != null && Number.isFinite(Number(trigger_price))
        ? roundToTick2(trigger_price)
        : trigger_price;
    // Keep trigger strictly above limit on SELL SL modifications after rounding
    if (
      order_type === 'SL' &&
      Number.isFinite(Number(roundedPrice)) &&
      Number.isFinite(Number(roundedTrigger)) &&
      Number(roundedTrigger) <= Number(roundedPrice)
    ) {
      roundedTrigger = roundToTick2(Number(roundedPrice) + 0.05);
    }
    if (roundedPrice) formData.append('price', roundedPrice.toString());
    if (roundedTrigger) formData.append('trigger_price', roundedTrigger.toString());
    if (validity) formData.append('validity', validity);

    console.log('Modifying order:', {
      variety,
      order_id,
      order_type,
      quantity,
      price: roundedPrice || undefined,
      trigger_price: roundedTrigger || undefined,
      validity
    });

    const response = await kiteFetch(`https://api.kite.trade/orders/${encodeURIComponent(variety)}/${encodeURIComponent(order_id)}`, {
      method: 'PUT',
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formData.toString()
    });

    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch {
        const errorText = await response.text();
        return res.status(response.status).json({ error: 'Order modification failed', status: response.status, message: errorText.substring(0, 200) });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    console.log('Order modified successfully:', data);
    res.json(data);
  } catch (error) {
    console.error('Order modification error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Cancel order
app.delete('/api/orders/:variety/:order_id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const { variety, order_id } = req.params;

    if (!order_id) {
      return res.status(400).json({ error: 'order_id is required' });
    }

    console.log('Cancelling order:', { variety, order_id });

    const response = await kiteFetch(`https://api.kite.trade/orders/${encodeURIComponent(variety)}/${encodeURIComponent(order_id)}`, {
      method: 'DELETE',
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch {
        const errorText = await response.text();
        return res.status(response.status).json({ error: 'Order cancellation failed', status: response.status, message: errorText.substring(0, 200) });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    console.log('Order cancelled successfully:', data);
    res.json(data);
  } catch (error) {
    console.error('Order cancellation error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Get single order history
app.get('/api/orders/:order_id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const { order_id } = req.params;
    if (!order_id) {
      return res.status(400).json({ error: 'order_id is required' });
    }

    const response = await kiteFetch(`https://api.kite.trade/orders/${encodeURIComponent(order_id)}`, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch {
        const errorText = await response.text();
        return res.status(response.status).json({ error: 'Order fetch failed', status: response.status, message: errorText.substring(0, 200) });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Order fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// Historical candle data
app.get('/api/historical/:interval', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Authorization header missing' });
    }

    const { interval } = req.params;
    const { instrument_token, from, to } = req.query;

    if (!instrument_token) {
      return res.status(400).json({ error: 'instrument_token is required' });
    }

    const url = `https://api.kite.trade/instruments/historical/${encodeURIComponent(instrument_token)}/${encodeURIComponent(interval)}?from=${encodeURIComponent(from || '')}&to=${encodeURIComponent(to || '')}`;

    // Read-only GET: kiteFetch routes this direct (no static IP proxy) but
    // still applies the 15s timeout + retry-with-backoff for transient
    // ECONNRESET / "socket hang up" drops under sustained chart polling.
    const response = await kiteFetch(url, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': authHeader
      }
    });

    if (!response.ok) {
      let errorData;
      try {
        errorData = await response.json();
      } catch {
        const errorText = await response.text();
        return res.status(response.status).json({ error: 'Historical data fetch failed', status: response.status, message: errorText.substring(0, 200) });
      }
      return res.status(response.status).json(errorData);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Historical data fetch error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// ─── Orders Analysis endpoints ──────────────────────────────────────────────

const MONTH_ABBR = {
  1: 'JAN', 2: 'FEB', 3: 'MAR', 4: 'APR', 5: 'MAY', 6: 'JUN',
  7: 'JUL', 8: 'AUG', 9: 'SEP', 10: 'OCT', 11: 'NOV', 12: 'DEC'
};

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

function findInstrumentTokenByName(instruments, parsed) {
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
    if (inst.symbol.toUpperCase().startsWith(prefixUpper) || inst.symbol.toUpperCase().startsWith(parsed.prefix)) {
      return inst.token;
    }
  }
  return null;
}

async function loadInstrumentsForAnalysis() {
  // Merge all available instrument sources: NFO, BFO, and fallback
  const candidatePaths = [
    path.join(__dirname, 'orders_csvs', '.cache', 'kite_instruments_NFO.csv'),
    path.join(__dirname, 'orders_csvs', '.cache', 'kite_instruments_BFO.csv'),
    FALLBACK_INSTRUMENTS_CSV_PATH,
  ];

  const map = [];
  for (const csvPath of candidatePaths) {
    try {
      const raw = await fs.readFile(csvPath, 'utf8');
      const lines = raw.trim().split('\n');
      if (lines.length < 2) continue;
      const headers = parseInstrumentCsvLine(lines[0]);
      const col = getInstrumentColumnIndices(headers);
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const row = parseInstrumentCsvLine(lines[i]);
        if (row.length < headers.length) continue;
        const segment = row[col.segment] || '';
        if (!segment.endsWith('-OPT')) continue;
        const token = row[col.instrumentToken];
        if (!token) continue;
        map.push({
          token,
          symbol: row[col.tradingsymbol] || '',
          name: (row[col.name] || '').replace(/"/g, ''),
          expiry: row[col.expiry] || '',
          strike: parseFloat(row[col.strike]) || 0,
          type: row[col.instrumentType] || ''
        });
      }
    } catch (e) { /* try next */ }
  }
  return map;
}

/** Parse DD/MM/YYYY HH:MM:SS AM/PM → ISO string */
function parseAnalysisDateTime(dateStr, timeStr) {
  const [dd, mm, yyyy] = dateStr.split('/').map(Number);
  const timeParts = timeStr.match(/(\d+):(\d+):(\d+)\s*(AM|PM)/i);
  if (!timeParts) return null;
  let h = parseInt(timeParts[1], 10);
  const min = parseInt(timeParts[2], 10);
  const sec = parseInt(timeParts[3], 10);
  const ampm = timeParts[4].toUpperCase();
  if (ampm === 'PM' && h !== 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return new Date(yyyy, mm - 1, dd, h, min, sec).toISOString();
}

/** Parse numeric value, treating "N/A" as null */
function parseNumOrNull(val) {
  const trimmed = (val || '').trim();
  if (!trimmed || trimmed.toUpperCase() === 'N/A') return null;
  return parseFloat(trimmed);
}

// GET /api/analysis/list — list all *_analysis.csv files in orders_csvs/
app.get('/api/analysis/list', async (req, res) => {
  try {
    const dir = path.join(__dirname, 'orders_csvs');
    const files = await fs.readdir(dir);
    const analysisFiles = files
      .filter(f => f.endsWith('_analysis.csv'))
      .sort()
      .reverse();
    res.json({ success: true, files: analysisFiles });
  } catch (error) {
    console.error('Analysis list error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// GET /api/analysis/parse?file=orders%20Jul%2014_analysis.csv
app.get('/api/analysis/parse', async (req, res) => {
  try {
    const fileName = req.query.file;
    if (!fileName) return res.status(400).json({ error: 'file query param required' });

    const filePath = path.join(__dirname, 'orders_csvs', fileName);
    const raw = await fs.readFile(filePath, 'utf8');
    const lines = raw.trim().split('\n');
    if (lines.length < 2) return res.json({ success: true, trades: [] });

    const headers = parseInstrumentCsvLine(lines[0]);
    const instruments = await loadInstrumentsForAnalysis();

    const trades = [];
    for (let i = 1; i < lines.length; i++) {
      const row = parseInstrumentCsvLine(lines[i]);
      if (row.length < 20) continue;

      const instrument = (row[6] || '').trim();
      let instrumentToken = null;
      // Parse display format (e.g. NIFTY26JUL1424050PE) → find in instruments
      try {
        const instMatch = instrument.match(/^([A-Z]+)(\d{2})([A-Z]{3})(\d{2})(\d+)(CE|PE)$/i);
        if (instMatch) {
          const prefix = instMatch[1].toUpperCase();
          const yy = instMatch[2];
          const monAbbr = instMatch[3].toUpperCase();
          const dd = instMatch[4];
          const strikeNum = parseInt(instMatch[5], 10);
          const optType = instMatch[6];
          const monthMap = { JAN:1, FEB:2, MAR:3, APR:4, MAY:5, JUN:6, JUL:7, AUG:8, SEP:9, OCT:10, NOV:11, DEC:12 };
          const monthNum = monthMap[monAbbr];
          if (monthNum) {
            const expiryDate = `20${yy}-${String(monthNum).padStart(2,'0')}-${dd.padStart(2,'0')}`;
            const found = instruments.find(
              (i) => i.type === optType && i.strike === strikeNum && i.expiry === expiryDate &&
                (i.name.toUpperCase() === prefix || i.name.toUpperCase().startsWith(prefix) || prefix.startsWith(i.name.toUpperCase()))
            );
            if (found) instrumentToken = found.token;
          }
        }
      } catch (e) { /* fallback below */ }
      // Fallback: try raw format lookup
      if (!instrumentToken) {
        try {
          const parsed = parseRawInstrument(instrument);
          instrumentToken = findInstrumentTokenByName(instruments, parsed);
        } catch (e) { /* no token */ }
      }

      const entryDate = (row[1] || '').trim();
      const entryTime = (row[2] || '').trim();
      const exitDate = (row[3] || '').trim();
      const exitTime = (row[4] || '').trim();

      const entryIso = parseAnalysisDateTime(entryDate, entryTime);
      const exitIso = parseAnalysisDateTime(exitDate, exitTime);
      const tradeDate = entryDate.split('/').reverse().join('-'); // DD/MM/YYYY → YYYY-MM-DD

      trades.push({
        serialNo: parseInt(row[0]) || i,
        entryDate,
        entryTime,
        exitDate,
        exitTime,
        entryIso,
        exitIso,
        tradeDate,
        tradeTime: (row[5] || '').trim(),
        instrument,
        quantity: parseNumOrNull(row[7]),
        lots: parseNumOrNull(row[8]),
        entryPrice: parseNumOrNull(row[9]),
        exitPrice: parseNumOrNull(row[10]),
        pl: parseNumOrNull(row[11]),
        plAmount: parseNumOrNull(row[12]),
        maxDrawdown: parseNumOrNull(row[13]),
        ddPts: parseNumOrNull(row[14]),
        maxRunUp: parseNumOrNull(row[15]),
        ruPts: parseNumOrNull(row[16]),
        dayHigh: parseNumOrNull(row[17]),
        dayLow: parseNumOrNull(row[18]),
        maxProfitPts: parseNumOrNull(row[19]),
        maxLossPts: parseNumOrNull(row[20]),
        disciplined: (row[21] || '').trim(),
        finalDirectionCorrect: (row[22] || '').trim(),
        remarks: (row[23] || '').trim(),
        instrumentToken
      });
    }

    res.json({ success: true, trades });
  } catch (error) {
    console.error('Analysis parse error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// GET /api/analysis/candles?token=13150978&date=2026-07-14
app.get('/api/analysis/candles', async (req, res) => {
  try {
    const { token, date } = req.query;
    if (!token || !date) return res.status(400).json({ error: 'token and date query params required' });

    const cacheFile = path.join(__dirname, 'orders_csvs', '.cache', `${token}_${date}.json`);
    const raw = await fs.readFile(cacheFile, 'utf8');
    const cached = JSON.parse(raw);
    if (!cached.candles || cached.candles.length === 0) {
      return res.status(404).json({ error: 'No candle data in cache' });
    }
    res.json({ success: true, candles: cached.candles });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: 'Candle cache not found for this instrument/date' });
    }
    console.error('Analysis candles error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

// ---------------------------------------------------------------------------
// Jev Trade Signal receiver (Market OI Analyzer -> Quick Trade).
// The Analyzer POSTs its computed signal here on every evaluation; the React
// frontend polls GET /api/jev-signal (~2.5s) to display it and — when the user
// has ARMED auto-execution — to enter the ATM CE/PE with current settings.
// Signals are BUY_CE / BUY_PE; NO_TRADE (and its aliases) is still normalized
// and displayed for compatibility, but the frontend takes no order action on
// it — a lost signal feed is what squares off positions now.
// No Kite credentials required on these routes: they carry only the model
// signal, never orders. Optional shared secret via JEV_WEBHOOK_SECRET env
// (Bearer token or `secret` body field); when unset, localhost posts accepted.
// ---------------------------------------------------------------------------
const JEV_WEBHOOK_SECRET = (process.env.JEV_WEBHOOK_SECRET || '').trim();
const JEV_SIGNAL_TTL_MS = 5 * 60 * 1000; // stale after 5 min without a post

let latestJevSignal = {
  signal: 'UNKNOWN',
  display: null,
  timestamp: null,
  receivedAt: 0,
  source: null,
  confidence: null,
};

// NO_TRADE aliases are kept for display compatibility only: the analyzer no
// longer emits them, and the frontend takes no order action on them.
const normalizeJevSignal = (raw) => {
  const s = String(raw || '').trim().toUpperCase().replace(/[\s_]+/g, '_');
  if (s === 'BUY_CE' || s === 'BUYCE' || s === 'CE' || s === 'LONG_CE') return 'BUY_CE';
  if (s === 'BUY_PE' || s === 'BUYPE' || s === 'PE' || s === 'LONG_PE') return 'BUY_PE';
  if (s === 'NO_TRADE' || s === 'NOTRADE' || s === 'NO-TRADE' || s === 'WAIT' || s === 'NONE' || s === 'FLAT') return 'NO_TRADE';
  return null;
};

const jevDisplayFor = (signal) =>
  signal === 'BUY_CE' ? 'BUY CE' : signal === 'BUY_PE' ? 'BUY PE' : signal === 'NO_TRADE' ? 'NO TRADE' : null;

app.post('/api/jev-signal', (req, res) => {
  if (JEV_WEBHOOK_SECRET) {
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const provided = bearer || String(req.body?.secret || '');
    if (provided !== JEV_WEBHOOK_SECRET) {
      return res.status(401).json({ ok: false, reason: 'invalid or missing webhook secret' });
    }
  }

  const signal = normalizeJevSignal(req.body?.signal);
  if (!signal) {
    return res.status(400).json({ ok: false, reason: 'body.signal must be BUY_CE, BUY_PE or NO_TRADE' });
  }

  const timestamp = Number(req.body?.timestamp) > 0 ? Number(req.body.timestamp) : Date.now();
  // Ignore stale reposts of an older evaluation
  if (latestJevSignal.timestamp != null && timestamp < latestJevSignal.timestamp) {
    return res.json({ ok: true, duplicate: true, signal: latestJevSignal.signal });
  }

  latestJevSignal = {
    signal,
    display: jevDisplayFor(signal),
    timestamp,
    receivedAt: Date.now(),
    source: String(req.body?.source || 'unknown').slice(0, 80),
    confidence: Number.isFinite(Number(req.body?.confidence)) ? Number(req.body.confidence) : null,
  };
  console.log(`📡 Jev signal: ${latestJevSignal.display} (ts=${timestamp}, src=${latestJevSignal.source})`);
  res.json({ ok: true, ...latestJevSignal });
});

app.get('/api/jev-signal', (req, res) => {
  const ageMs = latestJevSignal.receivedAt > 0 ? Date.now() - latestJevSignal.receivedAt : null;
  res.json({
    ...latestJevSignal,
    ageMs,
    stale: ageMs == null ? true : ageMs > JEV_SIGNAL_TTL_MS,
  });
});

// Health check
app.get('/health', (req, res) => {
  const credentialsConfigured = checkCredentials();
  res.json({
    status: 'ok',
    message: 'Server is running',
    credentialsConfigured,
    warning: !credentialsConfigured ? 'API credentials not configured in .env.backend' : null
  });
});

app.listen(PORT, () => {
  console.log('\n' + '='.repeat(60));
  console.log('🚀 Zerodha Quick Trade - Backend Server');
  console.log('='.repeat(60));
  console.log(`📡 Server running on: http://localhost:${PORT}`);
  console.log(`🏥 Health check: http://localhost:${PORT}/health`);
  console.log('='.repeat(60));

  if (!checkCredentials()) {
    console.log('\n⚠️  WARNING: API Credentials Not Configured!');
    console.log('='.repeat(60));
    console.log('Please configure your Kite Connect API credentials:');
    console.log('1. Edit the .env.backend file');
    console.log('2. Set KITE_API_KEY and KITE_API_SECRET');
    console.log('3. Restart the server');
    console.log('='.repeat(60) + '\n');
  } else {
    console.log('\n✅ API Credentials configured');
    console.log(`📌 API Key: ${KITE_API_KEY.substring(0, 8)}...`);
    console.log('='.repeat(60) + '\n');
  }
});
