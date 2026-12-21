// One of several processes that resume the same run folder at the same moment: it waits until the epoch millisecond in its argument, tries to take the writer lock,
// prints `won` (and keeps the lock for the given milliseconds) or `lost: <reason>`. Usage: node ledger-contender.mjs <run dir> <start epoch ms> <hold ms>
import { Refused } from "../../../../review-diff/scripts/start-reviewer.mjs";
import { Ledger } from "../../lib/ledger.mjs";

const [dir, start, hold] = process.argv.slice(2);
while (Date.now() < Number(start)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
try {
  const ledger = Ledger.resume(dir);
  console.log("won");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold));
  ledger.release();
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.log(`lost: ${error.message}`);
}
