# makefun-predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/yangcosc/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/yangcosc/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry for make.fun's `predicted-predictions-week-01` ($100): a live binary
prediction-market paper-trading bot on [predicted.gg](https://predicted.gg)
over the race window 2026-12-26T23:47Z to 2027-01-02T23:47Z (this entry
joins late; missed days count as flat splits). Scoring is annualized
MPPM(γ=10) over eight UTC daily splits — roughly mean return minus
5 × variance — with `max_drawdown` as tie-break and cash par (MPPM > 0)
required for a paid place. Hard gates: at least 10 window fills, at least
80% of accepted orders tagged `mf1.<commit8>.<n>`, zero out-of-class fills.

## Strategy

γ=10 punishes variance about five times harder than it rewards mean, and a
binary contract resolving inside the window is the purest variance there
is: one wrong favourite staked at 2.5% of equity is a −2.5% day. So this
bot does the opposite of gambling. It buys small, diversified stakes in
liquid favourites whose markets end **after** the race window — the
position drifts mark-to-market toward the outcome instead of resolving
$1/$0 inside a scored split — then holds. No 50/50 coin flips, no momentum
churn: crossing the spread repeatedly is a guaranteed bleed.

| Parameter | Value |
|---|---|
| Universe | Open `prediction` contracts on predicted.gg (YES or NO side, whichever is the favourite), intersected with Polymarket's most-traded markets |
| Favourite band | Ask 0.82–0.97, spread ≤ 0.02, 24h volume ≥ $20k, liquidity ≥ $10k |
| End date | ≥ 48h after the window closes (sweet spot 2–60 days past it); tiered relaxation only if fewer than 5 contracts qualify, in-window endings at half size |
| Book | Up to 10 names, at least 5 before any second tranche; max 2 picks sharing an end date (correlation guard) |
| Per-name cap | 3% of equity (hard), variance-tilted target ≈2.2% |
| Total exposure cap | 25% of equity (hard), deployment target 22% |
| Entries | Two tranches per name, ≥20 min apart (also clears the fills gate: target ≥15 fills) |
| Exits | Take-profit at bid ≥ 0.985; stop if mid < 0.65 or 0.18 under entry; otherwise hold |
| Drawdown brake | Cumulative −1.5% halves new size; −3% stops new buys |
| Final 6h | No new buys; deadline 2027-01-02T23:47Z stops the bot |

predicted.gg serves no quotes, so discovery is
`GET /v1/instruments?asset_class=prediction&resolution_status=open` and
prices come from Polymarket's public gamma API plus CLOB best bid/ask
(single-token `GET /book`; the batch `POST /books` timed out from our VM,
so gamma's best bid/ask is the fallback quote source). A contract is only
ordered if predicted.gg lists it tradable and not close-only. Stale,
missing, or crossed quotes mean no orders that cycle — never trade blind.
Every position is paid for in full in cash, no leverage; orders are market
orders, buys by notional, sells by quantity, `asset_class: "prediction"`,
tagged `mf1.<commit8>.<n>` with the counter persisted before sending.

## Run it

Sandbox copy check (fails on the placeholder, by design):

```sh
mkdir -p out && MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts
```

Bind (once, after the fresh agent exists):

```sh
cd node
MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.mjs --dry-run        # inspect nonce + order first
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
```

Live bot (commit first; `RACE_COMMIT8` is the first 8 hex of the submitted
commit, so re-commit after binding and use that commit):

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=abcd1234 DRY_RUN=1 ONCE=1 node bot.mjs
CT_API_KEY=... RACE_COMMIT8=abcd1234 node bot.mjs
```

Or via `ops/run-bot.sh`, which sources
`~/workspace/makefun/predicted-predictions-runtime/env` (kept outside the
repo, mode 600) and appends to the runtime log. `ops/watchdog.sh` patrols
every 10 minutes and restarts the bot if it dies or its log goes stale;
both stop after 2027-01-02T23:47Z.

Tests: `node --test node/test.mjs` (26 cases, no network, no credentials).

Never commit API keys. The grading sandbox runs with `env_secrets: false`
and no network; keys live only in the runtime env file.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
