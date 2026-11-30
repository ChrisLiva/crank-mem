import * as path from "node:path";
import { localUserId } from "../../src/hooks/lib/identity.ts";

// One user-id reader for the first-creation race test. Round k reads `<base>/<k>` as its crank
// home and spins until that round's shared start time, so every process finds user.json missing
// together; one round is a window of microseconds, so many rounds make a divergence likely.
// argv: <base dir> <first start time, epoch ms> <rounds>
// Prints one id per round, comma-separated.

const [base, at, rounds] = process.argv.slice(2);
const ids: string[] = [];
for (let k = 0; k < Number(rounds); k++) {
  process.env.CRANK_HOME = path.join(base!, String(k));
  while (Date.now() < Number(at) + k * 25) {}
  ids.push(localUserId() ?? "null");
}
console.log(ids.join(","));
