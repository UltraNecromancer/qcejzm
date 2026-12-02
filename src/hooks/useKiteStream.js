import { useEffect, useRef, useState, useCallback } from "react";
import { buildKiteWsUrl, parseKiteBinaryMessage } from "../lib/kiteStream";

const RECONNECT_DELAYS_MS = [1000, 3000, 8000, 15000];

// Higher modes include everything lower modes provide (full > quote > ltp).
// Never downgrade an existing subscription to a weaker mode.
const MODE_PRIORITY = { ltp: 1, quote: 2, full: 3 };

/**
 * Manages a single Kite Connect v3 WebSocket connection and provides
 * subscribe/unsubscribe with automatic resubscription on reconnect.
 *
 * `onQuote` receives every parsed quote packet. Because this callback is
 * invoked on the WebSocket `message` event, keep it stable via a ref.
 */
export default function useKiteStream({ apiKey, accessToken, onQuote, indexTokens = new Set() }) {
  const wsRef = useRef(null);
  const [status, setStatus] = useState("disconnected"); // connecting | connected | reconnecting | disconnected
  const reconnectAttemptRef = useRef(0);
  // token -> { mode -> refCount }. One Kite subscription per token, kept at the
  // highest-priority mode across all consumers. Never downgrade a shared token
  // below what the strongest active consumer needs.
  const subscriptionsRef = useRef(new Map());
  const onQuoteRef = useRef(onQuote);
  const indexTokensRef = useRef(indexTokens);
  const closedByUserRef = useRef(false);

  useEffect(() => {
    onQuoteRef.current = onQuote;
  }, [onQuote]);

  useEffect(() => {
    indexTokensRef.current = indexTokens;
  }, [indexTokens]);

  const send = useCallback((payload) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const effectiveMode = useCallback((token) => {
    const modes = subscriptionsRef.current.get(String(token));
    if (!modes) return null;
    let best = null;
    let bestPriority = 0;
    for (const [mode, refCount] of modes.entries()) {
      if (refCount > 0 && MODE_PRIORITY[mode] > bestPriority) {
        best = mode;
        bestPriority = MODE_PRIORITY[mode];
      }
    }
    return best;
  }, []);

  const subscribe = useCallback(
    (tokens, mode = "quote") => {
      const list = Array.isArray(tokens) ? tokens : [tokens];
      const toSubscribe = [];
      const toSetMode = [];
      for (const token of list) {
        if (token == null) continue;
        const t = String(token);
        const modes = subscriptionsRef.current.get(t) || new Map();
        const prevBest = effectiveMode(t);
        const prevCount = modes.get(mode) || 0;
        modes.set(mode, prevCount + 1);
        subscriptionsRef.current.set(t, modes);

        const nextBest = effectiveMode(t);
        if (prevCount === 0) {
          // First consumer of this token.
          toSubscribe.push(Number(t));
        }
        if (nextBest !== prevBest) {
          toSetMode.push([nextBest, Number(t)]);
        }
      }
      if (toSubscribe.length > 0) {
        send({ a: "subscribe", v: toSubscribe });
      }
      for (const [best, t] of toSetMode) {
        send({ a: "mode", v: [best, [t]] });
      }
    },
    [send, effectiveMode],
  );

  const unsubscribe = useCallback(
    (tokens) => {
      const list = Array.isArray(tokens) ? tokens : [tokens];
      const toUnsubscribe = [];
      const toSetMode = [];
      for (const token of list) {
        if (token == null) continue;
        const t = String(token);
        const modes = subscriptionsRef.current.get(t);
        if (!modes) continue;

        const prevBest = effectiveMode(t);
        let total = 0;
        for (const [mode, refCount] of modes.entries()) {
          if (refCount > 0) {
            modes.set(mode, refCount - 1);
            total += refCount - 1;
          }
        }
        subscriptionsRef.current.set(t, modes);

        if (total === 0) {
          toUnsubscribe.push(Number(t));
        } else {
          const nextBest = effectiveMode(t);
          if (nextBest !== prevBest) {
            toSetMode.push([nextBest, Number(t)]);
          }
        }
      }
      if (toUnsubscribe.length > 0) {
        send({ a: "unsubscribe", v: toUnsubscribe });
      }
      for (const [best, t] of toSetMode) {
        send({ a: "mode", v: [best, [t]] });
      }
    },
    [send, effectiveMode],
  );

  useEffect(() => {
    if (!apiKey || !accessToken) {
      setStatus("disconnected");
      return undefined;
    }

    closedByUserRef.current = false;
    let ws = null;
    let reconnectTimer = null;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setStatus((prev) =>
        reconnectAttemptRef.current === 0 ? "connecting" : "reconnecting",
      );

      try {
        ws = new WebSocket(buildKiteWsUrl(apiKey, accessToken));
      } catch (err) {
        scheduleReconnect();
        return;
      }
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttemptRef.current = 0;
        setStatus("connected");

        // Re-apply all known subscriptions on reconnect.
        const tokens = [];
        for (const [token, modes] of subscriptionsRef.current.entries()) {
          if (effectiveMode(token)) tokens.push(Number(token));
        }
        if (tokens.length === 0) return;

        send({ a: "subscribe", v: tokens });

        // Group by effective mode so each token receives the strongest mode it needs.
        const byMode = new Map();
        for (const t of tokens) {
          const mode = effectiveMode(t);
          if (!byMode.has(mode)) byMode.set(mode, []);
          byMode.get(mode).push(t);
        }
        for (const [mode, modeTokens] of byMode.entries()) {
          send({ a: "mode", v: [mode, modeTokens] });
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            const msg = JSON.parse(event.data);
            if (msg?.type === "error") {
              console.warn("Kite WebSocket error:", msg);
            }
          } catch {
            // non-JSON text message — ignore
          }
          return;
        }

        const quotes = parseKiteBinaryMessage(event.data, indexTokensRef.current);
        for (const quote of quotes) {
          onQuoteRef.current?.(quote);
        }
      };

      ws.onerror = () => {
        // onclose handles reconnect; log only to aid debugging.
        console.warn("Kite WebSocket error event");
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (disposed) return;
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      const attempt = reconnectAttemptRef.current;
      const delay =
        RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
      reconnectAttemptRef.current = attempt + 1;
      setStatus("reconnecting");
      reconnectTimer = setTimeout(connect, delay);
    };

    connect();

    return () => {
      disposed = true;
      closedByUserRef.current = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        ws.onclose = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      wsRef.current = null;
      setStatus("disconnected");
    };
  }, [apiKey, accessToken, send, effectiveMode]);

  return { status, subscribe, unsubscribe, connected: status === "connected" };
}
