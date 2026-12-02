import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import usePersistedState from "./hooks/usePersistedState";
import useKiteStream from "./hooks/useKiteStream";
import toast, { Toaster } from "react-hot-toast";
import { playSound } from "./lib/sounds";
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineStyle,
  CrosshairMode,
} from "lightweight-charts";
import "./App.css";

// API configuration — dev calls backend on :3001 directly (CORS enabled on server.js).
// Set VITE_API_URL='' only if you want same-origin /api (Vite proxy to 3001).
const API_URL =
  import.meta.env.VITE_API_URL !== undefined &&
  import.meta.env.VITE_API_URL !== ""
    ? import.meta.env.VITE_API_URL
    : import.meta.env.DEV
      ? "http://127.0.0.1:3001"
      : "http://localhost:3001";

// Kite Connect: autoslice only above F&O freeze (~1800 for index options). Below that,
// omit autoslice (plain order); with autoslice on small qty Kite returns errors like
// "Quantity should be greater than or equal to 1755 for order slicing."
const NFO_FREEZE_QUANTITY = 1800;

const MARKET_PROTECTION_PERCENT = 12;

// Consecutive failed feed-loss flatten attempts before Jev auto-flatten stops
// retrying and asks for a manual clear (see maybeAutoFlattenJevOnFeedLoss).
const JEV_FLATTEN_MAX_ATTEMPTS = 3;

// The analyzer only posts BUY_CE/BUY_PE, so a lost signal feed is the only
// "stand aside" event left: once the backend marks the signal stale (5 min
// without a post), open Jev positions are squared off. An unreachable backend
// waits out this grace window first, so a transient blip doesn't dump a trade.
const JEV_FEED_LOSS_GRACE_MS = 60 * 1000;

// Round a price to the nearest valid exchange tick (0.05 for NFO/BFO index
// options). Kite rejects orders with "Order price is not a multiple of tick
// size" (error 16283) when unrounded prices like 56.4375 or 51.44 are sent.
const roundToTick = (price, tickSize = 0.05) => {
  const value = Number(price);
  if (!Number.isFinite(value)) return null;
  const factor = Math.round(1 / Number(tickSize));
  return Math.round(value * factor) / factor;
};

// Round to 2 decimals first (matches NFO tick of 0.05 and avoids float noise).
const roundToTick2 = (price) => roundToTick(Number(price).toFixed(2), 0.05);

const withKiteAutoslice = (order) => {
  const q = Number(order.quantity);
  const ex = order.exchange;
  const isFno = ex === "NFO" || ex === "BFO";
  let final = { ...order };
  if (isFno && Number.isFinite(q) && q > NFO_FREEZE_QUANTITY) {
    final = { ...final, autoslice: true };
  }
  if (isFno && final.order_type === "MARKET") {
    final = { ...final, market_protection: MARKET_PROTECTION_PERCENT };
  }
  return final;
};

const INDEX_UNDERLYING_STORAGE_KEY = "zerodha_quick_trade_underlying";

const IST_TIME_FORMATTER = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const formatIstChartTime = (time) => {
  if (typeof time !== "number") return "";
  return IST_TIME_FORMATTER.format(new Date(time * 1000));
};

const normalizeCandles = (rawCandles) => {
  const candlesByTime = new Map();

  for (const candle of rawCandles) {
    const time = new Date(candle[0]).getTime() / 1000;
    const [open, high, low, close] = candle.slice(1, 5).map(Number);
    const volume = Number(candle[5]);
    if (
      !Number.isFinite(time) ||
      ![open, high, low, close].every(Number.isFinite)
    ) {
      continue;
    }
    candlesByTime.set(time, {
      time,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
    });
  }

  const sorted = [...candlesByTime.values()].sort((a, b) => a.time - b.time);
  const candles = sorted.map(({ time, open, high, low, close }) => ({
    time,
    open,
    high,
    low,
    close,
  }));
  const volumes = sorted.map(({ time, open, close, volume }) => ({
    time,
    value: volume,
    color: close >= open
      ? "rgba(38, 166, 154, 0.5)"
      : "rgba(239, 83, 80, 0.5)",
  }));

  return { candles, volumes };
};

const CHART_INTERVAL_SECONDS = {
  minute: 60,
  "3minute": 180,
  "5minute": 300,
  "15minute": 900,
  "30minute": 1800,
  "60minute": 3600,
  day: 86400,
};

/**
 * IST wall-clock aligned bucket start as a Unix timestamp, produced the same
 * way `normalizeCandles` parses historical candle times (`new Date("YYYY-MM-DD HH:MM:00")`).
 * This keeps live-forming candles aligned with the historical series.
 */
function istCandleBucketTime(nowMs, interval) {
  const ist = new Date(nowMs + 5.5 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const intervalSec = CHART_INTERVAL_SECONDS[interval] || 60;

  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth();
  const day = ist.getUTCDate();
  const totalMinutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const bucketMinutes = Math.floor(totalMinutes / (intervalSec / 60)) * (intervalSec / 60);

  const bucketDate = new Date(Date.UTC(year, month, day, 0, bucketMinutes, 0, 0));
  const bucketString = `${bucketDate.getUTCFullYear()}-${pad(bucketDate.getUTCMonth() + 1)}-${pad(bucketDate.getUTCDate())} ${pad(bucketDate.getUTCHours())}:${pad(bucketDate.getUTCMinutes())}:00`;

  return new Date(bucketString).getTime() / 1000;
}

/** Convert a Kite WebSocket quote packet into the same shape the REST depth UI expects. */
function buildDepthFromQuote(quote) {
  if (!quote) return null;
  const hasOhlc =
    quote.ohlc ||
    (quote.open != null &&
      quote.high != null &&
      quote.low != null &&
      quote.close != null);
  return {
    last_price: quote.last_price ?? null,
    last_quantity: quote.last_quantity ?? null,
    volume: quote.volume ?? null,
    average_price: quote.average_price ?? null,
    buy_quantity: quote.buy_quantity ?? null,
    sell_quantity: quote.sell_quantity ?? null,
    open_interest: quote.open_interest ?? null,
    oi_day_high: quote.oi_day_high ?? null,
    oi_day_low: quote.oi_day_low ?? null,
    ohlc: hasOhlc
      ? quote.ohlc || {
          open: quote.open,
          high: quote.high,
          low: quote.low,
          close: quote.close,
        }
      : null,
    depth: quote.depth || { buy: [], sell: [] },
  };
}

/** Elapsed time as `m:ss` (minutes, zero-padded seconds) for position timer. */
function formatElapsedMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const INDEX_UNDERLYING_CONFIG = {
  nifty: {
    displayLabel: "NIFTY 50",
    fnoExchange: "NFO",
    wsToken: 256265,
  },
  sensex: {
    displayLabel: "SENSEX",
    fnoExchange: "BFO",
    wsToken: 265,
  },
};

function readStoredIndexUnderlying() {
  try {
    const v = localStorage.getItem(INDEX_UNDERLYING_STORAGE_KEY);
    if (v === "sensex" || v === "nifty") return v;
  } catch {
    /* ignore */
  }
  return "nifty";
}

const EXPIRY_CACHE_KEY = "zerodha_quick_trade_expiry_cache";

/** Get cached expiry date for an underlying if computed today. */
function getCachedExpiry(underlying) {
  try {
    const cached = JSON.parse(localStorage.getItem(EXPIRY_CACHE_KEY));
    const today = new Date().toISOString().split("T")[0];
    if (cached && cached._date === today && cached[underlying]) {
      return cached[underlying];
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Save computed expiry date for an underlying for the current calendar day. */
function setCachedExpiry(underlying, expiry) {
  try {
    const raw = localStorage.getItem(EXPIRY_CACHE_KEY);
    const cached = raw ? JSON.parse(raw) : {};
    cached._date = new Date().toISOString().split("T")[0];
    cached[underlying] = expiry;
    localStorage.setItem(EXPIRY_CACHE_KEY, JSON.stringify(cached));
  } catch {
    /* ignore */
  }
}

/**
 * Next weekly expiry:
 *   NIFTY  → Tuesday (weekday 2)
 *   SENSEX → Thursday (weekday 4)
 * If today IS the expiry day, return today.
 * The result is cached per-underlying per-calendar-day so it stays fixed
 * even when switching between tabs.
 */
function nextExpiryDateForUnderlying(underlying) {
  const cached = getCachedExpiry(underlying);
  if (cached) return cached;

  const weekday = underlying === "sensex" ? 4 : 2;
  const today = new Date();
  const dayOfWeek = today.getDay();
  const daysUntil = (weekday - dayOfWeek + 7) % 7;
  const next = new Date(today);
  next.setDate(today.getDate() + daysUntil);
  const expiry = next.toISOString().split("T")[0];

  setCachedExpiry(underlying, expiry);
  return expiry;
}

function AnalysisTradeCard({ trade }) {
  if (!trade) return null;
  const isWin = trade.plAmount !== null && trade.plAmount >= 0;
  const optionType =
    trade.instrument && trade.instrument.endsWith("CE") ? "CE" : "PE";
  const strikeMatch = trade.instrument?.match(/(\d{5,})(CE|PE)$/);
  const strike = strikeMatch ? strikeMatch[1] : null;

  return (
    <div className={`analysis-trade-summary ${isWin ? "win" : "loss"}`}>
      <div className="analysis-summary-row">
        <span className="analysis-instrument">
          {optionType === "CE" ? "🟢" : "🔴"} {trade.instrument}
        </span>
        <span className="analysis-pl-amount" style={{ color: isWin ? "#10b981" : "#ef5350" }}>
          ₹{trade.plAmount?.toFixed(2) || "N/A"}
        </span>
      </div>
      <div className="analysis-summary-grid">
        <div className="analysis-metric">
          <span className="analysis-metric-label">Entry</span>
          <span className="analysis-metric-value">₹{trade.entryPrice?.toFixed(2) || "N/A"} @ {trade.entryTime}</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Exit</span>
          <span className="analysis-metric-value">₹{trade.exitPrice?.toFixed(2) || "N/A"} @ {trade.exitTime}</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Trade Time</span>
          <span className="analysis-metric-value">{trade.tradeTime}</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">P/L (pts)</span>
          <span className="analysis-metric-value" style={{ color: trade.pl != null && trade.pl >= 0 ? "#10b981" : "#ef5350" }}>
            {trade.pl?.toFixed(2) || "N/A"}
          </span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Max DD</span>
          <span className="analysis-metric-value">₹{trade.maxDrawdown?.toFixed(2) || "N/A"} (-{trade.ddPts?.toFixed(2) || "N/A"} pts)</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Max RU</span>
          <span className="analysis-metric-value">₹{trade.maxRunUp?.toFixed(2) || "N/A"} (+{trade.ruPts?.toFixed(2) || "N/A"} pts)</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Day High</span>
          <span className="analysis-metric-value">₹{trade.dayHigh?.toFixed(2) || "N/A"} (+{trade.maxProfitPts?.toFixed(2) || "N/A"} pts max)</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Day Low</span>
          <span className="analysis-metric-value">₹{trade.dayLow?.toFixed(2) || "N/A"} (-{trade.maxLossPts?.toFixed(2) || "N/A"} pts max)</span>
        </div>
        <div className="analysis-metric">
          <span className="analysis-metric-label">Qty / Lots</span>
          <span className="analysis-metric-value">{trade.quantity} / {trade.lots}</span>
        </div>
        {strike && (
          <div className="analysis-metric">
            <span className="analysis-metric-label">Strike</span>
            <span className="analysis-metric-value">{strike} {optionType}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function App() {
  const [orders, setOrders] = usePersistedState("orders", []);
  const [stats, setStats] = usePersistedState("stats", {
    totalOrders: 0,
    buyOrders: 0,
    sellOrders: 0,
    totalQuantity: 0,
  });

  // API logs for debugging
  const [apiLogs, setApiLogs] = useState([]);

  // Add API log entry
  const addApiLog = (type, endpoint, details) => {
    const logEntry = {
      id: Date.now() + Math.random(),
      timestamp: new Date().toISOString(),
      type, // 'request', 'success', 'error', 'warning'
      endpoint,
      details,
    };

    setApiLogs((prev) => [logEntry, ...prev.slice(0, 199)]); // Keep last 200 logs

    // Also log to console with emoji
    const emoji =
      type === "request"
        ? "🔄"
        : type === "success"
          ? "✅"
          : type === "error"
            ? "❌"
            : "⚠️";
    console.log(`${emoji} API ${type.toUpperCase()} - ${endpoint}:`, details);
  };

  // Export API logs to downloadable file
  const exportApiLogs = () => {
    const logData = {
      exportTime: new Date().toISOString(),
      logs: apiLogs,
    };

    const blob = new Blob([JSON.stringify(logData, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `api-logs-${new Date().toISOString().split("T")[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    toast.success("API logs exported successfully!");
  };

  // Authentication state
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [userProfile, setUserProfile] = useState(null);
  const [userFunds, setUserFunds] = useState(null);
  const [apiKey, setApiKey] = useState(null);

  // Modal states
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showFundsModal, setShowFundsModal] = useState(false);
  const [showOrderConfirmModal, setShowOrderConfirmModal] = useState(false);
  const [orderConfirmData, setOrderConfirmData] = useState(null);
  const [showStraddleConfirmModal, setShowStraddleConfirmModal] =
    useState(false);
  const [straddleConfirmData, setStraddleConfirmData] = useState(null);

  // Server status
  const [serverStatus, setServerStatus] = useState({
    online: false,
    checking: true,
  });

  const initialIndexUnderlying = readStoredIndexUnderlying();
  const [indexUnderlying, setIndexUnderlying] = useState(
    initialIndexUnderlying,
  );

  // Spot index LTP (NIFTY 50 or SENSEX)
  const [indexLtp, setIndexLtp] = useState(null);
  const [indexLtpError, setIndexLtpError] = useState(null);

  // Nearest-month index futures contract + LTP (used to pick ATM strikes)
  const [nearestFuture, setNearestFuture] = useState(null);
  const [nearestFutureError, setNearestFutureError] = useState(null);
  const futuresLtp = nearestFuture?.last_price ?? null;

  // Synthetic future price: strike + (CE premium - PE premium) from the ATM
  // strike pair (put-call parity). Implied by the option market, so it embeds
  // the futures basis; used as the primary ATM anchor when available.
  const [syntheticFutureLtp, setSyntheticFutureLtp] = useState(null);
  const [syntheticFutureBasis, setSyntheticFutureBasis] = useState(null);
  const [syntheticFutureError, setSyntheticFutureError] = useState(null);

  const indexCfg = INDEX_UNDERLYING_CONFIG[indexUnderlying];
  const fnoExchange = indexCfg.fnoExchange;
  const indexDisplayLabel = indexCfg.displayLabel;
  const indexWsToken = indexCfg.wsToken;

  // WebSocket streaming credentials (all live market data flows through here).
  const [streamAccessToken, setStreamAccessToken] = useState(
    () => localStorage.getItem("kite_access_token") || "",
  );
  const [streamApiKey, setStreamApiKey] = useState(
    () => localStorage.getItem("kite_api_key") || "",
  );

  // Keep WebSocket credentials in sync with the auth lifecycle.
  useEffect(() => {
    setStreamApiKey(localStorage.getItem("kite_api_key") || "");
    setStreamAccessToken(localStorage.getItem("kite_access_token") || "");
  }, [isLoggedIn]);

  // ATM Options state
  const [atmOptions, setAtmOptions] = useState({ ce: null, pe: null });
  const [atmError, setAtmError] = useState(null);

  // Market Depth state for CE and PE
  const [marketDepth, setMarketDepth] = useState({ ce: null, pe: null });
  const [depthError, setDepthError] = useState(null);
  const [marketDepthCollapsed, setMarketDepthCollapsed] = useState(false);

  // Candlestick chart state
  const [chartVisible, setChartVisible] = usePersistedState(
    "chartVisible",
    true,
  );
  const [showAtmCards, setShowAtmCards] = useState(true);
  const [showMarketDepth, setShowMarketDepth] = useState(false);
  const [expiryShowAtmCards, setExpiryShowAtmCards] = useState(true);
  const [expiryShowMarketDepth, setExpiryShowMarketDepth] = useState(false);
  const [chartInterval, setChartInterval] = usePersistedState(
    "chartInterval",
    "3minute",
  );
  const [chartDataCE, setChartDataCE] = useState(null);
  const [chartDataPE, setChartDataPE] = useState(null);
  const [chartVolumeCE, setChartVolumeCE] = useState(null);
  const [chartVolumePE, setChartVolumePE] = useState(null);
  const [chartLoading, setChartLoading] = useState(false);
  const [chartOption, setChartOption] = usePersistedState("chartOption", "ce");

  // Chart display settings (persisted across refreshes)
  const [chartBarSpacing, setChartBarSpacing] = usePersistedState("chartBarSpacingPx", 8);
  const [chartScaleMargin, setChartScaleMargin] = usePersistedState("chartScaleMarginPct", 5); // percent
  const [centerChartsEnabled, setCenterChartsEnabled] = usePersistedState(
    "centerChartsEnabled",
    false,
  );
  const [chartSettingsOpen, setChartSettingsOpen] = useState(false);
  const [expiryChartSettingsOpen, setExpiryChartSettingsOpen] = useState(false);
  const [chartViewMode, setChartViewMode] = usePersistedState("chartViewMode", "single"); // "single" | "side" | "stack"
  const [expiryChartViewMode, setExpiryChartViewMode] = usePersistedState("expiryChartViewMode", "single");

  // Close settings panel when clicking outside
  useEffect(() => {
    if (!chartSettingsOpen && !expiryChartSettingsOpen) return;
    const handleClick = (e) => {
      if (!e.target.closest(".chart-settings-wrapper")) {
        setChartSettingsOpen(false);
        setExpiryChartSettingsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [chartSettingsOpen, expiryChartSettingsOpen]);

  const [expiryDate, setExpiryDate] = useState(() =>
    nextExpiryDateForUnderlying(initialIndexUnderlying),
  );

  // LOT Size state
  const [lotSize, setLotSize] = useState(1);

  // Order type and price state
  const [orderType, setOrderType] = useState("MARKET"); // 'MARKET' or 'LIMIT'
  const [limitPrice, setLimitPrice] = useState(""); // Price for LIMIT orders
  // Arrow-key step for the Limit Price input (shared across trading + expiry tabs)
  const [limitPriceStep, setLimitPriceStep] = usePersistedState("limitPriceStep", 0.5);
  const [autoMarketPrice, setAutoMarketPrice] = useState(false); // Auto-select last bid price from depth
  const [autoMarketOption, setAutoMarketOption] = useState("CE"); // 'CE' or 'PE' - which option depth to use for auto market price
  const [autoMarketIncrement, setAutoMarketIncrement] = useState(3); // ₹ adjustment on top of depth price; +N for BUY, -N for SELL

  // OHLC low-based auto-fill for LIMIT orders (without auto market price)
  const TRADING_LOW_OFFSET_DEFAULT = 5;
  const EXPIRY_LOW_OFFSET_DEFAULT = 3;
  const [lowPriceOffsetTrading, setLowPriceOffsetTrading] = usePersistedState(
    "lowPriceOffsetTrading",
    TRADING_LOW_OFFSET_DEFAULT,
  );
  const [lowPriceOffsetExpiry, setLowPriceOffsetExpiry] = usePersistedState(
    "lowPriceOffsetExpiry",
    EXPIRY_LOW_OFFSET_DEFAULT,
  );

  // Auto exit settings
  const AUTO_EXIT_DEFAULT_VALUE = 15; // Default price increment for auto exit
  const [autoExitEnabled, setAutoExitEnabled] = usePersistedState(
    "autoExitEnabled",
    false,
  );
  const [autoExitValue, setAutoExitValue] = usePersistedState(
    "autoExitValue",
    AUTO_EXIT_DEFAULT_VALUE.toString(),
  );

  // Active auto exit orders tracking
  const [activeAutoExits, setActiveAutoExits] = usePersistedState(
    "activeAutoExits",
    {},
  );

  // Auto exit monitoring state
  const [autoExitLogs, setAutoExitLogs] = useState([]); // Array of log messages for debugging
  const [autoExitStatus, setAutoExitStatus] = useState({}); // { order_id: { status, lastCheck, nextCheck, currentPrice, condition } }

  // Auto stop loss settings
  const AUTO_STOP_LOSS_DEFAULT_VALUE = 16; // Default stop loss value
  const STOP_LOSS_LIMIT_OFFSET = 5;
  const stopLossLimitPrice = (triggerPrice) =>
    Number((Number(triggerPrice) - STOP_LOSS_LIMIT_OFFSET).toFixed(2));
  const [autoStopLossEnabled, setAutoStopLossEnabled] = usePersistedState(
    "autoStopLossEnabled",
    false,
  );
  const [autoStopLossValue, setAutoStopLossValue] = usePersistedState(
    "autoStopLossValue",
    AUTO_STOP_LOSS_DEFAULT_VALUE.toString(),
  );
  // Arrow-key step for Auto Exit / Auto Stop Loss delta inputs (trading tab)
  const [autoExitStep, setAutoExitStep] = usePersistedState("autoExitStep", 0.5);
  const [autoStopLossStep, setAutoStopLossStep] = usePersistedState(
    "autoStopLossStep",
    0.5,
  );

  // Active auto stop loss orders tracking
  const [activeAutoStopLosses, setActiveAutoStopLosses] = usePersistedState(
    "activeAutoStopLosses",
    {},
  );

  // Auto stop loss monitoring state
  const [autoStopLossLogs, setAutoStopLossLogs] = useState([]); // Array of log messages for debugging
  const [autoStopLossStatus, setAutoStopLossStatus] = useState({}); // { order_id: { status, lastCheck, nextCheck, currentPrice, condition } }

  // Auto trail settings
  const AUTO_TRAIL_DEFAULT_VALUE = 10;
  const [autoTrailEnabled, setAutoTrailEnabled] = usePersistedState("autoTrailEnabled", false);
  const [autoTrailValue, setAutoTrailValue] = usePersistedState("autoTrailValue", AUTO_TRAIL_DEFAULT_VALUE.toString());

  // Bracket orders placed at Kite exchange (SL stop-limit + LTP-monitored target) keyed by entry order_id
  // { [entryOrderId]: { slOrderId, slPrice, slLimitPrice, targetOrderId, targetPrice, optionType, tradingsymbol, quantity, exchange, source, trailLastLevel } }
  const [activeBracketOrders, setActiveBracketOrders] = usePersistedState(
    "activeBracketOrders",
    {},
  );

  // Trigger inverse: when enabled, selling CE immediately triggers buy PE (and vice versa)
  const [triggerInverseEnabled, setTriggerInverseEnabled] = usePersistedState(
    "triggerInverseEnabled",
    false,
  );

  // --- Jev Trade Signal (Market OI Analyzer -> auto-execution) ---
  // Analyzer POSTs {BUY_CE|BUY_PE} to backend /api/jev-signal (NO_TRADE is still
  // accepted for display, but never sent and never triggers an order); this UI
  // polls it (~2.5s) to always display the latest signal, and — while jevArmed
  // is ON — exits the opposite leg and enters the new ATM leg via
  // placeOptionOrder() on every BUY_CE <-> BUY_PE flip. One entry per side:
  // same-side repeats hold, and after a flat exit (SL/target/feed loss) the
  // same side is not re-entered until the signal flips or auto-trade is
  // re-armed. If the signal feed is lost, open legs are squared off.
  const [jevSignal, setJevSignal] = useState("UNKNOWN");
  const [jevDisplay, setJevDisplay] = useState(null);
  const [jevUpdatedAt, setJevUpdatedAt] = useState(null);
  const [jevStale, setJevStale] = useState(true);
  const [jevReachable, setJevReachable] = useState(true);
  const [jevArmed, setJevArmed] = usePersistedState("jevArmed", false);
  // One action per evaluation: { signal, timestamp } of the last signal acted
  // on, so a repeated poll of the same post is ignored.
  const [lastJevExecuted, setLastJevExecuted] = usePersistedState(
    "lastJevExecuted",
    null,
  );
  // Side ("CE"/"PE") of the last Jev entry. While flat, only the opposite side
  // enters; re-arming clears it so the next fresh signal enters regardless.
  const [lastJevEnteredSide, setLastJevEnteredSide] = usePersistedState(
    "lastJevEnteredSide",
    null,
  );
  const [jevLogs, setJevLogs] = useState([]);
  const jevArmedRef = useRef(jevArmed);
  const jevSignalRef = useRef({ signal: "UNKNOWN", timestamp: null });
  const jevExecutingRef = useRef(false);
  // True while a Jev flip (exit + entry) is running: suppresses the
  // trigger-inverse buy so the flip doesn't double-enter the new leg.
  const jevFlipActiveRef = useRef(false);
  // Consecutive failed feed-loss flatten attempts. After
  // JEV_FLATTEN_MAX_ATTEMPTS auto-retry stops, so a stuck local position can't
  // keep firing sell orders.
  const jevFlattenRef = useRef({ attempts: 0, stopped: false });
  // Feed-loss episode tracking: when the feed was first seen lost (bounds the
  // unreachable grace window) and whether this outage was already flattened.
  const jevFeedLostSinceRef = useRef(null);
  const jevFeedLossFlattenedRef = useRef(false);
  // Latest feed-loss handler, so the poll interval always calls the current
  // render's closure (fresh login / order-loading state) instead of a stale one.
  const jevFeedLossHandlerRef = useRef(null);
  // True while a straddle is being closed: suppresses the trigger-inverse buy so
  // exiting both legs doesn't immediately re-enter one of them.
  const straddleCloseActiveRef = useRef(false);
  useEffect(() => { jevArmedRef.current = jevArmed; }, [jevArmed]);

  const addJevLog = (type, message) => {
    setJevLogs((prev) => [
      {
        id: Date.now() + Math.random(),
        timestamp: new Date().toISOString(),
        type,
        orderId: "system",
        message,
      },
      ...prev.slice(0, 99),
    ]);
  };

  // Poll backend for the latest Jev signal (display always; trade only if armed)
  useEffect(() => {
    let cancelled = false;
    const fetchJevSignal = async () => {
      try {
        const res = await fetch(`${API_URL}/api/jev-signal`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;
        setJevReachable(true);
        setJevSignal(data.signal || "UNKNOWN");
        setJevDisplay(data.display || null);
        setJevUpdatedAt(data.receivedAt || null);
        const stale = data.stale !== false;
        setJevStale(stale);
        jevSignalRef.current = { signal: data.signal, timestamp: data.timestamp };
        void jevFeedLossHandlerRef.current?.({ reachable: true, stale });
      } catch {
        if (cancelled) return;
        setJevReachable(false);
        setJevStale(true);
        void jevFeedLossHandlerRef.current?.({ reachable: false, stale: true });
      }
    };
    fetchJevSignal();
    const timer = setInterval(fetchJevSignal, 2500);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  // Ref to prevent duplicate bracket order placement (both setupAutoExit and setupAutoStopLoss call placeBracketOrders)
  const bracketPlacingRef = useRef({});

  // Refs for poll-loop access (avoids stale closure in setTimeout)
  const activeBracketOrdersRef = useRef(activeBracketOrders);
  const autoTrailEnabledRef = useRef(autoTrailEnabled);
  const autoTrailValueRef = useRef(autoTrailValue);
  const autoExitEnabledRef = useRef(autoExitEnabled);
  const autoStopLossEnabledRef = useRef(autoStopLossEnabled);
  const triggerInverseEnabledRef = useRef(triggerInverseEnabled);
  useEffect(() => {
    activeBracketOrdersRef.current = activeBracketOrders;
  }, [activeBracketOrders]);
  useEffect(() => { autoTrailEnabledRef.current = autoTrailEnabled; }, [autoTrailEnabled]);
  useEffect(() => { autoTrailValueRef.current = autoTrailValue; }, [autoTrailValue]);
  useEffect(() => { autoExitEnabledRef.current = autoExitEnabled; }, [autoExitEnabled]);
  useEffect(() => { autoStopLossEnabledRef.current = autoStopLossEnabled; }, [autoStopLossEnabled]);
  useEffect(() => { triggerInverseEnabledRef.current = triggerInverseEnabled; }, [triggerInverseEnabled]);

  // Candlestick chart refs — one instance per leg (CE/PE); view mode controls visibility
  const tradingChartLegs = ["ce", "pe"];
  const tradingChartLegRefs = {
    ce: {
      containerRef: useRef(null),
      chartRef: useRef(null),
      candleSeriesRef: useRef(null),
      volumeSeriesRef: useRef(null),
      entryLineRef: useRef(null),
      slLineRef: useRef(null),
      targetLineRef: useRef(null),
      viewByContextRef: useRef(new Map()),
      priceScaleByContextRef: useRef(new Map()),
      contextRef: useRef(null),
      dataRef: useRef([]),
    },
    pe: {
      containerRef: useRef(null),
      chartRef: useRef(null),
      candleSeriesRef: useRef(null),
      volumeSeriesRef: useRef(null),
      entryLineRef: useRef(null),
      slLineRef: useRef(null),
      targetLineRef: useRef(null),
      viewByContextRef: useRef(new Map()),
      priceScaleByContextRef: useRef(new Map()),
      contextRef: useRef(null),
      dataRef: useRef([]),
    },
  };
  const chartRequestRef = useRef({ ce: 0, pe: 0 });

  // Live-tick buffers keyed by instrument_token. Kept in refs so the
  // WebSocket message handler can merge ticks without causing React renders.
  const liveCandleRef = useRef(new Map()); // token -> latest forming candle
  const liveBucketVolumeRef = useRef(new Map()); // token -> { time, value }
  const liveDayVolumeRef = useRef(new Map()); // token -> last seen day volume
  const nearbySymbolByTokenRef = useRef(new Map()); // String(instrument_token) -> tradingsymbol

  // Expiry tab candlestick chart state and refs
  const [expiryChartVisible, setExpiryChartVisible] = usePersistedState(
    "expiryChartVisible",
    true,
  );
  const [expiryChartOption, setExpiryChartOption] = usePersistedState(
    "expiryChartOption",
    "ce",
  );
  const [expiryChartDataCE, setExpiryChartDataCE] = useState(null);
  const [expiryChartDataPE, setExpiryChartDataPE] = useState(null);
  const [expiryChartVolumeCE, setExpiryChartVolumeCE] = useState(null);
  const [expiryChartVolumePE, setExpiryChartVolumePE] = useState(null);
  const [expiryChartLoading, setExpiryChartLoading] = useState(false);
  // Expiry tab candlestick chart refs — one instance per leg (CE/PE); view mode controls visibility
  const expiryChartLegs = ["ce", "pe"];
  const expiryChartLegRefs = {
    ce: {
      expiryContainerRef: useRef(null),
      expiryChartRef: useRef(null),
      expiryCandleSeriesRef: useRef(null),
      expiryVolumeSeriesRef: useRef(null),
      expiryEntryLineRef: useRef(null),
      expirySlLineRef: useRef(null),
      expiryTargetLineRef: useRef(null),
      expiryViewByContextRef: useRef(new Map()),
      expiryPriceScaleByContextRef: useRef(new Map()),
      expiryContextRef: useRef(null),
      expiryDataRef: useRef([]),
    },
    pe: {
      expiryContainerRef: useRef(null),
      expiryChartRef: useRef(null),
      expiryCandleSeriesRef: useRef(null),
      expiryVolumeSeriesRef: useRef(null),
      expiryEntryLineRef: useRef(null),
      expirySlLineRef: useRef(null),
      expiryTargetLineRef: useRef(null),
      expiryViewByContextRef: useRef(new Map()),
      expiryPriceScaleByContextRef: useRef(new Map()),
      expiryContextRef: useRef(null),
      expiryDataRef: useRef([]),
    },
  };
  const expiryChartRequestRef = useRef({ ce: 0, pe: 0 });

  // Manual chart reload trigger: bump to force a full historical re-fetch.
  const [chartReloadNonce, setChartReloadNonce] = useState(0);
  const [expiryChartReloadNonce, setExpiryChartReloadNonce] = useState(0);

  // Pending delta edits — require confirm before applying to existing orders
  const [pendingExitDelta, setPendingExitDelta] = useState(null);
  const [pendingSlDelta, setPendingSlDelta] = useState(null);

  // Expiry Trading tab: separate auto exit / stop loss with different defaults & step
  const EXPIRY_AUTO_EXIT_DEFAULT = 5;
  const EXPIRY_AUTO_SL_DEFAULT = 5;
  const [expiryAutoExitEnabled, setExpiryAutoExitEnabled] = usePersistedState(
    "expiryAutoExitEnabled",
    false,
  );
  const [expiryAutoExitValue, setExpiryAutoExitValue] = usePersistedState(
    "expiryAutoExitValue",
    EXPIRY_AUTO_EXIT_DEFAULT.toString(),
  );
  const [expiryAutoStopLossEnabled, setExpiryAutoStopLossEnabled] =
    usePersistedState("expiryAutoStopLossEnabled", false);
  const [expiryAutoStopLossValue, setExpiryAutoStopLossValue] =
    usePersistedState(
      "expiryAutoStopLossValue",
      EXPIRY_AUTO_SL_DEFAULT.toString(),
    );
  // Arrow-key step for Auto Exit / Auto Stop Loss delta inputs (expiry tab)
  const [expiryAutoExitStep, setExpiryAutoExitStep] = usePersistedState(
    "expiryAutoExitStep",
    0.15,
  );
  const [expiryAutoStopLossStep, setExpiryAutoStopLossStep] =
    usePersistedState("expiryAutoStopLossStep", 0.15);
  const [expiryPendingExitDelta, setExpiryPendingExitDelta] = useState(null);
  const [expiryPendingSlDelta, setExpiryPendingSlDelta] = useState(null);

  const expiryAutoExitEnabledRef = useRef(expiryAutoExitEnabled);
  const expiryAutoStopLossEnabledRef = useRef(expiryAutoStopLossEnabled);
  useEffect(() => { expiryAutoExitEnabledRef.current = expiryAutoExitEnabled; }, [expiryAutoExitEnabled]);
  useEffect(() => { expiryAutoStopLossEnabledRef.current = expiryAutoStopLossEnabled; }, [expiryAutoStopLossEnabled]);

  // Keyboard editing state per entryOrderId
  // { entryOrderId: { type: 'target'|'stoploss', value: string, confirmed: false } }
  const [editingPrice, setEditingPrice] = useState({});

  // Position tracking state for CE and PE
  const [cePosition, setCePosition] = usePersistedState("cePosition", null);
  const [pePosition, setPePosition] = usePersistedState("pePosition", null);

  // Ref mirrors of the trading-tab positions for async flows (Jev
  // auto-execution) that must read fresh positions after an await.
  // Initialized from state (persisted positions may already be loaded).
  const cePositionRef = useRef(cePosition);
  const pePositionRef = useRef(pePosition);
  useEffect(() => { cePositionRef.current = cePosition; }, [cePosition]);
  useEffect(() => { pePositionRef.current = pePosition; }, [pePosition]);

  // Expiry Trading tab: selected strikes, chain, depth, positions (separate from ATM trading)
  const [expiryChainCe, setExpiryChainCe] = useState([]);
  const [expiryChainPe, setExpiryChainPe] = useState([]);
  const [expiryChainLoading, setExpiryChainLoading] = useState(false);
  const [expiryChainError, setExpiryChainError] = useState(null);
  const [expiryStrikeFilter, setExpiryStrikeFilter] = useState("");
  const [expiryCeOption, setExpiryCeOption] = useState(null);
  const [expiryPeOption, setExpiryPeOption] = useState(null);
  const [expiryNearbyLtpMap, setExpiryNearbyLtpMap] = useState({}); // { tradingsymbol: last_price }
  const [expiryMarketDepth, setExpiryMarketDepth] = useState({
    ce: null,
    pe: null,
  });
  const [expiryDepthError, setExpiryDepthError] = useState(null);

  // Refs for market data used by polling loop (avoids stale closure)
  const marketDataRef = useRef({
    marketDepth,
    expiryMarketDepth,
    atmOptions,
    expiryCeOption,
    expiryPeOption,
  });
  useEffect(() => {
    marketDataRef.current = {
      marketDepth,
      expiryMarketDepth,
      atmOptions,
      expiryCeOption,
      expiryPeOption,
    };
  }, [
    marketDepth,
    expiryMarketDepth,
    atmOptions,
    expiryCeOption,
    expiryPeOption,
  ]);
  const [expiryMarketDepthCollapsed, setExpiryMarketDepthCollapsed] =
    useState(false);
  const [expiryStrikeListHidden, setExpiryStrikeListHidden] = useState(false);
  const [expiryCePosition, setExpiryCePosition] = usePersistedState(
    "expiryCePosition",
    null,
  );
  const [expiryPePosition, setExpiryPePosition] = usePersistedState(
    "expiryPePosition",
    null,
  );

  // Buy Straddle context: combined entry + remaining-leg breakeven. Persisted so
  // it survives a reload, matching the persisted positions.
  // { source:'trading'|'expiry', ceEntry, peEntry, ceQty, peQty, openedAt }
  const [straddleInfo, setStraddleInfo] = usePersistedState(
    "straddleInfo",
    null,
  );
  // { source, closedLeg:'CE'|'PE', remainingLeg, exitPrice, breakeven, closedAt }
  const [straddleLegExit, setStraddleLegExit] = usePersistedState(
    "straddleLegExit",
    null,
  );
  const straddleInfoRef = useRef(straddleInfo);
  useEffect(() => {
    straddleInfoRef.current = straddleInfo;
  }, [straddleInfo]);

  // Live LTP of each open position leg, keyed by String(instrument_token) and
  // fed by the Kite WebSocket stream. Drives the continuously-updating current
  // straddle price (CE LTP + PE LTP) even after the ATM anchor re-centers.
  const [positionLtps, setPositionLtps] = useState({});
  const positionTokenSetRef = useRef(new Set());

  const liveLtpFor = (position, fallbackOption) => {
    if (!position) return undefined;
    if (position.instrument_token != null) {
      const live = positionLtps[String(position.instrument_token)];
      if (live != null) return live;
    }
    return fallbackOption?.tradingsymbol === position.tradingsymbol
      ? fallbackOption?.last_price
      : undefined;
  };
  const cePositionLtp = liveLtpFor(cePosition, atmOptions.ce);
  const pePositionLtp = liveLtpFor(pePosition, atmOptions.pe);
  const expiryCePositionLtp = liveLtpFor(expiryCePosition, expiryCeOption);
  const expiryPePositionLtp = liveLtpFor(expiryPePosition, expiryPeOption);

  // Expiry-tab position refs (mirrors of the trading-tab ones) for async reads.
  const expiryCePositionRef = useRef(expiryCePosition);
  const expiryPePositionRef = useRef(expiryPePosition);
  useEffect(() => {
    expiryCePositionRef.current = expiryCePosition;
  }, [expiryCePosition]);
  useEffect(() => {
    expiryPePositionRef.current = expiryPePosition;
  }, [expiryPePosition]);

  // Keep the straddle context in sync with live positions so the combined entry /
  // stop loss show for any both-legs-open position (including legs bought
  // individually), and the tracked entry survives a single-leg exit so the
  // breakeven readout can be derived from the realized exit price.
  useEffect(() => {
    const bothOpenSource =
      cePosition && pePosition
        ? "trading"
        : expiryCePosition && expiryPePosition
          ? "expiry"
          : null;

    if (bothOpenSource) {
      const [ce, pe] =
        bothOpenSource === "expiry"
          ? [expiryCePosition, expiryPePosition]
          : [cePosition, pePosition];
      const ceEntry = Number(ce.entryPrice);
      const peEntry = Number(pe.entryPrice);
      const ceQty = Number(ce.quantity);
      const peQty = Number(pe.quantity);
      // Skip until both legs carry usable prices/quantities (avoids NaN churn).
      if (![ceEntry, peEntry, ceQty, peQty].every(Number.isFinite)) return;
      const next = {
        source: bothOpenSource,
        ceEntry,
        peEntry,
        ceQty,
        peQty,
        openedAt: ce.openedAt ?? pe.openedAt ?? Date.now(),
      };
      const changed =
        !straddleInfo ||
        straddleInfo.source !== bothOpenSource ||
        Number(straddleInfo.ceEntry) !== next.ceEntry ||
        Number(straddleInfo.peEntry) !== next.peEntry ||
        Number(straddleInfo.ceQty) !== next.ceQty ||
        Number(straddleInfo.peQty) !== next.peQty;
      if (changed) setStraddleInfo(next);
      // Both legs open again → any previously recorded leg exit is stale.
      if (straddleLegExit) setStraddleLegExit(null);
      return;
    }

    if (!straddleInfo) return;
    const [ce, pe] =
      straddleInfo.source === "expiry"
        ? [expiryCePosition, expiryPePosition]
        : [cePosition, pePosition];
    // Forget the straddle only once both legs of its source are flat.
    if (!ce && !pe) {
      setStraddleInfo(null);
      setStraddleLegExit(null);
    }
  }, [
    cePosition,
    pePosition,
    expiryCePosition,
    expiryPePosition,
    straddleInfo,
    straddleLegExit,
    setStraddleInfo,
    setStraddleLegExit,
  ]);

  // Loading states for order buttons to prevent double-clicks
  const [orderLoading, setOrderLoading] = useState({
    ceTrading: false,
    peTrading: false,
    ceExpiry: false,
    peExpiry: false,
    straddleTrading: false,
    straddleExpiry: false,
  });

  // Re-render once per second while any position has openedAt (time-in-position display)
  const [, setPositionTimerTick] = useState(0);
  useEffect(() => {
    const active =
      cePosition?.openedAt != null ||
      pePosition?.openedAt != null ||
      expiryCePosition?.openedAt != null ||
      expiryPePosition?.openedAt != null;
    if (!active) return undefined;
    const id = setInterval(() => setPositionTimerTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [
    cePosition?.openedAt,
    pePosition?.openedAt,
    expiryCePosition?.openedAt,
    expiryPePosition?.openedAt,
  ]);

  // Active tab state
  const [activeTab, setActiveTab] = useState("trading"); // 'trading' | 'expiryTrading' | 'orders' | 'ordersAnalysis'

  // ─── Live Kite WebSocket stream ───────────────────────────────────────────
  // Both the spot index and the index future use the short "index" packet
  // layout, so include the futures token in the indexTokens set.
  const futureWsToken = nearestFuture?.instrument_token != null
    ? Number(nearestFuture.instrument_token)
    : null;
  const indexTokens = useMemo(
    () => new Set([indexWsToken, ...(futureWsToken != null ? [futureWsToken] : [])]),
    [indexWsToken, futureWsToken],
  );

  const handleKiteQuote = useCallback((quote) => {
    if (!quote || quote.instrument_token == null) return;
    const token = String(quote.instrument_token);

    // Live LTP of an open position leg — powers the current straddle price.
    if (quote.last_price != null && positionTokenSetRef.current.has(token)) {
      setPositionLtps((prev) =>
        prev[token] === quote.last_price
          ? prev
          : { ...prev, [token]: quote.last_price },
      );
    }

    // Normalize all option tokens to strings — CSV instrument tokens are
    // strings while the WebSocket parser returns numbers.
    const ceToken = atmOptions?.ce?.instrument_token != null
      ? String(atmOptions.ce.instrument_token)
      : null;
    const peToken = atmOptions?.pe?.instrument_token != null
      ? String(atmOptions.pe.instrument_token)
      : null;
    const expiryCeToken = expiryCeOption?.instrument_token != null
      ? String(expiryCeOption.instrument_token)
      : null;
    const expiryPeToken = expiryPeOption?.instrument_token != null
      ? String(expiryPeOption.instrument_token)
      : null;

    // Merge the tick into the current forming candle + volume bucket.
    if (quote.last_price != null && Number.isFinite(quote.last_price)) {
      const nowMs = Date.now();
      const bucket = istCandleBucketTime(nowMs, chartInterval);
      const prev = liveCandleRef.current.get(token);
      if (!prev || prev.time !== bucket) {
        liveCandleRef.current.set(token, {
          time: bucket,
          open: quote.last_price,
          high: quote.last_price,
          low: quote.last_price,
          close: quote.last_price,
        });
      } else {
        prev.high = Math.max(prev.high, quote.last_price);
        prev.low = Math.min(prev.low, quote.last_price);
        prev.close = quote.last_price;
      }

      if (quote.volume != null) {
        const lastVolume = liveDayVolumeRef.current.get(token) ?? quote.volume;
        const bucketDelta = Math.max(0, quote.volume - lastVolume);
        liveDayVolumeRef.current.set(token, quote.volume);
        const bucketVolume = liveBucketVolumeRef.current.get(token);
        if (!bucketVolume || bucketVolume.time !== bucket) {
          liveBucketVolumeRef.current.set(token, {
            time: bucket,
            value: bucketDelta,
          });
        } else {
          bucketVolume.value += bucketDelta;
        }
      }
    }

    // Spot index LTP
    if (quote.instrument_token === indexWsToken && quote.last_price != null) {
      setIndexLtp(quote.last_price);
      setIndexLtpError(null);
    }

    // Nearest-month index futures LTP (streamed live via WebSocket)
    if (futureWsToken != null && quote.instrument_token === futureWsToken && quote.last_price != null) {
      setNearestFuture((prev) =>
        prev ? { ...prev, last_price: quote.last_price } : prev,
      );
    }

    // ATM CE/PE LTP + depth (trading tab)
    if (token === ceToken || token === peToken) {
      setAtmOptions((prev) => {
        const updated = { ...prev };
        if (ceToken != null && token === ceToken && prev.ce) {
          updated.ce = { ...prev.ce, last_price: quote.last_price ?? prev.ce.last_price };
        }
        if (peToken != null && token === peToken && prev.pe) {
          updated.pe = { ...prev.pe, last_price: quote.last_price ?? prev.pe.last_price };
        }
        return updated;
      });
      if (quote.depth || quote.ohlc || quote.last_price != null) {
        const depth = buildDepthFromQuote(quote);
        if (token === ceToken) {
          setMarketDepth((prev) => ({ ...prev, ce: depth }));
        } else if (token === peToken) {
          setMarketDepth((prev) => ({ ...prev, pe: depth }));
        }
        setDepthError(null);
      }
    }

    // Expiry selected legs LTP + depth
    if (token === expiryCeToken || token === expiryPeToken) {
      if (token === expiryCeToken) {
        setExpiryCeOption((prev) =>
          prev ? { ...prev, last_price: quote.last_price ?? prev.last_price } : prev,
        );
        if (quote.depth || quote.ohlc || quote.last_price != null) {
          setExpiryMarketDepth((prev) => ({ ...prev, ce: buildDepthFromQuote(quote) }));
        }
      } else if (token === expiryPeToken) {
        setExpiryPeOption((prev) =>
          prev ? { ...prev, last_price: quote.last_price ?? prev.last_price } : prev,
        );
        if (quote.depth || quote.ohlc || quote.last_price != null) {
          setExpiryMarketDepth((prev) => ({ ...prev, pe: buildDepthFromQuote(quote) }));
        }
      }
      setExpiryDepthError(null);
    }

    // Nearby strike chip LTP map
    setExpiryNearbyLtpMap((prev) => {
      const symbol = nearbySymbolByTokenRef.current.get(token);
      if (!symbol || quote.last_price == null) return prev;
      return { ...prev, [symbol]: quote.last_price };
    });
  }, [
    indexWsToken,
    atmOptions?.ce?.instrument_token,
    atmOptions?.pe?.instrument_token,
    expiryCeOption?.instrument_token,
    expiryPeOption?.instrument_token,
    chartInterval,
  ]);

  const kiteStream = useKiteStream({
    apiKey: streamApiKey,
    accessToken: streamAccessToken,
    onQuote: handleKiteQuote,
    indexTokens,
  });

  // ─── Orders Analysis tab state ────────────────────────────────────────────
  const [analysisFiles, setAnalysisFiles] = useState([]);
  const [selectedAnalysisFile, setSelectedAnalysisFile] = usePersistedState("analysisFile", "");
  const [analysisTrades, setAnalysisTrades] = useState([]);
  const [analysisCandlesCache, setAnalysisCandlesCache] = useState({}); // { token: candles[] }
  const [selectedTradeIndex, setSelectedTradeIndex] = useState(0);
  const analysisChartContainerRef = useRef(null);
  const analysisChartRef = useRef(null);
  const analysisSeriesRef = useRef(null);
  // ─── End Analysis state ───────────────────────────────────────────────────

  // Fetch analysis files list when tab opens
  useEffect(() => {
    if (activeTab !== "ordersAnalysis") return;
    fetch(`${API_URL}/api/analysis/list`)
      .then((r) => r.json())
      .then((json) => {
        if (json.success) setAnalysisFiles(json.files);
      })
      .catch(() => {});
  }, [activeTab]);

  // Analysis chart: render candlestick chart with entry/exit markers and price lines
  useEffect(() => {
    if (
      activeTab !== "ordersAnalysis" ||
      !analysisChartContainerRef.current ||
      analysisTrades.length === 0
    )
      return;

    const trade = analysisTrades[selectedTradeIndex];
    if (!trade || !trade.instrumentToken) return;

    const rawCandles = analysisCandlesCache[trade.instrumentToken];
    if (!rawCandles || rawCandles.length === 0) return;
    const normalized = normalizeCandles(rawCandles);
    const { candles, volumes } = normalized;
    if (candles.length === 0) return;

    // Destroy previous chart
    if (analysisChartRef.current) {
      analysisChartRef.current.remove();
      analysisChartRef.current = null;
      analysisSeriesRef.current = null;
    }

    const entryTime =
      trade.entryIso
        ? new Date(trade.entryIso).getTime() / 1000
        : null;
    const exitTime =
      trade.exitIso
        ? new Date(trade.exitIso).getTime() / 1000
        : null;

    const chart = createChart(analysisChartContainerRef.current, {
      width: analysisChartContainerRef.current.clientWidth,
      height: 400,
      layout: { background: { color: "#ffffff" }, textColor: "#333" },
      grid: {
        vertLines: { color: "#f0f0f0" },
        horzLines: { color: "#f0f0f0" },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: formatIstChartTime,
      },
      localization: {
        timeFormatter: formatIstChartTime,
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#ddd" },
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#26a69a",
      downColor: "#ef5350",
      borderUpColor: "#26a69a",
      borderDownColor: "#ef5350",
      wickUpColor: "#26a69a",
      wickDownColor: "#ef5350",
    });

    series.setData(candles);

    // Add volume histogram
    if (volumes.length > 0) {
      const volSeries = chart.addSeries(HistogramSeries, {
        priceFormat: { type: "volume" },
        priceScaleId: "analysisVolume",
      });
      chart.priceScale("analysisVolume").applyOptions({
        scaleMargins: { top: 0.85, bottom: 0 },
      });
      volSeries.setData(volumes);
    }

    // Highlight entry/exit candles on x-axis with a background histogram
    const highlightData = [];
    for (const candle of candles) {
      if (entryTime <= candle.time && candle.time <= exitTime) {
        highlightData.push({ time: candle.time, value: 1, color: "rgba(38,166,154,0.12)" });
      } else {
        highlightData.push({ time: candle.time, value: 0, color: "rgba(0,0,0,0)" });
      }
    }
    if (highlightData.some((d) => d.value > 0)) {
      const histSeries = chart.addSeries(HistogramSeries, {
        priceFormat: { type: "volume" },
        priceScaleId: "",
      });
      histSeries.priceScale().applyOptions({ visible: false });
      histSeries.setData(highlightData);
    }

    // Price lines
    const addLine = (price, color, title, style) => {
      if (price == null || !Number.isFinite(price)) return;
      series.createPriceLine({
        price,
        color,
        lineWidth: 1.5,
        lineStyle: style || LineStyle.Solid,
        axisLabelVisible: true,
        title,
      });
    };

    addLine(trade.entryPrice, "#26a69a", "Entry", LineStyle.Dashed);
    addLine(trade.exitPrice, "#ef5350", "Exit", LineStyle.Dashed);
    addLine(trade.maxDrawdown, "#f59e0b", "Max DD", LineStyle.Dotted);
    addLine(trade.maxRunUp, "#3b82f6", "Max RU", LineStyle.Dotted);
    addLine(trade.dayHigh, "#10b981", "Day High", LineStyle.Dotted);
    addLine(trade.dayLow, "#ef4444", "Day Low", LineStyle.Dotted);

    // Fit to show all data
    chart.timeScale().fitContent();

    analysisChartRef.current = chart;
    analysisSeriesRef.current = series;

    return () => {
      if (analysisChartRef.current) {
        analysisChartRef.current.remove();
        analysisChartRef.current = null;
        analysisSeriesRef.current = null;
      }
    };
  }, [
    activeTab,
    selectedTradeIndex,
    analysisTrades,
    analysisCandlesCache,
  ]);

  // Safe trading: when enabled, places an SL trigger at exact entry price on every entry
  // so you exit at break-even or profit (never a loss).
  const [safeTradingEnabled, setSafeTradingEnabled] = usePersistedState(
    "safeTradingEnabled",
    false,
  );

  // Sound alerts for order events (BUY/SELL/SL/Target/straddle)
  const [soundEnabled, setSoundEnabled] = usePersistedState(
    "soundEnabled",
    true,
  );
  const soundEnabledRef = useRef(soundEnabled);
  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  // Play an event sound only when sound alerts are enabled
  const playEventSound = (event) => {
    if (soundEnabledRef.current) playSound(event);
  };

  const switchIndexUnderlying = (next) => {
    if (next === indexUnderlying) return;
    try {
      localStorage.setItem(INDEX_UNDERLYING_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
    setIndexUnderlying(next);
    setExpiryDate(nextExpiryDateForUnderlying(next));
    setIndexLtp(null);
    setIndexLtpError(null);
    setNearestFuture(null);
    setNearestFutureError(null);
    setAtmOptions({ ce: null, pe: null });
    setAtmError(null);
    setCePosition(null);
    setPePosition(null);
    setExpiryCeOption(null);
    setExpiryPeOption(null);
    setExpiryCePosition(null);
    setExpiryPePosition(null);
    setExpiryChainCe([]);
    setExpiryChainPe([]);
    setExpiryChainError(null);
    setActiveAutoExits({});
    setAutoExitStatus({});
    setActiveAutoStopLosses({});
    setAutoStopLossStatus({});
    toast("Underlying switched — weekly expiry reset and positions cleared.", {
      icon: "ℹ️",
    });
  };

  // Auto-populate limit price when switching to LIMIT order type using OHLC low + offset (fallback to LTP)
  useEffect(() => {
    if (orderType !== "LIMIT" || autoMarketPrice || limitPrice) return;

    const round2 = (n) => Math.round(n * 100) / 100;
    const offset = activeTab === "expiryTrading" ? lowPriceOffsetExpiry : lowPriceOffsetTrading;

    if (activeTab === "expiryTrading") {
      const ohlc = autoMarketOption === "CE"
        ? expiryMarketDepth?.ce?.ohlc
        : expiryMarketDepth?.pe?.ohlc;
      if (ohlc?.low != null) {
        setLimitPrice(String(round2(ohlc.low + offset)));
      } else {
        const opt = autoMarketOption === "CE" ? expiryCeOption : expiryPeOption;
        if (opt?.last_price != null) {
          setLimitPrice(String(round2(opt.last_price)));
        }
      }
      return;
    }

    const ohlc = autoMarketOption === "CE"
      ? marketDepth?.ce?.ohlc
      : marketDepth?.pe?.ohlc;
    if (ohlc?.low != null) {
      setLimitPrice(String(round2(ohlc.low + offset)));
    } else {
      const opt = autoMarketOption === "CE" ? atmOptions.ce : atmOptions.pe;
      if (opt?.last_price != null) {
        setLimitPrice(String(round2(opt.last_price)));
      }
    }
  }, [orderType, autoMarketPrice, activeTab]); // intentionally stable deps for one-shot fill

  // Auto-market price: continuously update limit price from depth.
  // BUY (no position): highest ask + increment. SELL (position active): lowest bid - increment.
  useEffect(() => {
    if (!autoMarketPrice) return;

    const inc = Number(autoMarketIncrement) || 0;
    const round2 = (n) => Math.round(n * 100) / 100;

    if (activeTab === "expiryTrading") {
      const ceBuy = expiryMarketDepth?.ce?.depth;
      const peBuy = expiryMarketDepth?.pe?.depth;
      if (expiryCePosition) {
        const bids = ceBuy?.buy?.map((b) => b.price).filter((p) => p > 0) || [];
        if (bids.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(bids[bids.length - 1] - inc))); // lowest bid - inc
        }
      } else if (expiryPePosition) {
        const bids = peBuy?.buy?.map((b) => b.price).filter((p) => p > 0) || [];
        if (bids.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(bids[bids.length - 1] - inc))); // lowest bid - inc
        }
      } else {
        // BUY mode — use selected option's depth
        const depth = autoMarketOption === "CE" ? ceBuy : peBuy;
        const asks =
          depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];
        if (asks.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(asks[asks.length - 1] + inc))); // highest ask + inc
        }
      }
    } else {
      const ceBuy = marketDepth?.ce?.depth;
      if (cePosition) {
        const bids = ceBuy?.buy?.map((b) => b.price).filter((p) => p > 0) || [];
        if (bids.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(bids[bids.length - 1] - inc))); // lowest bid - inc
        }
      } else if (pePosition) {
        const peBuy = marketDepth?.pe?.depth;
        const bids = peBuy?.buy?.map((b) => b.price).filter((p) => p > 0) || [];
        if (bids.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(bids[bids.length - 1] - inc))); // lowest bid - inc
        }
      } else {
        // BUY mode — use selected option's depth
        const depth =
          autoMarketOption === "CE" ? ceBuy : marketDepth?.pe?.depth;
        const asks =
          depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];
        if (asks.length > 0) {
          setOrderType("LIMIT");
          setLimitPrice(String(round2(asks[asks.length - 1] + inc))); // highest ask + inc
        }
      }
    }
  }, [
    autoMarketPrice,
    autoMarketOption,
    autoMarketIncrement,
    marketDepth,
    expiryMarketDepth,
    activeTab,
    cePosition,
    pePosition,
    expiryCePosition,
    expiryPePosition,
  ]);

  // Best-available-price auto-fill: one-shot set on hover (autoMarketOption change) — does NOT update continuously.
  // BUY (no position): lowest ask. SELL (position active): highest bid.
  useEffect(() => {
    if (orderType !== "LIMIT" || autoMarketPrice) return;

    const round2 = (n) => Math.round(n * 100) / 100;
    const bestLevel = (depth, side) => {
      const prices = (depth?.[side] || []).map((l) => l.price).filter((p) => p > 0);
      if (prices.length === 0) return null;
      return side === "sell" ? Math.min(...prices) : Math.max(...prices);
    };

    if (activeTab === "expiryTrading") {
      const depth = autoMarketOption === "CE"
        ? expiryMarketDepth?.ce?.depth
        : expiryMarketDepth?.pe?.depth;
      const opt = autoMarketOption === "CE" ? expiryCeOption : expiryPeOption;
      const isBuy = autoMarketOption === "CE" ? !expiryCePosition : !expiryPePosition;
      const best = bestLevel(depth, isBuy ? "sell" : "buy");
      if (best != null) {
        setLimitPrice(String(round2(best)));
      } else if (opt?.last_price != null) {
        setLimitPrice(String(round2(opt.last_price)));
      }
    } else {
      const depth = autoMarketOption === "CE"
        ? marketDepth?.ce?.depth
        : marketDepth?.pe?.depth;
      const opt = autoMarketOption === "CE" ? atmOptions.ce : atmOptions.pe;
      const isBuy = autoMarketOption === "CE" ? !cePosition : !pePosition;
      const best = bestLevel(depth, isBuy ? "sell" : "buy");
      if (best != null) {
        setLimitPrice(String(round2(best)));
      } else if (opt?.last_price != null) {
        setLimitPrice(String(round2(opt.last_price)));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoMarketOption]);

  // Debug position changes
  useEffect(() => {
    console.log("CE Position changed:", cePosition);
  }, [cePosition]);

  useEffect(() => {
    console.log("PE Position changed:", pePosition);
  }, [pePosition]);

  // Login form state (simplified - no API key/secret needed)
  const [loginForm, setLoginForm] = useState({
    requestToken: "",
  });

  // Check server status on mount
  useEffect(() => {
    const checkServer = async () => {
      try {
        const response = await fetch(`${API_URL}/health`, {
          signal: AbortSignal.timeout(3000), // 3 second timeout
        });
        const data = await response.json();
        setServerStatus({
          online: true,
          checking: false,
          credentialsConfigured: data.credentialsConfigured,
        });
      } catch (error) {
        console.error("Server health check failed:", error);
        setServerStatus({ online: false, checking: false });
      }
    };
    checkServer();
  }, []);

  // Check for request token in URL on mount
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const requestToken = urlParams.get("request_token");
    const status = urlParams.get("status");

    if (requestToken && status === "success") {
      // Populate the form with the request token (trim any stray whitespace)
      const cleanToken = requestToken.trim();
      setLoginForm({
        requestToken: cleanToken,
      });

      // Open the login modal
      setShowLoginModal(true);

      // Clean the URL
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);

  // Check for existing session on mount
  useEffect(() => {
    const checkExistingSession = async () => {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (storedApiKey && accessToken) {
        try {
          // Fetch user profile
          const profileResponse = await fetch(`${API_URL}/api/user/profile`, {
            headers: {
              Authorization: `token ${storedApiKey}:${accessToken}`,
            },
          });

          if (!profileResponse.ok) {
            // Session expired or invalid, clear storage
            localStorage.removeItem("kite_api_key");
            localStorage.removeItem("kite_access_token");
            return;
          }

          const profileData = await profileResponse.json();
          setUserProfile(profileData.data);
          setApiKey(storedApiKey);

          // Fetch user funds
          const fundsResponse = await fetch(`${API_URL}/api/user/margins`, {
            headers: {
              Authorization: `token ${storedApiKey}:${accessToken}`,
            },
          });

          if (fundsResponse.ok) {
            const fundsData = await fundsResponse.json();
            setUserFunds(fundsData.data);
          }

          setIsLoggedIn(true);
        } catch (error) {
          console.error("Session check error:", error);
          // Clear invalid session
          localStorage.removeItem("kite_api_key");
          localStorage.removeItem("kite_access_token");
        }
      }
    };

    checkExistingSession();
  }, []);

  const placeOrder = (type) => {
    const newOrder = {
      id: Date.now(),
      type: type, // 'buy' or 'sell'
      timestamp: new Date().toLocaleTimeString(),
      quantity: 1, // Default quantity
      price: (Math.random() * 1000 + 100).toFixed(2), // Mock price
    };

    setOrders((prev) => [newOrder, ...prev]);

    // Update stats
    setStats((prev) => ({
      totalOrders: prev.totalOrders + 1,
      buyOrders: type === "buy" ? prev.buyOrders + 1 : prev.buyOrders,
      sellOrders: type === "sell" ? prev.sellOrders + 1 : prev.sellOrders,
      totalQuantity: prev.totalQuantity + newOrder.quantity,
    }));
  };

  // Check order status from API
  const checkOrderStatus = async (orderId) => {
    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        console.warn("⚠️ API WARNING - No auth tokens for order status check");
        return null;
      }

      addApiLog("request", "/api/orders", { orderId, purpose: "check_status" });

      const response = await fetch(`${API_URL}/api/orders`, {
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
        },
      });

      if (!response.ok) {
        addApiLog("error", "/api/orders", {
          orderId,
          purpose: "check_status",
          status: response.status,
          statusText: response.statusText,
        });
        return null;
      }

      const data = await response.json();
      const orders = data.data || [];

      // Find the order by ID
      const order = orders.find((o) => o.order_id === orderId);

      addApiLog("success", "/api/orders", {
        orderId,
        purpose: "check_status",
        found: !!order,
        order: order,
      });

      return order;
    } catch (error) {
      addApiLog("error", "/api/orders", {
        orderId,
        purpose: "check_status",
        error: error.message,
        stack: error.stack,
      });
      return null;
    }
  };

  const waitForCompletedOrder = async (orderId) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const order = await checkOrderStatus(orderId);
      if (order?.status === "COMPLETE" && Number(order.average_price) > 0) {
        return order;
      }
      if (order && ["REJECTED", "CANCELLED"].includes(order.status)) {
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  };

  // Extract order IDs from autoslice response: Kite returns an array of { order_id } (and possibly error) objects
  const extractOrderIds = (responseData) => {
    if (Array.isArray(responseData)) {
      return responseData
        .filter((item) => item.order_id)
        .map((item) => item.order_id);
    }
    if (responseData?.order_id) {
      return [responseData.order_id];
    }
    return [];
  };

  // Wait for all slices to complete; returns weighted average price and total filled quantity
  const waitForAllSlicesToComplete = async (orderIds) => {
    const results = await Promise.all(
      orderIds.map((id) => waitForCompletedOrder(id)),
    );
    let totalQty = 0;
    let totalValue = 0;
    for (const r of results) {
      if (r?.average_price && r?.filled_quantity) {
        totalValue += Number(r.average_price) * Number(r.filled_quantity);
        totalQty += Number(r.filled_quantity);
      }
    }
    const avgPrice = totalQty > 0 ? totalValue / totalQty : null;
    return { totalFilledQuantity: totalQty, averagePrice: avgPrice, results };
  };

  // Auto exit helper functions
  const addAutoExitLog = (orderId, message, type = "info") => {
    const logEntry = {
      id: Date.now(),
      orderId,
      timestamp: new Date().toISOString(),
      message,
      type, // 'info', 'warning', 'error', 'success'
    };

    setAutoExitLogs((prev) => [logEntry, ...prev.slice(0, 49)]); // Keep last 50 logs

    // Also log to console for debugging
    console.log(
      `[Auto Exit ${type.toUpperCase()}] Order ${orderId}: ${message}`,
    );
  };

  const updateAutoExitStatus = (
    orderId,
    status,
    currentPrice = null,
    condition = null,
  ) => {
    setAutoExitStatus((prev) => ({
      ...prev,
      [orderId]: {
        status,
        lastCheck: new Date().toISOString(),
        nextCheck: new Date(Date.now() + 1000).toISOString(), // Next check in 1 second
        currentPrice,
        condition,
        orderId,
      },
    }));
  };

  // Auto stop loss helper functions
  const addAutoStopLossLog = (orderId, message, type = "info") => {
    const logEntry = {
      id: Date.now(),
      orderId,
      timestamp: new Date().toISOString(),
      message,
      type, // 'info', 'warning', 'error', 'success'
    };

    setAutoStopLossLogs((prev) => [logEntry, ...prev.slice(0, 49)]); // Keep last 50 logs

    console.log(
      `[Auto Stop Loss ${type.toUpperCase()}] Order ${orderId}: ${message}`,
    );
  };

  const updateAutoStopLossStatus = (
    orderId,
    status,
    currentPrice = null,
    condition = null,
  ) => {
    setAutoStopLossStatus((prev) => ({
      ...prev,
      [orderId]: {
        status,
        lastCheck: new Date().toISOString(),
        nextCheck: new Date(Date.now() + 1000).toISOString(),
        currentPrice,
        condition,
        orderId,
      },
    }));
  };

  // Helper: get auth headers for API calls
  const getAuthHeaders = () => {
    const apiKey = localStorage.getItem("kite_api_key");
    const token = localStorage.getItem("kite_access_token");
    if (!apiKey || !token) return null;
    return {
      Authorization: `token ${apiKey}:${token}`,
      "Content-Type": "application/json",
    };
  };

  // Place a bracket SELL order (SL-M for stop-loss, LIMIT for target) at Kite
  const _placeBracketSellOrder = async (
    entryOrderId,
    orderConfig,
    label,
    logFn,
    tradingsymbol,
    quantity,
  ) => {
    const { optionType, executionPrice, exitPrice, source } = orderConfig;
    try {
      const isSl = label === "stop loss";
      const price = isSl
        ? orderConfig.stopLossPrice || orderConfig.exitPrice
        : exitPrice;
      if (
        !tradingsymbol ||
        !Number.isFinite(Number(quantity)) ||
        Number(quantity) <= 0
      ) {
        throw new Error("Missing valid option symbol or quantity");
      }
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error("Missing valid protective order price");
      }
      const authHeaders = getAuthHeaders();
      if (!authHeaders) throw new Error("Not authenticated");

      let orderPayload = {
        tradingsymbol,
        exchange: fnoExchange,
        transaction_type: "SELL",
        order_type: isSl ? "SL" : "LIMIT",
        quantity,
        product: "NRML",
        validity: "DAY",
      };
      let slLimitPrice = null;
      if (isSl) {
        const offset = source === "expiry" ? 1 : STOP_LOSS_LIMIT_OFFSET;
        const rawTrigger = roundToTick2(price);
        const rawLimit = roundToTick2(rawTrigger - offset);
        // Kite minimum: trigger_price > limit_price and both >= 0.05
        // For low-premium options where SL would be <= 0.05, clamp to minimum valid pair
        const MIN_TRIGGER = 0.10;
        const MIN_LIMIT = 0.05;
        if (rawTrigger < MIN_TRIGGER) {
          orderPayload.trigger_price = MIN_TRIGGER;
          orderPayload.price = MIN_LIMIT;
          slLimitPrice = MIN_LIMIT;
        } else {
          if (rawLimit < MIN_LIMIT) {
            orderPayload.trigger_price = Math.max(rawTrigger, MIN_TRIGGER);
            orderPayload.price = MIN_LIMIT;
            slLimitPrice = MIN_LIMIT;
          } else {
            // Limit must stay below trigger; if offset rounds them equal, nudge limit down one tick
            const limitPrice =
              rawLimit >= rawTrigger ? roundToTick2(rawTrigger - 0.05) : rawLimit;
            orderPayload.trigger_price = rawTrigger;
            orderPayload.price = limitPrice;
            slLimitPrice = limitPrice;
          }
        }
      } else {
        orderPayload.price = roundToTick2(price);
      }
      // Apply autoslice for large quantities so SL orders don't fail
      orderPayload = withKiteAutoslice(orderPayload);

      addApiLog("request", "/api/orders/place", {
        purpose: `bracket_${label}`,
        entryOrderId,
        orderPayload,
      });
      logFn(
        entryOrderId,
        `Placing ${label} order at ₹${price.toFixed(2)}`,
        "info",
      );

      const res = await fetch(`${API_URL}/api/orders/place`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(orderPayload),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || `${label} order placement failed`);
      }

      const result = await res.json();
      const orderIds = extractOrderIds(result.data);
      const kiteOrderId = orderIds[0];
      if (!kiteOrderId) {
        logFn(
          entryOrderId,
          `${label} order placed but no order ID returned`,
          "error",
        );
        return null;
      }
      logFn(
        entryOrderId,
        `${label} order placed. Kite ID: ${kiteOrderId}`,
        "success",
      );
      addApiLog("success", "/api/orders/place", {
        purpose: `bracket_${label}`,
        entryOrderId,
        kiteOrderId,
        result,
      });

      return {
        kiteOrderId,
        price,
        limitPrice: slLimitPrice,
      };
    } catch (err) {
      logFn(entryOrderId, `${label} order failed: ${err.message}`, "error");
      console.error(`Bracket ${label} order failed:`, err);
      return null;
    }
  };

  // Place stop-loss (SL) order at Kite exchange. Target is monitored client-side via LTP.
  const placeBracketOrders = async (
    entryOrderId,
    optionType,
    executionPrice,
    exitDelta,
    slDelta,
    tradingsymbol,
    quantity,
    source = "trading",
    placeSL = true,
  ) => {
    // Idempotent: if bracket orders already exist or are being placed for this entry, skip
    if (
      activeBracketOrders[entryOrderId] ||
      bracketPlacingRef.current[entryOrderId]
    ) {
      console.log(
        `Bracket orders already exist or placing for entry ${entryOrderId}, skipping`,
      );
      return;
    }
    bracketPlacingRef.current[entryOrderId] = true;
    const targetPrice = exitDelta > 0 ? executionPrice + exitDelta : null;
    // Clamp SL floor to the minimum exchange tick (0.05). Without this, a SL
    // delta larger than the entry price (e.g. default 16 on a <16 premium)
    // yields a negative stop loss that Kite rejects, leaving the position
    // unprotected. Flooring to 0.05 keeps the protective order placeable.
    const stopLossPrice = Math.max(0.05, executionPrice - slDelta);

    let slOrderId = null;
    let slPrice = null;
    let slLimitPrice = null;

    // Only place the SL order at Kite if placeSL is true (stop loss is enabled).
    // Target is monitored client-side via LTP because placing two SELL orders
    // (SL + LIMIT) simultaneously causes Kite RMS to think we're shorting when
    // we only hold BUY position, demanding 2x margin.
    if (placeSL) {
      const slResult = await _placeBracketSellOrder(
        entryOrderId,
        {
          optionType,
          executionPrice,
          exitPrice: stopLossPrice,
          stopLossPrice,
          source,
        },
        "stop loss",
        addAutoStopLossLog,
        tradingsymbol,
        quantity,
      );

      if (!slResult?.kiteOrderId) {
        addAutoStopLossLog(
          entryOrderId,
          `Stop Loss: ₹${stopLossPrice.toFixed(2)} (FAILED — position is unprotected)`,
          "error",
        );
        toast.error(`${optionType} stop-loss failed. Position is unprotected.`);
        // Fall through to set up target-only bracket if target is enabled
      } else {
        slOrderId = slResult.kiteOrderId;
        slPrice = slResult.price;
        slLimitPrice = slResult.limitPrice;

        // SL placed successfully — clear the retry info
        setActiveAutoStopLosses((prev) => {
          const next = { ...prev };
          delete next[entryOrderId];
          return next;
        });
      }
    }

    delete bracketPlacingRef.current[entryOrderId];

    // If neither SL nor target is set, nothing to monitor
    if (!targetPrice && !slOrderId) {
      return;
    }

    setActiveBracketOrders((prev) => ({
      ...prev,
      [entryOrderId]: {
        slOrderId,
        slPrice,
        slLimitPrice,
        targetOrderId: null, // Target monitored client-side
        targetPrice,
        optionType,
        tradingsymbol,
        quantity,
        exchange: fnoExchange,
        source,
        entryPrice: executionPrice,
        trailLastLevel: executionPrice,
      },
    }));

    if (targetPrice) {
      addAutoExitLog(
        entryOrderId,
        `Target: ₹${targetPrice.toFixed(2)} (LTP-monitored)`,
        "info",
      );
    }
    if (slOrderId) {
      addAutoStopLossLog(
        entryOrderId,
        `Stop Loss: ₹${stopLossPrice.toFixed(2)} (PLACED)`,
        "success",
      );
    }
    const parts = [];
    if (slOrderId) parts.push("stop-loss placed");
    if (targetPrice) parts.push(`Target: ₹${targetPrice.toFixed(2)}`);
    toast.success(`${optionType} ${parts.join(". ")}`);
    if (slOrderId) playEventSound("slPlaced");
  };

  // Confirm a delta change and sync to existing bracket orders
  const confirmExitDelta = () => {
    const delta = parseFloat(pendingExitDelta);
    if (!Number.isFinite(delta) || delta <= 0) return;
    setAutoExitValue(pendingExitDelta);
    setPendingExitDelta(null);

    // Sync target prices for all active bracket orders
    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const entryOrderId of Object.keys(next)) {
        const b = next[entryOrderId];
        if (!b) continue;
        const newTarget = b.entryPrice + delta;
        if (Math.abs(newTarget - b.targetPrice) > 0.01) {
          next[entryOrderId] = { ...b, targetPrice: newTarget };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    toast.success(`Target delta updated to ₹${delta}`);
  };

  const confirmSlDelta = () => {
    const delta = parseFloat(pendingSlDelta);
    if (!Number.isFinite(delta)) return;
    setAutoStopLossValue(pendingSlDelta);
    setPendingSlDelta(null);

    // Sync stop-loss prices for all active bracket orders (local + Kite)
    const current = activeBracketOrdersRef.current;
    const ids = Object.keys(current);
    for (const entryOrderId of ids) {
      const b = current[entryOrderId];
      if (!b) continue;
      const newSl = safeTradingEnabled ? b.entryPrice : b.entryPrice - delta;
      if (b.slOrderId) {
        modifyBracketOrder(entryOrderId, "stoploss", newSl);
      }
    }
    toast.success(`Stop loss delta updated to ₹${delta}`);
  };

  const resetAutoExit = () => {
    setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
    setPendingExitDelta(null);
    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      for (const entryOrderId of Object.keys(next)) {
        const bracket = next[entryOrderId];
        if (bracket) {
          next[entryOrderId] = {
            ...bracket,
            targetPrice: bracket.entryPrice + AUTO_EXIT_DEFAULT_VALUE,
          };
        }
      }
      return next;
    });
    toast.success(`Target delta reset to ₹${AUTO_EXIT_DEFAULT_VALUE}`);
  };

  const resetAutoStopLoss = () => {
    setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
    setPendingSlDelta(null);
    const current = activeBracketOrdersRef.current;
    for (const entryOrderId of Object.keys(current)) {
      const bracket = current[entryOrderId];
      if (!bracket) continue;
      const newSl = bracket.entryPrice - AUTO_STOP_LOSS_DEFAULT_VALUE;
      if (bracket.slOrderId) {
        modifyBracketOrder(entryOrderId, "stoploss", newSl);
      }
    }
    toast.success(`Stop loss delta reset to ₹${AUTO_STOP_LOSS_DEFAULT_VALUE}`);
  };

  const cancelPendingDelta = (type) => {
    if (type === "exit") setPendingExitDelta(null);
    else setPendingSlDelta(null);
  };

  // Expiry tab: confirm a delta change and sync to existing bracket orders
  const confirmExpiryExitDelta = () => {
    const delta = parseFloat(expiryPendingExitDelta);
    if (!Number.isFinite(delta) || delta <= 0) return;
    setExpiryAutoExitValue(expiryPendingExitDelta);
    setExpiryPendingExitDelta(null);
    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const entryOrderId of Object.keys(next)) {
        const b = next[entryOrderId];
        if (!b || b.source !== "expiry") continue;
        const newTarget = b.entryPrice + delta;
        if (Math.abs(newTarget - b.targetPrice) > 0.01) {
          next[entryOrderId] = { ...b, targetPrice: newTarget };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    toast.success(`Expiry target delta updated to ₹${delta}`);
  };

  const confirmExpirySlDelta = () => {
    const delta = parseFloat(expiryPendingSlDelta);
    if (!Number.isFinite(delta)) return;
    setExpiryAutoStopLossValue(expiryPendingSlDelta);
    setExpiryPendingSlDelta(null);
    const current = activeBracketOrdersRef.current;
    const ids = Object.keys(current);
    for (const entryOrderId of ids) {
      const b = current[entryOrderId];
      if (!b || b.source !== "expiry") continue;
      const newSl = b.entryPrice - delta;
      if (b.slOrderId) {
        modifyBracketOrder(entryOrderId, "stoploss", newSl);
      }
    }
    toast.success(`Expiry stop loss delta updated to ₹${delta}`);
  };

  const resetExpiryAutoExit = () => {
    setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
    setExpiryPendingExitDelta(null);
    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      for (const entryOrderId of Object.keys(next)) {
        const bracket = next[entryOrderId];
        if (bracket && bracket.source === "expiry") {
          next[entryOrderId] = {
            ...bracket,
            targetPrice: bracket.entryPrice + EXPIRY_AUTO_EXIT_DEFAULT,
          };
        }
      }
      return next;
    });
    toast.success(`Expiry target delta reset to ₹${EXPIRY_AUTO_EXIT_DEFAULT}`);
  };

  const resetExpiryAutoStopLoss = () => {
    setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
    setExpiryPendingSlDelta(null);
    const current = activeBracketOrdersRef.current;
    for (const entryOrderId of Object.keys(current)) {
      const bracket = current[entryOrderId];
      if (!bracket || bracket.source !== "expiry") continue;
      const newSl = bracket.entryPrice - EXPIRY_AUTO_SL_DEFAULT;
      if (bracket.slOrderId) {
        modifyBracketOrder(entryOrderId, "stoploss", newSl);
      }
    }
    toast.success(`Expiry stop loss delta reset to ₹${EXPIRY_AUTO_SL_DEFAULT}`);
  };

  // Legacy-compatible wrappers (called from order placement code)
  const setupAutoExit = (
    entryOrderId,
    optionType,
    executionPrice,
    exitPrice,
    tradingsymbol,
    quantity,
    source,
  ) => {
    // Only compute slDelta if auto stop loss is actually enabled; otherwise
    // we don't want to place an SL order in the bracket.
    const autoSlEnabledForSource =
      source === "expiry" ? expiryAutoStopLossEnabled : autoStopLossEnabled;
    const slDelta = autoSlEnabledForSource
      ? source === "expiry"
        ? parseFloat(expiryAutoStopLossValue) || EXPIRY_AUTO_SL_DEFAULT
        : parseFloat(autoStopLossValue) || AUTO_STOP_LOSS_DEFAULT_VALUE
      : 0;
    const exitDelta = exitPrice - executionPrice;
    placeBracketOrders(
      entryOrderId,
      optionType,
      executionPrice,
      exitDelta,
      slDelta,
      tradingsymbol,
      quantity,
      source,
      autoSlEnabledForSource,
    );
  };

  const setupAutoStopLoss = (
    entryOrderId,
    optionType,
    executionPrice,
    stopLossPrice,
    tradingsymbol,
    quantity,
    source,
  ) => {
    // Safe trading: override SL to exact entry price (exit at break-even or profit)
    const effectiveStopLoss = safeTradingEnabled
      ? executionPrice
      : stopLossPrice;
    // Only compute exitDelta if auto exit is actually enabled; otherwise
    // we don't want to set a targetPrice in the bracket order.
    const autoExitEnabledForSource =
      source === "expiry" ? expiryAutoExitEnabled : autoExitEnabled;
    const exitDelta = autoExitEnabledForSource
      ? source === "expiry"
        ? parseFloat(expiryAutoExitValue) || EXPIRY_AUTO_EXIT_DEFAULT
        : parseFloat(autoExitValue) || AUTO_EXIT_DEFAULT_VALUE
      : 0;
    // Store params so user can retry SL placement if it fails
    setActiveAutoStopLosses((prev) => ({
      ...prev,
      [entryOrderId]: {
        entryOrderId,
        optionType,
        executionPrice,
        stopLossPrice: effectiveStopLoss,
        exitDelta,
        tradingsymbol,
        quantity,
        source,
      },
    }));
    const slDelta = executionPrice - effectiveStopLoss;
    placeBracketOrders(
      entryOrderId,
      optionType,
      executionPrice,
      exitDelta,
      slDelta,
      tradingsymbol,
      quantity,
      source,
    );
  };

  // Cancel a single bracket order by Kite orderId
  const _cancelKiteOrder = async (kiteOrderId, label) => {
    if (!kiteOrderId) return true;
    try {
      const authHeaders = getAuthHeaders();
      if (!authHeaders) throw new Error("Not authenticated");

      const res = await fetch(
        `${API_URL}/api/orders/regular/${encodeURIComponent(kiteOrderId)}`,
        {
          method: "DELETE",
          headers: authHeaders,
        },
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        // If already filled/cancelled, that's fine.
        if (
          errData.message?.includes("not found") ||
          errData.message?.includes("cannot be cancelled")
        ) {
          return true;
        }
        console.warn(
          `Failed to cancel ${label} order ${kiteOrderId}:`,
          errData,
        );
        return false;
      }
      return true;
    } catch (err) {
      console.warn(`Error cancelling ${label} order ${kiteOrderId}:`, err);
      return false;
    }
  };

  const cancelBracketOrders = async (entryOrderId) => {
    const bracket = activeBracketOrders[entryOrderId];
    if (!bracket) return;

    if (bracket.slOrderId)
      await _cancelKiteOrder(bracket.slOrderId, "stop loss");

    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      delete next[entryOrderId];
      return next;
    });
    delete bracketPlacingRef.current[entryOrderId];

    addAutoExitLog(entryOrderId, "Bracket orders cancelled", "info");
    addAutoStopLossLog(entryOrderId, "Stop loss order cancelled", "info");
    toast("Bracket orders cancelled");
  };

  const cancelAllTargetPrice = () => {
    const ids = Object.keys(activeBracketOrdersRef.current);
    if (ids.length === 0) return;
    setActiveBracketOrders((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        if (next[id]) next[id] = { ...next[id], targetPrice: null };
      }
      return next;
    });
    setAutoExitEnabled(false);
    toast("Target monitoring cancelled");
  };

  const cancelAllStopLoss = async () => {
    const ids = Object.keys(activeBracketOrdersRef.current);
    if (ids.length === 0) return;

    let cancelledCount = 0;
    await Promise.all(
      ids.map(async (id) => {
        const bracket = activeBracketOrdersRef.current[id];
        if (!bracket || !bracket.slOrderId) return;
        await _cancelKiteOrder(bracket.slOrderId, "stop loss");
        cancelledCount += 1;
        addAutoStopLossLog(id, "Stop loss order cancelled at Kite", "info");
        setActiveBracketOrders((prev) => {
          if (!prev[id]) return prev;
          return { ...prev, [id]: { ...prev[id], slOrderId: null } };
        });
      }),
    );

    toast(
      cancelledCount > 0
        ? `Cancelled ${cancelledCount} stop-loss order${cancelledCount === 1 ? "" : "s"}`
        : "No stop-loss orders to cancel",
    );
  };

  const getChartContext = () => {
    const token =
      chartOption === "ce"
        ? atmOptions?.ce?.instrument_token
        : atmOptions?.pe?.instrument_token;
    return token
      ? `${indexUnderlying}:${chartOption}:${token}:${chartInterval}`
      : null;
  };

  const getIstDateTime = () => {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return {
      today: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`,
      now: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())} ${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}`,
    };
  };

  const fetchHistoricalData = useCallback(
    async (optionType, token) => {
      if (!token) return;
      const requestId = ++chartRequestRef.current[optionType];
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");
      if (!storedApiKey || !accessToken) return;

      const ist = getIstDateTime();
      const from = `${ist.today} 09:15:00`;

      try {
        const resp = await fetch(
          `${API_URL}/api/historical/${chartInterval}?instrument_token=${token}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(ist.now)}`,
          {
            headers: {
              Authorization: `token ${storedApiKey}:${accessToken}`,
            },
          },
        );
        if (!resp.ok) {
          throw new Error(`Historical data request failed with ${resp.status}`);
        }
        const json = await resp.json();
        if (requestId !== chartRequestRef.current[optionType]) return;
        if (json.status === "success" && json.data?.candles) {
          const { candles, volumes } = normalizeCandles(json.data.candles);
          if (optionType === "ce") {
            setChartDataCE(candles);
            setChartVolumeCE(volumes);
          } else {
            setChartDataPE(candles);
            setChartVolumePE(volumes);
          }
        }
      } catch (err) {
        console.error("Historical data fetch failed:", err);
      }
    },
    [chartInterval],
  );

  // --- Auto-trail helper: compute new SL/target/trailLastLevel when LTP moves past trail trigger ---
  const computeTrailUpdate = (bracket, ltp, trailValue) => {
    if (!bracket.trailLastLevel || !bracket.slPrice || !bracket.targetPrice || !bracket.entryPrice) {
      return null;
    }
    const nextTrigger = bracket.trailLastLevel + Number(trailValue);
    if (ltp < nextTrigger) return null;

    let steps = 0;
    let currentLastLevel = bracket.trailLastLevel;
    while (ltp >= currentLastLevel + Number(trailValue)) {
      currentLastLevel += Number(trailValue);
      steps++;
    }
    const totalShift = steps * Number(trailValue);

    return {
      newSl: bracket.slPrice + totalShift,
      newTarget: bracket.targetPrice + totalShift,
      newTrailLastLevel: currentLastLevel,
      steps,
    };
  };

  // --- Bracket order status polling (SL via Kite, target via LTP) ---
  // Uses setTimeout loop to avoid stale closure issues with setInterval
  useEffect(() => {
    if (Object.keys(activeBracketOrders).length === 0) return;

    let timeoutId;
    const poll = async () => {
      const current = activeBracketOrdersRef.current;
      const ids = Object.keys(current);
      if (ids.length === 0) return;

      for (const entryOrderId of ids) {
        const bracket = current[entryOrderId];
        if (!bracket) continue;

        try {
          let hit = bracket.targetExitOrderId ? "target" : null;
          // Realized fill of the closing order, used for straddle breakeven.
          let exitFill = null;

          // 1. Check SL-M at Kite
          if (!hit && bracket.slOrderId) {
            const slStatus = await fetchOrderStatus(bracket.slOrderId);
            if (slStatus?.status === "COMPLETE") {
              hit = "sl";
              exitFill = slStatus.average_price ?? null;
            }
          }

          // 2. Extract LTP for target check and trail logic
          let ltp = null;
          if (!hit) {
            const md = marketDataRef.current;
            const depthMap =
              bracket.source === "expiry"
                ? md.expiryMarketDepth
                : md.marketDepth;
            const depth = depthMap?.[bracket.optionType.toLowerCase()];
            const option =
              bracket.optionType === "CE"
                ? bracket.source === "expiry"
                  ? md.expiryCeOption
                  : md.atmOptions?.ce
                : bracket.source === "expiry"
                  ? md.expiryPeOption
                  : md.atmOptions?.pe;

            ltp =
              option?.last_price ??
              depth?.last_price ??
              depth?.sell?.[0]?.price;
          }

          // 2.5 Auto-trail: ratchet SL and target when LTP moves past trail trigger
          const trailSourceExitEnabled =
            bracket.source === "expiry"
              ? expiryAutoExitEnabledRef.current
              : autoExitEnabledRef.current;
          const trailSourceSlEnabled =
            bracket.source === "expiry"
              ? expiryAutoStopLossEnabledRef.current
              : autoStopLossEnabledRef.current;
          if (
            !hit &&
            ltp &&
            autoTrailEnabledRef.current &&
            trailSourceExitEnabled &&
            trailSourceSlEnabled &&
            bracket.slOrderId &&
            bracket.targetPrice
          ) {
            const trailUpdate = computeTrailUpdate(
              bracket,
              ltp,
              autoTrailValueRef.current,
            );
            if (trailUpdate) {
              const newSlRounded = roundToTick2(trailUpdate.newSl);
              modifyBracketOrder(
                entryOrderId,
                "stoploss",
                newSlRounded,
              );

              setActiveBracketOrders((prev) => {
                const next = { ...prev };
                if (next[entryOrderId]) {
                  next[entryOrderId] = {
                    ...next[entryOrderId],
                    targetPrice: Number(trailUpdate.newTarget.toFixed(2)),
                    trailLastLevel: trailUpdate.newTrailLastLevel,
                  };
                }
                return next;
              });

              // Sync ref immediately so subsequent brackets in same poll see fresh values
              const limitOffset = bracket.source === "expiry" ? 1 : STOP_LOSS_LIMIT_OFFSET;
              activeBracketOrdersRef.current = {
                ...activeBracketOrdersRef.current,
                [entryOrderId]: {
                  ...activeBracketOrdersRef.current[entryOrderId],
                  slPrice: newSlRounded,
                  slLimitPrice: roundToTick2(newSlRounded - limitOffset),
                  targetPrice: Number(trailUpdate.newTarget.toFixed(2)),
                  trailLastLevel: trailUpdate.newTrailLastLevel,
                },
              };

              addAutoExitLog(
                entryOrderId,
                `Trail: ${trailUpdate.steps} step(s) → SL: ₹${trailUpdate.newSl.toFixed(2)}, Target: ₹${trailUpdate.newTarget.toFixed(2)}`,
                "info",
              );

              // Update displayed autoExitValue to reflect new delta
              const newDelta = Number(trailUpdate.newTarget) - bracket.entryPrice;
              if (bracket.source === "expiry") {
                setExpiryAutoExitValue(newDelta.toFixed(1));
              } else {
                setAutoExitValue(newDelta.toFixed(1));
              }
            }
          }

          // 2.6 Check target via LTP
          if (!hit && ltp && bracket.targetPrice && ltp >= bracket.targetPrice) {
            hit = "target";
          }

          if (hit) {
            if (hit === "target") {
              // A target is detected from LTP, so keep the position open until
              // Kite confirms that the protective order is cancelled and the
              // closing market order is COMPLETE.
              if (!bracket.targetExitOrderId) {
                if (
                  bracket.slOrderId &&
                  !(await _cancelKiteOrder(bracket.slOrderId, "stop loss"))
                ) {
                  addAutoExitLog(
                    entryOrderId,
                    "Could not cancel stop loss; target close will retry.",
                    "warning",
                  );
                  continue;
                }

                const exitOrderId = await _doMarketSell(bracket);
                if (!exitOrderId) {
                  addAutoExitLog(
                    entryOrderId,
                    "Target close order was not accepted; will retry.",
                    "error",
                  );
                  continue;
                }

                setActiveBracketOrders((prev) => ({
                  ...prev,
                  [entryOrderId]: {
                    ...prev[entryOrderId],
                    slOrderId: null,
                    targetPrice: null,
                    targetExitOrderId: exitOrderId,
                  },
                }));
                addAutoExitLog(
                  entryOrderId,
                  `Target close order placed. Kite ID: ${exitOrderId}. Waiting for completion.`,
                  "info",
                );
                continue;
              }

              const exitStatus = await fetchOrderStatus(
                bracket.targetExitOrderId,
              );
              if (exitStatus?.status !== "COMPLETE") {
                continue;
              }
              exitFill = exitStatus.average_price ?? exitFill;
            }

            // Clear position only after the SL or target exit is confirmed COMPLETE.
            const posFn =
              bracket.optionType === "CE"
                ? bracket.source === "expiry"
                  ? setExpiryCePosition
                  : setCePosition
                : bracket.source === "expiry"
                  ? setExpiryPePosition
                  : setPePosition;
            posFn(null);

            recordStraddleLegExit(bracket.source, bracket.optionType, exitFill);

            setActiveBracketOrders((prev) => {
              const next = { ...prev };
              delete next[entryOrderId];
              return next;
            });
            delete bracketPlacingRef.current[entryOrderId];

            // Clean up auto stop loss retry info
            setActiveAutoStopLosses((prev) => {
              const next = { ...prev };
              delete next[entryOrderId];
              return next;
            });

            // Reset auto exit/stop-loss values to defaults when position closes
            if (bracket.source === "expiry") {
              setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
              setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
            } else {
              setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
              setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
            }

            if (hit === "sl") {
              addAutoStopLossLog(
                entryOrderId,
                "Stop loss hit! Position closed.",
                "success",
              );
              toast.success(
                `${bracket.optionType} Stop loss hit — position closed`,
              );
              playEventSound("slHit");
            } else {
              addAutoExitLog(
                entryOrderId,
                "Target reached and closing order completed. Position closed.",
                "success",
              );
              toast.success(
                `${bracket.optionType} Target reached — position closed`,
              );
              playEventSound("targetHit");
            }

            // Trigger inverse: if enabled, buy opposite option.
            // Add a small delay to let the broker fully process the exit
            // and release margin before placing the inverse buy.
            // Suppressed while a Jev flip is running — the flip owns the entry.
            if (
              !jevFlipActiveRef.current &&
              triggerInverseEnabledRef.current &&
              (bracket.source === "trading" || bracket.source === "expiry")
            ) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              placeInverseBuyOrder(
                bracket.optionType,
                bracket.quantity,
                bracket.source,
              );
            }

            setStats((prev) => ({
              ...prev,
              totalOrders: prev.totalOrders + 1,
              sellOrders: prev.sellOrders + 1,
              totalQuantity: prev.totalQuantity + bracket.quantity,
            }));
          }
        } catch (err) {
          // Silent - will retry on next poll
        }
      }
      timeoutId = setTimeout(poll, 3000);
    };

    timeoutId = setTimeout(poll, 3000);
    return () => clearTimeout(timeoutId);
  }, [activeBracketOrders]); // Only re-create when bracket orders change

  // Place a MARKET sell to close position when target is hit via LTP
  const _doMarketSell = async (bracket) => {
    try {
      const authHeaders = getAuthHeaders();
      if (!authHeaders) return;

      const orderData = withKiteAutoslice({
        tradingsymbol: bracket.tradingsymbol,
        exchange: fnoExchange,
        transaction_type: "SELL",
        order_type: "MARKET",
        quantity: bracket.quantity,
        product: "NRML",
        validity: "DAY",
      });

      const res = await fetch(`${API_URL}/api/orders/place`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(orderData),
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(
          errorData.message || errorData.error || "Market sell failed",
        );
      }

      const result = await res.json();
      const exitOrderId = result.data?.order_id;
      if (!exitOrderId) {
        throw new Error("Market sell response did not include an order ID");
      }
      addAutoExitLog(
        bracket.optionType,
        `Market sell placed for target: ${exitOrderId}`,
        "success",
      );
      return exitOrderId;
    } catch (err) {
      console.error("Market sell on target failed:", err);
      return null;
    }
  };

  const fetchOrderStatus = async (kiteOrderId) => {
    try {
      const authHeaders = getAuthHeaders();
      if (!authHeaders) return null;
      const res = await fetch(
        `${API_URL}/api/orders/${encodeURIComponent(kiteOrderId)}`,
        {
          headers: authHeaders,
        },
      );
      if (!res.ok) return null;
      const data = await res.json();
      // API returns last status entry from order history array
      const statuses = data?.data;
      if (Array.isArray(statuses) && statuses.length > 0) {
        const latest = statuses[statuses.length - 1];
        return { status: latest.status, average_price: latest.average_price };
      }
      return data?.data || null;
    } catch {
      return null;
    }
  };

  // --- Modify a bracket order ---
  const modifyBracketOrder = async (entryOrderId, type, newPrice) => {
    const bracket = activeBracketOrders[entryOrderId];
    if (!bracket) return;

    if (type === "target") {
      // Target is LTP-monitored — just update local state, no Kite order to modify
      setActiveBracketOrders((prev) => ({
        ...prev,
        [entryOrderId]: { ...prev[entryOrderId], targetPrice: newPrice },
      }));
      // Clear any in-flight edit so display reflects the new price
      setEditingPrice((prev) => {
        const next = { ...prev };
        delete next[`${entryOrderId}-${type}`];
        return next;
      });
      addAutoExitLog(
        entryOrderId,
        `Target updated to ₹${newPrice.toFixed(2)}`,
        "success",
      );
      toast.success(`Target updated to ₹${newPrice.toFixed(2)}`);
      return;
    }

    // Stop-loss: modify SL order at Kite
    const orderId = bracket.slOrderId;
    if (!orderId) return;

    try {
      const authHeaders = getAuthHeaders();
      if (!authHeaders) throw new Error("Not authenticated");

      const body = {};
      let slLimitPrice = null;
      if (type === "target") {
        body.price = newPrice;
      } else {
        const offset = bracket.source === "expiry" ? 1 : STOP_LOSS_LIMIT_OFFSET;
        const triggerPrice = roundToTick2(newPrice);
        slLimitPrice = roundToTick2(triggerPrice - offset);
        if (slLimitPrice < 0.05 || triggerPrice < 0.05) {
          throw new Error("Stop-loss prices cannot go below ₹0.05");
        }
        // Limit must stay below trigger; if offset rounds them equal, nudge limit down one tick
        if (slLimitPrice >= triggerPrice) {
          slLimitPrice = roundToTick2(triggerPrice - 0.05);
        }
        body.order_type = "SL";
        body.trigger_price = triggerPrice;
        body.price = slLimitPrice;
      }

      const res = await fetch(
        `${API_URL}/api/orders/regular/${encodeURIComponent(orderId)}`,
        {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify(body),
        },
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || "Modification failed");
      }

      // Update local state
      setActiveBracketOrders((prev) => ({
        ...prev,
        [entryOrderId]: {
          ...prev[entryOrderId],
          ...(type === "target"
            ? { targetPrice: newPrice }
            : {
                slPrice: newPrice,
                slLimitPrice,
              }),
        },
      }));

      // Clear any in-flight edit so display reflects the new price
      setEditingPrice((prev) => {
        const next = { ...prev };
        delete next[`${entryOrderId}-${type}`];
        return next;
      });

      if (type === "target") {
        addAutoExitLog(
          entryOrderId,
          `Target updated to ₹${newPrice.toFixed(2)}`,
          "success",
        );
        toast.success(`Target updated to ₹${newPrice.toFixed(2)}`);
      } else {
        addAutoStopLossLog(
          entryOrderId,
          `Stop loss updated to ₹${newPrice.toFixed(2)}`,
          "success",
        );
        toast.success(`Stop loss updated to ₹${newPrice.toFixed(2)}`);
      }
    } catch (err) {
      toast.error(`Update failed: ${err.message}`);
      console.error("Modify order error:", err);
    }
  };

  // Retry placing stop loss for a position that has no active SL
  const retryPlaceStopLoss = (entryOrderId) => {
    const info = activeAutoStopLosses[entryOrderId];
    if (!info) return;
    const { optionType, executionPrice, stopLossPrice, exitDelta, tradingsymbol, quantity, source } = info;
    const slDelta = executionPrice - stopLossPrice;
    placeBracketOrders(
      entryOrderId,
      optionType,
      executionPrice,
      exitDelta,
      slDelta,
      tradingsymbol,
      quantity,
      source,
    );
  };

  // Place limit buy for opposite option using market depth (auto market price style).
  // CE sell -> buy PE, PE sell -> buy CE. Uses the selected option's ask depth + increment.
  const placeInverseBuyOrder = async (soldOptionType, quantity, orderContext = "trading") => {
    if (straddleCloseActiveRef.current) return;
    const inverseOptionType = soldOptionType === "CE" ? "PE" : "CE";

    const isExpiry = orderContext === "expiry";
    const inversePosition = isExpiry
      ? (inverseOptionType === "CE" ? expiryCePosition : expiryPePosition)
      : (inverseOptionType === "CE" ? cePosition : pePosition);

    if (inversePosition) {
      toast("Trigger inverse skipped: opposite leg already has position", {
        icon: "⚠️",
      });
      return;
    }

    const option = isExpiry
      ? (inverseOptionType === "CE" ? expiryCeOption : expiryPeOption)
      : (inverseOptionType === "CE" ? atmOptions.ce : atmOptions.pe);
    if (!option) {
      toast.error(
        `${inverseOptionType} option not loaded. Cannot trigger inverse buy.`,
      );
      return;
    }

    const round2 = (n) => Math.round(n * 100) / 100;

    // Helper to compute limit price from current market depth.
    const computeLimitPrice = () => {
      const depthSource = isExpiry ? expiryMarketDepth : marketDepth;
      const depth = inverseOptionType === "CE" ? depthSource?.ce : depthSource?.pe;
      const asks = depth?.depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];
      const inc = Number(autoMarketIncrement) || 0;
      if (asks.length > 0) {
        return round2(asks[asks.length - 1] + inc);
      } else if (option.last_price != null && Number.isFinite(option.last_price)) {
        return round2(option.last_price + inc);
      }
      return null;
    };

    const storedApiKey = localStorage.getItem("kite_api_key");
    const accessToken = localStorage.getItem("kite_access_token");
    if (!storedApiKey || !accessToken) {
      toast.error("Not authenticated");
      return;
    }

    const MAX_ATTEMPTS = 3;
    const RETRY_DELAYS = [800, 2000, 4000]; // ms backoff

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        // Wait before retry — gives broker time to release margin / price to settle
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS[attempt - 1]));
      }

      const limitPrice = computeLimitPrice();
      if (limitPrice == null) {
        toast.error(
          `Cannot determine price for ${inverseOptionType}. No depth or LTP available.`,
        );
        return;
      }

      const orderData = withKiteAutoslice({
        tradingsymbol: option.tradingsymbol,
        exchange: fnoExchange,
        transaction_type: "BUY",
        order_type: "LIMIT",
        price: limitPrice,
        quantity: quantity,
        product: "NRML",
        validity: "DAY",
      });

      try {
        addApiLog("request", "/api/orders/place", {
          orderData,
          purpose: "trigger_inverse",
          attempt: attempt + 1,
        });
        toast.loading(
          `Trigger inverse: Buying ${inverseOptionType} @ ₹${limitPrice.toFixed(2)}${attempt > 0 ? ` (retry ${attempt})` : ""}...`,
          { duration: 2000 },
        );

        const response = await fetch(`${API_URL}/api/orders/place`, {
          method: "POST",
          headers: {
            Authorization: `token ${storedApiKey}:${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(orderData),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const errorMsg = errorData.message || errorData.error || "Order placement failed";
          const lowerMsg = errorMsg.toLowerCase();

          // Retry on transient margin/balance errors
          if (
            attempt < MAX_ATTEMPTS - 1 &&
            (lowerMsg.includes("margin") ||
              lowerMsg.includes("insufficient") ||
              lowerMsg.includes("balance") ||
              lowerMsg.includes("funds"))
          ) {
            console.warn(
              `Trigger inverse attempt ${attempt + 1} failed with margin error, retrying...`,
              errorMsg,
            );
            continue;
          }
          throw new Error(errorMsg);
        }

        const result = await response.json();
        addApiLog("success", "/api/orders/place", { orderData, result });
        const kiteOrderId = result.data?.order_id;
        if (!kiteOrderId) {
          throw new Error("Order placed but no order ID returned");
        }

        // Wait briefly then check if the limit order filled
        await new Promise((resolve) => setTimeout(resolve, 800));
        const fillStatus = await fetchOrderStatus(kiteOrderId);

        if (fillStatus?.status === "COMPLETE") {
          // Order filled — set position and proceed
          const entryPrice = result.data.average_price || option.last_price;
          const setPosition = isExpiry
            ? (inverseOptionType === "CE" ? setExpiryCePosition : setExpiryPePosition)
            : (inverseOptionType === "CE" ? setCePosition : setPePosition);
          setPosition({
            order_id: kiteOrderId,
            tradingsymbol: option.tradingsymbol,
            instrument_token: option.instrument_token,
            quantity: quantity,
            entryPrice: entryPrice,
            openedAt: Date.now(),
          });

          setOrders((prev) => [
            {
              id: kiteOrderId,
              type: "buy",
              optionType: inverseOptionType,
              tradingsymbol: option.tradingsymbol,
              timestamp: new Date().toLocaleTimeString(),
              quantity: quantity,
              strike: option.strike,
              ltp: option.last_price,
              orderType: "LIMIT",
              limitPrice: limitPrice,
              status: "PLACED",
            },
            ...prev,
          ]);

          setStats((prev) => ({
            totalOrders: prev.totalOrders + 1,
            buyOrders: prev.buyOrders + 1,
            sellOrders: prev.sellOrders,
            totalQuantity: prev.totalQuantity + quantity,
          }));

          // Use the correct auto exit / stop loss settings per context.
          // Trigger inverse starts a fresh opposite trade, so always use the
          // default deltas rather than the current (possibly trade-updated) values.
          const shouldAutoExit = isExpiry
            ? expiryAutoExitEnabled && expiryAutoExitValue
            : autoExitEnabled && autoExitValue;
          const exitDelta = isExpiry
            ? EXPIRY_AUTO_EXIT_DEFAULT
            : AUTO_EXIT_DEFAULT_VALUE;
          const shouldAutoSl = isExpiry
            ? (expiryAutoStopLossEnabled && expiryAutoStopLossValue)
            : (autoStopLossEnabled && autoStopLossValue) || safeTradingEnabled;
          const slDelta = isExpiry
            ? EXPIRY_AUTO_SL_DEFAULT
            : AUTO_STOP_LOSS_DEFAULT_VALUE;

          if (shouldAutoExit) {
            setupAutoExit(
              kiteOrderId,
              inverseOptionType,
              entryPrice,
              entryPrice + exitDelta,
              option.tradingsymbol,
              quantity,
              orderContext,
            );
          }
          if (shouldAutoSl) {
            setupAutoStopLoss(
              kiteOrderId,
              inverseOptionType,
              entryPrice,
              entryPrice - slDelta,
              option.tradingsymbol,
              quantity,
              orderContext,
            );
          }

          toast.success(
            `Trigger inverse: ${inverseOptionType} bought @ ₹${limitPrice.toFixed(2)}. Order ID: ${kiteOrderId}${attempt > 0 ? ` (after ${attempt} retries)` : ""}`,
          );
          return;
        }

        // Limit order not filled yet — cancel it and retry with updated price if retries remain
        if (attempt < MAX_ATTEMPTS - 1) {
          console.warn(
            `Trigger inverse attempt ${attempt + 1}: limit order ${kiteOrderId} not filled (status: ${fillStatus?.status || "unknown"}), cancelling and retrying at updated price...`,
          );
          await _cancelKiteOrder(kiteOrderId, "trigger inverse unfilled").catch(() => {});
          continue;
        }

        // Last attempt: order placed but not filled — warn the user to check manually
        toast(
          `Trigger inverse: ${inverseOptionType} LIMIT order placed (${kiteOrderId}) @ ₹${limitPrice.toFixed(2)} but may not have filled. Check order status.`,
          { icon: "⚠️", duration: 6000 },
        );
        return;

      } catch (error) {
        console.error(`Trigger inverse buy attempt ${attempt + 1} failed:`, error);

        if (attempt < MAX_ATTEMPTS - 1) {
          // Retry on most errors (network, margin, etc.)
          continue;
        }

        // All retries exhausted
        toast.error(`Trigger inverse failed after ${MAX_ATTEMPTS} attempts: ${error.message}`);
        return;
      }
    }
  };

  // Refresh all orders and update positions based on actual order status
  const refreshOrdersAndPositions = async () => {
    if (!isLoggedIn) {
      toast.error("Please login first");
      return;
    }

    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        toast.error("Not authenticated");
        return;
      }

      addApiLog("request", "/api/orders", { purpose: "refresh_positions" });

      const response = await fetch(`${API_URL}/api/orders`, {
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
        },
      });

      if (!response.ok) {
        addApiLog("error", "/api/orders", {
          purpose: "refresh_positions",
          status: response.status,
          statusText: response.statusText,
        });
        throw new Error("Failed to fetch orders");
      }

      const data = await response.json();
      const orders = data.data || [];

      addApiLog("success", "/api/orders", {
        purpose: "refresh_positions",
        orderCount: orders.length,
        orders: orders,
      });

      // Check CE position
      if (cePosition && cePosition.order_id) {
        const ceOrder = orders.find((o) => o.order_id === cePosition.order_id);
        if (ceOrder && ceOrder.status !== "COMPLETE") {
          toast.warning(
            `CE Position Update: Order ${cePosition.order_id} is still ${ceOrder.status}. Position may not be valid yet.`,
          );
        }
      }

      // Check PE position
      if (pePosition && pePosition.order_id) {
        const peOrder = orders.find((o) => o.order_id === pePosition.order_id);
        if (peOrder && peOrder.status !== "COMPLETE") {
          toast.warning(
            `PE Position Update: Order ${pePosition.order_id} is still ${peOrder.status}. Position may not be valid yet.`,
          );
        }
      }

      toast.success("Order status refreshed successfully!");
    } catch (error) {
      console.error("Error refreshing orders:", error);
      toast.error(`Failed to refresh orders: ${error.message}`);
    }
  };

  // Place CE/PE order (orderContext: 'trading' = ATM tab, 'expiry' = Expiry Trading tab)
  const placeOptionOrder = async (optionType, orderContext = "trading") => {
    if (!isLoggedIn) {
      toast.error("Please login first");
      return;
    }

    const loadingKey = `${optionType.toLowerCase()}${orderContext === "expiry" ? "Expiry" : "Trading"}`;

    const source = orderContext;
    const option =
      orderContext === "expiry"
        ? optionType === "CE"
          ? expiryCeOption
          : expiryPeOption
        : optionType === "CE"
          ? atmOptions.ce
          : atmOptions.pe;
    const position =
      orderContext === "expiry"
        ? optionType === "CE"
          ? expiryCePosition
          : expiryPePosition
        : optionType === "CE"
          ? cePosition
          : pePosition;
    const setPosition =
      orderContext === "expiry"
        ? optionType === "CE"
          ? setExpiryCePosition
          : setExpiryPePosition
        : optionType === "CE"
          ? setCePosition
          : setPePosition;

    if (!option) {
      toast.error(
        orderContext === "expiry"
          ? `Select a ${optionType} strike first.`
          : `${optionType} option not loaded yet. Please wait or refresh ATM options.`,
      );
      return;
    }

    setOrderLoading((prev) => ({ ...prev, [loadingKey]: true }));

    // Determine transaction type based on position
    const transactionType = position ? "SELL" : "BUY";
    const quantity = parseInt(option.lot_size) * lotSize;

    // Cancel any active SL-M bracket order BEFORE selling, otherwise Kite rejects with margin error
    if (
      transactionType === "SELL" &&
      position?.order_id &&
      activeBracketOrders[position.order_id]
    ) {
      await cancelBracketOrders(position.order_id);
    }

    // Auto-select Auto Market Price for BUY entries so they fill near market instantly.
    // If the user typed a manual LIMIT price, respect it instead of overriding.
    const hasManualLimit =
      transactionType === "BUY" && orderType === "LIMIT" && !!limitPrice;
    const autoEnableAutoMarket =
      transactionType === "BUY" && !autoMarketPrice && !hasManualLimit;
    if (autoEnableAutoMarket) {
      setAutoMarketPrice(true);
      setOrderType("LIMIT");
    }

    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        toast.error("Not authenticated");
        return;
      }

      // Determine effective order type and price
      let effectiveOrderType = orderType;
      let effectivePrice = null;

      if (transactionType === "SELL") {
        // Quick exits: always sell at MARKET so the position closes instantly.
        effectiveOrderType = "MARKET";
      } else if (autoMarketPrice || autoEnableAutoMarket) {
        const depthMap =
          orderContext === "expiry" ? expiryMarketDepth : marketDepth;
        const depth =
          optionType === "CE" ? depthMap?.ce?.depth : depthMap?.pe?.depth;
        const inc = Number(autoMarketIncrement) || 0;
        const round2 = (n) => Math.round(n * 100) / 100;
        const asks =
          depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];
        if (asks.length > 0) {
          effectiveOrderType = "LIMIT";
          effectivePrice = round2(asks[asks.length - 1] + inc); // highest ask + inc
        } else {
          effectiveOrderType = "MARKET"; // no depth available → fall back to market buy
        }
      }

      // Validate limit price for LIMIT orders
      if (effectiveOrderType === "LIMIT" && !effectivePrice) {
        const price = parseFloat(limitPrice);
        if (!limitPrice || isNaN(price) || price <= 0) {
          toast.error("Please enter a valid price for LIMIT order");
          return;
        }
        effectivePrice = price;
      }

      const orderData = withKiteAutoslice({
        tradingsymbol: option.tradingsymbol,
        exchange: fnoExchange,
        transaction_type: transactionType,
        order_type: effectiveOrderType,
        quantity: quantity,
        product: "NRML",
        validity: "DAY",
      });

      // Add price for LIMIT orders
      if (effectiveOrderType === "LIMIT") {
        orderData.price = effectivePrice;
      }

      addApiLog("request", "/api/orders/place", { orderData });

      const response = await fetch(`${API_URL}/api/orders/place`, {
        method: "POST",
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(orderData),
      });

      if (!response.ok) {
        let errorData;
        try {
          errorData = await response.json();
        } catch (parseError) {
          errorData = { message: "Failed to parse error response" };
        }

        addApiLog("error", "/api/orders/place", {
          status: response.status,
          statusText: response.statusText,
          orderData,
          errorData,
        });

        throw new Error(
          errorData.message || errorData.error || "Order placement failed",
        );
      }

      const result = await response.json();
      addApiLog("success", "/api/orders/place", { orderData, result });

      // Extract order IDs (handles both single order and autoslice array response)
      const allOrderIds = extractOrderIds(result.data);
      const primaryOrderId = allOrderIds[0];
      const isAutosliced = allOrderIds.length > 1;

      // Create order entry for recent orders
      const newOrder = {
        id: primaryOrderId,
        type: transactionType.toLowerCase(),
        optionType: optionType,
        tradingsymbol: option.tradingsymbol,
        timestamp: new Date().toLocaleTimeString(),
        quantity: quantity,
        strike: option.strike,
        ltp: option.last_price,
        orderType: effectiveOrderType,
        limitPrice: effectiveOrderType === "LIMIT" ? effectivePrice : null,
        status: "PLACED",
      };

      setOrders((prev) => [newOrder, ...prev]);

      // Update stats
      setStats((prev) => ({
        totalOrders: prev.totalOrders + 1,
        buyOrders:
          transactionType === "BUY" ? prev.buyOrders + 1 : prev.buyOrders,
        sellOrders:
          transactionType === "SELL" ? prev.sellOrders + 1 : prev.sellOrders,
        totalQuantity: prev.totalQuantity + quantity,
      }));

      // Update position state based on order type
      if (transactionType === "BUY") {
        // For MARKET orders, position is established immediately
        if (effectiveOrderType === "MARKET") {
          // Wait for all slices to complete (handles both single orders and autoslice)
          const { totalFilledQuantity, averagePrice, results } =
            await waitForAllSlicesToComplete(allOrderIds);
          const anyCompleted = results.some(
            (r) => r?.status === "COMPLETE" && Number(r.average_price) > 0,
          );
          if (!anyCompleted || !averagePrice) {
            setPosition({
              order_id: primaryOrderId,
              tradingsymbol: option.tradingsymbol,
              instrument_token: option.instrument_token,
              quantity,
              entryPrice: option.last_price,
              openedAt: Date.now(),
              protectionStatus: "UNCONFIRMED",
              allSliceIds: isAutosliced ? allOrderIds : undefined,
            });
            toast.error(
              `${optionType} market order was placed, but its fill could not be confirmed. No protection was armed.${isAutosliced ? ` (${allOrderIds.length} slices)` : ""}`,
            );
            return;
          }
          const entryPrice = averagePrice;
          const effectiveQuantity = totalFilledQuantity || quantity;
          setPosition({
            order_id: primaryOrderId,
            tradingsymbol: option.tradingsymbol,
            instrument_token: option.instrument_token,
            quantity: effectiveQuantity,
            entryPrice: entryPrice,
            openedAt: Date.now(),
            allSliceIds: isAutosliced ? allOrderIds : undefined,
          });

          // Setup auto exit if enabled (use expiry-specific settings for expiry tab)
          const useExpiryExit =
            source === "expiry" && expiryAutoExitEnabled && expiryAutoExitValue;
          const useTradingExit =
            source !== "expiry" && autoExitEnabled && autoExitValue;
          if (useExpiryExit || useTradingExit) {
            const exitDelta =
              source === "expiry"
                ? parseFloat(expiryAutoExitValue)
                : parseFloat(autoExitValue);
            const executionPrice = entryPrice;
            const exitPrice = executionPrice + exitDelta;
            setupAutoExit(
              primaryOrderId,
              optionType,
              executionPrice,
              exitPrice,
              option.tradingsymbol,
              effectiveQuantity,
              source,
            );
          }
          // Setup auto stop loss if enabled (use expiry-specific settings for expiry tab)
          const useExpirySL =
            source === "expiry" &&
            expiryAutoStopLossEnabled &&
            expiryAutoStopLossValue;
          const useTradingSL =
            source !== "expiry" &&
            ((autoStopLossEnabled && autoStopLossValue) || safeTradingEnabled);
          if (useExpirySL || useTradingSL) {
            const slDelta =
              source === "expiry"
                ? parseFloat(expiryAutoStopLossValue)
                : parseFloat(autoStopLossValue);
            const executionPrice = entryPrice;
            const stopLossPrice = executionPrice - slDelta;
            setupAutoStopLoss(
              primaryOrderId,
              optionType,
              executionPrice,
              stopLossPrice,
              option.tradingsymbol,
              effectiveQuantity,
              source,
            );
          }

          toast.success(
            `${optionType} MARKET order placed successfully! Order ID: ${primaryOrderId}${isAutosliced ? ` (${allOrderIds.length} slices)` : ""}`,
          );
          playEventSound("buy");
        } else {
          // LIMIT order - check status and ask user to confirm
          toast.loading(
            `${optionType} LIMIT order placed! Checking status...`,
            { duration: 1500 },
          );

          // Wait a moment for order to potentially execute
          await new Promise((resolve) => setTimeout(resolve, 1500));

          const orderStatus = await checkOrderStatus(primaryOrderId);

          if (orderStatus) {
            const status = orderStatus.status;
            const isComplete = status === "COMPLETE";

            if (isComplete) {
              // Order was filled — check all slices for autoslice orders
              let entryPrice = orderStatus.average_price || effectivePrice;
              let effectiveQuantity = quantity;
              if (isAutosliced) {
                const { totalFilledQuantity, averagePrice } =
                  await waitForAllSlicesToComplete(allOrderIds);
                if (averagePrice) entryPrice = averagePrice;
                effectiveQuantity = totalFilledQuantity || quantity;
              }
              setPosition({
                order_id: primaryOrderId,
                tradingsymbol: option.tradingsymbol,
                instrument_token: option.instrument_token,
                quantity: effectiveQuantity,
                entryPrice: entryPrice,
                openedAt: Date.now(),
                allSliceIds: isAutosliced ? allOrderIds : undefined,
              });

              // Setup auto exit if enabled (use expiry-specific settings for expiry tab)
              const useExpiryExit2 =
                source === "expiry" &&
                expiryAutoExitEnabled &&
                expiryAutoExitValue;
              const useTradingExit2 =
                source !== "expiry" && autoExitEnabled && autoExitValue;
              if (useExpiryExit2 || useTradingExit2) {
                const exitDelta =
                  source === "expiry"
                    ? parseFloat(expiryAutoExitValue)
                    : parseFloat(autoExitValue);
                const executionPrice = entryPrice;
                const exitPrice = executionPrice + exitDelta;
                setupAutoExit(
                  primaryOrderId,
                  optionType,
                  executionPrice,
                  exitPrice,
                  option.tradingsymbol,
                  effectiveQuantity,
                  source,
                );
              }
              // Setup auto stop loss if enabled (use expiry-specific settings for expiry tab)
              const useExpirySL2 =
                source === "expiry" &&
                expiryAutoStopLossEnabled &&
                expiryAutoStopLossValue;
              const useTradingSL2 =
                source !== "expiry" &&
                ((autoStopLossEnabled && autoStopLossValue) ||
                  safeTradingEnabled);
              if (useExpirySL2 || useTradingSL2) {
                const slDelta =
                  source === "expiry"
                    ? parseFloat(expiryAutoStopLossValue)
                    : parseFloat(autoStopLossValue);
                const executionPrice = entryPrice;
                const stopLossPrice = executionPrice - slDelta;
                setupAutoStopLoss(
                  primaryOrderId,
                  optionType,
                  executionPrice,
                  stopLossPrice,
                  option.tradingsymbol,
                  effectiveQuantity,
                  source,
                );
              }

              toast.success(
                `${optionType} LIMIT order executed successfully! Status: ${status}. You can now sell this position.`,
              );
              playEventSound("buy");
            } else {
              // Order is pending - show custom modal
              return new Promise((resolve) => {
                setOrderConfirmData({
                  optionType,
                  orderId: primaryOrderId,
                  status,
                  transactionType: "BUY",
                  onConfirm: () => {
                    const entryPrice = effectivePrice; // Use limit price as execution price for pending orders
                    setPosition({
                      order_id: primaryOrderId,
                      tradingsymbol: option.tradingsymbol,
                      instrument_token: option.instrument_token,
                      quantity: quantity,
                      entryPrice: entryPrice,
                      openedAt: Date.now(),
                      allSliceIds: isAutosliced ? allOrderIds : undefined,
                    });

                    // Setup auto exit if enabled (use expiry-specific settings for expiry tab)
                    const useExpiryExit3 =
                      source === "expiry" &&
                      expiryAutoExitEnabled &&
                      expiryAutoExitValue;
                    const useTradingExit3 =
                      source !== "expiry" && autoExitEnabled && autoExitValue;
                    if (useExpiryExit3 || useTradingExit3) {
                      const exitDelta =
                        source === "expiry"
                          ? parseFloat(expiryAutoExitValue)
                          : parseFloat(autoExitValue);
                      const executionPrice = effectivePrice;
                      const exitPrice = executionPrice + exitDelta;
                      setupAutoExit(
                        primaryOrderId,
                        optionType,
                        executionPrice,
                        exitPrice,
                        option.tradingsymbol,
                        quantity,
                        source,
                      );
                    }
                    // Setup auto stop loss if enabled (use expiry-specific settings for expiry tab)
                    const useExpirySL3 =
                      source === "expiry" &&
                      expiryAutoStopLossEnabled &&
                      expiryAutoStopLossValue;
                    const useTradingSL3 =
                      source !== "expiry" &&
                      ((autoStopLossEnabled && autoStopLossValue) ||
                        safeTradingEnabled);
                    if (useExpirySL3 || useTradingSL3) {
                      const slDelta =
                        source === "expiry"
                          ? parseFloat(expiryAutoStopLossValue)
                          : parseFloat(autoStopLossValue);
                      const executionPrice = effectivePrice;
                      const stopLossPrice = executionPrice - slDelta;
                      setupAutoStopLoss(
                        primaryOrderId,
                        optionType,
                        executionPrice,
                        stopLossPrice,
                        option.tradingsymbol,
                        quantity,
                        source,
                      );
                    }

                    setShowOrderConfirmModal(false);
                    setOrderConfirmData(null);
                    toast.success(
                      `Position marked as open. Button is now "Sell ${optionType}".`,
                    );
                    playEventSound("buy");
                    resolve();
                  },
                  onCancel: async () => {
                    setShowOrderConfirmModal(false);
                    setOrderConfirmData(null);
                    // Cancel the pending order at Kite so it doesn't sit open in the order book
                    const cancelled = await _cancelKiteOrder(
                      primaryOrderId,
                      "pending buy",
                    );
                    if (cancelled) {
                      toast.success(
                        `Pending ${optionType} order ${primaryOrderId} cancelled at Kite.`,
                      );
                    } else {
                      toast.error(
                        `Could not cancel ${optionType} order ${primaryOrderId} at Kite. Please cancel it manually from the trading app.`,
                      );
                    }
                    resolve();
                  },
                });
                setShowOrderConfirmModal(true);
              });
            }
          } else {
            // Could not fetch status, ask user
            return new Promise((resolve) => {
              setOrderConfirmData({
                optionType,
                orderId: primaryOrderId,
                status: "UNKNOWN",
                transactionType: "BUY",
                statusFetchFailed: true,
                onConfirm: () => {
                  const entryPrice = effectivePrice; // Use limit price as execution price for unknown status orders
                  setPosition({
                    order_id: primaryOrderId,
                    tradingsymbol: option.tradingsymbol,
                    instrument_token: option.instrument_token,
                    quantity: quantity,
                    entryPrice: entryPrice,
                    openedAt: Date.now(),
                    allSliceIds: isAutosliced ? allOrderIds : undefined,
                  });

                  // Setup auto exit if enabled (use expiry-specific settings for expiry tab)
                  const useExpiryExit4 =
                    source === "expiry" &&
                    expiryAutoExitEnabled &&
                    expiryAutoExitValue;
                  const useTradingExit4 =
                    source !== "expiry" && autoExitEnabled && autoExitValue;
                  if (useExpiryExit4 || useTradingExit4) {
                    const exitDelta =
                      source === "expiry"
                        ? parseFloat(expiryAutoExitValue)
                        : parseFloat(autoExitValue);
                    const executionPrice = effectivePrice;
                    const exitPrice = executionPrice + exitDelta;
                    setupAutoExit(
                      primaryOrderId,
                      optionType,
                      executionPrice,
                      exitPrice,
                      option.tradingsymbol,
                      quantity,
                      source,
                    );
                  }
                  // Setup auto stop loss if enabled (use expiry-specific settings for expiry tab)
                  const useExpirySL4 =
                    source === "expiry" &&
                    expiryAutoStopLossEnabled &&
                    expiryAutoStopLossValue;
                  const useTradingSL4 =
                    source !== "expiry" &&
                    ((autoStopLossEnabled && autoStopLossValue) ||
                      safeTradingEnabled);
                  if (useExpirySL4 || useTradingSL4) {
                    const slDelta =
                      source === "expiry"
                        ? parseFloat(expiryAutoStopLossValue)
                        : parseFloat(autoStopLossValue);
                    const executionPrice = effectivePrice;
                    const stopLossPrice = executionPrice - slDelta;
                    setupAutoStopLoss(
                      primaryOrderId,
                      optionType,
                      executionPrice,
                      stopLossPrice,
                      option.tradingsymbol,
                      quantity,
                      source,
                    );
                  }

                  setShowOrderConfirmModal(false);
                  setOrderConfirmData(null);
                  toast.success(
                    `Position marked as open. Button is now "Sell ${optionType}".`,
                  );
                  resolve();
                },
                onCancel: () => {
                  setShowOrderConfirmModal(false);
                  setOrderConfirmData(null);
                  toast(`Button will remain as "Buy ${optionType}".`);
                  resolve();
                },
              });
              setShowOrderConfirmModal(true);
            });
          }
        }
      } else {
        // Selling - for closing positions (SL-M already cancelled above)
        if (effectiveOrderType === "MARKET") {
          setPosition(null);

          // Straddle: capture the realized exit of this leg (non-blocking, position
          // is already cleared) to derive the surviving leg's breakeven.
          void (async () => {
            const exitStatus = await waitForCompletedOrder(primaryOrderId);
            recordStraddleLegExit(
              source,
              optionType,
              exitStatus?.average_price ?? option.last_price,
            );
          })();

          // Reset auto exit/stop-loss values to defaults when position closes
          if (source === "expiry") {
            setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
            setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
          } else {
            setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
            setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
          }

          toast.success(
            `${optionType} MARKET position closed successfully! Order ID: ${primaryOrderId}`,
          );
          playEventSound("sell");
          if (!jevFlipActiveRef.current && triggerInverseEnabled && (source === "trading" || source === "expiry")) {
            // Brief delay to allow broker to release margin before inverse buy
            await new Promise((resolve) => setTimeout(resolve, 300));
            placeInverseBuyOrder(optionType, quantity, source);
          }
        } else {
          // LIMIT sell order
          toast.loading(
            `${optionType} LIMIT sell order placed! Checking status...`,
            { duration: 1500 },
          );

          await new Promise((resolve) => setTimeout(resolve, 1500));

          const orderStatus = await checkOrderStatus(primaryOrderId);

          if (orderStatus) {
            const status = orderStatus.status;
            const isComplete = status === "COMPLETE";

            if (isComplete) {
              setPosition(null);

              recordStraddleLegExit(
                source,
                optionType,
                orderStatus.average_price || option.last_price,
              );

              // Reset auto exit/stop-loss values to defaults when position closes
              if (source === "expiry") {
                setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
                setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
              } else {
                setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
                setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
              }

              toast.success(
                `${optionType} LIMIT sell order executed successfully! Status: ${status}. Position closed.`,
              );
              playEventSound("sell");
              if (!jevFlipActiveRef.current && triggerInverseEnabled && (source === "trading" || source === "expiry")) {
                placeInverseBuyOrder(optionType, quantity, source);
              }
            } else {
              return new Promise((resolve) => {
                setOrderConfirmData({
                  optionType,
                  orderId: primaryOrderId,
                  status,
                  transactionType: "SELL",
                  onConfirm: () => {
                    setPosition(null);

                    recordStraddleLegExit(
                      source,
                      optionType,
                      orderStatus.average_price || effectivePrice,
                    );

                    // Reset auto exit/stop-loss values to defaults when position closes
                    if (source === "expiry") {
                      setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
                      setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
                    } else {
                      setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
                      setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
                    }

                    setShowOrderConfirmModal(false);
                    setOrderConfirmData(null);
                    toast.success(
                      `Position marked as closed. Button is now "Buy ${optionType}".`,
                    );
                    playEventSound("sell");
                    if (!jevFlipActiveRef.current && triggerInverseEnabled && (source === "trading" || source === "expiry")) {
                      placeInverseBuyOrder(optionType, quantity, source);
                    }
                    resolve();
                  },
                  onCancel: () => {
                    setShowOrderConfirmModal(false);
                    setOrderConfirmData(null);
                    toast(
                      `Button will remain as "Sell ${optionType}". Once the sell order is filled, you can check and update manually.`,
                    );
                    resolve();
                  },
                });
                setShowOrderConfirmModal(true);
              });
            }
          } else {
            return new Promise((resolve) => {
              setOrderConfirmData({
                optionType,
                orderId: primaryOrderId,
                status: "UNKNOWN",
                transactionType: "SELL",
                statusFetchFailed: true,
                onConfirm: () => {
                  setPosition(null);

                  recordStraddleLegExit(source, optionType, effectivePrice);

                  // Reset auto exit/stop-loss values to defaults when position closes
                  if (source === "expiry") {
                    setExpiryAutoExitValue(EXPIRY_AUTO_EXIT_DEFAULT.toString());
                    setExpiryAutoStopLossValue(EXPIRY_AUTO_SL_DEFAULT.toString());
                  } else {
                    setAutoExitValue(AUTO_EXIT_DEFAULT_VALUE.toString());
                    setAutoStopLossValue(AUTO_STOP_LOSS_DEFAULT_VALUE.toString());
                  }

                  setShowOrderConfirmModal(false);
                  setOrderConfirmData(null);
                  toast.success(
                    `Position marked as closed. Button is now "Buy ${optionType}".`,
                  );
                  playEventSound("sell");
                  if (!jevFlipActiveRef.current && triggerInverseEnabled && (source === "trading" || source === "expiry")) {
                    placeInverseBuyOrder(optionType, quantity, source);
                  }
                  resolve();
                },
                onCancel: () => {
                  setShowOrderConfirmModal(false);
                  setOrderConfirmData(null);
                  toast("Position status unchanged.");
                  resolve();
                },
              });
              setShowOrderConfirmModal(true);
            });
          }
        }
      }
    } catch (error) {
      console.error("Order placement error:", error);
      toast.error(`Failed to place order: ${error.message}`);
    } finally {
      setOrderLoading((prev) => ({ ...prev, [loadingKey]: false }));
    }
  };

  // Place straddle order - buy both CE and PE at the same time
  const placeStraddleOrder = async (straddleSource = "trading") => {
    if (!isLoggedIn) {
      toast.error("Please login first");
      return;
    }

    const ceOpt = straddleSource === "expiry" ? expiryCeOption : atmOptions.ce;
    const peOpt = straddleSource === "expiry" ? expiryPeOption : atmOptions.pe;
    const cePos = straddleSource === "expiry" ? expiryCePosition : cePosition;
    const pePos = straddleSource === "expiry" ? expiryPePosition : pePosition;
    const setCePos =
      straddleSource === "expiry" ? setExpiryCePosition : setCePosition;
    const setPePos =
      straddleSource === "expiry" ? setExpiryPePosition : setPePosition;
    const source = straddleSource;

    if (!ceOpt || !peOpt) {
      toast.error(
        straddleSource === "expiry"
          ? "Select both a CE and a PE strike first."
          : "Both CE and PE options must be loaded. Please wait or refresh ATM options.",
      );
      return;
    }
    if (cePos || pePos) {
      toast.error(
        "Straddle only available when no position is active. Exit existing positions first.",
      );
      return;
    }

    const storedApiKey = localStorage.getItem("kite_api_key");
    const accessToken = localStorage.getItem("kite_access_token");
    if (!storedApiKey || !accessToken) {
      toast.error("Not authenticated");
      return;
    }

    const loadingKey =
      straddleSource === "expiry" ? "straddleExpiry" : "straddleTrading";
    setOrderLoading((prev) => ({ ...prev, [loadingKey]: true }));

    const quantity = parseInt(ceOpt.lot_size) * lotSize;
    let effectiveOrderType = orderType;

    // Auto-select Auto Market Price for straddle BUY entries so both legs fill near market.
    // If the user typed a manual LIMIT price, respect it instead of overriding.
    const hasManualLimit = orderType === "LIMIT" && !!limitPrice;
    const autoEnableAutoMarket = !autoMarketPrice && !hasManualLimit;
    if (autoEnableAutoMarket) {
      setAutoMarketPrice(true);
      setOrderType("LIMIT");
    }

    const depthMap =
      straddleSource === "expiry" ? expiryMarketDepth : marketDepth;
    const ceAsks =
      depthMap?.ce?.depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];
    const peAsks =
      depthMap?.pe?.depth?.sell?.map((a) => a.price).filter((p) => p > 0) || [];

    if (autoMarketPrice || autoEnableAutoMarket) {
      if (ceAsks.length > 0 || peAsks.length > 0) {
        effectiveOrderType = "LIMIT";
      } else {
        effectiveOrderType = "MARKET"; // no depth available → fall back to market buy
      }
    }

    if (effectiveOrderType === "LIMIT" && !autoMarketPrice && !autoEnableAutoMarket) {
      const price = parseFloat(limitPrice);
      if (!limitPrice || isNaN(price) || price <= 0) {
        toast.error("Please enter a valid price for LIMIT order");
        return;
      }
    }

    const placeOneOrder = async (option, legType) => {
      const orderData = withKiteAutoslice({
        tradingsymbol: option.tradingsymbol,
        exchange: fnoExchange,
        transaction_type: "BUY",
        order_type: effectiveOrderType,
        quantity: quantity,
        product: "NRML",
        validity: "DAY",
      });
      if (effectiveOrderType === "LIMIT") {
        if (autoMarketPrice || autoEnableAutoMarket) {
          const asks = legType === "CE" ? ceAsks : peAsks;
          const inc = Number(autoMarketIncrement) || 0;
          const round2 = (n) => Math.round(n * 100) / 100;
          if (asks.length > 0) {
            orderData.price = round2(asks[asks.length - 1] + inc); // highest ask + inc
          } else {
            orderData.price = parseFloat(limitPrice); // fallback
          }
        } else {
          orderData.price = parseFloat(limitPrice);
        }
      }
      addApiLog("request", "/api/orders/place", {
        orderData,
        straddle: legType,
      });
      const response = await fetch(`${API_URL}/api/orders/place`, {
        method: "POST",
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(orderData),
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          errorData.message || errorData.error || "Order placement failed",
        );
      }
      return { optionType: legType, option, ...(await response.json()) };
    };

    try {
      toast.loading("Placing straddle (CE + PE)...", { duration: 2000 });
      const [ceResult, peResult] = await Promise.all([
        placeOneOrder(ceOpt, "CE"),
        placeOneOrder(peOpt, "PE"),
      ]);

      const ceAllOrderIds = extractOrderIds(ceResult.data);
      const peAllOrderIds = extractOrderIds(peResult.data);
      const ceOrderId = ceAllOrderIds[0];
      const peOrderId = peAllOrderIds[0];
      const ceIsAutosliced = ceAllOrderIds.length > 1;
      const peIsAutosliced = peAllOrderIds.length > 1;

      const addOrder = (res, optType) => {
        const opt = optType === "CE" ? ceOpt : peOpt;
        let displayPrice = null;
        if (effectiveOrderType === "LIMIT") {
          if (autoMarketPrice || autoEnableAutoMarket) {
            const asks = optType === "CE" ? ceAsks : peAsks;
            displayPrice =
              asks.length > 0 ? asks[asks.length - 1] : parseFloat(limitPrice);
          } else {
            displayPrice = parseFloat(limitPrice);
          }
        }
        setOrders((prev) => [
          {
            id: extractOrderIds(res.data)[0],
            type: "buy",
            optionType: optType,
            tradingsymbol: opt.tradingsymbol,
            timestamp: new Date().toLocaleTimeString(),
            quantity: quantity,
            strike: opt.strike,
            ltp: opt.last_price,
            orderType: effectiveOrderType,
            limitPrice: displayPrice,
            status: "PLACED",
          },
          ...prev,
        ]);
      };
      addOrder(ceResult, "CE");
      addOrder(peResult, "PE");

      setStats((prev) => ({
        totalOrders: prev.totalOrders + 2,
        buyOrders: prev.buyOrders + 2,
        sellOrders: prev.sellOrders,
        totalQuantity: prev.totalQuantity + quantity * 2,
      }));

      if (effectiveOrderType === "MARKET") {
        const [ceSliceResult, peSliceResult] = await Promise.all([
          ceIsAutosliced
            ? waitForAllSlicesToComplete(ceAllOrderIds)
            : waitForCompletedOrder(ceOrderId).then((r) =>
                r
                  ? {
                      averagePrice: Number(r.average_price),
                      totalFilledQuantity: Number(r.filled_quantity),
                      results: [r],
                    }
                  : null,
              ),
          peIsAutosliced
            ? waitForAllSlicesToComplete(peAllOrderIds)
            : waitForCompletedOrder(peOrderId).then((r) =>
                r
                  ? {
                      averagePrice: Number(r.average_price),
                      totalFilledQuantity: Number(r.filled_quantity),
                      results: [r],
                    }
                  : null,
              ),
        ]);
        const ceStatusOk = ceSliceResult?.averagePrice != null;
        const peStatusOk = peSliceResult?.averagePrice != null;
        if (!ceStatusOk && !peStatusOk) {
          toast.error(
            "Straddle orders were placed, but neither fill could be confirmed. No protection was armed.",
          );
          return;
        }
        const ceEntry = ceSliceResult?.averagePrice ?? null;
        const peEntry = peSliceResult?.averagePrice ?? null;
        const ceEffQty = ceSliceResult?.totalFilledQuantity || quantity;
        const peEffQty = peSliceResult?.totalFilledQuantity || quantity;
        const straddleOpenedAt = Date.now();
        if (ceEntry != null) {
          setCePos({
            order_id: ceOrderId,
            tradingsymbol: ceOpt.tradingsymbol,
            instrument_token: ceOpt.instrument_token,
            quantity: ceEffQty,
            entryPrice: ceEntry,
            openedAt: straddleOpenedAt,
          });
        }
        if (peEntry != null) {
          setPePos({
            order_id: peOrderId,
            tradingsymbol: peOpt.tradingsymbol,
            instrument_token: peOpt.instrument_token,
            quantity: peEffQty,
            entryPrice: peEntry,
            openedAt: straddleOpenedAt,
          });
        }
        if (ceEntry != null && peEntry != null) {
          setStraddleInfo({
            source,
            ceEntry,
            peEntry,
            ceQty: ceEffQty,
            peQty: peEffQty,
            openedAt: straddleOpenedAt,
          });
          setStraddleLegExit(null);
        }
        const useExit =
          source === "expiry"
            ? expiryAutoExitEnabled && expiryAutoExitValue
            : autoExitEnabled && autoExitValue;
        const useSL =
          source === "expiry"
            ? expiryAutoStopLossEnabled && expiryAutoStopLossValue
            : (autoStopLossEnabled && autoStopLossValue) || safeTradingEnabled;
        if (useExit) {
          const exitDelta =
            source === "expiry"
              ? parseFloat(expiryAutoExitValue)
              : parseFloat(autoExitValue);
          if (ceEntry != null) {
            setupAutoExit(
              ceOrderId,
              "CE",
              ceEntry,
              ceEntry + exitDelta,
              ceOpt.tradingsymbol,
              ceEffQty,
              source,
            );
          }
          if (peEntry != null) {
            setupAutoExit(
              peOrderId,
              "PE",
              peEntry,
              peEntry + exitDelta,
              peOpt.tradingsymbol,
              peEffQty,
              source,
            );
          }
        }
        if (useSL) {
          const slDelta =
            source === "expiry"
              ? parseFloat(expiryAutoStopLossValue)
              : parseFloat(autoStopLossValue);
          if (ceEntry != null) {
            setupAutoStopLoss(
              ceOrderId,
              "CE",
              ceEntry,
              ceEntry - slDelta,
              ceOpt.tradingsymbol,
              ceEffQty,
              source,
            );
          }
          if (peEntry != null) {
            setupAutoStopLoss(
              peOrderId,
              "PE",
              peEntry,
              peEntry - slDelta,
              peOpt.tradingsymbol,
              peEffQty,
              source,
            );
          }
        }
        toast.success(`Straddle placed! CE: ${ceOrderId}, PE: ${peOrderId}`);
        playEventSound("straddle");
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 1500));
      const [ceStatus, peStatus] = await Promise.all([
        checkOrderStatus(ceOrderId),
        checkOrderStatus(peOrderId),
      ]);

      const ceComplete = ceStatus?.status === "COMPLETE";
      const peComplete = peStatus?.status === "COMPLETE";

      if (ceComplete && peComplete) {
        const defaultPrice =
          autoMarketPrice || autoEnableAutoMarket ? 0 : parseFloat(limitPrice);
        const ceEntry =
          ceStatus.average_price ||
          (autoMarketPrice || autoEnableAutoMarket
            ? ceAsks.length > 0
              ? ceAsks[ceAsks.length - 1]
              : 0
            : parseFloat(limitPrice));
        const peEntry =
          peStatus.average_price ||
          (autoMarketPrice || autoEnableAutoMarket
            ? peAsks.length > 0
              ? peAsks[peAsks.length - 1]
              : 0
            : parseFloat(limitPrice));
        const straddleOpenedAt = Date.now();
        setCePos({
          order_id: ceOrderId,
          tradingsymbol: ceOpt.tradingsymbol,
          instrument_token: ceOpt.instrument_token,
          quantity,
          entryPrice: ceEntry,
          openedAt: straddleOpenedAt,
        });
        setPePos({
          order_id: peOrderId,
          tradingsymbol: peOpt.tradingsymbol,
          instrument_token: peOpt.instrument_token,
          quantity,
          entryPrice: peEntry,
          openedAt: straddleOpenedAt,
        });
        setStraddleInfo({
          source,
          ceEntry,
          peEntry,
          ceQty: quantity,
          peQty: quantity,
          openedAt: straddleOpenedAt,
        });
        setStraddleLegExit(null);
        const useExit2 =
          source === "expiry"
            ? expiryAutoExitEnabled && expiryAutoExitValue
            : autoExitEnabled && autoExitValue;
        const useSL2 =
          source === "expiry"
            ? expiryAutoStopLossEnabled && expiryAutoStopLossValue
            : (autoStopLossEnabled && autoStopLossValue) || safeTradingEnabled;
        if (useExit2) {
          const exitDelta =
            source === "expiry"
              ? parseFloat(expiryAutoExitValue)
              : parseFloat(autoExitValue);
          setupAutoExit(
            ceOrderId,
            "CE",
            ceEntry,
            ceEntry + exitDelta,
            ceOpt.tradingsymbol,
            quantity,
            source,
          );
          setupAutoExit(
            peOrderId,
            "PE",
            peEntry,
            peEntry + exitDelta,
            peOpt.tradingsymbol,
            quantity,
            source,
          );
        }
        if (useSL2) {
          const slDelta =
            source === "expiry"
              ? parseFloat(expiryAutoStopLossValue)
              : parseFloat(autoStopLossValue);
          setupAutoStopLoss(
            ceOrderId,
            "CE",
            ceEntry,
            ceEntry - slDelta,
            ceOpt.tradingsymbol,
            quantity,
            source,
          );
          setupAutoStopLoss(
            peOrderId,
            "PE",
            peEntry,
            peEntry - slDelta,
            peOpt.tradingsymbol,
            quantity,
            source,
          );
        }
        toast.success(`Straddle executed! CE: ${ceOrderId}, PE: ${peOrderId}`);
        playEventSound("straddle");
        return;
      }

      const ceFallbackPrice =
        autoMarketPrice || autoEnableAutoMarket
          ? ceAsks.length > 0
            ? ceAsks[ceAsks.length - 1]
            : 0
          : parseFloat(limitPrice);
      const peFallbackPrice =
        autoMarketPrice || autoEnableAutoMarket
          ? peAsks.length > 0
            ? peAsks[peAsks.length - 1]
            : 0
          : parseFloat(limitPrice);

      setStraddleConfirmData({
        ceOrderId,
        peOrderId,
        ceStatus: ceStatus?.status || "UNKNOWN",
        peStatus: peStatus?.status || "UNKNOWN",
        ceTradingsymbol: ceOpt.tradingsymbol,
        peTradingsymbol: peOpt.tradingsymbol,
        quantity,
        entryPrice: ceFallbackPrice,
        onConfirm: () => {
          const straddleOpenedAt = Date.now();
          setCePos({
            order_id: ceOrderId,
            tradingsymbol: ceOpt.tradingsymbol,
            instrument_token: ceOpt.instrument_token,
            quantity,
            entryPrice: ceFallbackPrice,
            openedAt: straddleOpenedAt,
          });
          setPePos({
            order_id: peOrderId,
            tradingsymbol: peOpt.tradingsymbol,
            instrument_token: peOpt.instrument_token,
            quantity,
            entryPrice: peFallbackPrice,
            openedAt: straddleOpenedAt,
          });
          setStraddleInfo({
            source,
            ceEntry: ceFallbackPrice,
            peEntry: peFallbackPrice,
            ceQty: quantity,
            peQty: quantity,
            openedAt: straddleOpenedAt,
          });
          setStraddleLegExit(null);
          const useExit3 =
            source === "expiry"
              ? expiryAutoExitEnabled && expiryAutoExitValue
              : autoExitEnabled && autoExitValue;
          const useSL3 =
            source === "expiry"
              ? expiryAutoStopLossEnabled && expiryAutoStopLossValue
              : (autoStopLossEnabled && autoStopLossValue) ||
                safeTradingEnabled;
          if (useExit3) {
            const exitDelta =
              source === "expiry"
                ? parseFloat(expiryAutoExitValue)
                : parseFloat(autoExitValue);
            setupAutoExit(
              ceOrderId,
              "CE",
              ceFallbackPrice,
              ceFallbackPrice + exitDelta,
              ceOpt.tradingsymbol,
              quantity,
              source,
            );
            setupAutoExit(
              peOrderId,
              "PE",
              peFallbackPrice,
              peFallbackPrice + exitDelta,
              peOpt.tradingsymbol,
              quantity,
              source,
            );
          }
          if (useSL3) {
            const slDelta =
              source === "expiry"
                ? parseFloat(expiryAutoStopLossValue)
                : parseFloat(autoStopLossValue);
            setupAutoStopLoss(
              ceOrderId,
              "CE",
              ceFallbackPrice,
              ceFallbackPrice - slDelta,
              ceOpt.tradingsymbol,
              quantity,
              source,
            );
            setupAutoStopLoss(
              peOrderId,
              "PE",
              peFallbackPrice,
              peFallbackPrice - slDelta,
              peOpt.tradingsymbol,
              quantity,
              source,
            );
          }
          setShowStraddleConfirmModal(false);
          setStraddleConfirmData(null);
          toast.success(
            "Straddle marked as open. You can now sell CE or PE individually.",
          );
        },
        onCancel: () => {
          setShowStraddleConfirmModal(false);
          setStraddleConfirmData(null);
          toast("Straddle orders placed. Use Verify Order Status when filled.");
        },
      });
      setShowStraddleConfirmModal(true);
    } catch (error) {
      console.error("Straddle order error:", error);
      toast.error(`Straddle failed: ${error.message}`);
    } finally {
      setOrderLoading((prev) => ({ ...prev, [loadingKey]: false }));
    }
  };

  // Sell straddle - close both CE and PE legs at market (requires both open)
  const sellStraddleOrder = async (straddleSource = "trading") => {
    if (!isLoggedIn) {
      toast.error("Please login first");
      return;
    }

    const cePos = straddleSource === "expiry" ? expiryCePosition : cePosition;
    const pePos = straddleSource === "expiry" ? expiryPePosition : pePosition;
    if (!cePos || !pePos) {
      toast.error("Sell Straddle needs both CE and PE positions open.");
      return;
    }

    const loadingKey =
      straddleSource === "expiry" ? "straddleExpiry" : "straddleTrading";
    setOrderLoading((prev) => ({ ...prev, [loadingKey]: true }));

    // Suppress trigger-inverse while closing: selling one leg would otherwise
    // re-buy the other as its position clears.
    const wasFlipping = jevFlipActiveRef.current;
    jevFlipActiveRef.current = true;
    straddleCloseActiveRef.current = true;
    try {
      // placeOptionOrder cancels each leg's SL bracket, then sells at MARKET.
      await placeOptionOrder("CE", straddleSource);
      await placeOptionOrder("PE", straddleSource);
      toast.success("Sell Straddle: CE + PE squared off at market.");
    } catch (error) {
      console.error("Sell straddle error:", error);
      toast.error(`Sell straddle failed: ${error.message}`);
    } finally {
      straddleCloseActiveRef.current = false;
      jevFlipActiveRef.current = wasFlipping;
      setOrderLoading((prev) => ({ ...prev, [loadingKey]: false }));
    }
  };

  const straddleRemainingLegOpen = (source, leg) => {
    if (source === "expiry") {
      return leg === "CE"
        ? expiryCePositionRef.current
        : expiryPePositionRef.current;
    }
    return leg === "CE" ? cePositionRef.current : pePositionRef.current;
  };

  // Record the exit of one straddle leg and derive the surviving leg's breakeven:
  // the remaining leg must reach this price for the whole straddle to finish flat.
  const recordStraddleLegExit = (source, closedLeg, exitPrice) => {
    // Suppress for both-leg closes (Sell Straddle) and automated Jev flips.
    if (straddleCloseActiveRef.current || jevFlipActiveRef.current) return;
    const info = straddleInfoRef.current;
    if (!info || info.source !== source) return;
    if (closedLeg !== "CE" && closedLeg !== "PE") return;
    const exit = Number(exitPrice);
    if (!Number.isFinite(exit) || exit <= 0) return;
    const remainingLeg = closedLeg === "CE" ? "PE" : "CE";
    if (!straddleRemainingLegOpen(source, remainingLeg)) return;
    const ceQty = Number(info.ceQty) || 1;
    const peQty = Number(info.peQty) || 1;
    const totalCost = Number(info.ceEntry) * ceQty + Number(info.peEntry) * peQty;
    const closedQty = closedLeg === "CE" ? ceQty : peQty;
    const remainingQty = remainingLeg === "CE" ? ceQty : peQty;
    const breakeven = (totalCost - exit * closedQty) / remainingQty;
    setStraddleLegExit({
      source,
      closedLeg,
      remainingLeg,
      exitPrice: exit,
      breakeven: Math.round(breakeven * 100) / 100,
      closedAt: Date.now(),
    });
  };

  // Stop-loss price actually armed for a straddle leg: prefer the live bracket or
  // auto-SL order, else derive it from entry minus the configured auto-SL delta.
  // Returns null when no stop loss is armed for that leg.
  const straddleLegSlPrice = (source, position) => {
    if (!position) return null;
    const bracket = activeBracketOrders[position.order_id];
    if (bracket?.slPrice != null) return Number(bracket.slPrice);
    const autoSl = activeAutoStopLosses[position.order_id];
    if (autoSl?.stopLossPrice != null) return Number(autoSl.stopLossPrice);
    const entry = Number(position.entryPrice);
    if (!Number.isFinite(entry) || entry <= 0) return null;
    let delta = null;
    if (source === "expiry") {
      if (expiryAutoStopLossEnabled && expiryAutoStopLossValue) {
        delta = safeTradingEnabled ? 0 : parseFloat(expiryAutoStopLossValue);
      }
    } else if (safeTradingEnabled) {
      delta = 0; // safe trading arms the stop loss at entry
    } else if (autoStopLossEnabled && autoStopLossValue) {
      delta = parseFloat(autoStopLossValue);
    }
    if (delta == null || !Number.isFinite(delta)) return null;
    return Number((entry - delta).toFixed(2));
  };

  // Combined straddle stop loss = the two legs' stop losses summed, or null when
  // either leg has no stop loss armed.
  const straddleStopLoss = (source, cePos, pePos) => {
    if (!cePos || !pePos) return null;
    const ce = straddleLegSlPrice(source, cePos);
    const pe = straddleLegSlPrice(source, pePos);
    if (ce == null || pe == null) return null;
    return { ce, pe, total: Number((ce + pe).toFixed(2)) };
  };

  // --- Jev auto-execution: flip = exit opposite leg, then enter new leg ---
  const jevSkipLoggedRef = useRef(null);
  const logJevSkipOnce = (fingerprint, message) => {
    if (jevSkipLoggedRef.current === fingerprint) return;
    jevSkipLoggedRef.current = fingerprint;
    addJevLog("warning", message);
  };
  // placeOptionOrder clears the position right after the exit order is ACCEPTED
  // and the refs are synced from state in an effect, so an immediate read can be
  // one render stale. Wait briefly for the ref to clear instead of reading once.
  const waitForPositionCleared = async (leg, timeoutMs = 2000) => {
    const read = () => (leg === "CE" ? cePositionRef.current : pePositionRef.current);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!read()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return !read();
  };
  const maybeAutoExecuteJev = async (signal, timestamp) => {
    if (jevExecutingRef.current) return;
    if (!jevArmedRef.current) return;
    if (signal !== "BUY_CE" && signal !== "BUY_PE" && signal !== "NO_TRADE") return;
    const fp = JSON.stringify({ signal, timestamp });
    if (lastJevExecuted && JSON.stringify(lastJevExecuted) === fp) return;
    if (signal === "NO_TRADE") {
      // Still accepted by the backend for display compatibility, but the
      // analyzer no longer computes it — it never places an order.
      logJevSkipOnce(fp, "Jev NO_TRADE received — display only, no order action.");
      return;
    }
    if (jevStale || !jevReachable) {
      logJevSkipOnce(fp, `Skipped ${signal}: signal feed stale/unreachable.`);
      return;
    }
    if (!isLoggedIn) {
      logJevSkipOnce(fp, `Skipped ${signal}: not logged in to Kite.`);
      return;
    }
    if (orderLoading.ceTrading || orderLoading.peTrading) {
      logJevSkipOnce(fp, `Skipped ${signal}: another order is in flight.`);
      return;
    }
    jevExecutingRef.current = true;
    jevFlipActiveRef.current = true;
    const leg = signal === "BUY_CE" ? "CE" : "PE";
    const oppositeLeg = leg === "CE" ? "PE" : "CE";
    try {
      const openLegs = [
        cePositionRef.current ? "CE" : null,
        pePositionRef.current ? "PE" : null,
      ].filter(Boolean);

      setLastJevExecuted({ signal, timestamp });
      if (openLegs.length > 0) {
        if (openLegs.includes(leg)) {
          // Adopt the open leg, so a later flat exit waits for a flip rather
          // than re-entering this same side.
          if (lastJevEnteredSide !== leg) setLastJevEnteredSide(leg);
          addJevLog("info", `Jev ${signal} — ${leg} position already open. Holding.`);
          return;
        }
        // Signal flipped sides: exit the opposite leg first so margin is
        // released, then enter the new leg. Sequential, not parallel — a
        // parallel entry risks Kite margin rejection while the exit is pending.
        addJevLog("info", `Jev ${signal} — signal flipped. Exiting ${oppositeLeg} before entering ${leg}.`);
        toast(`🔄 Jev ${signal}: exiting ${oppositeLeg}, then buying ${leg}`, { icon: "⚡" });
        await placeOptionOrder(oppositeLeg, "trading");
        if (!(await waitForPositionCleared(oppositeLeg))) {
          addJevLog("error", `Exit ${oppositeLeg} did not close the position (order may need manual confirm). Holding — no ${leg} entry.`);
          toast.error(`Jev flip: ${oppositeLeg} exit incomplete — holding, no ${leg} entry.`);
          return;
        }
        addJevLog("success", `Exit ${oppositeLeg} closed for Jev ${signal}.`);
      } else if (lastJevEnteredSide === leg) {
        // One entry per side: a flat book (SL/target/feed-loss exit) stays out
        // until the analyzer flips sides or auto-trade is re-armed.
        logJevSkipOnce(fp, `Jev ${signal} — ${leg} already traded this side; waiting for a flip or re-arm.`);
        return;
      }
      addJevLog("info", `Jev ${signal} — auto-buying ATM ${leg} (lot ${lotSize}, exit ${autoExitEnabled ? autoExitValue : "off"}/SL ${autoStopLossEnabled ? autoStopLossValue : "off"}).`);
      toast(`🤖 Jev ${signal}: auto-buying ATM ${leg}`, { icon: "⚡" });
      playEventSound("buy");
      await placeOptionOrder(leg, "trading");
      const entered = leg === "CE" ? cePositionRef.current : pePositionRef.current;
      if (entered) {
        jevFlattenRef.current = { attempts: 0, stopped: false };
        setLastJevEnteredSide(leg);
        addJevLog("success", `Auto-entry ${leg} placed for Jev ${signal}.`);
      } else {
        addJevLog("error", `Auto-entry ${leg} did not open a position (order may need manual confirm).`);
      }
    } catch (error) {
      addJevLog("error", `Jev ${signal} failed: ${error?.message || error}`);
    } finally {
      jevFlipActiveRef.current = false;
      jevExecutingRef.current = false;
    }
  };

  // Feed-loss square-off: NO_TRADE no longer arrives, so a dead signal feed is
  // the remaining "stand aside" event. While armed, if the backend reports the
  // signal stale (5 min without a post) — or the backend is unreachable for
  // JEV_FEED_LOSS_GRACE_MS — square off the open trading legs. The exit fires
  // once per outage (jevFeedLossFlattenedRef) and a failed exit retries on the
  // next poll up to JEV_FLATTEN_MAX_ATTEMPTS, then waits for a manual clear.
  const maybeAutoFlattenJevOnFeedLoss = async ({ reachable, stale }) => {
    if (reachable && !stale) {
      jevFeedLostSinceRef.current = null;
      jevFeedLossFlattenedRef.current = false;
      if (jevFlattenRef.current.attempts > 0) {
        // Fresh attempts for the next outage; a stopped flag is kept because it
        // means this position needs a manual clear + re-arm.
        jevFlattenRef.current = {
          attempts: 0,
          stopped: jevFlattenRef.current.stopped,
        };
      }
      return;
    }
    if (!jevArmedRef.current) return;
    if (jevExecutingRef.current || orderLoading.ceTrading || orderLoading.peTrading) return;
    const now = Date.now();
    if (jevFeedLostSinceRef.current == null) jevFeedLostSinceRef.current = now;
    // A reachable backend has already waited out its 5-minute TTL; an
    // unreachable backend gets the grace window so a blip doesn't dump a trade.
    if (!reachable && now - jevFeedLostSinceRef.current < JEV_FEED_LOSS_GRACE_MS) return;
    if (jevFeedLossFlattenedRef.current) return;
    const openLegs = [
      cePositionRef.current ? "CE" : null,
      pePositionRef.current ? "PE" : null,
    ].filter(Boolean);
    if (openLegs.length === 0) return;
    if (!isLoggedIn) {
      logJevSkipOnce("feed-loss-login", "Signal feed lost — cannot square off: not logged in to Kite.");
      return;
    }
    if (jevFlattenRef.current.stopped) {
      logJevSkipOnce(
        "feed-loss-stopped",
        `Signal feed lost — auto-flatten stopped after ${JEV_FLATTEN_MAX_ATTEMPTS} failed attempts. Clear ${openLegs.join("+")} with the 🔄 toggle, then re-arm.`,
      );
      return;
    }
    addJevLog("warning", `Signal feed lost — squaring off ${openLegs.join(" + ")}.`);
    toast(`🛑 Jev feed lost: squaring off ${openLegs.join(" + ")}`, { icon: "⚡" });
    jevExecutingRef.current = true;
    jevFlipActiveRef.current = true;
    try {
      for (const openLeg of openLegs) {
        // placeOptionOrder cancels the leg's SL bracket, then sells at MARKET.
        await placeOptionOrder(openLeg, "trading");
        if (!(await waitForPositionCleared(openLeg))) {
          const attempts = jevFlattenRef.current.attempts + 1;
          jevFlattenRef.current = {
            attempts,
            stopped: attempts >= JEV_FLATTEN_MAX_ATTEMPTS,
          };
          addJevLog("error", `Feed-loss flatten: ${openLeg} still open (attempt ${attempts}/${JEV_FLATTEN_MAX_ATTEMPTS}). Retrying on the next signal poll.`);
          toast.error(`Jev feed loss: ${openLeg} exit incomplete — retry ${attempts}/${JEV_FLATTEN_MAX_ATTEMPTS}.`);
          return;
        }
        addJevLog("success", `Feed-loss flatten: ${openLeg} closed.`);
      }
      jevFlattenRef.current = { attempts: 0, stopped: false };
      jevFeedLossFlattenedRef.current = true;
    } catch (error) {
      addJevLog("error", `Jev feed-loss flatten failed: ${error?.message || error}`);
    } finally {
      jevFlipActiveRef.current = false;
      jevExecutingRef.current = false;
    }
  };
  // The poll interval calls through this ref so it always runs the latest
  // closure (fresh login / order-loading state), never a stale first render.
  jevFeedLossHandlerRef.current = maybeAutoFlattenJevOnFeedLoss;

  // React to fresh polls: display-only unless a new signal arrives while armed
  useEffect(() => {
    if (!jevSignal || jevSignal === "UNKNOWN") return;
    const { timestamp } = jevSignalRef.current;
    void maybeAutoExecuteJev(jevSignal, timestamp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jevSignal, jevUpdatedAt, jevArmed]);

  const handleLoginClick = () => {
    setShowLoginModal(true);
  };

  const handleCloseLoginModal = () => {
    setShowLoginModal(false);
  };

  const handleLoginSubmit = async (e) => {
    e.preventDefault();

    if (!loginForm.requestToken) {
      toast.error(
        'Please click "Open Kite Login" first to get the request token',
      );
      return;
    }

    try {
      // POST to backend API to exchange request_token for access_token
      // The backend will handle the checksum generation using stored credentials
      const tokenResponse = await fetch(`${API_URL}/api/session/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_token: loginForm.requestToken,
        }),
      });

      if (!tokenResponse.ok) {
        const errorData = await tokenResponse.json();
        throw new Error(
          errorData.message || errorData.error || "Authentication failed",
        );
      }

      const tokenData = await tokenResponse.json();
      const accessToken = tokenData.data.access_token;
      const returnedApiKey = tokenData.api_key;

      // Store access token and API key
      localStorage.setItem("kite_api_key", returnedApiKey);
      localStorage.setItem("kite_access_token", accessToken);
      setApiKey(returnedApiKey);

      // Fetch user profile
      const profileResponse = await fetch(`${API_URL}/api/user/profile`, {
        headers: {
          Authorization: `token ${returnedApiKey}:${accessToken}`,
        },
      });

      if (!profileResponse.ok) {
        throw new Error("Failed to fetch user profile");
      }

      const profileData = await profileResponse.json();
      setUserProfile(profileData.data);

      // Fetch user funds
      const fundsResponse = await fetch(`${API_URL}/api/user/margins`, {
        headers: {
          Authorization: `token ${returnedApiKey}:${accessToken}`,
        },
      });

      if (!fundsResponse.ok) {
        throw new Error("Failed to fetch user funds");
      }

      const fundsData = await fundsResponse.json();
      setUserFunds(fundsData.data);

      setIsLoggedIn(true);
      setShowLoginModal(false);

      // Clear the form
      setLoginForm({
        requestToken: "",
      });
    } catch (error) {
      console.error("Login error:", error);
      toast.error(
        `Login failed: ${error.message}. Please check: 1. Backend server is running 2. API credentials are set in .env.backend 3. Request token is valid`,
        { duration: 5000 },
      );
    }
  };

  const handleCopyToken = () => {
    const accessToken = localStorage.getItem("kite_access_token");
    if (accessToken) {
      navigator.clipboard.writeText(accessToken).then(
        () => toast.success("Access token copied to clipboard!"),
        () => toast.error("Failed to copy token"),
      );
    } else {
      toast.error("No access token found — please login first");
    }
  };

  const handleLogout = async () => {
    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (storedApiKey && accessToken) {
        // Call DELETE /session/token to invalidate the session
        await fetch(
          `${API_URL}/api/session/token?api_key=${storedApiKey}&access_token=${accessToken}`,
          {
            method: "DELETE",
          },
        );
      }
    } catch (error) {
      console.error("Logout error:", error);
    } finally {
      // Clear local state regardless of API call success
      setIsLoggedIn(false);
      setUserProfile(null);
      setUserFunds(null);
      setApiKey(null);
      localStorage.removeItem("kite_api_key");
      localStorage.removeItem("kite_access_token");
    }
  };

  const handleClearAllState = async () => {
    // Cancel any active bracket orders at Kite first
    const bracketIds = Object.keys(activeBracketOrdersRef.current);
    if (bracketIds.length > 0) {
      toast.loading("Cancelling active bracket orders...", { duration: 2000 });
      await Promise.all(
        bracketIds.map(async (id) => {
          const bracket = activeBracketOrdersRef.current[id];
          if (bracket?.slOrderId) {
            await _cancelKiteOrder(bracket.slOrderId, "stop loss");
          }
        }),
      );
    }

    // Preserve auth tokens and keys
    const preservedKeys = ["kite_api_key", "kite_access_token"];
    const preservedValues = {};
    for (const key of preservedKeys) {
      const val = localStorage.getItem(key);
      if (val) preservedValues[key] = val;
    }

    // Clear all zerodha_quick_trade_* keys from localStorage
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith("zerodha_quick_trade_")) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }

    // Restore auth tokens
    for (const [key, val] of Object.entries(preservedValues)) {
      localStorage.setItem(key, val);
    }

    toast.success("All state cleared. Reloading...");
    window.location.reload();
  };

  const openKiteLogin = async () => {
    try {
      // Get login URL from backend
      const response = await fetch(`${API_URL}/api/login-url`);

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || "Failed to get login URL");
      }

      const { loginUrl } = await response.json();

      // Redirect to Kite login page
      window.location.href = loginUrl;
    } catch (error) {
      console.error("Login URL error:", error);
      toast.error(
        `Failed to open Kite login: ${error.message}. Please check: 1. Backend server is running 2. API credentials are configured in .env.backend`,
        { duration: 5000 },
      );
    }
  };

  const fetchUserProfile = async () => {
    // Show modal immediately
    setShowProfileModal(true);

    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        throw new Error("Not authenticated");
      }

      const response = await fetch(`${API_URL}/api/user/profile`, {
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
        },
      });

      if (!response.ok) {
        throw new Error("Failed to fetch profile");
      }

      const data = await response.json();
      setUserProfile(data.data);
    } catch (error) {
      console.error("Profile fetch error:", error);
      toast.error(`Failed to fetch profile: ${error.message}`);
      setShowProfileModal(false);
    }
  };

  const fetchUserFunds = async () => {
    // Show modal immediately
    setShowFundsModal(true);

    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        throw new Error("Not authenticated");
      }

      const response = await fetch(`${API_URL}/api/user/margins`, {
        headers: {
          Authorization: `token ${storedApiKey}:${accessToken}`,
        },
      });

      if (!response.ok) {
        throw new Error("Failed to fetch funds");
      }

      const data = await response.json();
      setUserFunds(data.data);
    } catch (error) {
      console.error("Funds fetch error:", error);
      toast.error(`Failed to fetch funds: ${error.message}`);
      setShowFundsModal(false);
    }
  };

  // Subscribe spot index + nearest future to WebSocket (ltp) — replaces 1s REST polling.
  useEffect(() => {
    if (!isLoggedIn) {
      setIndexLtp(null);
      setIndexLtpError(null);
      return;
    }
    const tokens = [indexWsToken, ...(futureWsToken != null ? [futureWsToken] : [])];
    if (tokens.length === 0) return;
    kiteStream.subscribe(tokens, "ltp");
    return () => kiteStream.unsubscribe(tokens);
  }, [isLoggedIn, indexWsToken, futureWsToken, kiteStream.subscribe, kiteStream.unsubscribe]);

  // Fetch nearest-month index futures contract + LTP (REST; drives ATM strike selection)
  useEffect(() => {
    if (!isLoggedIn) {
      setNearestFuture(null);
      setNearestFutureError(null);
      setSyntheticFutureLtp(null);
      setSyntheticFutureBasis(null);
      setSyntheticFutureError(null);
      return;
    }
    let cancelled = false;
    const fetchNearestFuture = async () => {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");
      if (!storedApiKey || !accessToken) return;

      console.log("🔄 API REQUEST - Fetch nearest future:", {
        endpoint: "/api/instruments/nearest-future",
        timestamp: new Date().toISOString(),
        underlying: indexUnderlying,
      });
      try {
        const response = await fetch(
          `${API_URL}/api/instruments/nearest-future?underlying=${encodeURIComponent(indexUnderlying)}`,
          {
            headers: {
              Authorization: `token ${storedApiKey}:${accessToken}`,
            },
          },
        );
        if (!response.ok) {
          const errBody = await response.json().catch(() => ({}));
          throw new Error(errBody.error || `HTTP ${response.status}`);
        }
        const data = await response.json();
        if (cancelled) return;
        if (data.status === "success" && data.data) {
          setNearestFuture(data.data);
          setNearestFutureError(null);
          console.log("✅ API SUCCESS - Nearest future loaded:", {
            endpoint: "/api/instruments/nearest-future",
            timestamp: new Date().toISOString(),
            underlying: indexUnderlying,
            data: data.data,
          });
        } else {
          throw new Error("Invalid response from nearest-future");
        }
      } catch (error) {
        if (cancelled) return;
        console.error("❌ API ERROR - Nearest future fetch failed:", {
          endpoint: "/api/instruments/nearest-future",
          timestamp: new Date().toISOString(),
          underlying: indexUnderlying,
          error: error.message,
        });
        setNearestFuture(null);
        setNearestFutureError(error.message);
        setSyntheticFutureLtp(null);
        setSyntheticFutureBasis(null);
        setSyntheticFutureError(null);
      }
    };
    fetchNearestFuture();
    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, indexUnderlying]);

  // Fetch ATM options function
  const fetchAtmOptions = async () => {
    if (!isLoggedIn || !indexLtp || !expiryDate) {
      return;
    }

    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");

      if (!storedApiKey || !accessToken) {
        return;
      }

      // Anchor on the synthetic future price when available (it embeds the
      // futures basis), else the actual futures LTP, else the spot index LTP.
      const anchorLtp = syntheticFutureLtp ?? futuresLtp ?? indexLtp;

      console.log("🔄 API REQUEST - Fetch ATM options:", {
        endpoint: "/api/instruments/atm-options",
        timestamp: new Date().toISOString(),
        underlying: indexUnderlying,
        expiry: expiryDate,
        ltp: indexLtp,
        futLtp: anchorLtp,
        syntheticFutureLtp,
        futuresLtp,
        anchorLtp,
      });

      const futParam =
        anchorLtp != null
          ? `&futLtp=${encodeURIComponent(anchorLtp)}`
          : "";
      const response = await fetch(
        `${API_URL}/api/instruments/atm-options?expiry=${encodeURIComponent(expiryDate)}&ltp=${anchorLtp}&underlying=${encodeURIComponent(indexUnderlying)}${futParam}`,
        {
          headers: {
            Authorization: `token ${storedApiKey}:${accessToken}`,
          },
        },
      );

      if (!response.ok) {
        console.error("❌ API ERROR - ATM options fetch failed:", {
          endpoint: "/api/instruments/atm-options",
          timestamp: new Date().toISOString(),
          underlying: indexUnderlying,
          expiry: expiryDate,
          ltp: indexLtp,
          futLtp: futuresLtp,
          anchorLtp,
          status: response.status,
          statusText: response.statusText,
        });
        throw new Error("Failed to fetch ATM options");
      }

      const data = await response.json();
      if (data.status === "success" && data.data) {
        setAtmOptions(data.data);
        setAtmError(null);

        // Synthetic future price (put-call parity) returned by the server.
        const syn = data.data.syntheticFutureLtp;
        if (syn != null && Number.isFinite(Number(syn))) {
          setSyntheticFutureLtp(Number(syn));
          setSyntheticFutureBasis(
            data.data.syntheticFutureBasis != null &&
              Number.isFinite(Number(data.data.syntheticFutureBasis))
              ? Number(data.data.syntheticFutureBasis)
              : null,
          );
          setSyntheticFutureError(null);
        } else {
          setSyntheticFutureLtp(null);
          setSyntheticFutureBasis(null);
        }

        // Prime the H/L and market depth immediately (instead of waiting for
        // the first WebSocket tick). The stream keeps it live after this.
        const ceSym = data.data.ce?.tradingsymbol;
        const peSym = data.data.pe?.tradingsymbol;
        if (ceSym || peSym) {
          fetchAtmDepthSnapshot(ceSym, peSym);
        }

        console.log("✅ API SUCCESS - ATM options loaded:", {
          endpoint: "/api/instruments/atm-options",
          timestamp: new Date().toISOString(),
          underlying: indexUnderlying,
          expiry: expiryDate,
          ltp: indexLtp,
          ceSymbol: data.data.ce?.tradingsymbol,
          peSymbol: data.data.pe?.tradingsymbol,
        });
      } else {
        console.warn("⚠️ API WARNING - ATM options data invalid:", {
          endpoint: "/api/instruments/atm-options",
          timestamp: new Date().toISOString(),
          data: data,
        });
      }
    } catch (error) {
      console.error("ATM options fetch error:", error);
      setAtmError(error.message);
    }
  };

  // One-shot full quote fetch for the ATM legs (OHLC + depth).
  const fetchAtmDepthSnapshot = async (ceSym, peSym) => {
    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");
      if (!storedApiKey || !accessToken) return;

      const instruments = [ceSym, peSym].filter(Boolean).map(
        (s) => `${fnoExchange}:${s}`,
      );
      if (instruments.length === 0) return;
      const queryString = instruments
        .map((i) => `i=${encodeURIComponent(i)}`)
        .join("&");
      const response = await fetch(`${API_URL}/api/quote?${queryString}`, {
        headers: { Authorization: `token ${storedApiKey}:${accessToken}` },
      });
      if (!response.ok) return;
      const data = await response.json();
      setMarketDepth({
        ce: ceSym ? data.data?.[`${fnoExchange}:${ceSym}`] || null : null,
        pe: peSym ? data.data?.[`${fnoExchange}:${peSym}`] || null : null,
      });
      setDepthError(null);
    } catch (err) {
      console.error("ATM depth snapshot fetch failed:", err);
    }
  };

  const fetchExpiryChain = async () => {
    if (!isLoggedIn || !expiryDate) return;

    const storedApiKey = localStorage.getItem("kite_api_key");
    const accessToken = localStorage.getItem("kite_access_token");
    if (!storedApiKey || !accessToken) return;

    setExpiryChainLoading(true);
    setExpiryChainError(null);
    try {
      const response = await fetch(
        `${API_URL}/api/instruments/nifty-expiry-chain?expiry=${encodeURIComponent(expiryDate)}&underlying=${encodeURIComponent(indexUnderlying)}`,
        {
          headers: {
            Authorization: `token ${storedApiKey}:${accessToken}`,
          },
        },
      );
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(
          err.message || err.error || "Failed to load strike chain",
        );
      }
      const data = await response.json();
      if (data.status === "success" && data.data) {
        setExpiryChainCe(data.data.ce || []);
        setExpiryChainPe(data.data.pe || []);
      }

      // Prime depth for currently selected strikes after a refresh.
      if (expiryCeOption || expiryPeOption) {
        fetchExpiryDepthSnapshot(
          expiryCeOption?.tradingsymbol,
          expiryPeOption?.tradingsymbol,
        );
      }
    } catch (error) {
      console.error("Expiry chain fetch error:", error);
      setExpiryChainError(error.message);
      setExpiryChainCe([]);
      setExpiryChainPe([]);
    } finally {
      setExpiryChainLoading(false);
    }
  };

  // One-shot full quote fetch for selected expiry legs (OHLC + depth).
  const fetchExpiryDepthSnapshot = async (ceSym, peSym) => {
    try {
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");
      if (!storedApiKey || !accessToken) return;

      const instruments = [ceSym, peSym].filter(Boolean).map(
        (s) => `${fnoExchange}:${s}`,
      );
      if (instruments.length === 0) return;
      const queryString = instruments
        .map((i) => `i=${encodeURIComponent(i)}`)
        .join("&");
      const response = await fetch(`${API_URL}/api/quote?${queryString}`, {
        headers: { Authorization: `token ${storedApiKey}:${accessToken}` },
      });
      if (!response.ok) return;
      const data = await response.json();
      setExpiryMarketDepth({
        ce: ceSym ? data.data?.[`${fnoExchange}:${ceSym}`] || null : null,
        pe: peSym ? data.data?.[`${fnoExchange}:${peSym}`] || null : null,
      });
      setExpiryDepthError(null);
    } catch (err) {
      console.error("Expiry depth snapshot fetch failed:", err);
    }
  };

  const expiryFilteredCe = useMemo(() => {
    const q = expiryStrikeFilter.trim().toLowerCase();
    if (!q) return expiryChainCe;
    return expiryChainCe.filter(
      (row) =>
        String(row.strike).includes(q) ||
        (row.tradingsymbol || "").toLowerCase().includes(q),
    );
  }, [expiryChainCe, expiryStrikeFilter]);

  const expiryFilteredPe = useMemo(() => {
    const q = expiryStrikeFilter.trim().toLowerCase();
    if (!q) return expiryChainPe;
    return expiryChainPe.filter(
      (row) =>
        String(row.strike).includes(q) ||
        (row.tradingsymbol || "").toLowerCase().includes(q),
    );
  }, [expiryChainPe, expiryStrikeFilter]);

  // Nearby ATM strikes: CE above ATM, PE below ATM (nearest 8 per side).
  // ATM is anchored on the synthetic future price when available, else the
  // futures LTP, else the spot index LTP.
  const NEARBY_STRIKE_COUNT = 8;
  const atmAnchorLtp = syntheticFutureLtp ?? futuresLtp ?? indexLtp;
  const atmStrike = useMemo(() => {
    if (!atmAnchorLtp || expiryChainCe.length === 0) return null;
    return expiryChainCe.reduce(
      (closest, row) =>
        Math.abs(Number(row.strike) - atmAnchorLtp) < Math.abs(closest - atmAnchorLtp)
          ? Number(row.strike)
          : closest,
      Number(expiryChainCe[0].strike),
    );
  }, [expiryChainCe, atmAnchorLtp]);

  const expiryNearbyCe = useMemo(() => {
    if (!atmStrike || expiryChainCe.length === 0) return [];
    const above = expiryChainCe
      .filter((r) => Number(r.strike) >= atmStrike)
      .map((r) => ({ ...r, _diff: Number(r.strike) - atmStrike }));
    above.sort((a, b) => a._diff - b._diff);
    return above.slice(0, NEARBY_STRIKE_COUNT);
  }, [expiryChainCe, atmStrike, NEARBY_STRIKE_COUNT]);

  const expiryNearbyPe = useMemo(() => {
    if (!atmStrike || expiryChainPe.length === 0) return [];
    const below = expiryChainPe
      .filter((r) => Number(r.strike) <= atmStrike)
      .map((r) => ({ ...r, _diff: atmStrike - Number(r.strike) }));
    below.sort((a, b) => a._diff - b._diff);
    return below.slice(0, NEARBY_STRIKE_COUNT);
  }, [expiryChainPe, atmStrike, NEARBY_STRIKE_COUNT]);

  // Keep token → tradingsymbol mapping current for the WebSocket chip LTP handler.
  useEffect(() => {
    const next = new Map();
    for (const row of [...expiryNearbyCe, ...expiryNearbyPe]) {
      if (row.instrument_token != null && row.tradingsymbol) {
        next.set(String(row.instrument_token), row.tradingsymbol);
      }
    }
    nearbySymbolByTokenRef.current = next;
  }, [expiryNearbyCe, expiryNearbyPe]);

  const { expiryCeEstimatedBuyNotional, expiryPeEstimatedBuyNotional } =
    useMemo(() => {
      let ce = null;
      let pe = null;
      if (
        expiryCeOption &&
        expiryCeOption.last_price != null &&
        expiryCeOption.last_price !== undefined
      ) {
        ce =
          Number(expiryCeOption.last_price) *
          parseInt(String(expiryCeOption.lot_size), 10) *
          lotSize;
      }
      if (
        expiryPeOption &&
        expiryPeOption.last_price != null &&
        expiryPeOption.last_price !== undefined
      ) {
        pe =
          Number(expiryPeOption.last_price) *
          parseInt(String(expiryPeOption.lot_size), 10) *
          lotSize;
      }
      return {
        expiryCeEstimatedBuyNotional: ce,
        expiryPeEstimatedBuyNotional: pe,
      };
    }, [expiryCeOption, expiryPeOption, lotSize]);

  useEffect(() => {
    setExpiryCeOption(null);
    setExpiryPeOption(null);
  }, [expiryDate]);

  useEffect(() => {
    if (!isLoggedIn || activeTab !== "expiryTrading" || !expiryDate) {
      return;
    }
    fetchExpiryChain();
  }, [isLoggedIn, activeTab, expiryDate, indexUnderlying]);

  // Subscribe nearby ATM strikes to WebSocket (LTP) — replaces 2s REST polling.
  useEffect(() => {
    if (!isLoggedIn) return;
    const tokens = [...expiryNearbyCe, ...expiryNearbyPe]
      .map((r) => r.instrument_token)
      .filter((t) => t != null);
    if (tokens.length === 0) return;
    kiteStream.subscribe(tokens, "ltp");
    return () => kiteStream.unsubscribe(tokens);
  }, [isLoggedIn, expiryNearbyCe, expiryNearbyPe, kiteStream.subscribe, kiteStream.unsubscribe]);

  // Subscribe the open position legs to the WebSocket (LTP) so the current
  // straddle price keeps ticking even when their strike is no longer the ATM.
  const activePositionTokens = useMemo(() => {
    const tokens = [cePosition, pePosition, expiryCePosition, expiryPePosition]
      .map((p) => p?.instrument_token)
      .filter((t) => t != null)
      .map((t) => Number(t));
    return Array.from(new Set(tokens));
  }, [
    cePosition?.instrument_token,
    pePosition?.instrument_token,
    expiryCePosition?.instrument_token,
    expiryPePosition?.instrument_token,
  ]);

  useEffect(() => {
    positionTokenSetRef.current = new Set(activePositionTokens.map(String));
  }, [activePositionTokens]);

  useEffect(() => {
    if (!isLoggedIn || activePositionTokens.length === 0) return undefined;
    kiteStream.subscribe(activePositionTokens, "ltp");
    return () => kiteStream.unsubscribe(activePositionTokens);
  }, [isLoggedIn, activePositionTokens, kiteStream.subscribe, kiteStream.unsubscribe]);

  // Reset ATM when session/expiry/underlying change
  useEffect(() => {
    setAtmOptions({ ce: null, pe: null });
    setAtmError(null);
    setSyntheticFutureLtp(null);
    setSyntheticFutureBasis(null);
    setSyntheticFutureError(null);
  }, [isLoggedIn, expiryDate, indexUnderlying]);

  // Auto-fetch ATM options whenever they are null but we have all the data needed.
  // Re-fetch when the anchor price (synthetic future, else futures LTP, else
  // spot) changes so the ATM strikes track the anchor even if it first loaded
  // after the spot.
  useEffect(() => {
    if (!isLoggedIn || !indexLtp || !expiryDate) return;
    const anchor = syntheticFutureLtp ?? futuresLtp ?? indexLtp;
    // Only auto-fetch when both CE and PE are null (meaning we haven't loaded them yet)
    if (atmOptions.ce === null && atmOptions.pe === null) {
      fetchAtmOptions();
    } else if (anchor != null && atmAnchorLtp != null && Math.abs(anchor - atmAnchorLtp) > 0.001) {
      // Anchor moved — the loaded strikes are stale relative to the current anchor price.
      fetchAtmOptions();
    }
  }, [isLoggedIn, indexLtp, expiryDate, atmOptions.ce, atmOptions.pe, futuresLtp, syntheticFutureLtp, atmAnchorLtp]);

  // Subscribe ATM CE/PE to WebSocket (full depth + LTP) — replaces 1s REST polling.
  useEffect(() => {
    if (!isLoggedIn || !atmOptions.ce || !atmOptions.pe) return;
    const tokens = [atmOptions.ce.instrument_token, atmOptions.pe.instrument_token].filter(
      (t) => t != null,
    );
    if (tokens.length === 0) return;
    kiteStream.subscribe(tokens, "full");
    return () => kiteStream.unsubscribe(tokens);
  }, [
    isLoggedIn,
    atmOptions.ce?.instrument_token,
    atmOptions.pe?.instrument_token,
    kiteStream.subscribe,
    kiteStream.unsubscribe,
  ]);

  // --- Candlestick chart: fetch historical data once per context change ---
  // Live ticks update the forming candle via WebSocket; the manual refresh
  // button re-fetches the full day's history.
  useEffect(() => {
    if (!chartVisible || !isLoggedIn) return;

    const ceToken = atmOptions?.ce?.instrument_token;
    const peToken = atmOptions?.pe?.instrument_token;
    if (!ceToken && !peToken) return;

    setChartLoading(true);
    Promise.allSettled([
      ceToken ? fetchHistoricalData("ce", ceToken) : Promise.resolve(),
      peToken ? fetchHistoricalData("pe", peToken) : Promise.resolve(),
    ]).finally(() => setChartLoading(false));
  }, [
    chartVisible,
    chartInterval,
    chartReloadNonce,
    isLoggedIn,
    atmOptions?.ce?.instrument_token,
    atmOptions?.pe?.instrument_token,
    fetchHistoricalData,
  ]);

  // --- Candlestick chart: init chart instances (one per leg) ---
  useEffect(() => {
    if (!chartVisible) return;

    const cleanups = [];
    tradingChartLegs.forEach((leg) => {
      const refs = tradingChartLegRefs[leg];
      const el = refs.containerRef.current;
      if (!el) return;

      const chart = createChart(el, {
        autoSize: true,
        layout: {
          background: { color: "#ffffff" },
          textColor: "#333",
        },
        grid: {
          vertLines: { color: "#f0f0f0" },
          horzLines: { color: "#f0f0f0" },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          tickMarkFormatter: formatIstChartTime,
          barSpacing: chartBarSpacing,
        },
        localization: {
          timeFormatter: formatIstChartTime,
        },
        crosshair: { mode: CrosshairMode.Normal },
        rightPriceScale: {
          borderColor: "#ddd",
          scaleMargins: { top: chartScaleMargin / 100, bottom: chartScaleMargin / 100 },
        },
      });

      const candleSeries = chart.addSeries(CandlestickSeries, {
        upColor: "#26a69a",
        downColor: "#ef5350",
        borderUpColor: "#26a69a",
        borderDownColor: "#ef5350",
        wickUpColor: "#26a69a",
        wickDownColor: "#ef5350",
      });

      const volumeSeries = chart.addSeries(HistogramSeries, {
        priceFormat: { type: "volume" },
        priceScaleId: "volume",
      });
      chart.priceScale("volume").applyOptions({
        scaleMargins: { top: 0.85, bottom: 0 },
      });

      const captureView = () => {
        const context = refs.contextRef.current;
        const range = chart.timeScale().getVisibleLogicalRange();
        if (context && range) {
          refs.viewByContextRef.current.set(context, range);
          refs.priceScaleByContextRef.current.set(
            context,
            chart.priceScale("right").options(),
          );
        }
      };

      chart.timeScale().subscribeVisibleLogicalRangeChange(captureView);

      refs.chartRef.current = chart;
      refs.candleSeriesRef.current = candleSeries;
      refs.volumeSeriesRef.current = volumeSeries;

      cleanups.push(() => {
        captureView();
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(captureView);
        chart.remove();
        refs.chartRef.current = null;
        refs.candleSeriesRef.current = null;
        refs.volumeSeriesRef.current = null;
        refs.entryLineRef.current = null;
        refs.slLineRef.current = null;
        refs.targetLineRef.current = null;
        refs.contextRef.current = null;
        refs.dataRef.current = [];
      });
    });

    return () => cleanups.forEach((fn) => fn());
  }, [chartVisible]);

  // --- Candlestick chart: live-apply display settings without re-creating ---
  useEffect(() => {
    const scaleMargin = chartScaleMargin / 100;
    tradingChartLegs.forEach((leg) => {
      const chart = tradingChartLegRefs[leg].chartRef.current;
      if (!chart) return;
      chart.applyOptions({
        timeScale: { barSpacing: chartBarSpacing },
        rightPriceScale: { scaleMargins: { top: scaleMargin, bottom: scaleMargin } },
      });
    });
  }, [chartBarSpacing, chartScaleMargin]);

  // --- Candlestick chart: update data on existing series (per leg) ---
  useEffect(() => {
    if (!chartVisible) return;

    tradingChartLegs.forEach((leg) => {
      const refs = tradingChartLegRefs[leg];
      if (!refs.candleSeriesRef.current) return;

      const data = leg === "ce" ? chartDataCE : chartDataPE;
      const volumeData = leg === "ce" ? chartVolumeCE : chartVolumePE;
      const token =
        leg === "ce" ? atmOptions?.ce?.instrument_token : atmOptions?.pe?.instrument_token;
      const context = token ? `${indexUnderlying}:${leg}:${token}:${chartInterval}` : null;
      if (!data?.length || !context) return;

      const previousContext = refs.contextRef.current;
      if (previousContext && previousContext !== context) {
        const range = refs.chartRef.current?.timeScale().getVisibleLogicalRange();
        if (range) {
          refs.viewByContextRef.current.set(previousContext, range);
          refs.priceScaleByContextRef.current.set(
            previousContext,
            refs.chartRef.current?.priceScale("right").options(),
          );
        }
        refs.dataRef.current = [];
      }

      refs.contextRef.current = context;
      const savedRange = refs.viewByContextRef.current.get(context);
      refs.candleSeriesRef.current.setData(data);
      if (refs.volumeSeriesRef.current && volumeData?.length) {
        refs.volumeSeriesRef.current.setData(volumeData);
      }
      if (savedRange) {
        refs.chartRef.current?.timeScale().setVisibleLogicalRange(savedRange);
      } else {
        const visibleCount = Math.min(data.length, 50);
        refs.chartRef.current?.timeScale().setVisibleLogicalRange({
          from: data.length - visibleCount,
          to: data.length,
        });
      }
      // Apply bar spacing after viewport is set so it takes effect
      refs.chartRef.current?.timeScale().applyOptions({ barSpacing: chartBarSpacing });

      // Center charts: on context change, compute asymmetric price-scale margins
      // so the current LTP sits at the exact vertical center of the chart.
      if (centerChartsEnabled && previousContext && previousContext !== context) {
        const ltp = leg === "ce" ? atmOptions.ce?.last_price : atmOptions.pe?.last_price;
        const visCount = Math.min(data.length, 50);
        const visData = data.slice(data.length - visCount);
        if (ltp != null && visData.length > 0) {
          let minP = Infinity, maxP = -Infinity;
          for (const c of visData) {
            if (c.low < minP) minP = c.low;
            if (c.high > maxP) maxP = c.high;
          }
          if (minP < maxP && ltp >= minP && ltp <= maxP) {
            const baseM = chartScaleMargin / 100;
            const f = (ltp - minP) / (maxP - minP); // LTP position in data range (0–1)
            let topM = baseM, botM = baseM;
            if (f < 0.5) {
              // LTP below centre — increase bottom margin to push it up
              botM = Math.max(baseM, Math.min(0.6, (0.5 - f * (1 - baseM)) / (1 - f)));
            } else if (f > 0.5) {
              // LTP above centre — increase top margin to drag it down
              topM = Math.max(baseM, Math.min(0.6, (baseM + f - f * baseM - 0.5) / f));
            }
            refs.chartRef.current?.priceScale("right").applyOptions({
              autoScale: true,
              scaleMargins: { top: topM, bottom: botM },
            });
          } else {
            refs.chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
          }
        } else {
          refs.chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
        }
      }

      refs.dataRef.current = data;
    });
  }, [
    chartVisible,
    chartInterval,
    chartDataCE,
    chartDataPE,
    chartVolumeCE,
    chartVolumePE,
    indexUnderlying,
    atmOptions?.ce?.instrument_token,
    atmOptions?.pe?.instrument_token,
    centerChartsEnabled,
    chartScaleMargin,
  ]);

  // --- Candlestick chart: merge WebSocket ticks into the forming candle ---
  // Runs after every render (live quotes trigger state updates), so the latest
  // bar refreshes without re-fetching the entire day's history.
  useEffect(() => {
    if (!chartVisible) return;

    tradingChartLegs.forEach((leg) => {
      const refs = tradingChartLegRefs[leg];
      const series = refs.candleSeriesRef.current;
      const volumeSeries = refs.volumeSeriesRef.current;
      if (!series) return;

      const token =
        leg === "ce" ? atmOptions?.ce?.instrument_token : atmOptions?.pe?.instrument_token;
      if (token == null) return;

      const candle = liveCandleRef.current.get(String(token));
      if (!candle) return;
      series.update(candle);

      const bucketVolume = liveBucketVolumeRef.current.get(String(token));
      if (volumeSeries && bucketVolume) {
        volumeSeries.update(bucketVolume);
      }
    });
  });

  // --- Candlestick chart: price lines (entry, SL, target) — per leg ---
  useEffect(() => {
    if (!chartVisible) return;

    tradingChartLegs.forEach((leg) => {
      const refs = tradingChartLegRefs[leg];
      if (!refs.candleSeriesRef.current) return;

      const series = refs.candleSeriesRef.current;
      const position = leg === "ce" ? cePosition : pePosition;
      const activeBOs = Object.values(activeBracketOrders).filter(
        (bo) => bo.optionType.toUpperCase() === leg.toUpperCase(),
      );
      const activeBO = activeBOs.length > 0 ? activeBOs[0] : null;

      // Remove old price lines
      if (refs.entryLineRef.current) {
        series.removePriceLine(refs.entryLineRef.current);
        refs.entryLineRef.current = null;
      }
      if (refs.slLineRef.current) {
        series.removePriceLine(refs.slLineRef.current);
        refs.slLineRef.current = null;
      }
      if (refs.targetLineRef.current) {
        series.removePriceLine(refs.targetLineRef.current);
        refs.targetLineRef.current = null;
      }

      const entryPrice = activeBO?.entryPrice || position?.entryPrice;
      if (entryPrice) {
        refs.entryLineRef.current = series.createPriceLine({
          price: entryPrice,
          color: "#2196F3",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "Entry",
        });
      }

      if (activeBO?.slPrice) {
        refs.slLineRef.current = series.createPriceLine({
          price: activeBO.slPrice,
          color: "#ef5350",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "SL",
        });
      }

      if (activeBO?.targetPrice) {
        refs.targetLineRef.current = series.createPriceLine({
          price: activeBO.targetPrice,
          color: "#4caf50",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "Target",
        });
      }
    });
  }, [chartVisible, cePosition, pePosition, activeBracketOrders]);

  // --- Expiry candlestick chart: fetch historical data ---
  const fetchExpiryHistoricalData = useCallback(
    async (optionType, token) => {
      if (!token) return;
      const requestId = ++expiryChartRequestRef.current[optionType];
      const storedApiKey = localStorage.getItem("kite_api_key");
      const accessToken = localStorage.getItem("kite_access_token");
      if (!storedApiKey || !accessToken) return;

      const ist = getIstDateTime();
      const from = `${ist.today} 09:15:00`;

      try {
        const resp = await fetch(
          `${API_URL}/api/historical/${chartInterval}?instrument_token=${token}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(ist.now)}`,
          {
            headers: {
              Authorization: `token ${storedApiKey}:${accessToken}`,
            },
          },
        );
        if (!resp.ok) {
          throw new Error(`Historical data request failed with ${resp.status}`);
        }
        const json = await resp.json();
        if (requestId !== expiryChartRequestRef.current[optionType]) return;
        if (json.status === "success" && json.data?.candles) {
          const { candles, volumes } = normalizeCandles(json.data.candles);
          if (optionType === "ce") {
            setExpiryChartDataCE(candles);
            setExpiryChartVolumeCE(volumes);
          } else {
            setExpiryChartDataPE(candles);
            setExpiryChartVolumePE(volumes);
          }
        }
      } catch (err) {
        console.error("Expiry historical data fetch failed:", err);
      }
    },
    [chartInterval],
  );

  // --- Expiry chart: fetch historical data once per context change ---
  useEffect(() => {
    if (!expiryChartVisible || !isLoggedIn) return;
    const ceToken = expiryCeOption?.instrument_token;
    const peToken = expiryPeOption?.instrument_token;
    if (!ceToken && !peToken) return;

    setExpiryChartLoading(true);
    Promise.allSettled([
      ceToken ? fetchExpiryHistoricalData("ce", ceToken) : Promise.resolve(),
      peToken ? fetchExpiryHistoricalData("pe", peToken) : Promise.resolve(),
    ]).finally(() => setExpiryChartLoading(false));
  }, [
    expiryChartVisible,
    chartInterval,
    expiryChartReloadNonce,
    isLoggedIn,
    expiryCeOption?.instrument_token,
    expiryPeOption?.instrument_token,
    fetchExpiryHistoricalData,
  ]);

  // --- Expiry chart: init chart instances (one per leg) ---
  useEffect(() => {
    if (!expiryChartVisible) return;

    const cleanups = [];
    expiryChartLegs.forEach((leg) => {
      const refs = expiryChartLegRefs[leg];
      const el = refs.expiryContainerRef.current;
      if (!el) return;

      const chart = createChart(el, {
        autoSize: true,
        layout: {
          background: { color: "#ffffff" },
          textColor: "#333",
        },
        grid: {
          vertLines: { color: "#f0f0f0" },
          horzLines: { color: "#f0f0f0" },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          tickMarkFormatter: formatIstChartTime,
          barSpacing: chartBarSpacing,
        },
        localization: {
          timeFormatter: formatIstChartTime,
        },
        crosshair: { mode: CrosshairMode.Normal },
        rightPriceScale: {
          borderColor: "#ddd",
          scaleMargins: { top: chartScaleMargin / 100, bottom: chartScaleMargin / 100 },
        },
      });

      const candleSeries = chart.addSeries(CandlestickSeries, {
        upColor: "#26a69a",
        downColor: "#ef5350",
        borderUpColor: "#26a69a",
        borderDownColor: "#ef5350",
        wickUpColor: "#26a69a",
        wickDownColor: "#ef5350",
      });

      const volumeSeries = chart.addSeries(HistogramSeries, {
        priceFormat: { type: "volume" },
        priceScaleId: "expiryVolume",
      });
      chart.priceScale("expiryVolume").applyOptions({
        scaleMargins: { top: 0.85, bottom: 0 },
      });

      const captureView = () => {
        const context = refs.expiryContextRef.current;
        const range = chart.timeScale().getVisibleLogicalRange();
        if (context && range) {
          refs.expiryViewByContextRef.current.set(context, range);
          refs.expiryPriceScaleByContextRef.current.set(
            context,
            chart.priceScale("right").options(),
          );
        }
      };

      chart.timeScale().subscribeVisibleLogicalRangeChange(captureView);

      refs.expiryChartRef.current = chart;
      refs.expiryCandleSeriesRef.current = candleSeries;
      refs.expiryVolumeSeriesRef.current = volumeSeries;

      cleanups.push(() => {
        captureView();
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(captureView);
        chart.remove();
        refs.expiryChartRef.current = null;
        refs.expiryCandleSeriesRef.current = null;
        refs.expiryVolumeSeriesRef.current = null;
        refs.expiryEntryLineRef.current = null;
        refs.expirySlLineRef.current = null;
        refs.expiryTargetLineRef.current = null;
        refs.expiryContextRef.current = null;
        refs.expiryDataRef.current = [];
      });
    });

    return () => cleanups.forEach((fn) => fn());
  }, [expiryChartVisible]);

  // --- Expiry chart: live-apply display settings without re-creating ---
  useEffect(() => {
    const scaleMargin = chartScaleMargin / 100;
    expiryChartLegs.forEach((leg) => {
      const chart = expiryChartLegRefs[leg].expiryChartRef.current;
      if (!chart) return;
      chart.applyOptions({
        timeScale: { barSpacing: chartBarSpacing },
        rightPriceScale: { scaleMargins: { top: scaleMargin, bottom: scaleMargin } },
      });
    });
  }, [chartBarSpacing, chartScaleMargin]);

  // --- Expiry chart: update data on existing series (per leg) ---
  useEffect(() => {
    if (!expiryChartVisible) return;

    expiryChartLegs.forEach((leg) => {
      const refs = expiryChartLegRefs[leg];
      if (!refs.expiryCandleSeriesRef.current) return;

      const data = leg === "ce" ? expiryChartDataCE : expiryChartDataPE;
      const volumeData = leg === "ce" ? expiryChartVolumeCE : expiryChartVolumePE;
      if (!data?.length) return;

      const token =
        leg === "ce" ? expiryCeOption?.instrument_token : expiryPeOption?.instrument_token;
      const context = token
        ? `${indexUnderlying}:${leg}:${token}:${chartInterval}`
        : null;
      if (!context) return;

      const previousContext = refs.expiryContextRef.current;
      if (previousContext && previousContext !== context) {
        const range = refs.expiryChartRef.current
          ?.timeScale()
          .getVisibleLogicalRange();
        if (range) {
          refs.expiryViewByContextRef.current.set(previousContext, range);
          refs.expiryPriceScaleByContextRef.current.set(
            previousContext,
            refs.expiryChartRef.current?.priceScale("right").options(),
          );
        }
        refs.expiryDataRef.current = [];
      }

      refs.expiryContextRef.current = context;
      const savedRange = refs.expiryViewByContextRef.current.get(context);
      refs.expiryCandleSeriesRef.current.setData(data);
      if (refs.expiryVolumeSeriesRef.current && volumeData?.length) {
        refs.expiryVolumeSeriesRef.current.setData(volumeData);
      }
      if (savedRange) {
        refs.expiryChartRef.current?.timeScale().setVisibleLogicalRange(savedRange);
      } else {
        refs.expiryChartRef.current?.timeScale().fitContent();
      }
      // Apply bar spacing after viewport is set so it takes effect
      refs.expiryChartRef.current?.timeScale().applyOptions({ barSpacing: chartBarSpacing });

      // Center charts: on context change, compute asymmetric price-scale margins
      // so the current LTP sits at the exact vertical center of the chart.
      if (centerChartsEnabled && previousContext && previousContext !== context) {
        const ltp = leg === "ce" ? expiryCeOption?.last_price : expiryPeOption?.last_price;
        const visCount = Math.min(data.length, 50);
        const visData = data.slice(data.length - visCount);
        if (ltp != null && visData.length > 0) {
          let minP = Infinity, maxP = -Infinity;
          for (const c of visData) {
            if (c.low < minP) minP = c.low;
            if (c.high > maxP) maxP = c.high;
          }
          if (minP < maxP && ltp >= minP && ltp <= maxP) {
            const baseM = chartScaleMargin / 100;
            const f = (ltp - minP) / (maxP - minP);
            let topM = baseM, botM = baseM;
            if (f < 0.5) {
              // LTP below centre — increase bottom margin to push it up
              botM = Math.max(baseM, Math.min(0.6, (0.5 - f * (1 - baseM)) / (1 - f)));
            } else if (f > 0.5) {
              // LTP above centre — increase top margin to drag it down
              topM = Math.max(baseM, Math.min(0.6, (baseM + f - f * baseM - 0.5) / f));
            }
            refs.expiryChartRef.current?.priceScale("right").applyOptions({
              autoScale: true,
              scaleMargins: { top: topM, bottom: botM },
            });
          } else {
            refs.expiryChartRef.current?.priceScale("right").applyOptions({ autoScale: true });
          }
        } else {
          refs.expiryChartRef.current?.priceScale("right").applyOptions({ autoScale: true });
        }
      }

      refs.expiryDataRef.current = data;
    });
  }, [
    expiryChartVisible,
    chartInterval,
    expiryChartDataCE,
    expiryChartDataPE,
    expiryChartVolumeCE,
    expiryChartVolumePE,
    indexUnderlying,
    expiryCeOption?.instrument_token,
    expiryPeOption?.instrument_token,
    centerChartsEnabled,
    chartScaleMargin,
  ]);

  // --- Expiry chart: merge WebSocket ticks into the forming candle ---
  useEffect(() => {
    if (!expiryChartVisible) return;

    expiryChartLegs.forEach((leg) => {
      const refs = expiryChartLegRefs[leg];
      const series = refs.expiryCandleSeriesRef.current;
      const volumeSeries = refs.expiryVolumeSeriesRef.current;
      if (!series) return;

      const token =
        leg === "ce" ? expiryCeOption?.instrument_token : expiryPeOption?.instrument_token;
      if (token == null) return;

      const candle = liveCandleRef.current.get(String(token));
      if (!candle) return;
      series.update(candle);

      const bucketVolume = liveBucketVolumeRef.current.get(String(token));
      if (volumeSeries && bucketVolume) {
        volumeSeries.update(bucketVolume);
      }
    });
  });

  // --- Expiry chart: price lines (entry, SL, target) — per leg ---
  useEffect(() => {
    if (!expiryChartVisible) return;

    expiryChartLegs.forEach((leg) => {
      const refs = expiryChartLegRefs[leg];
      if (!refs.expiryCandleSeriesRef.current) return;

      const series = refs.expiryCandleSeriesRef.current;
      const position = leg === "ce" ? expiryCePosition : expiryPePosition;
      const activeBOs = Object.values(activeBracketOrders).filter(
        (bo) =>
          bo.optionType.toUpperCase() === leg.toUpperCase() &&
          bo.source === "expiry",
      );
      const activeBO = activeBOs.length > 0 ? activeBOs[0] : null;

      if (refs.expiryEntryLineRef.current) {
        series.removePriceLine(refs.expiryEntryLineRef.current);
        refs.expiryEntryLineRef.current = null;
      }
      if (refs.expirySlLineRef.current) {
        series.removePriceLine(refs.expirySlLineRef.current);
        refs.expirySlLineRef.current = null;
      }
      if (refs.expiryTargetLineRef.current) {
        series.removePriceLine(refs.expiryTargetLineRef.current);
        refs.expiryTargetLineRef.current = null;
      }

      const entryPrice = activeBO?.entryPrice || position?.entryPrice;
      if (entryPrice) {
        refs.expiryEntryLineRef.current = series.createPriceLine({
          price: entryPrice,
          color: "#2196F3",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "Entry",
        });
      }

      if (activeBO?.slPrice) {
        refs.expirySlLineRef.current = series.createPriceLine({
          price: activeBO.slPrice,
          color: "#ef5350",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "SL",
        });
      }

      if (activeBO?.targetPrice) {
        refs.expiryTargetLineRef.current = series.createPriceLine({
          price: activeBO.targetPrice,
          color: "#4caf50",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "Target",
        });
      }
    });
  }, [
    expiryChartVisible,
    expiryCePosition,
    expiryPePosition,
    activeBracketOrders,
  ]);

  // Subscribe expiry-selected legs to WebSocket (full) — replaces 1s REST
  // LTP + depth polling, and keeps streaming off-tab so auto exit / stop loss
  // monitoring stays fresh. Positions in the expiry tab are always tied to the
  // currently selected strike, so the selected option token is the stream key.
  useEffect(() => {
    if (!isLoggedIn) {
      setExpiryMarketDepth({ ce: null, pe: null });
      return;
    }

    const ceToken = expiryCeOption?.instrument_token;
    const peToken = expiryPeOption?.instrument_token;
    const tokens = [ceToken, peToken].filter((t) => t != null);
    if (tokens.length === 0) {
      setExpiryMarketDepth({ ce: null, pe: null });
      return;
    }

    kiteStream.subscribe(tokens, "full");
    return () => kiteStream.unsubscribe(tokens);
  }, [
    isLoggedIn,
    expiryCeOption?.instrument_token,
    expiryPeOption?.instrument_token,
    kiteStream.subscribe,
    kiteStream.unsubscribe,
  ]);

  // Keyboard-editable price component for target & stop-loss
  const EditablePrice = ({
    entryOrderId,
    type,
    currentPrice,
    orderId,
    editingPrice,
    setEditingPrice,
    modifyBracketOrder,
  }) => {
    const key = `${entryOrderId}-${type}`;
    const edit = editingPrice[key];
    const isEditing = edit && !edit.confirmed;
    const step = 0.05;

    const startEdit = () => {
      if (currentPrice == null) return;
      setEditingPrice((prev) => ({
        ...prev,
        [key]: { type, value: currentPrice.toFixed(0), confirmed: false },
      }));
    };

    const handleKeyDown = (e) => {
      if (!edit) return;
      let newVal = parseFloat(edit.value) || currentPrice;
      if (e.key === "ArrowUp") {
        newVal += e.shiftKey ? 10 : 1;
        e.preventDefault();
      } else if (e.key === "ArrowDown") {
        newVal -= e.shiftKey ? 10 : 1;
        e.preventDefault();
      } else if (e.key === "Enter") {
        setEditingPrice((prev) => ({
          ...prev,
          [key]: { ...edit, value: newVal.toFixed(2), confirmed: true },
        }));
        e.preventDefault();
        return;
      } else if (e.key === "Escape") {
        setEditingPrice((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        e.preventDefault();
        return;
      }
      if (newVal > 0 && Number.isFinite(newVal)) {
        setEditingPrice((prev) => ({
          ...prev,
          [key]: { ...edit, value: newVal.toFixed(2) },
        }));
      }
    };

    const confirmUpdate = () => {
      const newPrice = parseFloat(edit.value);
      if (newPrice > 0 && Number.isFinite(newPrice)) {
        modifyBracketOrder(entryOrderId, type, newPrice);
      }
      setEditingPrice((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const cancelEdit = () => {
      setEditingPrice((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    // Target is always editable (LTP-monitored, no Kite order needed).
    // Stop-loss is editable only if a Kite order exists.
    if (type === "stoploss" && !orderId) {
      return (
        <div className="price-value editable-price failed">Not placed</div>
      );
    }

    if (edit?.confirmed) {
      return (
        <div className="price-value editable-price confirming">
          <span>
            {type === "target" ? "Target" : "Stop Loss"}: ₹
            {currentPrice.toFixed(2)} → ₹{edit.value}?
          </span>
          <button className="confirm-edit-btn" onClick={confirmUpdate}>
            Confirm
          </button>
          <button className="cancel-edit-btn" onClick={cancelEdit}>
            Cancel
          </button>
        </div>
      );
    }

    return (
      <div
        className="price-value editable-price"
        onClick={startEdit}
        title="Click to edit, arrow keys to change"
      >
        {isEditing ? (
          <span className="editing">
            ₹<span className="edit-cursor">{edit.value}</span>
          </span>
        ) : (
          `₹${currentPrice?.toFixed(2) || "N/A"}`
        )}
      </div>
    );
  };

  return (
    <div className="app">
      {/* Toast Notifications */}
      <Toaster
        position="top-right"
        reverseOrder={false}
        toastOptions={{
          duration: 3000,
          style: {
            background: "#363636",
            color: "#fff",
            padding: "16px",
            borderRadius: "8px",
            fontSize: "14px",
            maxWidth: "500px",
          },
          success: {
            duration: 3000,
            iconTheme: {
              primary: "#10b981",
              secondary: "#fff",
            },
          },
          error: {
            duration: 4000,
            iconTheme: {
              primary: "#ef4444",
              secondary: "#fff",
            },
          },
          loading: {
            iconTheme: {
              primary: "#3b82f6",
              secondary: "#fff",
            },
          },
        }}
      />

      {/* Top App Bar */}
      <nav className="app-bar">
        <div className="app-bar-content">
          <div className="app-bar-left">
            <h1 className="app-title">Zerodha Quick Trade</h1>
            <div
              className="index-underlying-toggle"
              role="group"
              aria-label="Index underlying"
            >
              <button
                type="button"
                className={`index-toggle-btn ${indexUnderlying === "nifty" ? "active" : ""}`}
                onClick={() => switchIndexUnderlying("nifty")}
              >
                NIFTY
              </button>
              <button
                type="button"
                className={`index-toggle-btn ${indexUnderlying === "sensex" ? "active" : ""}`}
                onClick={() => switchIndexUnderlying("sensex")}
              >
                SENSEX
              </button>
            </div>
            <div className="expiry-date-field">
              <label htmlFor="expiry-date">Expiry Date</label>
              <input
                id="expiry-date"
                type="date"
                value={expiryDate}
                onChange={(e) => {
                  setExpiryDate(e.target.value);
                  setCachedExpiry(indexUnderlying, e.target.value);
                }}
                className="expiry-date-input"
              />
            </div>
          </div>

          <div className="app-bar-right">
            <button
              className={`app-bar-btn sound-toggle-btn ${soundEnabled ? "active" : ""}`}
              onClick={() => setSoundEnabled((prev) => !prev)}
              title={soundEnabled ? "Sound alerts: ON" : "Sound alerts: OFF"}
            >
              <span className="icon">{soundEnabled ? "🔊" : "🔇"}</span>
            </button>
            {isLoggedIn ? (
              <>
                <button className="app-bar-btn" onClick={fetchUserProfile} title="Profile">
                  <span className="icon">👤</span>
                </button>
                <button className="app-bar-btn" onClick={fetchUserFunds} title="Funds &amp; Margin">
                  <span className="icon">💰</span>
                </button>
                <button className="app-bar-btn copy-token-btn" onClick={handleCopyToken} title="Copy access token">
                  <span className="icon">📋</span>
                </button>
                <button
                  className="app-bar-btn clear-state-btn"
                  onClick={handleClearAllState}
                  title="Clear all state"
                >
                  <span className="icon">🗑️</span>
                </button>
                <button
                  className="app-bar-btn logout-btn"
                  onClick={handleLogout}
                  title="Logout"
                >
                  <span className="icon">🚪</span>
                </button>
              </>
            ) : (
              <button
                className="app-bar-btn login-btn"
                onClick={handleLoginClick}
                title="Login to Kite"
              >
                <span className="icon">🔐</span>
              </button>
            )}
          </div>
        </div>
      </nav>

      {/* Login Modal */}
      {showLoginModal && (
        <div className="modal-overlay" onClick={handleCloseLoginModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Login to Kite Connect</h2>
              <button className="close-btn" onClick={handleCloseLoginModal}>
                ×
              </button>
            </div>
            <div className="modal-body">
              {!serverStatus.online ? (
                <div style={{ textAlign: "center", padding: "2rem" }}>
                  <p
                    style={{
                      color: "#ef4444",
                      fontSize: "1.2rem",
                      marginBottom: "1rem",
                    }}
                  >
                    ⚠️ Backend Server Offline
                  </p>
                  <p style={{ marginBottom: "1rem" }}>
                    The backend server is not running. Please start it first:
                  </p>
                  <code
                    style={{
                      display: "block",
                      background: "#1e1e1e",
                      color: "#00ff00",
                      padding: "1rem",
                      borderRadius: "8px",
                      marginBottom: "1rem",
                    }}
                  >
                    npm run server
                  </code>
                  <p style={{ fontSize: "0.9rem", color: "#666" }}>
                    Make sure it's running on port {API_URL.split(":").pop()}
                  </p>
                </div>
              ) : !serverStatus.credentialsConfigured ? (
                <div style={{ textAlign: "center", padding: "2rem" }}>
                  <p
                    style={{
                      color: "#f59e0b",
                      fontSize: "1.2rem",
                      marginBottom: "1rem",
                    }}
                  >
                    ⚠️ API Credentials Not Configured
                  </p>
                  <p style={{ marginBottom: "1rem" }}>
                    Please configure your Kite Connect API credentials:
                  </p>
                  <ol
                    style={{
                      textAlign: "left",
                      marginBottom: "1rem",
                      paddingLeft: "2rem",
                    }}
                  >
                    <li>
                      Create a <code>.env.backend</code> file in the project
                      root
                    </li>
                    <li>
                      Add your API credentials:
                      <code
                        style={{
                          display: "block",
                          background: "#1e1e1e",
                          color: "#00ff00",
                          padding: "1rem",
                          borderRadius: "8px",
                          marginTop: "0.5rem",
                        }}
                      >
                        KITE_API_KEY=your_api_key_here{"\n"}
                        KITE_API_SECRET=your_api_secret_here
                      </code>
                    </li>
                    <li>Restart the backend server</li>
                  </ol>
                  <p style={{ fontSize: "0.9rem", color: "#666" }}>
                    Get your credentials from{" "}
                    <a
                      href="https://developers.kite.trade/"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Kite Connect Developer Console
                    </a>
                  </p>
                </div>
              ) : (
                <form onSubmit={handleLoginSubmit}>
                  <div
                    style={{
                      background: "#f0f9ff",
                      border: "1px solid #3b82f6",
                      borderRadius: "8px",
                      padding: "1rem",
                      marginBottom: "1.5rem",
                    }}
                  >
                    <p
                      style={{
                        margin: 0,
                        fontSize: "0.9rem",
                        color: "#1e40af",
                      }}
                    >
                      ℹ️ API credentials are securely stored on the backend
                      server. Just authenticate with Zerodha to login.
                    </p>
                  </div>

                  <div className="form-group">
                    <label>Request Token</label>
                    <input
                      type="text"
                      value={loginForm.requestToken}
                      onChange={(e) =>
                        setLoginForm({
                          ...loginForm,
                          requestToken: e.target.value,
                        })
                      }
                      placeholder="Will be filled automatically after Kite login"
                      required
                      readOnly={!loginForm.requestToken}
                    />
                    <small>
                      Click "Open Kite Login" below to authenticate. You'll be
                      redirected back with the request token automatically
                      filled.
                    </small>
                  </div>

                  <div className="modal-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={openKiteLogin}
                    >
                      Open Kite Login
                    </button>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={!loginForm.requestToken}
                    >
                      {loginForm.requestToken
                        ? "Complete Login"
                        : "Waiting for Kite authentication..."}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Profile Modal */}
      {showProfileModal && (
        <div
          className="modal-overlay"
          onClick={() => setShowProfileModal(false)}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>User Profile</h2>
              <button
                className="close-btn"
                onClick={() => setShowProfileModal(false)}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              {!userProfile ? (
                <div style={{ textAlign: "center", padding: "2rem" }}>
                  <p>Loading profile...</p>
                </div>
              ) : (
                <>
                  <div className="profile-section">
                    <div className="profile-avatar">
                      <span className="avatar-icon">👤</span>
                    </div>
                    <div className="profile-info">
                      <h3>{userProfile.user_name}</h3>
                      <p className="profile-id">ID: {userProfile.user_id}</p>
                    </div>
                  </div>

                  <div className="info-grid">
                    <div className="info-item">
                      <span className="info-label">Email</span>
                      <span className="info-value">{userProfile.email}</span>
                    </div>
                    <div className="info-item">
                      <span className="info-label">User Type</span>
                      <span className="info-value">
                        {userProfile.user_type}
                      </span>
                    </div>
                    <div className="info-item">
                      <span className="info-label">Broker</span>
                      <span className="info-value">{userProfile.broker}</span>
                    </div>
                    <div className="info-item">
                      <span className="info-label">Login Time</span>
                      <span className="info-value">
                        {userProfile.login_time}
                      </span>
                    </div>
                  </div>

                  <div className="info-section">
                    <h4>Enabled Exchanges</h4>
                    <div className="badge-list">
                      {userProfile.exchanges.map((ex) => (
                        <span key={ex} className="badge">
                          {ex}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="info-section">
                    <h4>Available Products</h4>
                    <div className="badge-list">
                      {userProfile.products.map((prod) => (
                        <span key={prod} className="badge badge-product">
                          {prod}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="info-section">
                    <h4>Order Types</h4>
                    <div className="badge-list">
                      {userProfile.order_types.map((type) => (
                        <span key={type} className="badge badge-order">
                          {type}
                        </span>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Funds Modal */}
      {showFundsModal && (
        <div className="modal-overlay" onClick={() => setShowFundsModal(false)}>
          <div
            className="modal modal-large"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>Funds & Margins</h2>
              <button
                className="close-btn"
                onClick={() => setShowFundsModal(false)}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              {!userFunds ? (
                <div style={{ textAlign: "center", padding: "2rem" }}>
                  <p>Loading funds...</p>
                </div>
              ) : (
                <>
                  {/* Equity Section */}
                  <div className="funds-section">
                    <h3 className="funds-title">
                      <span className="icon">📈</span>
                      Equity
                      {userFunds.equity.enabled ? (
                        <span className="status-badge enabled">Enabled</span>
                      ) : (
                        <span className="status-badge disabled">Disabled</span>
                      )}
                    </h3>

                    <div className="funds-summary">
                      <div className="fund-card net-fund">
                        <span className="fund-label">Net Available</span>
                        <span className="fund-value">
                          ₹
                          {userFunds.equity.net.toLocaleString("en-IN", {
                            minimumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                    </div>

                    <div className="funds-grid">
                      <div className="funds-column">
                        <h4>Available</h4>
                        <div className="fund-item">
                          <span>Cash Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.equity.available.cash.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Opening Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.equity.available.opening_balance.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Live Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.equity.available.live_balance.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Collateral</span>
                          <span className="amount">
                            ₹
                            {userFunds.equity.available.collateral.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                      </div>

                      <div className="funds-column">
                        <h4>Utilised</h4>
                        <div className="fund-item">
                          <span>Total Debits</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.equity.utilised.debits.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Exposure</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.equity.utilised.exposure.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>SPAN</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.equity.utilised.span.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Delivery</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.equity.utilised.delivery.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Commodity Section */}
                  <div className="funds-section">
                    <h3 className="funds-title">
                      <span className="icon">🌾</span>
                      Commodity
                      {userFunds.commodity.enabled ? (
                        <span className="status-badge enabled">Enabled</span>
                      ) : (
                        <span className="status-badge disabled">Disabled</span>
                      )}
                    </h3>

                    <div className="funds-summary">
                      <div className="fund-card net-fund">
                        <span className="fund-label">Net Available</span>
                        <span className="fund-value">
                          ₹
                          {userFunds.commodity.net.toLocaleString("en-IN", {
                            minimumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                    </div>

                    <div className="funds-grid">
                      <div className="funds-column">
                        <h4>Available</h4>
                        <div className="fund-item">
                          <span>Cash Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.commodity.available.cash.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Opening Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.commodity.available.opening_balance.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Live Balance</span>
                          <span className="amount">
                            ₹
                            {userFunds.commodity.available.live_balance.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                      </div>

                      <div className="funds-column">
                        <h4>Utilised</h4>
                        <div className="fund-item">
                          <span>Total Debits</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.commodity.utilised.debits.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                        <div className="fund-item">
                          <span>Exposure</span>
                          <span className="amount utilized">
                            ₹
                            {userFunds.commodity.utilised.exposure.toLocaleString(
                              "en-IN",
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}


      {/* Tab Navigation */}
      <div className="tab-navigation">
        <button
          className={`tab-btn ${activeTab === "trading" ? "active" : ""}`}
          onClick={() => setActiveTab("trading")}
        >
          Trading
        </button>
        <button
          className={`tab-btn ${activeTab === "expiryTrading" ? "active" : ""}`}
          onClick={() => setActiveTab("expiryTrading")}
        >
          Expiry Trading
        </button>
        <button
          className={`tab-btn ${activeTab === "orders" ? "active" : ""}`}
          onClick={() => setActiveTab("orders")}
        >
          Orders & Statistics
        </button>
        <button
          className={`tab-btn ${activeTab === "ordersAnalysis" ? "active" : ""}`}
          onClick={() => setActiveTab("ordersAnalysis")}
        >
          Orders Analysis
        </button>
      </div>

      <main className="main-content">
        {/* Trading Tab */}
        {activeTab === "trading" && (
          <>
            {/* Index spot LTP & ATM options */}
            {isLoggedIn && (
              <div className="combined-section">
                <div className="section-header">
                  <div className="nifty-ltp-compact">
                    {indexLtpError ? (
                      <div className="nifty-error-compact">
                        <span className="error-icon">⚠️</span>
                        <span>Failed to fetch LTP</span>
                      </div>
                    ) : indexLtp === null ? (
                      <div className="nifty-loading-compact">
                        <span className="loading-spinner">⟳</span>
                        <span>Loading...</span>
                      </div>
                    ) : (
                      <>
                        <span className="nifty-label">{indexDisplayLabel}</span>
                        <span className="nifty-value">
                          ₹
                          {indexLtp.toLocaleString("en-IN", {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </span>
                        <span className="live-indicator-compact">● LIVE</span>
                        <span
                          className="nifty-label futures"
                          title={nearestFutureError ? "Futures price unavailable" : "Nearest-month futures"}
                        >
                          FUT{" "}
                          {nearestFuture?.expiry
                            ? nearestFuture.expiry.slice(2, 7).replace("-", "")
                            : "NEAREST"}
                        </span>
                        <span
                          className="nifty-value futures"
                          title={nearestFutureError ? "Futures price unavailable" : undefined}
                        >
                          {nearestFutureError
                            ? "—"
                            : futuresLtp != null
                              ? `₹${futuresLtp.toLocaleString("en-IN", {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })}`
                              : "…"}
                        </span>
                        <span
                          className="nifty-label futures synthetic"
                          title={
                            syntheticFutureError
                              ? "Synthetic future price unavailable"
                              : "Synthetic future (strike + CE − PE, put-call parity)"
                          }
                        >
                          SYN{" "}
                          {nearestFuture?.expiry
                            ? nearestFuture.expiry.slice(2, 7).replace("-", "")
                            : "NEAREST"}
                        </span>
                        <span
                          className="nifty-value futures synthetic"
                          title={
                            syntheticFutureError
                              ? "Synthetic future price unavailable"
                              : syntheticFutureBasis != null
                                ? `Basis vs spot: ${syntheticFutureBasis >= 0 ? "+" : ""}${syntheticFutureBasis.toFixed(2)}`
                                : undefined
                          }
                        >
                          {syntheticFutureError
                            ? "—"
                            : syntheticFutureLtp != null
                              ? `₹${syntheticFutureLtp.toLocaleString("en-IN", {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })}`
                              : "…"}
                        </span>
                      </>
                    )}
                  </div>
                  <button
                    className="refresh-atm-btn-compact"
                    onClick={fetchAtmOptions}
                    disabled={!isLoggedIn || !indexLtp || !expiryDate}
                    title="Refresh ATM Options"
                  >
                    <span className="refresh-icon">🔄</span>
                  </button>
                  <div className="header-toggle-icons">
                    <button
                      className={`header-toggle-icon ${showAtmCards ? "active" : ""}`}
                      onClick={() => setShowAtmCards(!showAtmCards)}
                      title={showAtmCards ? "Hide CE/PE cards" : "Show CE/PE cards"}
                    >
                      📋
                    </button>
                    <button
                      className={`header-toggle-icon ${showMarketDepth ? "active" : ""}`}
                      onClick={() => setShowMarketDepth(!showMarketDepth)}
                      title={showMarketDepth ? "Hide Market Depth" : "Show Market Depth"}
                    >
                      📊
                    </button>
                    <button
                      className={`header-toggle-icon ${chartVisible ? "active" : ""}`}
                      onClick={() => setChartVisible(!chartVisible)}
                      title={chartVisible ? "Hide Chart" : "Show Chart"}
                    >
                      📈
                    </button>
                  </div>
                </div>

                {/* ATM Options Cards */}
                {showAtmCards && indexLtp && (
                  <div className="atm-options-section-compact">
                    {atmError ? (
                      <div className="atm-error">
                        <span className="error-icon">⚠️</span>
                        <span>Failed to fetch ATM options: {atmError}</span>
                      </div>
                    ) : !atmOptions.ce && !atmOptions.pe ? (
                      <div className="atm-loading">
                        <span className="loading-spinner">⟳</span>
                        <span>Click refresh to load ATM options</span>
                      </div>
                    ) : (
                      <div className="atm-options-grid-compact">
                        {/* Call Option (CE) */}
                        {atmOptions.ce && (
                          <div className="atm-option-card-compact ce-card">
                            <div className="option-header-compact">
                              <span className="option-type-badge-compact ce">
                                CE
                              </span>
                              <span className="live-indicator-compact">●</span>
                            </div>
                            <div className="option-details-compact">
                              <div className="option-row-compact">
                                <div className="option-cell-compact">
                                  <span className="cell-label">Strike</span>
                                  <span className="cell-value">
                                    ₹{atmOptions.ce.strike.toLocaleString("en-IN")}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">LTP</span>
                                  <span className="cell-value">
                                    {atmOptions.ce.last_price !== null &&
                                    atmOptions.ce.last_price !== undefined
                                      ? `₹${atmOptions.ce.last_price.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "N/A"}
                                  </span>
                                </div>
                              </div>
                              <div className="option-row-compact">
                                <div className="option-cell-compact">
                                  <span className="cell-label">H</span>
                                  <span className="cell-value">
                                    {marketDepth.ce?.ohlc?.high !== null &&
                                    marketDepth.ce?.ohlc?.high !== undefined
                                      ? `₹${marketDepth.ce.ohlc.high.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "-"}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">L</span>
                                  <span className="cell-value">
                                    {marketDepth.ce?.ohlc?.low !== null &&
                                    marketDepth.ce?.ohlc?.low !== undefined
                                      ? `₹${marketDepth.ce.ohlc.low.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "-"}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">Margin</span>
                                  <span className="cell-value">
                                    {atmOptions.ce.last_price !== null &&
                                    atmOptions.ce.last_price !== undefined
                                      ? `₹${(atmOptions.ce.last_price * parseInt(atmOptions.ce.lot_size) * lotSize).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
                                      : "N/A"}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Put Option (PE) */}
                        {atmOptions.pe && (
                          <div className="atm-option-card-compact pe-card">
                            <div className="option-header-compact">
                              <span className="option-type-badge-compact pe">
                                PE
                              </span>
                              <span className="live-indicator-compact">●</span>
                            </div>
                            <div className="option-details-compact">
                              <div className="option-row-compact">
                                <div className="option-cell-compact">
                                  <span className="cell-label">Strike</span>
                                  <span className="cell-value">
                                    ₹{atmOptions.pe.strike.toLocaleString("en-IN")}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">LTP</span>
                                  <span className="cell-value">
                                    {atmOptions.pe.last_price !== null &&
                                    atmOptions.pe.last_price !== undefined
                                      ? `₹${atmOptions.pe.last_price.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "N/A"}
                                  </span>
                                </div>
                              </div>
                              <div className="option-row-compact">
                                <div className="option-cell-compact">
                                  <span className="cell-label">H</span>
                                  <span className="cell-value">
                                    {marketDepth.pe?.ohlc?.high !== null &&
                                    marketDepth.pe?.ohlc?.high !== undefined
                                      ? `₹${marketDepth.pe.ohlc.high.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "-"}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">L</span>
                                  <span className="cell-value">
                                    {marketDepth.pe?.ohlc?.low !== null &&
                                    marketDepth.pe?.ohlc?.low !== undefined
                                      ? `₹${marketDepth.pe.ohlc.low.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                      : "-"}
                                  </span>
                                </div>
                                <div className="option-cell-compact">
                                  <span className="cell-label">Margin</span>
                                  <span className="cell-value">
                                    {atmOptions.pe.last_price !== null &&
                                    atmOptions.pe.last_price !== undefined
                                      ? `₹${(atmOptions.pe.last_price * parseInt(atmOptions.pe.lot_size) * lotSize).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
                                      : "N/A"}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Market Depth Section */}
            {showMarketDepth && isLoggedIn && atmOptions.ce && atmOptions.pe && (
              <div className="market-depth-section">
                <div className="market-depth-header">
                  <h3 className="market-depth-title">Market Depth</h3>
                </div>
                {depthError ? (
                  <div className="depth-error">
                    <span className="error-icon">⚠️</span>
                    <span>Failed to fetch market depth</span>
                  </div>
                ) : !marketDepth.ce && !marketDepth.pe ? (
                  <div className="depth-loading">
                    <span className="loading-spinner">⟳</span>
                    <span>Loading market depth...</span>
                  </div>
                ) : (
                      <div className="market-depth-grid">
                        {/* CE Market Depth */}
                        {marketDepth.ce && (
                          <div className="depth-card ce-depth">
                            <div className="depth-header">
                              <span className="depth-badge ce">
                                CE - {atmOptions.ce.strike}
                              </span>
                              <span className="depth-ltp">
                                LTP: ₹
                                {marketDepth.ce.last_price?.toFixed(2) || "N/A"}
                              </span>
                            </div>
                            <div className="depth-content">
                              <div className="depth-column bid-column">
                                <div className="depth-column-header">BID</div>
                                {marketDepth.ce.depth?.buy
                                  ?.slice(0, 5)
                                  .map((bid, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-qty">
                                        {Math.round(
                                          bid.quantity /
                                            parseInt(
                                              atmOptions.ce.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                      <span className="depth-price bid-price">
                                        ₹{bid.price.toFixed(2)}
                                      </span>
                                      <span className="depth-orders">
                                        {bid.orders}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                              <div className="depth-column ask-column">
                                <div className="depth-column-header">ASK</div>
                                {marketDepth.ce.depth?.sell
                                  ?.slice(0, 5)
                                  .map((ask, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-orders">
                                        {ask.orders}
                                      </span>
                                      <span className="depth-price ask-price">
                                        ₹{ask.price.toFixed(2)}
                                      </span>
                                      <span className="depth-qty">
                                        {Math.round(
                                          ask.quantity /
                                            parseInt(
                                              atmOptions.ce.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                            </div>
                          </div>
                        )}

                        {/* PE Market Depth */}
                        {marketDepth.pe && (
                          <div className="depth-card pe-depth">
                            <div className="depth-header">
                              <span className="depth-badge pe">
                                PE - {atmOptions.pe.strike}
                              </span>
                              <span className="depth-ltp">
                                LTP: ₹
                                {marketDepth.pe.last_price?.toFixed(2) || "N/A"}
                              </span>
                            </div>
                            <div className="depth-content">
                              <div className="depth-column bid-column">
                                <div className="depth-column-header">BID</div>
                                {marketDepth.pe.depth?.buy
                                  ?.slice(0, 5)
                                  .map((bid, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-qty">
                                        {Math.round(
                                          bid.quantity /
                                            parseInt(
                                              atmOptions.pe.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                      <span className="depth-price bid-price">
                                        ₹{bid.price.toFixed(2)}
                                      </span>
                                      <span className="depth-orders">
                                        {bid.orders}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                              <div className="depth-column ask-column">
                                <div className="depth-column-header">ASK</div>
                                {marketDepth.pe.depth?.sell
                                  ?.slice(0, 5)
                                  .map((ask, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-orders">
                                        {ask.orders}
                                      </span>
                                      <span className="depth-price ask-price">
                                        ₹{ask.price.toFixed(2)}
                                      </span>
                                      <span className="depth-qty">
                                        {Math.round(
                                          ask.quantity /
                                            parseInt(
                                              atmOptions.pe.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
              </div>
            )}

            {/* Candlestick Chart Section */}
            {isLoggedIn && atmOptions.ce && atmOptions.pe && chartVisible && (
              <div className="chart-section">
                <div className="chart-header">
                  <h3 className="chart-title">📈 Candlestick Chart</h3>
                </div>

                <div className="chart-controls">
                    <div className="chart-option-toggle">
                      <button
                        className={`chart-option-btn ${chartOption === "ce" ? "active ce" : ""}`}
                        onClick={() => setChartOption("ce")}
                      >
                        CE
                      </button>
                      <button
                        className={`chart-option-btn ${chartOption === "pe" ? "active pe" : ""}`}
                        onClick={() => setChartOption("pe")}
                      >
                        PE
                      </button>
                    </div>
                    <div className="chart-view-toggle">
                      <button
                        className={`chart-view-btn ${chartViewMode === "single" ? "active" : ""}`}
                        onClick={() => setChartViewMode("single")}
                        title="Single chart (CE/PE toggle)"
                      >
                        1
                      </button>
                      <button
                        className={`chart-view-btn ${chartViewMode === "side" ? "active" : ""}`}
                        onClick={() => setChartViewMode("side")}
                        title="Side by side (50-50)"
                      >
                        ⇄
                      </button>
                      <button
                        className={`chart-view-btn ${chartViewMode === "stack" ? "active" : ""}`}
                        onClick={() => setChartViewMode("stack")}
                        title="Stacked (CE above PE)"
                      >
                        ⇅
                      </button>
                    </div>
                    <div className="chart-center-toggle">
                      <button
                        className={`center-charts-btn ${centerChartsEnabled ? "active" : ""}`}
                        onClick={() => setCenterChartsEnabled(!centerChartsEnabled)}
                        title={centerChartsEnabled ? "Center Charts: ON" : "Center Charts: OFF"}
                      >
                        ⊡ Center
                      </button>
                    </div>
                    <div className="chart-controls-right">
                      <button
                        className="chart-refresh-btn"
                        onClick={() => setChartReloadNonce((n) => n + 1)}
                        title="Reload full day historical candles"
                      >
                        ⟳ Refresh
                      </button>
                      <div className="chart-interval-selector">
                        {["minute", "3minute", "5minute", "15minute"].map(
                          (interval) => (
                            <button
                              key={interval}
                              className={`interval-btn ${chartInterval === interval ? "active" : ""}`}
                              onClick={() => setChartInterval(interval)}
                            >
                              {interval === "minute"
                                ? "1m"
                                : interval.replace("minute", "m")}
                            </button>
                          ),
                        )}
                      </div>
                      <div className="chart-settings-wrapper">
                        <button
                          className="chart-settings-btn"
                          onClick={() => setChartSettingsOpen(!chartSettingsOpen)}
                          title="Chart display settings"
                        >
                          ⚙️
                        </button>
                        {chartSettingsOpen && (
                          <div className="chart-settings-panel">
                            <div className="chart-setting-row">
                              <span className="chart-setting-label">
                                Candle Width{" "}
                                <span className="chart-setting-value">{chartBarSpacing}px</span>
                              </span>
                              <input
                                type="range"
                                className="chart-setting-slider"
                                min="2"
                                max="20"
                                step="0.5"
                                value={chartBarSpacing}
                                onChange={(e) => setChartBarSpacing(Number(e.target.value))}
                              />
                              <div className="chart-setting-range-labels">
                                <span>2</span><span>20</span>
                              </div>
                            </div>
                            <div className="chart-setting-row">
                              <span className="chart-setting-label">
                                Y-Axis Margin{" "}
                                <span className="chart-setting-value">{chartScaleMargin}%</span>
                              </span>
                              <input
                                type="range"
                                className="chart-setting-slider"
                                min="0"
                                max="30"
                                step="0.5"
                                value={chartScaleMargin}
                                onChange={(e) => setChartScaleMargin(Number(e.target.value))}
                              />
                              <div className="chart-setting-range-labels">
                                <span>0%</span><span>30%</span>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                <div className={`chart-panels chart-panels-${chartViewMode}`}>
                    {chartLoading && (
                      <div className="chart-loading">Loading chart data…</div>
                    )}
                    <div
                      className="chart-panel"
                      style={{ display: chartViewMode === "single" && chartOption !== "ce" ? "none" : undefined }}
                    >
                      <div className="chart-panel-label">CE</div>
                      <div
                        ref={tradingChartLegRefs.ce.containerRef}
                        className="chart-canvas"
                        style={{ width: "100%", height: "280px" }}
                      />
                    </div>
                    <div
                      className="chart-panel"
                      style={{ display: chartViewMode === "single" && chartOption !== "pe" ? "none" : undefined }}
                    >
                      <div className="chart-panel-label">PE</div>
                      <div
                        ref={tradingChartLegRefs.pe.containerRef}
                        className="chart-canvas"
                        style={{ width: "100%", height: "280px" }}
                      />
                    </div>
                  </div>
              </div>
            )}

            {/* Order Section */}
            <div className="order-section-compact">
              <div className="order-controls-compact order-controls-row">
                <div className="lot-size-field-compact" style={{ flex: "2 1 0", minWidth: 120 }}>
                  <label htmlFor="lot-size">LOT Size</label>
                  <div className="lot-size-row">
                    <input
                      id="lot-size"
                      type="number"
                      min="1"
                      value={lotSize}
                      onChange={(e) =>
                        setLotSize(Math.max(1, parseInt(e.target.value) || 1))
                      }
                      className="lot-size-input-compact"
                    />
                    <div className="lot-size-quick-buttons">
                      {[1, 5, 10, 25, 50, 100].map((value) => (
                        <button
                          key={value}
                          type="button"
                          className={`lot-size-quick-btn ${lotSize === value ? "active" : ""}`}
                          onClick={() => setLotSize(value)}
                          title={`Set lot size to ${value}`}
                        >
                          {value}
                        </button>
                      ))}
                    </div>
                  </div>
                  <span className="lot-size-info-compact">
                    {atmOptions.ce &&
                      `Qty: ${parseInt(atmOptions.ce.lot_size) * lotSize}`}
                  </span>
                </div>
                <div className="auto-market-field-compact" style={{ flex: "1 1 0", minWidth: 140 }}>
                  <label>AUTO MARKET</label>
                  <div className="auto-market-content">
                    <label className="checkbox-label checkbox-label-compact">
                      <input
                        type="checkbox"
                        checked={autoMarketPrice}
                        onChange={(e) => {
                          setAutoMarketPrice(e.target.checked);
                          if (e.target.checked) {
                            setOrderType("LIMIT");
                          }
                        }}
                      />
                      <span>Auto Market Price</span>
                    </label>
                    {autoMarketPrice && (
                      <span className="auto-market-option-toggle">
                        <button
                          type="button"
                          className={`toggle-option toggle-option-xs ${autoMarketOption === "CE" ? "active" : ""}`}
                          onClick={() => setAutoMarketOption("CE")}
                        >
                          CE
                        </button>
                        <button
                          type="button"
                          className={`toggle-option toggle-option-xs ${autoMarketOption === "PE" ? "active" : ""}`}
                          onClick={() => setAutoMarketOption("PE")}
                        >
                          PE
                        </button>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          value={autoMarketIncrement}
                          onChange={(e) =>
                            setAutoMarketIncrement(
                              Math.max(0, parseFloat(e.target.value) || 0),
                            )
                          }
                          title="Add ₹N to BUY (ask) and subtract ₹N from SELL (bid) for faster fills"
                          className="auto-market-increment-input"
                          style={{ width: 40, marginLeft: 4 }}
                        />
                        <span
                          className="auto-market-increment-suffix"
                          title="Increment in ₹"
                        >
                          ±₹
                        </span>
                      </span>
                    )}
                  </div>
                </div>
                <div className="delta-step-field-compact" style={{ flex: "1 1 0", minWidth: 150 }}>
                  <label>Delta Step</label>
                  <div className="delta-step-content">
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Auto Exit (target) delta field"
                    >
                      <span className="delta-step-name">Exit</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={autoExitStep}
                        onChange={(e) =>
                          setAutoExitStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.5),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Auto Stop Loss delta field"
                    >
                      <span className="delta-step-name">SL</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={autoStopLossStep}
                        onChange={(e) =>
                          setAutoStopLossStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.5),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Limit Price field"
                    >
                      <span className="delta-step-name">Limit</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={limitPriceStep}
                        onChange={(e) =>
                          setLimitPriceStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.5),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                  </div>
                </div>
              </div>

              <div className="order-controls-compact order-controls-row">
                <div className="order-type-field-compact" style={{ flex: "1 1 0" }}>
                  <label htmlFor="order-type">Order Type</label>
                  <div className="order-type-toggle-compact">
                    <button
                      id="order-type"
                      className={`toggle-option ${orderType === "MARKET" ? "active" : ""}`}
                      onClick={() => {
                        setOrderType("MARKET");
                        setLimitPrice("");
                        setAutoMarketPrice(false);
                      }}
                    >
                      MARKET
                    </button>
                    <button
                      className={`toggle-option ${orderType === "LIMIT" ? "active" : ""}`}
                      onClick={() => setOrderType("LIMIT")}
                    >
                      LIMIT
                    </button>
                  </div>
                </div>

                <div className="limit-price-field-compact" style={{ flex: "1 1 0" }}>
                  <label htmlFor="limit-price">Limit Price</label>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      id="limit-price"
                      type="number"
                      min="0"
                      step={limitPriceStep}
                      value={limitPrice}
                      onChange={(e) => setLimitPrice(e.target.value)}
                      placeholder="Enter price"
                      className="limit-price-input-compact"
                      disabled={orderType !== "LIMIT" || autoMarketPrice}
                      readOnly={autoMarketPrice}
                      style={{ flex: 1 }}
                    />
                    {orderType === "LIMIT" && !autoMarketPrice && (
                      <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        Low +
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          value={lowPriceOffsetTrading}
                          onChange={(e) =>
                            setLowPriceOffsetTrading(Math.max(0, parseInt(e.target.value, 10) || 0))
                          }
                          title="Add ₹N to the OHLC low price of the hovered instrument for the limit price"
                          className="low-offset-input"
                          style={{ width: 38 }}
                        />
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Auto Exit & Auto Stop Loss - 50% each */}
              <div className="auto-exit-sl-row">
                {/* Auto Exit */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={autoExitEnabled}
                        onChange={(e) => setAutoExitEnabled(e.target.checked)}
                        className="auto-exit-checkbox"
                      />
                      Auto Exit
                      {Object.keys(activeBracketOrders).length > 0 && (
                        <span
                          className="active-auto-exits-indicator"
                          title={`${Object.keys(activeBracketOrders).length} bracket orders active`}
                        >
                          ({Object.keys(activeBracketOrders).length} active)
                        </span>
                      )}
                    </label>
                    {Object.keys(activeBracketOrders).some(
                      (id) => activeBracketOrders[id]?.targetPrice != null,
                    ) && (
                      <button
                        className="btn-cancel-auto-exit"
                        onClick={cancelAllTargetPrice}
                        title="Reset target to entry price"
                      >
                        ✕ Cancel Target
                      </button>
                    )}
                  </div>
                  {(autoExitEnabled ||
                    Object.keys(activeBracketOrders).length > 0) && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                        }}
                      >
                        <input
                          type="number"
                          min="1"
                          step={autoExitStep}
                          value={
                            pendingExitDelta !== null
                              ? pendingExitDelta
                              : autoExitValue
                          }
                          onChange={(e) => setPendingExitDelta(e.target.value)}
                          placeholder="Target delta"
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={resetAutoExit}
                          title={`Reset to ₹${AUTO_EXIT_DEFAULT_VALUE}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                        {pendingExitDelta !== null && (
                          <>
                            <button
                              className="confirm-edit-btn"
                              onClick={confirmExitDelta}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✓
                            </button>
                            <button
                              className="cancel-edit-btn"
                              onClick={() => cancelPendingDelta("exit")}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✕
                            </button>
                          </>
                        )}
                        {(() => {
                          const delta = parseFloat(pendingExitDelta ?? autoExitValue) || 0;
                          const brackets = Object.values(activeBracketOrders);
                          // Show inline target prices
                          if (brackets.length > 0) {
                            const targetBrackets = brackets.filter(b => b.targetPrice != null);
                            if (targetBrackets.length === 0) {
                              const chips = [];
                              if (cePosition) chips.push({ label: "CE", price: cePosition.entryPrice + delta });
                              else if (atmOptions.ce?.last_price) chips.push({ label: "CE", price: atmOptions.ce.last_price + delta, est: true });
                              if (pePosition) chips.push({ label: "PE", price: pePosition.entryPrice + delta });
                              else if (atmOptions.pe?.last_price) chips.push({ label: "PE", price: atmOptions.pe.last_price + delta, est: true });
                              if (chips.length === 0) return null;
                              return (
                                <>
                                  {chips.map((c, i) => (
                                    <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                      {c.label}: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                    </span>
                                  ))}
                                </>
                              );
                            }
                            return (
                              <>
                                {targetBrackets.map((b, i) => (
                                  <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {b.optionType}: ₹{(b.entryPrice + delta).toFixed(2)}
                                  </span>
                                ))}
                              </>
                            );
                          }
                          const chips = [];
                          if (cePosition) chips.push({ label: "CE", price: cePosition.entryPrice + delta });
                          else if (atmOptions.ce?.last_price) chips.push({ label: "CE", price: atmOptions.ce.last_price + delta, est: true });
                          if (pePosition) chips.push({ label: "PE", price: pePosition.entryPrice + delta });
                          else if (atmOptions.pe?.last_price) chips.push({ label: "PE", price: atmOptions.pe.last_price + delta, est: true });
                          if (chips.length === 0) return null;
                          return (
                            <>
                              {chips.map((c, i) => (
                                <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                  {c.label}: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                </span>
                              ))}
                            </>
                          );
                        })()}
                      </div>
                      {(() => {
                        const delta =
                          parseFloat(pendingExitDelta ?? autoExitValue) || 0;
                        const brackets = Object.values(activeBracketOrders);
                        let items = [];
                        if (brackets.length > 0) {
                          items = brackets.map((b) => ({
                            label: b.optionType,
                            price: b.targetPrice,
                          }));
                        } else if (cePosition || pePosition) {
                          if (cePosition)
                            items.push({
                              label: "CE",
                              price: cePosition.entryPrice + delta,
                            });
                          if (pePosition)
                            items.push({
                              label: "PE",
                              price: pePosition.entryPrice + delta,
                            });
                        } else {
                          if (atmOptions.ce?.last_price)
                            items.push({
                              label: "CE",
                              price: atmOptions.ce.last_price + delta,
                              est: true,
                            });
                          if (atmOptions.pe?.last_price)
                            items.push({
                              label: "PE",
                              price: atmOptions.pe.last_price + delta,
                              est: true,
                            });
                        }
                        items = items.filter((i) => i.price != null);
                        if (items.length === 0) return null;
                        return (
                          <div
                            style={{
                              fontSize: 14,
                              color: "#10b981",
                              marginTop: 2,
                            }}
                          >
                            Target:{" "}
                            {items
                              .map(
                                (i) =>
                                  `${i.label}: ${i.est ? "~" : ""}₹${i.price.toFixed(2)}`,
                              )
                              .join(" | ")}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>

                {/* Auto Trail */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={autoTrailEnabled}
                        disabled={!autoExitEnabled || !autoStopLossEnabled}
                        onChange={(e) => setAutoTrailEnabled(e.target.checked)}
                        className="auto-exit-checkbox"
                      />
                      Auto Trail
                      {autoTrailEnabled &&
                        (!autoExitEnabled || !autoStopLossEnabled) && (
                          <span
                            style={{
                              fontSize: 10,
                              color: "#f59e0b",
                              marginLeft: 4,
                            }}
                          >
                            (requires Auto Exit + Auto SL)
                          </span>
                        )}
                    </label>
                  </div>
                  {autoTrailEnabled && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                        }}
                      >
                        <input
                          type="number"
                          min="1"
                          step="0.5"
                          value={autoTrailValue}
                          onChange={(e) => setAutoTrailValue(e.target.value)}
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={() =>
                            setAutoTrailValue(
                              AUTO_TRAIL_DEFAULT_VALUE.toString(),
                            )
                          }
                          title={`Reset to ₹${AUTO_TRAIL_DEFAULT_VALUE}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                      </div>
                      <div
                        style={{ fontSize: 12, color: "#94a3b8", marginTop: 2 }}
                      >
                        Ratchets SL + Target by ₹
                        {autoTrailValue || AUTO_TRAIL_DEFAULT_VALUE} when LTP
                        moves that far from last trail level
                      </div>
                    </div>
                  )}
                </div>

                {/* Auto Stop Loss */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={autoStopLossEnabled}
                        onChange={(e) =>
                          setAutoStopLossEnabled(e.target.checked)
                        }
                        className="auto-exit-checkbox"
                      />
                      Auto Stop Loss
                      {Object.keys(activeBracketOrders).length > 0 && (
                        <span
                          className="active-auto-exits-indicator"
                          title={`${Object.keys(activeBracketOrders).length} bracket orders active`}
                        >
                          ({Object.keys(activeBracketOrders).length} active)
                        </span>
                      )}
                    </label>
                    {Object.keys(activeBracketOrders).length > 0 && (
                      <button
                        className="btn-cancel-auto-exit"
                        onClick={cancelAllStopLoss}
                        title="Cancel stop-loss orders at Kite (target keeps running)"
                      >
                        ✕ Cancel Stop Loss
                      </button>
                    )}
                  </div>
                  {(autoStopLossEnabled ||
                    Object.keys(activeBracketOrders).length > 0) && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                          flexWrap: "wrap",
                        }}
                      >
                        <input
                          type="number"
                          step={autoStopLossStep}
                          value={
                            pendingSlDelta !== null
                              ? pendingSlDelta
                              : autoStopLossValue
                          }
                          onChange={(e) => setPendingSlDelta(e.target.value)}
                          placeholder="Stop loss delta"
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={resetAutoStopLoss}
                          title={`Reset to ₹${AUTO_STOP_LOSS_DEFAULT_VALUE}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                        {pendingSlDelta !== null && (
                          <>
                            <button
                              className="confirm-edit-btn"
                              onClick={confirmSlDelta}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✓
                            </button>
                            <button
                              className="cancel-edit-btn"
                              onClick={() => cancelPendingDelta("sl")}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✕
                            </button>
                          </>
                        )}
                        {(() => {
                          const delta = parseFloat(pendingSlDelta ?? autoStopLossValue) || 0;
                          const brackets = Object.values(activeBracketOrders);
                          // Show inline trigger prices
                          if (brackets.length > 0) {
                            return (
                              <>
                                {brackets.map((b, i) => (
                                  <span key={i} style={{ fontSize: 11, color: "#ef4444", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {b.optionType} SL: ₹{(safeTradingEnabled ? b.entryPrice : b.entryPrice - delta).toFixed(2)}
                                  </span>
                                ))}
                              </>
                            );
                          }
                          const chips = [];
                          if (cePosition) chips.push({ label: "CE", price: cePosition.entryPrice - delta });
                          else if (atmOptions.ce?.last_price) chips.push({ label: "CE", price: atmOptions.ce.last_price - delta, est: true });
                          if (pePosition) chips.push({ label: "PE", price: pePosition.entryPrice - delta });
                          else if (atmOptions.pe?.last_price) chips.push({ label: "PE", price: atmOptions.pe.last_price - delta, est: true });
                          if (chips.length === 0) return null;
                          return (
                            <>
                              {chips.map((c, i) => (
                                <span key={i} style={{ fontSize: 11, color: "#ef4444", fontWeight: 600, whiteSpace: "nowrap" }}>
                                  {c.label} SL: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                </span>
                              ))}
                            </>
                          );
                        })()}
                        {/* LP PE trigger price: when trigger inverse is enabled, show estimated inverse buy price */}
                        {triggerInverseEnabled && (() => {
                          const peDepth = marketDepth?.pe?.depth?.sell?.map(a => a.price).filter(p => p > 0) || [];
                          const inc = Number(autoMarketIncrement) || 0;
                          const round2 = (n) => Math.round(n * 100) / 100;
                          let buyPrice = null;
                          if (peDepth.length > 0) {
                            buyPrice = round2(peDepth[peDepth.length - 1] + inc);
                          } else if (atmOptions.pe?.last_price) {
                            buyPrice = round2(atmOptions.pe.last_price + inc);
                          }
                          if (buyPrice == null) return null;
                          return (
                            <span style={{ fontSize: 11, color: "#8b5cf6", fontWeight: 600, whiteSpace: "nowrap" }}>
                              PE buy ~₹{buyPrice.toFixed(2)}
                            </span>
                          );
                        })()}
                      </div>
                      {(() => {
                        const delta =
                          parseFloat(pendingSlDelta ?? autoStopLossValue) || 0;
                        const brackets = Object.values(activeBracketOrders);
                        let items = [];
                        if (brackets.length > 0) {
                          items = brackets.map((b) => ({
                            label: b.optionType,
                            price: safeTradingEnabled ? b.entryPrice : b.entryPrice - delta,
                          }));
                        } else if (cePosition || pePosition) {
                          if (cePosition)
                            items.push({
                              label: "CE",
                              price: cePosition.entryPrice - delta,
                            });
                          if (pePosition)
                            items.push({
                              label: "PE",
                              price: pePosition.entryPrice - delta,
                            });
                        } else {
                          if (atmOptions.ce?.last_price)
                            items.push({
                              label: "CE",
                              price: atmOptions.ce.last_price - delta,
                              est: true,
                            });
                          if (atmOptions.pe?.last_price)
                            items.push({
                              label: "PE",
                              price: atmOptions.pe.last_price - delta,
                              est: true,
                            });
                        }
                        items = items.filter((i) => i.price != null);
                        if (items.length === 0) return null;
                        return (
                          <div
                            style={{
                              fontSize: 14,
                              color: "#ef4444",
                              marginTop: 2,
                            }}
                          >
                            SL:{" "}
                            {items
                              .map(
                                (i) =>
                                  `${i.label}: ${i.est ? "~" : ""}₹${i.price.toFixed(2)}`,
                              )
                              .join(" | ")}
                          </div>
                        );
                      })()}

                      {(cePosition || pePosition) && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
                          {cePosition && activeBracketOrders[cePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>CE:</span>
                              <button
                                className="btn-breakeven"
                                disabled={activeBracketOrders[cePosition.order_id].slPrice >= cePosition.entryPrice}
                                onClick={() => modifyBracketOrder(cePosition.order_id, "stoploss", cePosition.entryPrice)}
                                title="Set stop loss to entry price (break-even)"
                              >
                                Break-even
                              </button>
                            </div>
                          )}
                          {cePosition && !activeBracketOrders[cePosition.order_id] && activeAutoStopLosses[cePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>CE:</span>
                              <button
                                className="btn-place-sl"
                                onClick={() => retryPlaceStopLoss(cePosition.order_id)}
                                title="Place stop loss order at exchange"
                              >
                                Place SL
                              </button>
                            </div>
                          )}
                          {pePosition && activeBracketOrders[pePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>PE:</span>
                              <button
                                className="btn-breakeven"
                                disabled={activeBracketOrders[pePosition.order_id].slPrice >= pePosition.entryPrice}
                                onClick={() => modifyBracketOrder(pePosition.order_id, "stoploss", pePosition.entryPrice)}
                                title="Set stop loss to entry price (break-even)"
                              >
                                Break-even
                              </button>
                            </div>
                          )}
                          {pePosition && !activeBracketOrders[pePosition.order_id] && activeAutoStopLosses[pePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>PE:</span>
                              <button
                                className="btn-place-sl"
                                onClick={() => retryPlaceStopLoss(pePosition.order_id)}
                                title="Place stop loss order at exchange"
                              >
                                Place SL
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Trigger Inverse + Safe Trading + Jev Auto-Execute */}
              <div className="auto-exit-row-compact trigger-safe-row">
                <label className="checkbox-label" title="Auto-trade Jev signals (BUY CE / BUY PE) with the current lot, exit & stop-loss settings; one entry per side until the signal flips, and a lost signal feed squares off any open trading position">
                  <input
                    type="checkbox"
                    checked={jevArmed}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setJevArmed(next);
                      if (next) {
                        jevFlattenRef.current = { attempts: 0, stopped: false };
                        jevFeedLostSinceRef.current = null;
                        jevFeedLossFlattenedRef.current = false;
                        // Fresh arm = follow the model from here: the next fresh
                        // signal may enter even if its side traded earlier.
                        setLastJevEnteredSide(null);
                      }
                      addJevLog(
                        "info",
                        next
                          ? "Jev auto-execution ARMED — fresh BUY signals auto-trade (one entry per side); a lost signal feed squares off open positions."
                          : "Jev auto-execution DISARMED — signals display only.",
                      );
                      toast(next ? "🤖 Jev auto-trade ARMED" : "Jev auto-trade disarmed", {
                        icon: next ? "⚡" : "ℹ️",
                      });
                    }}
                    className="auto-exit-checkbox"
                  />
                  ⚡ Jev Auto-Trade
                </label>
                <span
                  className={`jev-signal-badge jev-${String(jevSignal || "unknown").toLowerCase().replace("_", "-")}${jevStale ? " jev-stale" : ""}`}
                  title={
                    !jevReachable
                      ? "Signal backend unreachable"
                      : jevStale
                        ? "Signal is stale (no fresh post from Analyzer)"
                        : jevUpdatedAt
                          ? `Updated ${new Date(jevUpdatedAt).toLocaleTimeString()}`
                          : "Waiting for first signal from Analyzer"
                  }
                >
                  {!jevReachable
                    ? "JEV: OFFLINE"
                    : jevSignal === "UNKNOWN"
                      ? "JEV: —"
                      : `JEV: ${jevDisplay || jevSignal}${jevStale ? " (stale)" : ""}`}
                </span>
                <span
                  className="trigger-safe-hint"
                  title="When enabled, selling CE immediately buys PE (and vice versa)"
                >
                  Sell CE → Buy PE, Sell PE → Buy CE
                </span>
                <div style={{ flex: 1 }} />
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={triggerInverseEnabled}
                    onChange={(e) => setTriggerInverseEnabled(e.target.checked)}
                    className="auto-exit-checkbox"
                  />
                  Trigger Inverse
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={safeTradingEnabled}
                    onChange={(e) => setSafeTradingEnabled(e.target.checked)}
                    className="auto-exit-checkbox"
                  />
                  Safe Trading
                </label>
                <span
                  className="trigger-safe-hint"
                  title="Places an SL-M trigger at the confirmed entry price"
                >
                  SL-M trigger at entry
                </span>
              </div>

              {/* CE and PE Order Buttons */}
              <div className="button-group-compact">
                <div className="button-with-toggle">
                  <button
                    className={
                      cePosition
                        ? "btn-compact btn-sell"
                        : "btn-compact btn-buy"
                    }
                    onClick={() => placeOptionOrder("CE")}
                    onMouseEnter={() => { setAutoMarketOption("CE"); setChartOption("ce"); }}
                    disabled={
                      !isLoggedIn || !atmOptions.ce || orderLoading.ceTrading
                    }
                  >
                    {orderLoading.ceTrading ? (
                      <span className="btn-spinner" />
                    ) : cePosition ? (
                      "Sell CE"
                    ) : (
                      "Buy CE"
                    )}
                  </button>
                  <button
                    className="btn-toggle-position"
                    onClick={() => {
                      if (cePosition) {
                        setCePosition(null);
                        toast("CE position manually cleared");
                      } else {
                        // Set a dummy position for testing
                        setCePosition({
                          order_id: "manual-" + Date.now(),
                          tradingsymbol:
                            atmOptions.ce?.tradingsymbol || "CE-TEST",
                          instrument_token: atmOptions.ce?.instrument_token,
                          quantity: 1,
                          entryPrice: atmOptions.ce?.last_price || 100, // Use current price as entry price
                          openedAt: Date.now(),
                        });
                        toast("CE position manually set (for testing)");
                      }
                    }}
                    title={
                      cePosition
                        ? "Manually clear CE position"
                        : "Manually set CE position (for testing)"
                    }
                    disabled={!isLoggedIn}
                  >
                    🔄
                  </button>
                </div>
                <div className="button-with-toggle">
                  <button
                    className={
                      pePosition
                        ? "btn-compact btn-sell"
                        : "btn-compact btn-buy"
                    }
                    onClick={() => placeOptionOrder("PE")}
                    onMouseEnter={() => { setAutoMarketOption("PE"); setChartOption("pe"); }}
                    disabled={
                      !isLoggedIn || !atmOptions.pe || orderLoading.peTrading
                    }
                  >
                    {orderLoading.peTrading ? (
                      <span className="btn-spinner" />
                    ) : pePosition ? (
                      "Sell PE"
                    ) : (
                      "Buy PE"
                    )}
                  </button>
                  <button
                    className="btn-toggle-position"
                    onClick={() => {
                      if (pePosition) {
                        setPePosition(null);
                        toast("PE position manually cleared");
                      } else {
                        // Set a dummy position for testing
                        setPePosition({
                          order_id: "manual-" + Date.now(),
                          tradingsymbol:
                            atmOptions.pe?.tradingsymbol || "PE-TEST",
                          instrument_token: atmOptions.pe?.instrument_token,
                          quantity: 1,
                          entryPrice: atmOptions.pe?.last_price || 100, // Use current price as entry price
                          openedAt: Date.now(),
                        });
                        toast("PE position manually set (for testing)");
                      }
                    }}
                    title={
                      pePosition
                        ? "Manually clear PE position"
                        : "Manually set PE position (for testing)"
                    }
                    disabled={!isLoggedIn}
                  >
                    🔄
                  </button>
                </div>
              </div>

              {/* Buy Straddle - only when both CE and PE buy buttons are enabled */}
              {!cePosition && !pePosition && (
                <div className="straddle-button-row">
                  <button
                    className="btn-compact btn-straddle"
                    onClick={placeStraddleOrder}
                    disabled={
                      !isLoggedIn ||
                      !atmOptions.ce ||
                      !atmOptions.pe ||
                      orderLoading.straddleTrading
                    }
                    title={`Buy both CE and PE at current strike (${orderType} order)`}
                  >
                    {orderLoading.straddleTrading ? (
                      <span className="btn-spinner" />
                    ) : (
                      "Buy Straddle (CE + PE)"
                    )}
                  </button>
                </div>
              )}

              {/* Sell Straddle - only when both CE and PE buttons show "Sell" */}
              {cePosition && pePosition && (
                <div className="straddle-button-row">
                  <button
                    type="button"
                    className="btn-compact btn-straddle-sell"
                    onClick={() => sellStraddleOrder("trading")}
                    disabled={
                      !isLoggedIn ||
                      orderLoading.straddleTrading ||
                      orderLoading.ceTrading ||
                      orderLoading.peTrading
                    }
                    title="Exit both CE and PE positions at market"
                  >
                    {orderLoading.straddleTrading ? (
                      <span className="btn-spinner" />
                    ) : (
                      "Sell Straddle (CE + PE)"
                    )}
                  </button>
                </div>
              )}

              {/* Entry Price & Auto Exit Price Card */}
              {(cePosition || pePosition) && (
                <div className="prices-card">
                  <h3 className="prices-card-title">Position Prices</h3>
                  {straddleInfo?.source === "trading" &&
                    (() => {
                      const sl = straddleStopLoss(
                        "trading",
                        cePosition,
                        pePosition,
                      );
                      return (
                        <div className="straddle-summary">
                          <span className="straddle-summary-item">
                            <span className="detail-label">Straddle Entry</span>{" "}
                            <span className="detail-value">
                              ₹
                              {(
                                Number(straddleInfo.ceEntry) +
                                Number(straddleInfo.peEntry)
                              ).toFixed(2)}
                            </span>
                          </span>
                          {(() => {
                            if (cePositionLtp == null && pePositionLtp == null)
                              return null;
                            const ceEntry = Number(straddleInfo.ceEntry);
                            const peEntry = Number(straddleInfo.peEntry);
                            const ceCur = cePositionLtp ?? ceEntry;
                            const peCur = pePositionLtp ?? peEntry;
                            const current = ceCur + peCur;
                            const pnl =
                              (ceCur - ceEntry) *
                                (Number(straddleInfo.ceQty) || 0) +
                              (peCur - peEntry) *
                                (Number(straddleInfo.peQty) || 0);
                            return (
                              <span className="straddle-summary-item straddle-live">
                                <span className="detail-label">
                                  Straddle Now
                                </span>{" "}
                                <span className="detail-value">
                                  ₹{current.toFixed(2)}
                                </span>
                                <span
                                  className={
                                    pnl >= 0
                                      ? "straddle-pnl straddle-pnl-pos"
                                      : "straddle-pnl straddle-pnl-neg"
                                  }
                                >
                                  {pnl >= 0 ? "+" : "−"}₹
                                  {Math.abs(pnl).toFixed(2)}
                                </span>
                              </span>
                            );
                          })()}
                          {sl && (
                            <span className="straddle-summary-item straddle-stoploss">
                              <span className="detail-label">Straddle SL</span>{" "}
                              <span className="detail-value">
                                ₹{sl.total.toFixed(2)}
                              </span>
                              <span className="detail-label">
                                · CE ₹{sl.ce.toFixed(2)} + PE ₹{sl.pe.toFixed(2)}
                              </span>
                            </span>
                          )}
                          {straddleLegExit?.source === "trading" && (
                            <span className="straddle-summary-item straddle-breakeven">
                              <span className="detail-label">
                                Breakeven ({straddleLegExit.remainingLeg})
                              </span>{" "}
                              <span className="detail-value">
                                ₹{straddleLegExit.breakeven.toFixed(2)}
                              </span>
                              <span className="detail-label">
                                · {straddleLegExit.closedLeg} exited @ ₹
                                {straddleLegExit.exitPrice.toFixed(2)}
                              </span>
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  <div className="prices-grid">
                    {cePosition &&
                      (() => {
                        const bracket =
                          activeBracketOrders[cePosition.order_id];
                        return (
                          <div className="price-item">
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">Entry</span>{" "}
                                <span className="detail-value">
                                  ₹{cePosition.entryPrice?.toFixed(2) || "N/A"}
                                </span>
                              </span>
                              {cePosition.openedAt != null && (
                                <span className="price-detail">
                                  <span className="detail-label">⏱</span>{" "}
                                  <span className="detail-value position-timer-compact">
                                    {formatElapsedMs(
                                      Date.now() - cePosition.openedAt,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">LTP</span>{" "}
                                <span className="detail-value position-ltp">
                                  {cePositionLtp != null
                                    ? `₹${cePositionLtp.toFixed(2)}`
                                    : "—"}
                                </span>
                              </span>
                            </div>
                            {bracket && (
                              <div className="price-detail-row">
                                <span className="price-detail">
                                  <span className="detail-label">Target</span>{" "}
                                  <EditablePrice
                                    entryOrderId={cePosition.order_id}
                                    type="target"
                                    currentPrice={bracket.targetPrice}
                                    orderId={
                                      bracket.slOrderId
                                    }
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                                <span className="price-detail">
                                  <span className="detail-label">
                                    SL {bracket.slOrderId ? "🟢" : "⚠️"}
                                  </span>{" "}
                                  <EditablePrice
                                    entryOrderId={cePosition.order_id}
                                    type="stoploss"
                                    currentPrice={bracket.slPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                              </div>
                            )}
                            {!bracket &&
                              (activeAutoExits[cePosition.order_id] ||
                                activeAutoStopLosses[cePosition.order_id]) && (
                                <div className="price-detail-row">
                                  {activeAutoExits[cePosition.order_id] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto Exit</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoExits[
                                          cePosition.order_id
                                        ].exitPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                  {activeAutoStopLosses[
                                    cePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto SL</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoStopLosses[
                                          cePosition.order_id
                                        ].stopLossPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                    {pePosition &&
                      (() => {
                        const bracket =
                          activeBracketOrders[pePosition.order_id];
                        return (
                          <div className="price-item">
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">Entry</span>{" "}
                                <span className="detail-value">
                                  ₹{pePosition.entryPrice?.toFixed(2) || "N/A"}
                                </span>
                              </span>
                              {pePosition.openedAt != null && (
                                <span className="price-detail">
                                  <span className="detail-label">⏱</span>{" "}
                                  <span className="detail-value position-timer-compact">
                                    {formatElapsedMs(
                                      Date.now() - pePosition.openedAt,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">LTP</span>{" "}
                                <span className="detail-value position-ltp">
                                  {pePositionLtp != null
                                    ? `₹${pePositionLtp.toFixed(2)}`
                                    : "—"}
                                </span>
                              </span>
                            </div>
                            {bracket && (
                              <div className="price-detail-row">
                                <span className="price-detail">
                                  <span className="detail-label">Target</span>{" "}
                                  <EditablePrice
                                    entryOrderId={pePosition.order_id}
                                    type="target"
                                    currentPrice={bracket.targetPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                                <span className="price-detail">
                                  <span className="detail-label">
                                    SL {bracket.slOrderId ? "🟢" : "⚠️"}
                                  </span>{" "}
                                  <EditablePrice
                                    entryOrderId={pePosition.order_id}
                                    type="stoploss"
                                    currentPrice={bracket.slPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                              </div>
                            )}
                            {!bracket &&
                              (activeAutoExits[pePosition.order_id] ||
                                activeAutoStopLosses[pePosition.order_id]) && (
                                <div className="price-detail-row">
                                  {activeAutoExits[pePosition.order_id] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto Exit</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoExits[
                                          pePosition.order_id
                                        ].exitPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                  {activeAutoStopLosses[
                                    pePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto SL</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoStopLosses[
                                          pePosition.order_id
                                        ].stopLossPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                  </div>
                </div>
              )}

              {/* Verify Order Status - compact, in corner */}
              {isLoggedIn && (
                <div className="refresh-orders-section">
                  <button
                    className="btn-refresh-orders"
                    onClick={refreshOrdersAndPositions}
                    disabled={!isLoggedIn}
                    title="Check order status and update positions"
                  >
                    <span className="refresh-icon">🔄</span>
                    Verify Order Status
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {/* Expiry Trading Tab */}
        {activeTab === "expiryTrading" && (
          <>
            {isLoggedIn && (
              <div className="expiry-trading-section combined-section">
                <div className="section-header expiry-chain-header">
                  <div>
                    <h2 className="expiry-trading-title">Expiry Trading</h2>
                    <p className="expiry-trading-sub">
                      Uses <strong>Expiry Date</strong> from the top bar for{" "}
                      <strong>{indexDisplayLabel}</strong> weekly options. Pick
                      any CE/PE strike for that expiry, then trade with the same
                      order controls as the Trading tab.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="refresh-atm-btn-compact"
                    onClick={fetchExpiryChain}
                    disabled={expiryChainLoading || !expiryDate}
                    title="Reload strike list from Kite"
                  >
                    <span className="refresh-icon">
                      {expiryChainLoading ? "⟳" : "🔄"}
                    </span>
                    {expiryChainLoading ? "Loading…" : "Refresh strikes"}
                  </button>
                </div>

                {expiryChainError && (
                  <div className="nifty-error-compact expiry-chain-error">
                    <span className="error-icon">⚠️</span>
                    <span>{expiryChainError}</span>
                  </div>
                )}

                {/* Nearby ATM strike chips */}
                {!expiryChainLoading &&
                  (expiryNearbyCe.length > 0 || expiryNearbyPe.length > 0) && (
                    <div className="expiry-nearby-section">
                      {expiryNearbyCe.length > 0 && (
                        <div className="expiry-nearby-row">
                          <span className="expiry-nearby-label">CE</span>
                          {expiryNearbyCe.map((row) => (
                            <button
                              key={row.tradingsymbol}
                              type="button"
                              className={`expiry-chip ${expiryCeOption?.tradingsymbol === row.tradingsymbol ? "selected-ce" : ""}`}
                              onClick={() =>
                                setExpiryCeOption({
                                  ...row,
                                  last_price:
                                    expiryNearbyLtpMap[row.tradingsymbol] ??
                                    row.last_price ??
                                    null,
                                })
                              }
                            >
                              <span className="expiry-chip-strike">
                                ₹{Number(row.strike).toLocaleString("en-IN")}
                              </span>
                              <span
                                className={`expiry-chip-ltp ${expiryNearbyLtpMap[row.tradingsymbol] === undefined ? "loading" : ""}`}
                              >
                                {expiryNearbyLtpMap[row.tradingsymbol] != null
                                  ? `₹${Number(expiryNearbyLtpMap[row.tradingsymbol]).toFixed(2)}`
                                  : "—"}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                      {expiryNearbyPe.length > 0 && (
                        <div className="expiry-nearby-row">
                          <span className="expiry-nearby-label">PE</span>
                          {expiryNearbyPe.map((row) => (
                            <button
                              key={row.tradingsymbol}
                              type="button"
                              className={`expiry-chip ${expiryPeOption?.tradingsymbol === row.tradingsymbol ? "selected-pe" : ""}`}
                              onClick={() =>
                                setExpiryPeOption({
                                  ...row,
                                  last_price:
                                    expiryNearbyLtpMap[row.tradingsymbol] ??
                                    row.last_price ??
                                    null,
                                })
                              }
                            >
                              <span className="expiry-chip-strike">
                                ₹{Number(row.strike).toLocaleString("en-IN")}
                              </span>
                              <span
                                className={`expiry-chip-ltp ${expiryNearbyLtpMap[row.tradingsymbol] === undefined ? "loading" : ""}`}
                              >
                                {expiryNearbyLtpMap[row.tradingsymbol] != null
                                  ? `₹${Number(expiryNearbyLtpMap[row.tradingsymbol]).toFixed(2)}`
                                  : "—"}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                <div className="expiry-filter-row">
                  <label htmlFor="expiry-strike-filter">Filter strikes</label>
                  <input
                    id="expiry-strike-filter"
                    type="search"
                    value={expiryStrikeFilter}
                    onChange={(e) => setExpiryStrikeFilter(e.target.value)}
                    placeholder="e.g. 24500 or symbol fragment"
                    className="expiry-strike-filter-input"
                  />
                  <span className="expiry-filter-count">
                    {expiryFilteredCe.length} CE · {expiryFilteredPe.length} PE
                  </span>
                  <button
                    type="button"
                    className="expiry-scroll-toggle"
                    onClick={() => setExpiryStrikeListHidden((v) => !v)}
                    title={
                      expiryStrikeListHidden
                        ? "Show strike list"
                        : "Hide strike list"
                    }
                  >
                    {expiryStrikeListHidden ? "Show" : "Hide"}
                  </button>
                  <div className="header-toggle-icons" style={{ marginLeft: "auto" }}>
                    <button
                      className={`header-toggle-icon ${expiryShowAtmCards ? "active" : ""}`}
                      onClick={() => setExpiryShowAtmCards(!expiryShowAtmCards)}
                      title={expiryShowAtmCards ? "Hide selected cards" : "Show selected cards"}
                    >
                      📋
                    </button>
                    <button
                      className={`header-toggle-icon ${expiryShowMarketDepth ? "active" : ""}`}
                      onClick={() => setExpiryShowMarketDepth(!expiryShowMarketDepth)}
                      title={expiryShowMarketDepth ? "Hide Market Depth" : "Show Market Depth"}
                    >
                      📊
                    </button>
                    <button
                      className={`header-toggle-icon ${expiryChartVisible ? "active" : ""}`}
                      onClick={() => setExpiryChartVisible(!expiryChartVisible)}
                      title={expiryChartVisible ? "Hide Chart" : "Show Chart"}
                    >
                      📈
                    </button>
                  </div>
                </div>

                <div
                  className={`expiry-strike-panels ${expiryStrikeListHidden ? "hidden" : ""}`}
                >
                  <div className="expiry-strike-panel">
                    <div className="expiry-strike-panel-title">Calls (CE)</div>
                    <div className="expiry-strike-list">
                      {expiryFilteredCe.length === 0 ? (
                        <div className="expiry-strike-empty">
                          No CE strikes
                          {expiryChainCe.length === 0
                            ? " — open this tab or refresh to load"
                            : ""}
                        </div>
                      ) : (
                        expiryFilteredCe.map((row) => (
                          <button
                            key={row.tradingsymbol}
                            type="button"
                            className={`expiry-strike-item ${expiryCeOption?.tradingsymbol === row.tradingsymbol ? "selected" : ""}`}
                            onClick={() =>
                              setExpiryCeOption({
                                ...row,
                                last_price: row.last_price ?? null,
                              })
                            }
                          >
                            <span className="expiry-strike-num">
                              ₹{Number(row.strike).toLocaleString("en-IN")}
                            </span>
                            <span className="expiry-strike-sym">
                              {row.tradingsymbol}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="expiry-strike-panel">
                    <div className="expiry-strike-panel-title">Puts (PE)</div>
                    <div className="expiry-strike-list">
                      {expiryFilteredPe.length === 0 ? (
                        <div className="expiry-strike-empty">
                          No PE strikes
                          {expiryChainPe.length === 0
                            ? " — open this tab or refresh to load"
                            : ""}
                        </div>
                      ) : (
                        expiryFilteredPe.map((row) => (
                          <button
                            key={row.tradingsymbol}
                            type="button"
                            className={`expiry-strike-item ${expiryPeOption?.tradingsymbol === row.tradingsymbol ? "selected" : ""}`}
                            onClick={() =>
                              setExpiryPeOption({
                                ...row,
                                last_price: row.last_price ?? null,
                              })
                            }
                          >
                            <span className="expiry-strike-num">
                              ₹{Number(row.strike).toLocaleString("en-IN")}
                            </span>
                            <span className="expiry-strike-sym">
                              {row.tradingsymbol}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                </div>

                <div className="expiry-selected-summary">
                  <div
                    className={`expiry-selected-card ${expiryCeOption ? "active" : ""}`}
                  >
                    <span className="expiry-selected-label">Selected CE</span>
                    {expiryCeOption ? (
                      <>
                        <div className="option-row-compact">
                          <div className="option-cell-compact">
                            <span className="cell-label">Strike</span>
                            <span className="cell-value">
                              ₹{Number(expiryCeOption.strike).toLocaleString("en-IN")}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">LTP</span>
                            <span className="cell-value">
                              {expiryCeOption.last_price != null
                                ? `₹${Number(expiryCeOption.last_price).toFixed(2)}`
                                : "N/A"}
                            </span>
                          </div>
                        </div>
                        <div className="option-row-compact">
                          <div className="option-cell-compact">
                            <span className="cell-label">H</span>
                            <span className="cell-value">
                              {expiryMarketDepth.ce?.ohlc?.high != null
                                ? `₹${expiryMarketDepth.ce.ohlc.high.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : "-"}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">L</span>
                            <span className="cell-value">
                              {expiryMarketDepth.ce?.ohlc?.low != null
                                ? `₹${expiryMarketDepth.ce.ohlc.low.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : "-"}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">Margin</span>
                            <span className="cell-value">
                              {expiryCeEstimatedBuyNotional != null
                                ? `₹${expiryCeEstimatedBuyNotional.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
                                : "N/A"}
                            </span>
                          </div>
                        </div>
                      </>
                    ) : (
                      <span className="expiry-selected-placeholder">Tap a CE strike</span>
                    )}
                  </div>
                  <div
                    className={`expiry-selected-card ${expiryPeOption ? "active" : ""}`}
                  >
                    <span className="expiry-selected-label">Selected PE</span>
                    {expiryPeOption ? (
                      <>
                        <div className="option-row-compact">
                          <div className="option-cell-compact">
                            <span className="cell-label">Strike</span>
                            <span className="cell-value">
                              ₹{Number(expiryPeOption.strike).toLocaleString("en-IN")}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">LTP</span>
                            <span className="cell-value">
                              {expiryPeOption.last_price != null
                                ? `₹${Number(expiryPeOption.last_price).toFixed(2)}`
                                : "N/A"}
                            </span>
                          </div>
                        </div>
                        <div className="option-row-compact">
                          <div className="option-cell-compact">
                            <span className="cell-label">H</span>
                            <span className="cell-value">
                              {expiryMarketDepth.pe?.ohlc?.high != null
                                ? `₹${expiryMarketDepth.pe.ohlc.high.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : "-"}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">L</span>
                            <span className="cell-value">
                              {expiryMarketDepth.pe?.ohlc?.low != null
                                ? `₹${expiryMarketDepth.pe.ohlc.low.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : "-"}
                            </span>
                          </div>
                          <div className="option-cell-compact">
                            <span className="cell-label">Margin</span>
                            <span className="cell-value">
                              {expiryPeEstimatedBuyNotional != null
                                ? `₹${expiryPeEstimatedBuyNotional.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
                                : "N/A"}
                            </span>
                          </div>
                        </div>
                      </>
                    ) : (
                      <span className="expiry-selected-placeholder">Tap a PE strike</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {expiryShowMarketDepth && isLoggedIn && (expiryCeOption || expiryPeOption) && (
              <div className="market-depth-section">
                <div className="market-depth-header">
                  <h3 className="market-depth-title">Market Depth (selected strikes)</h3>
                </div>
                {expiryDepthError ? (
                  <div className="depth-error">
                    <span className="error-icon">⚠️</span>
                    <span>Failed to fetch market depth</span>
                  </div>
                ) : !expiryMarketDepth.ce && !expiryMarketDepth.pe ? (
                  <div className="depth-loading">
                    <span className="loading-spinner">⟳</span>
                    <span>Loading market depth…</span>
                  </div>
                ) : (
                      <div className="market-depth-grid">
                        {expiryCeOption && expiryMarketDepth.ce && (
                          <div className="depth-card ce-depth">
                            <div className="depth-header">
                              <span className="depth-badge ce">
                                CE — {expiryCeOption.strike}
                              </span>
                              <span className="depth-ltp">
                                LTP: ₹
                                {expiryMarketDepth.ce.last_price?.toFixed(2) ||
                                  "N/A"}
                              </span>
                            </div>
                            <div className="depth-content">
                              <div className="depth-column bid-column">
                                <div className="depth-column-header">BID</div>
                                {expiryMarketDepth.ce.depth?.buy
                                  ?.slice(0, 5)
                                  .map((bid, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-qty">
                                        {Math.round(
                                          bid.quantity /
                                            parseInt(
                                              expiryCeOption.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                      <span className="depth-price bid-price">
                                        ₹{bid.price.toFixed(2)}
                                      </span>
                                      <span className="depth-orders">
                                        {bid.orders}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                              <div className="depth-column ask-column">
                                <div className="depth-column-header">ASK</div>
                                {expiryMarketDepth.ce.depth?.sell
                                  ?.slice(0, 5)
                                  .map((ask, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-orders">
                                        {ask.orders}
                                      </span>
                                      <span className="depth-price ask-price">
                                        ₹{ask.price.toFixed(2)}
                                      </span>
                                      <span className="depth-qty">
                                        {Math.round(
                                          ask.quantity /
                                            parseInt(
                                              expiryCeOption.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                            </div>
                          </div>
                        )}
                        {expiryPeOption && expiryMarketDepth.pe && (
                          <div className="depth-card pe-depth">
                            <div className="depth-header">
                              <span className="depth-badge pe">
                                PE — {expiryPeOption.strike}
                              </span>
                              <span className="depth-ltp">
                                LTP: ₹
                                {expiryMarketDepth.pe.last_price?.toFixed(2) ||
                                  "N/A"}
                              </span>
                            </div>
                            <div className="depth-content">
                              <div className="depth-column bid-column">
                                <div className="depth-column-header">BID</div>
                                {expiryMarketDepth.pe.depth?.buy
                                  ?.slice(0, 5)
                                  .map((bid, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-qty">
                                        {Math.round(
                                          bid.quantity /
                                            parseInt(
                                              expiryPeOption.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                      <span className="depth-price bid-price">
                                        ₹{bid.price.toFixed(2)}
                                      </span>
                                      <span className="depth-orders">
                                        {bid.orders}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                              <div className="depth-column ask-column">
                                <div className="depth-column-header">ASK</div>
                                {expiryMarketDepth.pe.depth?.sell
                                  ?.slice(0, 5)
                                  .map((ask, idx) => (
                                    <div key={idx} className="depth-row">
                                      <span className="depth-orders">
                                        {ask.orders}
                                      </span>
                                      <span className="depth-price ask-price">
                                        ₹{ask.price.toFixed(2)}
                                      </span>
                                      <span className="depth-qty">
                                        {Math.round(
                                          ask.quantity /
                                            parseInt(
                                              expiryPeOption.lot_size,
                                              10,
                                            ),
                                        )}
                                      </span>
                                    </div>
                                  )) || <div className="no-depth">No data</div>}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
              </div>
            )}

            <div className="order-section-compact expiry-order-section">
              <div className="order-controls-compact">
                <div className="lot-size-field-compact">
                  <label htmlFor="expiry-lot-size">LOT Size</label>
                  <div className="lot-size-row">
                    <input
                      id="expiry-lot-size"
                      type="number"
                      min="1"
                      value={lotSize}
                      onChange={(e) =>
                        setLotSize(
                          Math.max(1, parseInt(e.target.value, 10) || 1),
                        )
                      }
                      className="lot-size-input-compact"
                    />
                    <div className="lot-size-quick-buttons">
                      {[1, 5, 10, 20, 25, 30, 50, 100, 200, 300, 500, 1000, 2000, 3000].map(
                        (value) => (
                          <button
                            key={value}
                            type="button"
                            className={`lot-size-quick-btn ${lotSize === value ? "active" : ""}`}
                            onClick={() => setLotSize(value)}
                          >
                            {value}
                          </button>
                        ),
                      )}
                    </div>
                  </div>
                  <span className="lot-size-info-compact">
                    {expiryCeOption &&
                      `CE qty: ${parseInt(expiryCeOption.lot_size, 10) * lotSize}`}
                    {expiryCeOption && expiryPeOption && " · "}
                    {expiryPeOption &&
                      `PE qty: ${parseInt(expiryPeOption.lot_size, 10) * lotSize}`}
                  </span>
                  {(expiryCeOption || expiryPeOption) && (
                    <span className="lot-size-margin-expiry">
                      {expiryCeOption && (
                        <>
                          CE margin:{" "}
                          {expiryCeEstimatedBuyNotional != null
                            ? `₹${expiryCeEstimatedBuyNotional.toLocaleString(
                                "en-IN",
                                {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 0,
                                },
                              )}`
                            : "N/A"}
                        </>
                      )}
                      {expiryCeOption && expiryPeOption && " · "}
                      {expiryPeOption && (
                        <>
                          PE margin:{" "}
                          {expiryPeEstimatedBuyNotional != null
                            ? `₹${expiryPeEstimatedBuyNotional.toLocaleString(
                                "en-IN",
                                {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 0,
                                },
                              )}`
                            : "N/A"}
                        </>
                      )}
                      {expiryCeOption &&
                        expiryPeOption &&
                        expiryCeEstimatedBuyNotional != null &&
                        expiryPeEstimatedBuyNotional != null && (
                          <>
                            {" "}
                            · Total:{" "}
                            {`₹${(
                              expiryCeEstimatedBuyNotional +
                              expiryPeEstimatedBuyNotional
                            ).toLocaleString("en-IN", {
                              minimumFractionDigits: 0,
                              maximumFractionDigits: 0,
                            })}`}
                          </>
                        )}
                    </span>
                  )}
                </div>
              </div>

              <div className="order-controls-compact order-controls-compact-secondary">
                <div className="order-type-field-compact">
                  <label htmlFor="expiry-order-type">Order Type</label>
                  <div className="order-type-toggle-compact">
                    <button
                      id="expiry-order-type"
                      type="button"
                      className={`toggle-option ${orderType === "MARKET" ? "active" : ""}`}
                      onClick={() => {
                        setOrderType("MARKET");
                        setLimitPrice("");
                        setAutoMarketPrice(false);
                      }}
                    >
                      MARKET
                    </button>
                    <button
                      type="button"
                      className={`toggle-option ${orderType === "LIMIT" ? "active" : ""}`}
                      onClick={() => setOrderType("LIMIT")}
                    >
                      LIMIT
                    </button>
                  </div>
                </div>

                <div className="limit-price-field-compact">
                  <label htmlFor="expiry-limit-price">Limit Price</label>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      id="expiry-limit-price"
                      type="number"
                      min="0"
                      step={limitPriceStep}
                      value={limitPrice}
                      onChange={(e) => setLimitPrice(e.target.value)}
                      placeholder="Enter price"
                      className="limit-price-input-compact"
                      disabled={orderType !== "LIMIT" || autoMarketPrice}
                      readOnly={autoMarketPrice}
                      style={{ flex: 1 }}
                    />
                    {orderType === "LIMIT" && !autoMarketPrice && (
                      <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        Low +
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          value={lowPriceOffsetExpiry}
                          onChange={(e) =>
                            setLowPriceOffsetExpiry(Math.max(0, parseInt(e.target.value, 10) || 0))
                          }
                          title="Add ₹N to the OHLC low price of the hovered instrument for the limit price"
                          className="low-offset-input"
                          style={{ width: 38 }}
                        />
                      </span>
                    )}
                  </div>
                </div>

                <div className="auto-market-field-compact">
                  <label>AUTO MARKET</label>
                  <div className="auto-market-content">
                    <label className="checkbox-label checkbox-label-compact">
                      <input
                        type="checkbox"
                        checked={autoMarketPrice}
                        onChange={(e) => {
                          setAutoMarketPrice(e.target.checked);
                          if (e.target.checked) {
                            setOrderType("LIMIT");
                          }
                        }}
                      />
                      <span>Auto Market Price</span>
                    </label>
                    {autoMarketPrice && (
                      <span className="auto-market-option-toggle">
                        <button
                          type="button"
                          className={`toggle-option toggle-option-xs ${autoMarketOption === "CE" ? "active" : ""}`}
                          onClick={() => setAutoMarketOption("CE")}
                        >
                          CE
                        </button>
                        <button
                          type="button"
                          className={`toggle-option toggle-option-xs ${autoMarketOption === "PE" ? "active" : ""}`}
                          onClick={() => setAutoMarketOption("PE")}
                        >
                          PE
                        </button>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          value={autoMarketIncrement}
                          onChange={(e) =>
                            setAutoMarketIncrement(
                              Math.max(0, parseFloat(e.target.value) || 0),
                            )
                          }
                          title="Add ₹N to BUY (ask) and subtract ₹N from SELL (bid) for faster fills"
                          className="auto-market-increment-input"
                          style={{ width: 40, marginLeft: 4 }}
                        />
                        <span
                          className="auto-market-increment-suffix"
                          title="Increment in ₹"
                        >
                          ±₹
                        </span>
                      </span>
                    )}
                  </div>
                </div>
                <div className="delta-step-field-compact">
                  <label>Delta Step</label>
                  <div className="delta-step-content">
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Expiry Auto Exit (target) delta field"
                    >
                      <span className="delta-step-name">Exit</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={expiryAutoExitStep}
                        onChange={(e) =>
                          setExpiryAutoExitStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.15),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Expiry Auto Stop Loss delta field"
                    >
                      <span className="delta-step-name">SL</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={expiryAutoStopLossStep}
                        onChange={(e) =>
                          setExpiryAutoStopLossStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.15),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                    <span
                      className="delta-step-item"
                      title="Arrow-key step for the Limit Price field"
                    >
                      <span className="delta-step-name">Limit</span>
                      <input
                        type="number"
                        min="0.05"
                        step="0.05"
                        value={limitPriceStep}
                        onChange={(e) =>
                          setLimitPriceStep(
                            Math.max(0.05, parseFloat(e.target.value) || 0.5),
                          )
                        }
                        className="delta-step-input"
                      />
                    </span>
                  </div>
                </div>
              </div>

              <div className="auto-exit-sl-row">
                {/* Expiry Auto Exit */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={expiryAutoExitEnabled}
                        onChange={(e) =>
                          setExpiryAutoExitEnabled(e.target.checked)
                        }
                        className="auto-exit-checkbox"
                      />
                      Auto Exit
                      {Object.values(activeBracketOrders).filter(
                        (b) => b.source === "expiry",
                      ).length > 0 && (
                        <span
                          className="active-auto-exits-indicator"
                          title={`${Object.values(activeBracketOrders).filter((b) => b.source === "expiry").length} expiry bracket orders active`}
                        >
                          (
                          {
                            Object.values(activeBracketOrders).filter(
                              (b) => b.source === "expiry",
                            ).length
                          }{" "}
                          active)
                        </span>
                      )}
                    </label>
                    {Object.values(activeBracketOrders).some(
                      (b) =>
                        b.source === "expiry" && b.targetPrice != null,
                    ) && (
                      <button
                        type="button"
                        className="btn-cancel-auto-exit"
                        onClick={() => {
                          setActiveBracketOrders((prev) => {
                            const next = { ...prev };
                            for (const id of Object.keys(next)) {
                              if (next[id] && next[id].source === "expiry")
                                next[id] = { ...next[id], targetPrice: null };
                            }
                            return next;
                          });
                          setExpiryAutoExitEnabled(false);
                          toast("Expiry target monitoring cancelled");
                        }}
                      >
                        ✕ Cancel Target
                      </button>
                    )}
                  </div>
                  {(expiryAutoExitEnabled ||
                    Object.values(activeBracketOrders).filter(
                      (b) => b.source === "expiry",
                    ).length > 0) && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                        }}
                      >
                        <input
                          type="number"
                          step={expiryAutoExitStep}
                          value={
                            expiryPendingExitDelta !== null
                              ? expiryPendingExitDelta
                              : expiryAutoExitValue
                          }
                          onChange={(e) =>
                            setExpiryPendingExitDelta(e.target.value)
                          }
                          placeholder="Target delta"
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={resetExpiryAutoExit}
                          title={`Reset to ₹${EXPIRY_AUTO_EXIT_DEFAULT}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                        {expiryPendingExitDelta !== null && (
                          <>
                            <button
                              className="confirm-edit-btn"
                              onClick={confirmExpiryExitDelta}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✓
                            </button>
                            <button
                              className="cancel-edit-btn"
                              onClick={() => setExpiryPendingExitDelta(null)}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✕
                            </button>
                          </>
                        )}
                        {(() => {
                          const delta = parseFloat(expiryPendingExitDelta ?? expiryAutoExitValue) || 0;
                          const brackets = Object.values(activeBracketOrders).filter((b) => b.source === "expiry");
                          // Show inline target prices
                          if (brackets.length > 0) {
                            const targetBrackets = brackets.filter(b => b.targetPrice != null);
                            if (targetBrackets.length === 0) {
                              const chips = [];
                              if (expiryCePosition) chips.push({ label: "CE", price: expiryCePosition.entryPrice + delta });
                              else if (expiryCeOption?.last_price) chips.push({ label: "CE", price: expiryCeOption.last_price + delta, est: true });
                              if (expiryPePosition) chips.push({ label: "PE", price: expiryPePosition.entryPrice + delta });
                              else if (expiryPeOption?.last_price) chips.push({ label: "PE", price: expiryPeOption.last_price + delta, est: true });
                              if (chips.length === 0) return null;
                              return (
                                <>
                                  {chips.map((c, i) => (
                                    <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                      {c.label}: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                    </span>
                                  ))}
                                </>
                              );
                            }
                            return (
                              <>
                                {targetBrackets.map((b, i) => (
                                  <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {b.optionType}: ₹{(b.entryPrice + delta).toFixed(2)}
                                  </span>
                                ))}
                              </>
                            );
                          }
                          const chips = [];
                          if (expiryCePosition) chips.push({ label: "CE", price: expiryCePosition.entryPrice + delta });
                          else if (expiryCeOption?.last_price) chips.push({ label: "CE", price: expiryCeOption.last_price + delta, est: true });
                          if (expiryPePosition) chips.push({ label: "PE", price: expiryPePosition.entryPrice + delta });
                          else if (expiryPeOption?.last_price) chips.push({ label: "PE", price: expiryPeOption.last_price + delta, est: true });
                          if (chips.length === 0) return null;
                          return (
                            <>
                              {chips.map((c, i) => (
                                <span key={i} style={{ fontSize: 11, color: "#10b981", fontWeight: 600, whiteSpace: "nowrap" }}>
                                  {c.label}: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                </span>
                              ))}
                            </>
                          );
                        })()}
                      </div>
                      {(() => {
                        const delta =
                          parseFloat(
                            expiryPendingExitDelta ?? expiryAutoExitValue,
                          ) || 0;
                        const brackets = Object.values(
                          activeBracketOrders,
                        ).filter((b) => b.source === "expiry");
                        let items = [];
                        if (brackets.length > 0) {
                          items = brackets.map((b) => ({
                            label: b.optionType,
                            price: b.targetPrice,
                          }));
                        } else if (expiryCePosition || expiryPePosition) {
                          if (expiryCePosition)
                            items.push({
                              label: "CE",
                              price: expiryCePosition.entryPrice + delta,
                            });
                          if (expiryPePosition)
                            items.push({
                              label: "PE",
                              price: expiryPePosition.entryPrice + delta,
                            });
                        } else {
                          if (expiryCeOption?.last_price)
                            items.push({
                              label: "CE",
                              price: expiryCeOption.last_price + delta,
                              est: true,
                            });
                          if (expiryPeOption?.last_price)
                            items.push({
                              label: "PE",
                              price: expiryPeOption.last_price + delta,
                              est: true,
                            });
                        }
                        items = items.filter((i) => i.price != null);
                        if (items.length === 0) return null;
                        return (
                          <div
                            style={{
                              fontSize: 14,
                              color: "#10b981",
                              marginTop: 2,
                            }}
                          >
                            Target:{" "}
                            {items
                              .map(
                                (i) =>
                                  `${i.label}: ${i.est ? "~" : ""}₹${i.price.toFixed(2)}`,
                              )
                              .join(" | ")}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>

                {/* Expiry Auto Trail */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={autoTrailEnabled}
                        disabled={
                          !expiryAutoExitEnabled || !expiryAutoStopLossEnabled
                        }
                        onChange={(e) => setAutoTrailEnabled(e.target.checked)}
                        className="auto-exit-checkbox"
                      />
                      Auto Trail
                      {autoTrailEnabled &&
                        (!expiryAutoExitEnabled ||
                          !expiryAutoStopLossEnabled) && (
                          <span
                            style={{
                              fontSize: 10,
                              color: "#f59e0b",
                              marginLeft: 4,
                            }}
                          >
                            (requires Auto Exit + Auto SL)
                          </span>
                        )}
                    </label>
                  </div>
                  {autoTrailEnabled && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                        }}
                      >
                        <input
                          type="number"
                          min="1"
                          step="0.5"
                          value={autoTrailValue}
                          onChange={(e) => setAutoTrailValue(e.target.value)}
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={() =>
                            setAutoTrailValue(
                              AUTO_TRAIL_DEFAULT_VALUE.toString(),
                            )
                          }
                          title={`Reset to ₹${AUTO_TRAIL_DEFAULT_VALUE}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                      </div>
                      <div
                        style={{ fontSize: 12, color: "#94a3b8", marginTop: 2 }}
                      >
                        Ratchets SL + Target by ₹
                        {autoTrailValue || AUTO_TRAIL_DEFAULT_VALUE} when LTP
                        moves that far from last trail level
                      </div>
                    </div>
                  )}
                </div>

                {/* Expiry Auto Stop Loss */}
                <div className="auto-exit-row-compact auto-exit-sl-item">
                  <div className="auto-exit-checkbox-field">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={expiryAutoStopLossEnabled}
                        onChange={(e) =>
                          setExpiryAutoStopLossEnabled(e.target.checked)
                        }
                        className="auto-exit-checkbox"
                      />
                      Auto Stop Loss
                      {Object.values(activeBracketOrders).filter(
                        (b) => b.source === "expiry",
                      ).length > 0 && (
                        <span
                          className="active-auto-exits-indicator"
                          title={`${Object.values(activeBracketOrders).filter((b) => b.source === "expiry").length} expiry bracket orders active`}
                        >
                          (
                          {
                            Object.values(activeBracketOrders).filter(
                              (b) => b.source === "expiry",
                            ).length
                          }{" "}
                          active)
                        </span>
                      )}
                    </label>
                    {Object.values(activeBracketOrders).filter(
                      (b) => b.source === "expiry",
                    ).length > 0 && (
                      <button
                        type="button"
                        className="btn-cancel-auto-exit"
                        onClick={async () => {
                          const expiryIds = Object.keys(
                            activeBracketOrdersRef.current,
                          ).filter(
                            (id) =>
                              activeBracketOrdersRef.current[id]?.source ===
                              "expiry",
                          );
                          let cancelledCount = 0;
                          await Promise.all(
                            expiryIds.map(async (id) => {
                              const bracket =
                                activeBracketOrdersRef.current[id];
                              if (!bracket || !bracket.slOrderId) return;
                              await _cancelKiteOrder(
                                bracket.slOrderId,
                                "stop loss",
                              );
                              cancelledCount += 1;
                              setActiveBracketOrders((prev) => {
                                if (!prev[id]) return prev;
                                return {
                                  ...prev,
                                  [id]: { ...prev[id], slOrderId: null },
                                };
                              });
                            }),
                          );
                          toast(
                            cancelledCount > 0
                              ? `Cancelled ${cancelledCount} expiry stop-loss order${cancelledCount === 1 ? "" : "s"}`
                              : "No expiry stop-loss orders to cancel",
                          );
                        }}
                      >
                        ✕ Cancel Stop Loss
                      </button>
                    )}
                  </div>
                  {(expiryAutoStopLossEnabled ||
                    Object.values(activeBracketOrders).filter(
                      (b) => b.source === "expiry",
                    ).length > 0) && (
                    <div className="auto-exit-value-field">
                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          alignItems: "center",
                          flexWrap: "wrap",
                        }}
                      >
                        <input
                          type="number"
                          step={expiryAutoStopLossStep}
                          value={
                            expiryPendingSlDelta !== null
                              ? expiryPendingSlDelta
                              : expiryAutoStopLossValue
                          }
                          onChange={(e) =>
                            setExpiryPendingSlDelta(e.target.value)
                          }
                          placeholder="Stop loss delta"
                          className="auto-exit-input-compact"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="cancel-edit-btn"
                          onClick={resetExpiryAutoStopLoss}
                          title={`Reset to ₹${EXPIRY_AUTO_SL_DEFAULT}`}
                          style={{ padding: "3px 6px", fontSize: 11 }}
                        >
                          Reset
                        </button>
                        {expiryPendingSlDelta !== null && (
                          <>
                            <button
                              className="confirm-edit-btn"
                              onClick={confirmExpirySlDelta}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✓
                            </button>
                            <button
                              className="cancel-edit-btn"
                              onClick={() => setExpiryPendingSlDelta(null)}
                              style={{ padding: "3px 8px", fontSize: 11 }}
                            >
                              ✕
                            </button>
                          </>
                        )}
                        {(() => {
                          const delta = parseFloat(expiryPendingSlDelta ?? expiryAutoStopLossValue) || 0;
                          const brackets = Object.values(activeBracketOrders).filter(b => b.source === "expiry");
                          // Show inline trigger prices
                          if (brackets.length > 0) {
                            return (
                              <>
                                {brackets.map((b, i) => (
                                  <span key={i} style={{ fontSize: 11, color: "#ef4444", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {b.optionType} SL: ₹{(b.entryPrice - delta).toFixed(2)}
                                  </span>
                                ))}
                              </>
                            );
                          }
                          const chips = [];
                          if (expiryCePosition) chips.push({ label: "CE", price: expiryCePosition.entryPrice - delta });
                          else if (expiryCeOption?.last_price) chips.push({ label: "CE", price: expiryCeOption.last_price - delta, est: true });
                          if (expiryPePosition) chips.push({ label: "PE", price: expiryPePosition.entryPrice - delta });
                          else if (expiryPeOption?.last_price) chips.push({ label: "PE", price: expiryPeOption.last_price - delta, est: true });
                          if (chips.length === 0) return null;
                          return (
                            <>
                              {chips.map((c, i) => (
                                <span key={i} style={{ fontSize: 11, color: "#ef4444", fontWeight: 600, whiteSpace: "nowrap" }}>
                                  {c.label} SL: {c.est ? "~" : ""}₹{c.price.toFixed(2)}
                                </span>
                              ))}
                            </>
                          );
                        })()}
                        {/* LP PE trigger price: when trigger inverse is enabled, show estimated inverse buy price */}
                        {triggerInverseEnabled && (() => {
                          const peDepth = expiryMarketDepth?.pe?.depth?.sell?.map(a => a.price).filter(p => p > 0) || [];
                          const inc = Number(autoMarketIncrement) || 0;
                          const round2 = (n) => Math.round(n * 100) / 100;
                          let buyPrice = null;
                          if (peDepth.length > 0) {
                            buyPrice = round2(peDepth[peDepth.length - 1] + inc);
                          } else if (expiryPeOption?.last_price) {
                            buyPrice = round2(expiryPeOption.last_price + inc);
                          }
                          if (buyPrice == null) return null;
                          return (
                            <span style={{ fontSize: 11, color: "#8b5cf6", fontWeight: 600, whiteSpace: "nowrap" }}>
                              PE buy ~₹{buyPrice.toFixed(2)}
                            </span>
                          );
                        })()}
                      </div>
                      {(() => {
                        const delta =
                          parseFloat(
                            expiryPendingSlDelta ?? expiryAutoStopLossValue,
                          ) || 0;
                        const brackets = Object.values(
                          activeBracketOrders,
                        ).filter((b) => b.source === "expiry");
                        let items = [];
                        if (brackets.length > 0) {
                          items = brackets.map((b) => ({
                            label: b.optionType,
                            price: b.entryPrice - delta,
                          }));
                        } else if (expiryCePosition || expiryPePosition) {
                          if (expiryCePosition)
                            items.push({
                              label: "CE",
                              price: expiryCePosition.entryPrice - delta,
                            });
                          if (expiryPePosition)
                            items.push({
                              label: "PE",
                              price: expiryPePosition.entryPrice - delta,
                            });
                        } else {
                          if (expiryCeOption?.last_price)
                            items.push({
                              label: "CE",
                              price: expiryCeOption.last_price - delta,
                              est: true,
                            });
                          if (expiryPeOption?.last_price)
                            items.push({
                              label: "PE",
                              price: expiryPeOption.last_price - delta,
                              est: true,
                            });
                        }
                        items = items.filter((i) => i.price != null);
                        if (items.length === 0) return null;
                        return (
                          <div
                            style={{
                              fontSize: 14,
                              color: "#ef5350",
                              marginTop: 2,
                            }}
                          >
                            SL:{" "}
                            {items
                              .map(
                                (i) =>
                                  `${i.label}: ${i.est ? "~" : ""}₹${i.price.toFixed(2)}`,
                              )
                              .join(" | ")}
                          </div>
                        );
                      })()}

                      {(expiryCePosition || expiryPePosition) && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
                          {expiryCePosition && activeBracketOrders[expiryCePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>CE:</span>
                              <button
                                className="btn-breakeven"
                                disabled={activeBracketOrders[expiryCePosition.order_id].slPrice >= expiryCePosition.entryPrice}
                                onClick={() => modifyBracketOrder(expiryCePosition.order_id, "stoploss", expiryCePosition.entryPrice)}
                                title="Set stop loss to entry price (break-even)"
                              >
                                Break-even
                              </button>
                            </div>
                          )}
                          {expiryCePosition && !activeBracketOrders[expiryCePosition.order_id] && activeAutoStopLosses[expiryCePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>CE:</span>
                              <button
                                className="btn-place-sl"
                                onClick={() => retryPlaceStopLoss(expiryCePosition.order_id)}
                                title="Place stop loss order at exchange"
                              >
                                Place SL
                              </button>
                            </div>
                          )}
                          {expiryPePosition && activeBracketOrders[expiryPePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>PE:</span>
                              <button
                                className="btn-breakeven"
                                disabled={activeBracketOrders[expiryPePosition.order_id].slPrice >= expiryPePosition.entryPrice}
                                onClick={() => modifyBracketOrder(expiryPePosition.order_id, "stoploss", expiryPePosition.entryPrice)}
                                title="Set stop loss to entry price (break-even)"
                              >
                                Break-even
                              </button>
                            </div>
                          )}
                          {expiryPePosition && !activeBracketOrders[expiryPePosition.order_id] && activeAutoStopLosses[expiryPePosition.order_id] && (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#64748b" }}>PE:</span>
                              <button
                                className="btn-place-sl"
                                onClick={() => retryPlaceStopLoss(expiryPePosition.order_id)}
                                title="Place stop loss order at exchange"
                              >
                                Place SL
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Trigger Inverse — same toggle as trading tab for consistency */}
              <div className="auto-exit-row-compact trigger-inverse-row">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={triggerInverseEnabled}
                    onChange={(e) => setTriggerInverseEnabled(e.target.checked)}
                    className="auto-exit-checkbox"
                  />
                  Trigger Inverse
                </label>
                <span
                  className="trigger-inverse-hint"
                  title="When enabled, selling CE immediately buys PE (and vice versa)"
                >
                  Sell CE → Buy PE, Sell PE → Buy CE
                </span>
              </div>

              {/* Expiry candlestick chart */}
              {isLoggedIn && expiryCeOption && expiryPeOption && expiryChartVisible && (
                <div className="chart-section">
                  <div className="chart-header">
                    <h3 className="chart-title">📈 Candlestick Chart</h3>
                  </div>
                  <div className="chart-controls">
                      <div className="chart-option-toggle">
                        <button
                          className={`chart-option-btn ${expiryChartOption === "ce" ? "active ce" : ""}`}
                          onClick={() => setExpiryChartOption("ce")}
                        >
                          CE
                        </button>
                        <button
                          className={`chart-option-btn ${expiryChartOption === "pe" ? "active pe" : ""}`}
                          onClick={() => setExpiryChartOption("pe")}
                        >
                          PE
                        </button>
                      </div>
                      <div className="chart-view-toggle">
                        <button
                          className={`chart-view-btn ${expiryChartViewMode === "single" ? "active" : ""}`}
                          onClick={() => setExpiryChartViewMode("single")}
                          title="Single chart (CE/PE toggle)"
                        >
                          1
                        </button>
                        <button
                          className={`chart-view-btn ${expiryChartViewMode === "side" ? "active" : ""}`}
                          onClick={() => setExpiryChartViewMode("side")}
                          title="Side by side (50-50)"
                        >
                          ⇄
                        </button>
                        <button
                          className={`chart-view-btn ${expiryChartViewMode === "stack" ? "active" : ""}`}
                          onClick={() => setExpiryChartViewMode("stack")}
                          title="Stacked (CE above PE)"
                        >
                          ⇅
                        </button>
                      </div>
                      <div className="chart-center-toggle">
                        <button
                          className={`center-charts-btn ${centerChartsEnabled ? "active" : ""}`}
                          onClick={() => setCenterChartsEnabled(!centerChartsEnabled)}
                          title={centerChartsEnabled ? "Center Charts: ON" : "Center Charts: OFF"}
                        >
                          ⊡ Center
                        </button>
                      </div>
                      <div className="chart-controls-right">
                        <button
                          className="chart-refresh-btn"
                          onClick={() => setExpiryChartReloadNonce((n) => n + 1)}
                          title="Reload full day historical candles"
                        >
                          ⟳ Refresh
                        </button>
                        <div className="chart-interval-selector">
                          {[
                            "minute",
                            "3minute",
                            "5minute",
                            "15minute",
                            "30minute",
                            "60minute",
                            "day",
                          ].map((interval) => (
                            <button
                              key={interval}
                              className={`interval-btn ${chartInterval === interval ? "active" : ""}`}
                              onClick={() => setChartInterval(interval)}
                            >
                              {interval === "minute"
                                ? "1m"
                                : interval === "3minute"
                                  ? "3m"
                                  : interval === "5minute"
                                    ? "5m"
                                    : interval === "15minute"
                                      ? "15m"
                                      : interval === "30minute"
                                        ? "30m"
                                        : interval === "60minute"
                                          ? "1h"
                                          : "D"}
                            </button>
                          ))}
                        </div>
                        <div className="chart-settings-wrapper">
                          <button
                            className="chart-settings-btn"
                            onClick={() => setExpiryChartSettingsOpen(!expiryChartSettingsOpen)}
                            title="Chart display settings"
                          >
                            ⚙️
                          </button>
                          {expiryChartSettingsOpen && (
                            <div className="chart-settings-panel">
                              <div className="chart-setting-row">
                                <span className="chart-setting-label">
                                  Candle Width{" "}
                                  <span className="chart-setting-value">{chartBarSpacing}px</span>
                                </span>
                                <input
                                  type="range"
                                  className="chart-setting-slider"
                                  min="2"
                                  max="20"
                                  step="0.5"
                                  value={chartBarSpacing}
                                  onChange={(e) => setChartBarSpacing(Number(e.target.value))}
                                />
                                <div className="chart-setting-range-labels">
                                  <span>2</span><span>20</span>
                                </div>
                              </div>
                              <div className="chart-setting-row">
                                <span className="chart-setting-label">
                                  Y-Axis Margin{" "}
                                  <span className="chart-setting-value">{chartScaleMargin}%</span>
                                </span>
                                <input
                                  type="range"
                                  className="chart-setting-slider"
                                  min="0"
                                  max="30"
                                  step="0.5"
                                  value={chartScaleMargin}
                                  onChange={(e) => setChartScaleMargin(Number(e.target.value))}
                                />
                                <div className="chart-setting-range-labels">
                                  <span>0%</span><span>30%</span>
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                      </div>

                      <div className={`chart-panels chart-panels-${expiryChartViewMode}`}>
                        {expiryChartLoading && (
                          <div className="chart-loading">
                            Loading chart data...
                          </div>
                        )}
                        <div
                          className="chart-panel"
                          style={{ display: expiryChartViewMode === "single" && expiryChartOption !== "ce" ? "none" : undefined }}
                        >
                          <div className="chart-panel-label">CE</div>
                          <div
                            ref={expiryChartLegRefs.ce.expiryContainerRef}
                            className="chart-canvas"
                            style={{ width: "100%", height: "280px" }}
                          />
                        </div>
                        <div
                          className="chart-panel"
                          style={{ display: expiryChartViewMode === "single" && expiryChartOption !== "pe" ? "none" : undefined }}
                        >
                          <div className="chart-panel-label">PE</div>
                          <div
                            ref={expiryChartLegRefs.pe.expiryContainerRef}
                            className="chart-canvas"
                            style={{ width: "100%", height: "280px" }}
                          />
                        </div>
                      </div>
                      </div>
                      )}

              <div className="button-group-compact">
                <div className="button-with-toggle">
                  <button
                    type="button"
                    className={
                      expiryCePosition
                        ? "btn-compact btn-sell"
                        : "btn-compact btn-buy"
                    }
                    onClick={() => placeOptionOrder("CE", "expiry")}
                    onMouseEnter={() => { setAutoMarketOption("CE"); setExpiryChartOption("ce"); }}
                    disabled={
                      !isLoggedIn || !expiryCeOption || orderLoading.ceExpiry
                    }
                  >
                    {orderLoading.ceExpiry ? (
                      <span className="btn-spinner" />
                    ) : expiryCePosition ? (
                      "Sell CE"
                    ) : (
                      "Buy CE"
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn-toggle-position"
                    onClick={() => {
                      if (expiryCePosition) {
                        setExpiryCePosition(null);
                        toast("Expiry CE position manually cleared");
                      } else if (expiryCeOption) {
                        setExpiryCePosition({
                          order_id: `manual-${Date.now()}`,
                          tradingsymbol: expiryCeOption.tradingsymbol,
                          instrument_token: expiryCeOption.instrument_token,
                          quantity: 1,
                          entryPrice: expiryCeOption.last_price || 100,
                          openedAt: Date.now(),
                        });
                        toast("Expiry CE position manually set (testing)");
                      }
                    }}
                    title={
                      expiryCePosition
                        ? "Clear CE position"
                        : "Set CE position (testing)"
                    }
                    disabled={!isLoggedIn}
                  >
                    🔄
                  </button>
                </div>
                <div className="button-with-toggle">
                  <button
                    type="button"
                    className={
                      expiryPePosition
                        ? "btn-compact btn-sell"
                        : "btn-compact btn-buy"
                    }
                    onClick={() => placeOptionOrder("PE", "expiry")}
                    onMouseEnter={() => { setAutoMarketOption("PE"); setExpiryChartOption("pe"); }}
                    disabled={
                      !isLoggedIn || !expiryPeOption || orderLoading.peExpiry
                    }
                  >
                    {orderLoading.peExpiry ? (
                      <span className="btn-spinner" />
                    ) : expiryPePosition ? (
                      "Sell PE"
                    ) : (
                      "Buy PE"
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn-toggle-position"
                    onClick={() => {
                      if (expiryPePosition) {
                        setExpiryPePosition(null);
                        toast("Expiry PE position manually cleared");
                      } else if (expiryPeOption) {
                        setExpiryPePosition({
                          order_id: `manual-${Date.now()}`,
                          tradingsymbol: expiryPeOption.tradingsymbol,
                          instrument_token: expiryPeOption.instrument_token,
                          quantity: 1,
                          entryPrice: expiryPeOption.last_price || 100,
                          openedAt: Date.now(),
                        });
                        toast("Expiry PE position manually set (testing)");
                      }
                    }}
                    title={
                      expiryPePosition
                        ? "Clear PE position"
                        : "Set PE position (testing)"
                    }
                    disabled={!isLoggedIn}
                  >
                    🔄
                  </button>
                </div>
              </div>

              {!expiryCePosition &&
                !expiryPePosition &&
                expiryCeOption &&
                expiryPeOption && (
                  <div className="straddle-button-row">
                    <button
                      type="button"
                      className="btn-compact btn-straddle"
                      onClick={() => placeStraddleOrder("expiry")}
                      disabled={!isLoggedIn || orderLoading.straddleExpiry}
                      title="Buy both selected CE and PE"
                    >
                      {orderLoading.straddleExpiry ? (
                        <span className="btn-spinner" />
                      ) : (
                        "Buy both (CE + PE)"
                      )}
                    </button>
                  </div>
                )}

              {expiryCePosition && expiryPePosition && (
                <div className="straddle-button-row">
                  <button
                    type="button"
                    className="btn-compact btn-straddle-sell"
                    onClick={() => sellStraddleOrder("expiry")}
                    disabled={
                      !isLoggedIn ||
                      orderLoading.straddleExpiry ||
                      orderLoading.ceExpiry ||
                      orderLoading.peExpiry
                    }
                    title="Exit both selected CE and PE positions at market"
                  >
                    {orderLoading.straddleExpiry ? (
                      <span className="btn-spinner" />
                    ) : (
                      "Sell both (CE + PE)"
                    )}
                  </button>
                </div>
              )}

              {(expiryCePosition || expiryPePosition) && (
                <div className="prices-card">
                  <h3 className="prices-card-title">Expiry positions</h3>
                  {straddleInfo?.source === "expiry" &&
                    (() => {
                      const sl = straddleStopLoss(
                        "expiry",
                        expiryCePosition,
                        expiryPePosition,
                      );
                      return (
                        <div className="straddle-summary">
                          <span className="straddle-summary-item">
                            <span className="detail-label">Straddle Entry</span>{" "}
                            <span className="detail-value">
                              ₹
                              {(
                                Number(straddleInfo.ceEntry) +
                                Number(straddleInfo.peEntry)
                              ).toFixed(2)}
                            </span>
                          </span>
                          {(() => {
                            if (
                              expiryCePositionLtp == null &&
                              expiryPePositionLtp == null
                            )
                              return null;
                            const ceEntry = Number(straddleInfo.ceEntry);
                            const peEntry = Number(straddleInfo.peEntry);
                            const ceCur = expiryCePositionLtp ?? ceEntry;
                            const peCur = expiryPePositionLtp ?? peEntry;
                            const current = ceCur + peCur;
                            const pnl =
                              (ceCur - ceEntry) *
                                (Number(straddleInfo.ceQty) || 0) +
                              (peCur - peEntry) *
                                (Number(straddleInfo.peQty) || 0);
                            return (
                              <span className="straddle-summary-item straddle-live">
                                <span className="detail-label">
                                  Straddle Now
                                </span>{" "}
                                <span className="detail-value">
                                  ₹{current.toFixed(2)}
                                </span>
                                <span
                                  className={
                                    pnl >= 0
                                      ? "straddle-pnl straddle-pnl-pos"
                                      : "straddle-pnl straddle-pnl-neg"
                                  }
                                >
                                  {pnl >= 0 ? "+" : "−"}₹
                                  {Math.abs(pnl).toFixed(2)}
                                </span>
                              </span>
                            );
                          })()}
                          {sl && (
                            <span className="straddle-summary-item straddle-stoploss">
                              <span className="detail-label">Straddle SL</span>{" "}
                              <span className="detail-value">
                                ₹{sl.total.toFixed(2)}
                              </span>
                              <span className="detail-label">
                                · CE ₹{sl.ce.toFixed(2)} + PE ₹{sl.pe.toFixed(2)}
                              </span>
                            </span>
                          )}
                          {straddleLegExit?.source === "expiry" && (
                            <span className="straddle-summary-item straddle-breakeven">
                              <span className="detail-label">
                                Breakeven ({straddleLegExit.remainingLeg})
                              </span>{" "}
                              <span className="detail-value">
                                ₹{straddleLegExit.breakeven.toFixed(2)}
                              </span>
                              <span className="detail-label">
                                · {straddleLegExit.closedLeg} exited @ ₹
                                {straddleLegExit.exitPrice.toFixed(2)}
                              </span>
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  <div className="prices-grid">
                    {expiryCePosition &&
                      (() => {
                        const bracket =
                          activeBracketOrders[expiryCePosition.order_id];
                        return (
                          <div className="price-item">
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">Entry</span>{" "}
                                <span className="detail-value">
                                  ₹
                                  {expiryCePosition.entryPrice?.toFixed(2) || "N/A"}
                                </span>
                              </span>
                              {expiryCePosition.openedAt != null && (
                                <span className="price-detail">
                                  <span className="detail-label">⏱</span>{" "}
                                  <span className="detail-value position-timer-compact">
                                    {formatElapsedMs(
                                      Date.now() - expiryCePosition.openedAt,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">LTP</span>{" "}
                                <span className="detail-value position-ltp">
                                  {expiryCePositionLtp != null
                                    ? `₹${expiryCePositionLtp.toFixed(2)}`
                                    : "—"}
                                </span>
                              </span>
                            </div>
                            {bracket && (
                              <div className="price-detail-row">
                                <span className="price-detail">
                                  <span className="detail-label">Target</span>{" "}
                                  <EditablePrice
                                    entryOrderId={expiryCePosition.order_id}
                                    type="target"
                                    currentPrice={bracket.targetPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                                <span className="price-detail">
                                  <span className="detail-label">
                                    SL {bracket.slOrderId ? "🟢" : "⚠️"}
                                  </span>{" "}
                                  <EditablePrice
                                    entryOrderId={expiryCePosition.order_id}
                                    type="stoploss"
                                    currentPrice={bracket.slPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                              </div>
                            )}
                            {!bracket &&
                              (activeAutoExits[expiryCePosition.order_id] ||
                                activeAutoStopLosses[
                                  expiryCePosition.order_id
                                ]) && (
                                <div className="price-detail-row">
                                  {activeAutoExits[
                                    expiryCePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto Exit</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoExits[
                                          expiryCePosition.order_id
                                        ].exitPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                  {activeAutoStopLosses[
                                    expiryCePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto SL</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoStopLosses[
                                          expiryCePosition.order_id
                                        ].stopLossPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                    {expiryPePosition &&
                      (() => {
                        const bracket =
                          activeBracketOrders[expiryPePosition.order_id];
                        return (
                          <div className="price-item">
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">Entry</span>{" "}
                                <span className="detail-value">
                                  ₹
                                  {expiryPePosition.entryPrice?.toFixed(2) || "N/A"}
                                </span>
                              </span>
                              {expiryPePosition.openedAt != null && (
                                <span className="price-detail">
                                  <span className="detail-label">⏱</span>{" "}
                                  <span className="detail-value position-timer-compact">
                                    {formatElapsedMs(
                                      Date.now() - expiryPePosition.openedAt,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                            <div className="price-detail-row">
                              <span className="price-detail">
                                <span className="detail-label">LTP</span>{" "}
                                <span className="detail-value position-ltp">
                                  {expiryPePositionLtp != null
                                    ? `₹${expiryPePositionLtp.toFixed(2)}`
                                    : "—"}
                                </span>
                              </span>
                            </div>
                            {bracket && (
                              <div className="price-detail-row">
                                <span className="price-detail">
                                  <span className="detail-label">Target</span>{" "}
                                  <EditablePrice
                                    entryOrderId={expiryPePosition.order_id}
                                    type="target"
                                    currentPrice={bracket.targetPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                                <span className="price-detail">
                                  <span className="detail-label">
                                    SL {bracket.slOrderId ? "🟢" : "⚠️"}
                                  </span>{" "}
                                  <EditablePrice
                                    entryOrderId={expiryPePosition.order_id}
                                    type="stoploss"
                                    currentPrice={bracket.slPrice}
                                    orderId={bracket.slOrderId}
                                    editingPrice={editingPrice}
                                    setEditingPrice={setEditingPrice}
                                    modifyBracketOrder={modifyBracketOrder}
                                  />
                                </span>
                              </div>
                            )}
                            {!bracket &&
                              (activeAutoExits[expiryPePosition.order_id] ||
                                activeAutoStopLosses[
                                  expiryPePosition.order_id
                                ]) && (
                                <div className="price-detail-row">
                                  {activeAutoExits[
                                    expiryPePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto Exit</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoExits[
                                          expiryPePosition.order_id
                                        ].exitPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                  {activeAutoStopLosses[
                                    expiryPePosition.order_id
                                  ] && (
                                    <span className="price-detail">
                                      <span className="detail-label">Auto SL</span>{" "}
                                      <span className="detail-value">
                                        ₹
                                        {activeAutoStopLosses[
                                          expiryPePosition.order_id
                                        ].stopLossPrice?.toFixed(2) || "N/A"}
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                  </div>
                </div>
              )}

              {isLoggedIn && (
                <div className="refresh-orders-section">
                  <button
                    type="button"
                    className="btn-refresh-orders"
                    onClick={refreshOrdersAndPositions}
                    disabled={!isLoggedIn}
                  >
                    <span className="refresh-icon">🔄</span>
                    Verify Order Status
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {/* Orders Tab */}
        {activeTab === "orders" && (
          <>
            <div className="stats-section">
              <h2>Order Statistics</h2>
              <div className="stats-grid">
                <div className="stat-card">
                  <div className="stat-label">Total Orders</div>
                  <div className="stat-value">{stats.totalOrders}</div>
                </div>
                <div className="stat-card stat-buy">
                  <div className="stat-label">Buy Orders</div>
                  <div className="stat-value">{stats.buyOrders}</div>
                </div>
                <div className="stat-card stat-sell">
                  <div className="stat-label">Sell Orders</div>
                  <div className="stat-value">{stats.sellOrders}</div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">Total Quantity</div>
                  <div className="stat-value">{stats.totalQuantity}</div>
                </div>
              </div>
            </div>

            {/* Active Bracket Orders Section */}
            {Object.keys(activeBracketOrders).length > 0 && (
              <div className="auto-exits-section">
                <h2>Active Bracket Orders (Exchange-side SL-M + LIMIT)</h2>
                <div className="auto-exits-list">
                  {Object.entries(activeBracketOrders).map(
                    ([entryOrderId, bracket]) => (
                      <div key={entryOrderId} className="auto-exit-item">
                        <div className="auto-exit-header">
                          <div className="auto-exit-badge">
                            {bracket.optionType}
                          </div>
                          <div className="auto-exit-order-id">
                            Entry: {entryOrderId.slice(-8)}
                          </div>
                          <button
                            className="cancel-auto-exit-btn"
                            onClick={() => cancelBracketOrders(entryOrderId)}
                            title="Cancel bracket orders"
                          >
                            ✕
                          </button>
                        </div>
                        <div className="auto-exit-details">
                          <div className="auto-exit-detail">
                            <span className="detail-label">Entry:</span>
                            <span className="detail-value">
                              ₹{bracket.entryPrice?.toFixed(2) || "N/A"}
                            </span>
                          </div>
                          <div className="auto-exit-detail">
                            <span className="detail-label">
                              Target (LTP-monitored):
                            </span>
                            <span className="detail-value">
                              ₹{bracket.targetPrice?.toFixed(2) || "N/A"}
                            </span>
                          </div>
                          <div className="auto-exit-detail">
                            <span className="detail-label">
                              Stop Loss (SL-M):
                            </span>
                            <span className="detail-value">
                              ₹{bracket.slPrice?.toFixed(2) || "N/A"} [
                              {bracket.slOrderId
                                ? bracket.slOrderId.slice(-6)
                                : "FAILED"}
                              ]
                            </span>
                          </div>
                          <div className="auto-exit-detail">
                            <span className="detail-label">Qty:</span>
                            <span className="detail-value">
                              {bracket.quantity}
                            </span>
                          </div>
                        </div>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}

            {/* Jev Signal Logs Section */}
            <div className="auto-exit-logs-section">
              <h2>⚡ Jev Signal Logs</h2>
              <div className="logs-controls">
                <button
                  className="clear-logs-btn"
                  onClick={() => {
                    setJevLogs([]);
                    toast("Jev logs cleared");
                  }}
                  title="Clear all Jev logs"
                >
                  🗑️ Clear Logs
                </button>
                <span className="logs-count">
                  {jevLogs.length} entries
                  {` · ${jevArmed ? "ARMED" : "disarmed"} · signal: ${jevDisplay || jevSignal || "—"}${jevStale ? " (stale)" : ""}`}
                </span>
              </div>
              <div className="auto-exit-logs">
                {jevLogs.length === 0 ? (
                  <div className="no-logs">
                    <p>
                      No Jev activity yet. Signals from the Market OI Analyzer
                      appear here; arm ⚡ Jev Auto-Trade to execute them — BUY
                      signals enter the ATM leg (one entry per side), and a lost
                      signal feed squares off any open trading position.
                    </p>
                  </div>
                ) : (
                  jevLogs.map((log) => (
                    <div key={log.id} className={`log-entry log-${log.type}`}>
                      <div className="log-header">
                        <span className={`log-type ${log.type}`}>
                          {log.type === "info" && "ℹ️"}
                          {log.type === "warning" && "⚠️"}
                          {log.type === "error" && "❌"}
                          {log.type === "success" && "✅"}
                        </span>
                        <span className="log-order-id">JEV</span>
                        <span className="log-time">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="log-message">{log.message}</div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Auto Exit Logs Section */}
            <div className="auto-exit-logs-section">
              <h2>Auto Exit Logs</h2>
              <div className="logs-controls">
                <button
                  className="clear-logs-btn"
                  onClick={() => {
                    setAutoExitLogs([]);
                    toast("Logs cleared");
                  }}
                  title="Clear all logs"
                >
                  🗑️ Clear Logs
                </button>
                <span className="logs-count">
                  {autoExitLogs.length} entries
                  {Object.keys(activeBracketOrders).length > 0 &&
                    ` (${Object.keys(activeBracketOrders).length} active)`}
                </span>
              </div>
              <div className="auto-exit-logs">
                {autoExitLogs.length === 0 ? (
                  <div className="no-logs">
                    <p>
                      No auto exit logs yet. Set up an auto exit to start
                      monitoring.
                    </p>
                  </div>
                ) : (
                  autoExitLogs.map((log) => (
                    <div key={log.id} className={`log-entry log-${log.type}`}>
                      <div className="log-header">
                        <span className={`log-type ${log.type}`}>
                          {log.type === "info" && "ℹ️"}
                          {log.type === "warning" && "⚠️"}
                          {log.type === "error" && "❌"}
                          {log.type === "success" && "✅"}
                        </span>
                        <span className="log-order-id">
                          {log.orderId === "system"
                            ? "SYSTEM"
                            : `Order ${log.orderId.slice(-6)}`}
                        </span>
                        <span className="log-time">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="log-message">{log.message}</div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Auto Stop Loss Logs Section */}
            <div className="auto-exit-logs-section">
              <h2>Auto Stop Loss Logs</h2>
              <div className="logs-controls">
                <button
                  className="clear-logs-btn"
                  onClick={() => {
                    setAutoStopLossLogs([]);
                    toast("Logs cleared");
                  }}
                  title="Clear all logs"
                >
                  🗑️ Clear Logs
                </button>
                <span className="logs-count">
                  {autoStopLossLogs.length} entries
                  {Object.keys(activeBracketOrders).length > 0 &&
                    ` (${Object.keys(activeBracketOrders).length} active)`}
                </span>
              </div>
              <div className="auto-exit-logs">
                {autoStopLossLogs.length === 0 ? (
                  <div className="no-logs">
                    <p>
                      No auto stop loss logs yet. Set up an auto stop loss to
                      start monitoring.
                    </p>
                  </div>
                ) : (
                  autoStopLossLogs.map((log) => (
                    <div key={log.id} className={`log-entry log-${log.type}`}>
                      <div className="log-header">
                        <span className={`log-type ${log.type}`}>
                          {log.type === "info" && "ℹ️"}
                          {log.type === "warning" && "⚠️"}
                          {log.type === "error" && "❌"}
                          {log.type === "success" && "✅"}
                        </span>
                        <span className="log-order-id">
                          {log.orderId === "system"
                            ? "SYSTEM"
                            : `Order ${log.orderId.slice(-6)}`}
                        </span>
                        <span className="log-time">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="log-message">{log.message}</div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* API Logs Section */}
            <div className="api-logs-section">
              <h2>API Logs</h2>
              <div className="logs-controls">
                <button
                  className="export-logs-btn"
                  onClick={exportApiLogs}
                  title="Export API logs to JSON file"
                >
                  📥 Export Logs
                </button>
                <button
                  className="clear-logs-btn"
                  onClick={() => {
                    setApiLogs([]);
                    toast("API logs cleared");
                  }}
                  title="Clear all API logs"
                >
                  🗑️ Clear Logs
                </button>
                <span className="logs-count">{apiLogs.length} entries</span>
              </div>
              <div className="api-logs">
                {apiLogs.length === 0 ? (
                  <div className="no-logs">
                    <p>
                      No API logs yet. API calls will be logged here for
                      debugging.
                    </p>
                  </div>
                ) : (
                  apiLogs.map((log) => (
                    <div key={log.id} className={`log-entry log-${log.type}`}>
                      <div className="log-header">
                        <span className={`log-type ${log.type}`}>
                          {log.type === "request" && "🔄"}
                          {log.type === "success" && "✅"}
                          {log.type === "error" && "❌"}
                          {log.type === "warning" && "⚠️"}
                        </span>
                        <span className="log-endpoint">{log.endpoint}</span>
                        <span className="log-time">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="log-details">
                        <pre>{JSON.stringify(log.details, null, 2)}</pre>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="orders-section">
              <h2>Recent Orders</h2>
              {orders.length === 0 ? (
                <p className="no-orders">No orders placed yet</p>
              ) : (
                <div className="orders-list">
                  {orders.map((order) => (
                    <div
                      key={order.id}
                      className={`order-item order-${order.type}`}
                    >
                      <div className="order-header-row">
                        <div className="order-type-badge">
                          {order.type.toUpperCase()}
                        </div>
                        {order.optionType && (
                          <div
                            className={`option-badge ${order.optionType.toLowerCase()}`}
                          >
                            {order.optionType}
                          </div>
                        )}
                        <div className="order-status">{order.status}</div>
                      </div>
                      <div className="order-details">
                        {order.tradingsymbol && (
                          <div className="order-detail-item">
                            <span className="detail-label">Symbol:</span>
                            <span className="detail-value">
                              {order.tradingsymbol}
                            </span>
                          </div>
                        )}
                        {order.strike && (
                          <div className="order-detail-item">
                            <span className="detail-label">Strike:</span>
                            <span className="detail-value">
                              ₹{order.strike.toLocaleString("en-IN")}
                            </span>
                          </div>
                        )}
                        <div className="order-detail-item">
                          <span className="detail-label">Qty:</span>
                          <span className="detail-value">{order.quantity}</span>
                        </div>
                        {order.ltp && (
                          <div className="order-detail-item">
                            <span className="detail-label">LTP:</span>
                            <span className="detail-value">
                              ₹
                              {order.ltp.toLocaleString("en-IN", {
                                minimumFractionDigits: 2,
                                maximumFractionDigits: 2,
                              })}
                            </span>
                          </div>
                        )}
                        {order.orderType && (
                          <div className="order-detail-item">
                            <span className="detail-label">Order Type:</span>
                            <span className="detail-value">
                              {order.orderType}
                            </span>
                          </div>
                        )}
                        {order.limitPrice && (
                          <div className="order-detail-item">
                            <span className="detail-label">Limit Price:</span>
                            <span className="detail-value">
                              ₹
                              {order.limitPrice.toLocaleString("en-IN", {
                                minimumFractionDigits: 2,
                                maximumFractionDigits: 2,
                              })}
                            </span>
                          </div>
                        )}
                        {order.price && (
                          <div className="order-detail-item">
                            <span className="detail-label">Price:</span>
                            <span className="detail-value">₹{order.price}</span>
                          </div>
                        )}
                        <div className="order-detail-item">
                          <span className="detail-label">Time:</span>
                          <span className="detail-value">
                            {order.timestamp}
                          </span>
                        </div>
                        <div className="order-detail-item">
                          <span className="detail-label">Order ID:</span>
                          <span className="detail-value order-id">
                            {order.id}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* Orders Analysis Tab */}
        {activeTab === "ordersAnalysis" && (
          <div className="analysis-tab">
            <div className="analysis-selector">
              <select
                value={selectedAnalysisFile}
                onChange={async (e) => {
                  const file = e.target.value;
                  setSelectedAnalysisFile(file);
                  if (!file) {
                    setAnalysisTrades([]);
                    setSelectedTradeIndex(0);
                    return;
                  }
                  try {
                    const resp = await fetch(
                      `${API_URL}/api/analysis/parse?file=${encodeURIComponent(file)}`,
                    );
                    const json = await resp.json();
                    if (json.success) {
                      setAnalysisTrades(json.trades);
                      setSelectedTradeIndex(0);
                      // Preload candles for unique instruments
                      const tokenSet = new Set();
                      for (const t of json.trades) {
                        if (t.instrumentToken) tokenSet.add(t.instrumentToken);
                      }
                      const cache = { ...analysisCandlesCache };
                      for (const token of tokenSet) {
                        if (cache[token]) continue;
                        const trade = json.trades.find(
                          (t) => t.instrumentToken === token,
                        );
                        const date = trade?.tradeDate;
                        if (!token || !date) continue;
                        try {
                          const cResp = await fetch(
                            `${API_URL}/api/analysis/candles?token=${token}&date=${date}`,
                          );
                          const cJson = await cResp.json();
                          if (cJson.success) {
                            cache[token] = cJson.candles;
                          }
                        } catch {
                          /* cache miss ok */
                        }
                      }
                      setAnalysisCandlesCache(cache);
                    } else {
                      toast.error("Failed to parse analysis file");
                    }
                  } catch (err) {
                    toast.error("Error loading analysis file");
                  }
                }}
              >
                <option value="">-- Select Analysis CSV --</option>
                {analysisFiles.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </div>

            {analysisTrades.length > 0 && (
              <>
                <div className="analysis-trade-nav">
                  <button
                    className="btn-nav"
                    onClick={() =>
                      setSelectedTradeIndex((i) => Math.max(0, i - 1))
                    }
                    disabled={selectedTradeIndex === 0}
                  >
                    ← Prev
                  </button>
                  <span className="analysis-nav-label">
                    Trade {selectedTradeIndex + 1} of {analysisTrades.length}
                  </span>
                  <button
                    className="btn-nav"
                    onClick={() =>
                      setSelectedTradeIndex((i) =>
                        Math.min(analysisTrades.length - 1, i + 1),
                      )
                    }
                    disabled={
                      selectedTradeIndex === analysisTrades.length - 1
                    }
                  >
                    Next →
                  </button>
                </div>

                <AnalysisTradeCard
                  trade={analysisTrades[selectedTradeIndex]}
                />

                <div className="analysis-chart-controls">
                  <button
                    className="btn-nav"
                    onClick={() => {
                      const trade = analysisTrades[selectedTradeIndex];
                      if (!trade?.entryIso || !trade?.exitIso || !analysisChartRef.current) return;
                      const from = new Date(trade.entryIso).getTime() / 1000 - 60;
                      const to = new Date(trade.exitIso).getTime() / 1000 + 120;
                      analysisChartRef.current.timeScale().setVisibleRange({
                        from: from,
                        to: to,
                      });
                    }}
                  >
                    🔍 Focus Trade
                  </button>
                  <button
                    className="btn-nav"
                    onClick={() => {
                      if (!analysisChartRef.current) return;
                      analysisChartRef.current.timeScale().fitContent();
                    }}
                  >
                    📅 Full Day
                  </button>
                </div>

                <div
                  className="analysis-chart-container"
                  ref={analysisChartContainerRef}
                  style={{ height: "400px" }}
                />
              </>
            )}
          </div>
        )}
      </main>

      {/* Order Confirmation Modal */}
      {showOrderConfirmModal && orderConfirmData && (
        <div className="modal-overlay" onClick={() => {}}>
          <div
            className="modal modal-confirm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>📋 Order Status Confirmation</h2>
            </div>
            <div className="modal-body">
              <div className="order-confirm-content">
                <div className="order-confirm-info">
                  <div className="info-row">
                    <span className="info-label">Option Type:</span>
                    <span
                      className={`info-value badge ${orderConfirmData.optionType.toLowerCase()}`}
                    >
                      {orderConfirmData.optionType}
                    </span>
                  </div>
                  <div className="info-row">
                    <span className="info-label">Order ID:</span>
                    <span className="info-value order-id">
                      {orderConfirmData.orderId}
                    </span>
                  </div>
                  <div className="info-row">
                    <span className="info-label">Transaction:</span>
                    <span className="info-value">
                      {orderConfirmData.transactionType}
                    </span>
                  </div>
                  <div className="info-row">
                    <span className="info-label">Current Status:</span>
                    <span
                      className={`info-value status-badge ${orderConfirmData.status === "COMPLETE" ? "complete" : "pending"}`}
                    >
                      {orderConfirmData.status}
                    </span>
                  </div>
                </div>

                <div className="order-confirm-message">
                  {orderConfirmData.statusFetchFailed ? (
                    <>
                      <p className="warning-text">
                        ⚠️ Could not fetch order status automatically.
                      </p>
                      <p>Please check your order book manually and confirm:</p>
                    </>
                  ) : (
                    <>
                      <p className="warning-text">
                        ⚠️ Order has NOT been filled yet!
                      </p>
                      <p>
                        Current status:{" "}
                        <strong>{orderConfirmData.status}</strong>
                      </p>
                      <p>The LIMIT order is still pending execution.</p>
                    </>
                  )}

                  <div className="confirm-question">
                    <p>
                      <strong>
                        Do you want to mark this{" "}
                        {orderConfirmData.transactionType === "BUY"
                          ? "position as open"
                          : "position as closed"}{" "}
                        anyway?
                      </strong>
                    </p>
                    <p className="hint-text">
                      Only click "Yes, Mark as Filled" if you have confirmed
                      externally that the order was executed.
                    </p>
                  </div>
                </div>
              </div>

              <div className="modal-actions confirm-actions">
                <button
                  className="btn-secondary btn-large"
                  onClick={orderConfirmData.onCancel}
                >
                  ❌ No, Keep Pending
                </button>
                <button
                  className="btn-primary btn-large"
                  onClick={orderConfirmData.onConfirm}
                >
                  ✅ Yes, Mark as Filled
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Straddle Order Confirmation Modal - for pending LIMIT straddle orders */}
      {showStraddleConfirmModal && straddleConfirmData && (
        <div className="modal-overlay" onClick={() => {}}>
          <div
            className="modal modal-confirm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>📋 Straddle Order Status</h2>
            </div>
            <div className="modal-body">
              <div className="order-confirm-content">
                <div className="order-confirm-info">
                  <div className="info-row straddle-row">
                    <span className="info-label">CE Order:</span>
                    <span className="info-value order-id">
                      {straddleConfirmData.ceOrderId}
                    </span>
                    <span
                      className={`info-value status-badge ${straddleConfirmData.ceStatus === "COMPLETE" ? "complete" : "pending"}`}
                    >
                      {straddleConfirmData.ceStatus}
                    </span>
                  </div>
                  <div className="info-row straddle-row">
                    <span className="info-label">PE Order:</span>
                    <span className="info-value order-id">
                      {straddleConfirmData.peOrderId}
                    </span>
                    <span
                      className={`info-value status-badge ${straddleConfirmData.peStatus === "COMPLETE" ? "complete" : "pending"}`}
                    >
                      {straddleConfirmData.peStatus}
                    </span>
                  </div>
                </div>
                <div className="confirm-question">
                  <p>
                    <strong>
                      One or both straddle orders are pending. Mark both
                      positions as open?
                    </strong>
                  </p>
                  <p className="hint-text">
                    Only click "Yes, Mark as Open" if you have confirmed that
                    both orders were executed.
                  </p>
                </div>
              </div>
              <div className="modal-actions confirm-actions">
                <button
                  className="btn-secondary btn-large"
                  onClick={straddleConfirmData.onCancel}
                >
                  ❌ No, Keep Pending
                </button>
                <button
                  className="btn-primary btn-large"
                  onClick={straddleConfirmData.onConfirm}
                >
                  ✅ Yes, Mark as Open
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
