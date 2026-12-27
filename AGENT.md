# Agent notes — predicted-predictions-week-01

What runs where:

- **Grading sandbox** (`main.ts`, Node 22, no network, no secrets): validates
  the committed `PREDICTED.json` bind receipt and copies it byte-for-byte to
  `/output/PREDICTED.json`. Placeholder receipt → clear error, exit 1.
- **Live bot** (`node/bot.mjs`, our infrastructure): diversified small
  stakes in liquid Polymarket favourites (ask 0.82–0.97) ending after the
  race window, ≤3% per name, ≤25% total, ≥5 names, two-tranche entries,
  take-profit/stop exits only, −1.5%/−3% drawdown brakes, stops at
  2027-01-02T23:47Z. Discovery via predicted.gg instruments; quotes from
  Polymarket gamma + CLOB `GET /book` (batch `POST /books` timed out from
  our VM at build time; gamma best bid/ask is the fallback).
- **Bind** (`node/bind.mjs`): deterministic `mf1:<base32>` nonce, one resting
  BTC-USD limit buy at $1 (never fills), writes `PREDICTED.json`.
  `--dry-run` prints nonce + order and places nothing.

Invariants to preserve if you touch this:

- Every race order tagged `mf1.<commit8>.<n>`; `n` persisted in
  `STATE_DIR/state.json` before sending, never reused across restarts.
- Prediction fills only; the BTC-USD bind order is the only crypto order
  and must never fill.
- `RACE_COMMIT8` must match the submitted commit — re-commit after binding,
  then set it from that commit.
- Keys only in the runtime env file outside the repo; never commit them.
- MPPM(γ=10) punishes variance ~5×: no in-window binary resolutions, no
  coin flips, when in doubt trade smaller.
