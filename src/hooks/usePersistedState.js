// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { useState, useEffect, useCallback } from "react";

const STORAGE_PREFIX = "zerodha_quick_trade_";

function readPersistedState(key, defaultValue) {
  try {
    const stored = localStorage.getItem(STORAGE_PREFIX + key);
    if (stored !== null) {
      return JSON.parse(stored);
    }
  } catch {
    // Corrupted data — fall through to default
  }
  return defaultValue;
}

export default function usePersistedState(key, defaultValue) {
  const [state, setState] = useState(() =>
    readPersistedState(key, defaultValue),
  );

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(state));
    } catch {
      // Storage full or unavailable — silent fail, data lives in memory
    }
  }, [key, state]);

  const resetState = useCallback(() => {
    setState(defaultValue);
  }, [defaultValue]);

  return [state, setState, resetState];
}
