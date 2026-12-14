// Entrypoint: hand the persistence-lock strategy to the vendored replay shim.
// The shim speaks hello / batch / orders / slot on stdin/stdout; strategy.ts
// decides every order. No clock, no randomness, no environment reads, so the
// two grading executions produce byte-identical action logs.
import { runBot } from './vendor/makefun-bot.ts';
import { PersistenceLockBot } from './strategy.ts';

const bot = new PersistenceLockBot();
await runBot({
  onBatch(state, batch) {
    return bot.decide(state, batch);
  },
});
