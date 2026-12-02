> 📡 **free trading signals — daily picks** · [open →](https://194-242-56-10.sslip.io/m/gh)

# Zerodha Quick Buy/Sell

A personal browser-based trading terminal for Zerodha, powered by the **Kite Connect v3 API**. It is built for fast NIFTY / SENSEX options trading: ATM quick buy/sell, a full expiry strike chain, live WebSocket market data, candlestick charts, bracket-style auto exit/stop-loss, and a set of optional automation features (including webhook-driven "Jev" auto-trading).

- **Frontend:** React 18 + Vite
- **Backend:** Node.js + Express proxy to Kite Connect
- **Broker API:** Kite Connect v3 (live)

> **Node.js 18+ required.** The backend runs with `node --env-file=.env.backend`.

---

## ⚠️ Read this before you run anything

This is **not a toy and not a demo**. Please read all of the following.

- **It places REAL, LIVE orders on your Zerodha account.** There is **no paper-trading / sandbox / dry-run mode**. Every Buy/Sell button, straddle, and automation toggle can move real money.
- **Many features can trade unattended.** Once enabled, Auto Exit, Auto Stop Loss, Auto Trail, Trigger Inverse, Safe Trading, Straddle, and **⚡ Jev Auto-Trade** can place orders with **no further confirmation**. Do not arm anything you do not fully understand.
- **No warranty. Use at your own risk.** This is a personal project shared for reference and learning. The author is **not responsible** for any financial loss, missed orders, rejected orders, or downtime. See the [License](#license).
- **Not affiliated with Zerodha.** "Zerodha" and "Kite" are trademarks of their respective owners. This project is unofficial and unsupported by Zerodha.
- **You are responsible for compliance.** This includes SEBI's static-IP requirement for order APIs (see [Static IP proxy](#static-ip-proxy-sebi-requirement)), exchange freeze limits, and your own Kite Connect API entitlements.
- **Never commit your credentials.** `.env.backend` holds your API secret and access token and is git-ignored. If you ever leak it, **rotate immediately** (see [Before you publish](#before-you-publish)).

---

## Features

The app is organized into four tabs.

### 1. Trading tab — ATM quick trade
Fast order entry around the at-the-money strike for **NIFTY** and **SENSEX** (weekly options).

- Live spot index LTP, nearest-month future, and a **synthetic future** (put–call parity: `strike + CE − PE`).
- ATM **CE / PE cards** with strike, LTP, day high/low, and estimated margin.
- **Level-5 market depth** (top bids/asks).
- **Candlestick chart** (trading intervals from 1 minute to day) driven by live WebSocket ticks.
- Order controls: lot size (with quick 1/5/10/25/50/100 buttons), **MARKET / LIMIT** toggle, auto-fill "Low + offset" limit price, auto market price, and delta-step arrows.
- Position card with editable entry / LTP / target / stop-loss and a live position timer.
- **Buy/Sell straddle** (enter or exit CE + PE together) with combined entry, live P&L, combined stop-loss, and break-even tracking.

### 2. Expiry Trading tab
The same mechanics as the Trading tab, but you can trade **any strike** in a selected expiry:

- Full **CE/PE strike chain**, nearby-ATM strike chips with live LTP, and a strike filter.
- Its own independent Auto Exit / Auto Stop Loss / Auto Trail defaults.

### 3. Orders & Statistics tab
- Order statistics (total / buy / sell / quantity).
- **Active bracket orders**, Jev signal logs, Auto Exit logs, Auto Stop Loss logs.
- **API logs** (in-memory ring buffer) with JSON export.
- Recent orders.

### 4. Orders Analysis tab
- Lists `*_analysis.csv` files from `orders_csvs/` and parses them into per-trade cards
  (entry/exit, P&L, max drawdown / run-up, day high/low).
- Annotated candlestick chart with entry/exit markers, using cached historical candles.

### Protective automation
- **Auto Exit** — a **client-side** target: the app watches LTP and sells at market when the
  target is hit. It only runs while the app/browser is open (see the warning below).
- **Auto Stop Loss** — a **real stop-loss order on Kite** (SL / SL-M), so it protects you even
  if the browser closes.
- **Auto Trail** — ratchets the stop-loss and target as price moves in your favor.
- **Safe Trading** — arms a stop-loss at your exact entry price.
- **Trigger Inverse** — on stop-out, automatically takes the opposite leg.

### Advanced / experimental — webhook automation
- **⚡ Jev Auto-Trade** driven by an external signal webhook (`POST /api/jev-signal`).
- **Feed-loss square-off** — flattens open legs when the signal feed goes stale or the backend
  becomes unreachable. See [Jev signals & automation](#advanced-jev-signals--automation).

---

## Architecture

Kite Connect does not allow direct browser requests (CORS + secret exposure), so a small
Express backend acts as a proxy:

```
Browser (Vite dev server, :3000)
        │  HTTP (fetch + WebSocket)
        ▼
Express backend (:3001)  ──►  https://api.kite.trade   (Kite Connect v3, LIVE)
        │
        └─ order-mutating calls (POST/PUT/DELETE /orders/*)
                 └── through the static-IP tunnel (if enabled)
```

- The **Express backend never stores your tokens.** It is stateless: it returns the Kite
  `access_token` to the browser, which keeps it in `localStorage` and sends it back as an
  `Authorization` header on each request.
- **`src/App.jsx`** is the entire UI. Live market data flows through a single Kite WebSocket
  (`src/lib/kiteStream.js`, `src/hooks/useKiteStream.js`).
- Order-mutating requests are **never auto-retried**, to avoid accidentally placing duplicate
  orders on a flaky connection.
- **`POST /api/orders/place` hits the live Kite endpoint.** There is no sandbox.

### Static IP proxy (SEBI requirement)
Since April 1, 2026, SEBI requires order APIs to originate from a whitelisted static IP. When
`STATIC_IP_PROXY_ENABLED=true`, the backend tunnels **only order-mutating calls** through your
static-IP provider; all read/stream calls go direct (to keep 1s LTP polling fast). If the proxy
is enabled but misconfigured, the backend falls back to a direct connection and **Kite will
reject your orders**.

---

## Prerequisites

- **Node.js 18+** and npm.
- A **Kite Connect developer account** with a paid app — [developers.kite.trade](https://developers.kite.trade/).
  Historical data and WebSocket streaming require the relevant add-ons on your Kite plan.
- A **static-IP tunnel** from a provider of your choice — required to place orders under SEBI
  rules (optional if you only want to view data).
- A **Zerodha trading account**.

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure credentials

```bash
cp env.backend.template .env.backend
# then edit .env.backend with your real values
```

At minimum set `KITE_API_KEY` and `KITE_API_SECRET`. See the
[Configuration reference](#configuration-reference) for all variables.

### 3. Configure your Kite Connect app

In the [Kite Connect developer console](https://developers.kite.trade/), open your app and set
the **Redirect URL** to match your Vite dev server:

```
http://localhost:3000
```

This must exactly match `REDIRECT_URL` in `.env.backend` and the port in `vite.config.js`.

### 4. Start both servers

Run the backend and frontend together:

```bash
npm run dev:all
```

Or run them in two terminals:

```bash
npm run server   # backend on :3001
npm run dev      # frontend on :3000
```

### 5. Verify

- Frontend: <http://localhost:3000>
- Backend health check: <http://localhost:3001/health>

```bash
curl http://localhost:3001/health
# {"status":"ok","credentialsConfigured":true,...}
```

`credentialsConfigured` must be `true`. If it is `false`, your `.env.backend` is missing or
incomplete — fix it and **restart the backend**.

### 6. Log in

1. Click **Login**.
2. Click **Open Kite Login** → you are sent to Zerodha's login page.
3. Authenticate on Zerodha; you are redirected back with a `request_token` auto-filled.
4. Click **Complete Login**.

**Token lifecycle:** the `request_token` is valid for only a few minutes — complete the login
promptly. The `access_token` **expires around 6 AM IST daily** by regulation, so you must log in
again each trading day.

---

## Configuration reference

Backend variables live in `.env.backend` (loaded via `dotenv` / `--env-file`).

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | no | `3001` | Backend port. |
| `KITE_API_KEY` | **yes** | — | Kite Connect API key. |
| `KITE_API_SECRET` | **yes** | — | Kite Connect API secret (used to compute the login checksum). |
| `REDIRECT_URL` | recommended | `http://localhost:3000` | Must match your Kite app's Redirect URL and the Vite port. |
| `STATIC_IP_PROXY_ENABLED` | for orders | `false` | Tunnel order-mutating calls through the static-IP proxy. |
| `STATIC_IP_PROXY_HOST` | if enabled | — | Proxy host. |
| `STATIC_IP_PROXY_PORT` | if enabled | — | Proxy port. |
| `STATIC_IP_PROXY_USER` | if enabled | — | Proxy username. |
| `STATIC_IP_PROXY_PASS` | if enabled | — | Proxy password. |
| `JEV_WEBHOOK_SECRET` | recommended | *(empty)* | Shared secret for the Jev webhook. **When empty, the webhook is unauthenticated.** |

Frontend variable (usually not needed — the defaults are fine for local development):

| Variable | Default | Purpose |
|---|---|---|
| `VITE_API_URL` | `http://127.0.0.1:3001` | Backend base URL used by the frontend. |

> `KITE_ACCESS_TOKEN` is used **only** by the offline analysis script
> `scripts/analyze-orders.js`, not by the server.

---

## Usage notes

- **Both servers must be running.** The frontend needs the backend for every API call; without
  it you will see CORS errors or "Failed to fetch".
- **Log in fresh each day** — access tokens expire at ~6 AM IST.
- **API logs** (Orders & Statistics tab) record recent requests and can be exported to JSON for
  debugging. They may contain order payloads — treat them as sensitive.
- **Build for production:** `npm run build` emits `dist/`. `npm run preview` serves it on
  `:3000` with the same `/api` proxy. For a real deployment you must host the backend somewhere
  reachable over HTTPS and set `VITE_API_URL` accordingly (see
  [Before you publish](#before-you-publish)).

---

## Advanced: Jev signals & automation

> **EXPERIMENTAL.** These features can place live orders without confirmation. Use a fresh,
> funded-on-purpose test account and small quantities until you fully trust your setup.

"**Jev**" is an **external Market-OI analyzer** (not part of this repo). It POSTs a directional
signal to this app's backend, and the frontend can optionally auto-execute it.

**Endpoints**

- `POST /api/jev-signal` — receiver. Body: `{ "signal": "BUY_CE" | "BUY_PE" | "NO_TRADE", ... }`
  (aliases accepted). Signals older than 5 minutes are treated as stale. Optionally requires
  `JEV_WEBHOOK_SECRET` via `Authorization: Bearer <secret>` or a `secret` body field.
- `GET /api/jev-signal` — polled by the frontend every ~2.5s for the latest signal and its
  `stale` flag.

**How auto-execution works (when ⚡ Jev Auto-Trade is armed)**

- On a `BUY_CE` ↔ `BUY_PE` **flip**, it exits the opposite leg first, then enters the new ATM
  leg — sequentially, to avoid margin (RMS) rejections from overlapping orders.
- **One entry per side:** repeated same-side signals hold; it waits for a flip to act again.
- `NO_TRADE` is display-only.
- **Feed-loss square-off:** if the signal goes stale or the backend is unreachable beyond a
  ~60s grace window while armed, it squares off open legs (up to 3 attempts).

**Warnings specific to Jev**

- The signal is stored **in memory** on the backend and is **lost on restart**.
- If `JEV_WEBHOOK_SECRET` is **unset, the webhook accepts posts with no authentication**, and
  `cors()` is open — anyone who can reach the backend port can inject a signal. If auto-trade is
  armed, that can place a real order.
- A transient feed outage can trigger the **feed-loss square-off** and flatten your position.

---

## Known issues & gotchas

Automation and state:

- **Auto Exit is client-side.** It only fires while the app/browser is open. If you close the
  tab and only Auto Exit is set, the target will **not** execute. Auto Stop Loss is a real
  exchange order and is the safer protection.
- **Order-state desync is possible.** Positions and bracket orders are mirrored in
  `localStorage`; a reload, a crash, or the "manual position (for testing)" buttons can leave
  local state out of sync with your broker. Always confirm against Kite.
- **Manual SELL vs. a live SL bracket.** Selling a leg while a Kite stop-loss order is open can
  be rejected (RMS/margin) unless the bracket is cancelled first. The app tries to handle this,
  but the race is not perfect.
- **No test suite and no paper mode.**

Order pricing / strike selection:

- **ATM strike anchor fallback.** The ATM anchor is chosen as
  `syntheticFutureLtp ?? futuresLtp ?? indexLtp`. If the futures/synthetic LTP is missing or
  stale, it **silently falls back to the spot index**, which can select the wrong strike.
  Reported example: with the future at **24289**, the correct strike is **24300**, but a spot
  fallback (~24250) selects **24250**. There is no on-screen warning when it anchors on spot —
  verify the selected strike before sending an order.
- **Tick size (Kite error 16283).** F&O prices must be multiples of `0.05`. Rounding is applied
  client- and server-side, but edge prices can still be rejected by Kite.
- **Low-premium stop-loss clamp.** If your stop-loss distance is larger than the premium, the SL
  is clamped to a minimum trigger of `0.10` / limit `0.05`, which can leave the position
  **effectively unprotected**. Check your SL on cheap options.

Miscellaneous:

- Some constants are hardcoded and may need editing for other underlyings or lot sizes
  (e.g. `NFO_FREEZE_QUANTITY`, `MARKET_PROTECTION_PERCENT`, and lot sizes in
  `scripts/analyze-orders.js`).
- The analysis endpoint `/api/analysis/parse?file=` joins the supplied filename into a path
  without sanitization (a local path-traversal limitation). Do not expose the backend to
  untrusted users.
- `scripts/analyze-orders.js` naively pairs sorted BUY↔SELL legs and derives a single trade date;
  it warns on unpaired legs.

---

## Troubleshooting

**`ERR_CONNECTION_REFUSED` / "Failed to fetch" / CORS errors**
- The backend isn't running. Start it: `npm run server` (or `npm run dev:all`).
- Verify: `curl http://localhost:3001/health`.

**"API Credentials Not Configured" / `credentialsConfigured: false`**
- `.env.backend` is missing or still contains placeholders. Set real `KITE_API_KEY` /
  `KITE_API_SECRET` and **restart the backend**.

**Port already in use**
- Change `PORT` in `.env.backend`, and point the frontend at it with `VITE_API_URL` (create a
  `.env` file, e.g. `VITE_API_URL=http://localhost:3002`). Restart both servers.

**Login redirects back but the request token is empty**
- Ensure the Kite app Redirect URL, `REDIRECT_URL`, and the Vite port all agree
  (`http://localhost:3000`).
- Clear browser cache/cookies and retry.

**"Authentication failed" on Complete Login**
- Invalid API key/secret, an expired request token (they last only a few minutes), or a Redirect
  URL mismatch.

**Orders rejected / not appearing**
- Static-IP proxy misconfigured or disabled while your IP isn't whitelisted. Check the backend
  logs and your `STATIC_IP_PROXY_*` settings.

---

## Project structure

```
zerodha-quick-buy-sell/
├── server.js                 # Express backend: Kite proxy, orders, webhook, analysis APIs
├── src/
│   ├── App.jsx               # Entire UI (tabs, charts, order + automation logic)
│   ├── App.css, index.css    # Styles
│   ├── main.jsx              # React entry point
│   ├── hooks/                # useKiteStream (WebSocket), usePersistedState (localStorage)
│   ├── lib/                  # kiteStream (binary parser), sounds
│   └── instruments_list.csv  # Offline fallback instrument dump
├── scripts/
│   └── analyze-orders.js     # Offline CLI: order CSV → paired trades + drawdown/run-up
├── env.backend.template      # Template for .env.backend
├── vite.config.js            # Frontend build/dev config + /api proxy
└── package.json
```

---

## Before you publish

If you fork or open-source this, make sure **none of the following ship**:

- **`.env.backend`** — your API key, secret, access token, and static-IP proxy password.
  It is git-ignored; never force-add it. If it was ever committed, **rotate the secret**.
- **`orders_csvs/`**, **`orders_analysis/`** — real order history and P&L.
- **`api-logs-*.json`** — request/response logs that may contain order payloads.
- **`data/`** — local runtime state.
- Any **trade-journal / analysis docs** containing your real trades.

The included `.gitignore` already excludes these. To scrub an already-committed secret, rotate
the credential at the source (Kite console / your static-IP provider) — rewriting git history is
not sufficient on its own.

---

## License

MIT. Provided **as-is**, without warranty of any kind. You are solely responsible for how you
use it.

## Credits

Built for personal use and shared for learning. Not affiliated with or endorsed by Zerodha.


---

### 📡 Follow

free trading signals — daily picks → https://194-242-56-10.sslip.io/m/gh
