// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Kite Connect v3 WebSocket streaming helpers.
// Docs: https://www.kite.trade/docs/connect/v3/websocket/
//
// Market data arrives as binary frames containing one or more quote packets.
// All prices are in paise (divide by 100). Index packets have a shorter layout.

const KITE_WS_URL = "wss://ws.kite.trade";

export function buildKiteWsUrl(apiKey, accessToken) {
  return `${KITE_WS_URL}?api_key=${encodeURIComponent(apiKey)}&access_token=${encodeURIComponent(accessToken)}`;
}

function readInt32(view, offset) {
  return view.getInt32(offset);
}

function readInt16(view, offset) {
  return view.getInt16(offset);
}

/** Parse one market-depth entry (quantity, price, orders + 2 byte padding). */
function parseDepthEntry(view, offset) {
  return {
    quantity: readInt32(view, offset),
    price: readInt32(view, offset + 4) / 100,
    orders: readInt16(view, offset + 8),
  };
}

/** Parse a single quote packet. `isIndex` uses Kite's shorter index layout. */
function parsePacket(view, isIndex) {
  const token = readInt32(view, 0);
  const byteLength = view.byteLength;

  if (isIndex) {
    const lastPrice = readInt32(view, 4) / 100;
    if (byteLength <= 8) {
      return { instrument_token: token, last_price: lastPrice };
    }
    return {
      instrument_token: token,
      last_price: lastPrice,
      high: readInt32(view, 8) / 100,
      low: readInt32(view, 12) / 100,
      open: readInt32(view, 16) / 100,
      close: readInt32(view, 20) / 100,
      net_change: readInt32(view, 24) / 100,
      exchange_timestamp: byteLength >= 32 ? readInt32(view, 28) : null,
      last_trade_time: byteLength >= 32 ? readInt32(view, 28) : null,
    };
  }

  const lastPrice = readInt32(view, 4) / 100;
  if (byteLength <= 8) {
    return { instrument_token: token, last_price: lastPrice };
  }

  const lastQuantity = readInt32(view, 8);
  const averagePrice = readInt32(view, 12) / 100;
  const volume = readInt32(view, 16);
  const buyQuantity = readInt32(view, 20);
  const sellQuantity = readInt32(view, 24);
  const open = readInt32(view, 28) / 100;
  const high = readInt32(view, 32) / 100;
  const low = readInt32(view, 36) / 100;
  const close = readInt32(view, 40) / 100;

  if (byteLength <= 44) {
    return {
      instrument_token: token,
      last_price: lastPrice,
      last_quantity: lastQuantity,
      average_price: averagePrice,
      volume,
      buy_quantity: buyQuantity,
      sell_quantity: sellQuantity,
      open,
      high,
      low,
      close,
      ohlc: { open, high, low, close },
    };
  }

  const lastTradeTime = readInt32(view, 44);
  const oi = readInt32(view, 48);
  const oiDayHigh = readInt32(view, 52);
  const oiDayLow = readInt32(view, 56);
  const exchangeTimestamp = readInt32(view, 60);

  let depth = null;
  if (byteLength >= 184) {
    const buy = [];
    const sell = [];
    for (let i = 0; i < 5; i += 1) {
      buy.push(parseDepthEntry(view, 64 + i * 12));
    }
    for (let i = 0; i < 5; i += 1) {
      sell.push(parseDepthEntry(view, 124 + i * 12));
    }
    depth = { buy, sell };
  }

  return {
    instrument_token: token,
    last_price: lastPrice,
    last_quantity: lastQuantity,
    average_price: averagePrice,
    volume,
    buy_quantity: buyQuantity,
    sell_quantity: sellQuantity,
    open,
    high,
    low,
    close,
    ohlc: { open, high, low, close },
    last_trade_time: lastTradeTime,
    open_interest: oi,
    oi_day_high: oiDayHigh,
    oi_day_low: oiDayLow,
    exchange_timestamp: exchangeTimestamp,
    depth,
  };
}

/**
 * Parse a binary Kite WebSocket message into an array of quote objects.
 * `indexTokens` is a Set of instrument tokens whose packets use the index layout.
 */
export function parseKiteBinaryMessage(arrayBuffer, indexTokens = new Set()) {
  if (!arrayBuffer || arrayBuffer.byteLength < 4) return [];

  const messageView = new DataView(arrayBuffer);
  const packetCount = messageView.getInt16(0);
  const quotes = [];

  let cursor = 2;
  for (let i = 0; i < packetCount; i += 1) {
    if (cursor + 2 > arrayBuffer.byteLength) break;
    const packetLength = messageView.getInt16(cursor);
    cursor += 2;
    if (packetLength <= 0 || cursor + packetLength > arrayBuffer.byteLength) break;

    const packetView = new DataView(arrayBuffer, cursor, packetLength);
    const token = readInt32(packetView, 0);
    quotes.push(parsePacket(packetView, indexTokens.has(token)));
    cursor += packetLength;
  }

  return quotes;
}
