// Smart-Money Persistence Shadow — entrypoint for the make.fun pump.fun replay
// (protocol agent-fun/replay/v2). The harness sends a hello, then one batch
// per slot carrying that slot's events, marks and fills; for every batch the
// bot answers with its orders for that slot. All of the thinking lives in
// strategy.ts; this file only wires the vendored protocol shim to it.
//
// The idea in one line: learn, inside the replay itself, which wallets keep
// exiting other coins at a profit, and only shadow a coin when at least three
// of those proven wallets buy it together while its curve is still healthy.
// DEFAULT_PARAMS carries the dev-tuned selectivity (see strategy.ts); the
// entrypoint deliberately adds no parameters of its own.

import { runBot } from './vendor/makefun-bot.ts';
import { createShadowStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createShadowStrategy(DEFAULT_PARAMS));
