// End-to-end proof against the running stack (`docker compose up -d` first):
//   1. start a guarded rollout at 10%      4. Flagsmith allocation is 0% (read straight from Flagsmith)
//   2. inject the one-tap failure          5. Flagsmith Feature Health says Unhealthy
//   3. Tripwire rolls back within 60s      6. `tripwire gate` fails CI; resume makes it pass again
// Prints PASS/FAIL per assertion; exit code 0 only if all pass.
import { execFileSync } from 'node:child_process';
import { bootstrap, chaos, flagsmithAllocation, flagsmithUnhealthy, freshRollout, now, sleep, tw, waitFor } from './harness.ts';

const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = '') => {
  results.push([name, ok, detail]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  · ' + detail : ''}`);
};

function gate(boot: any): number {
  try {
    execFileSync('node', ['packages/tripwire/src/cli.ts', 'gate', 'one_tap_booking'], {
      env: { ...process.env, FLAGSMITH_API_KEY: boot.masterApiKey, FLAGSMITH_PROJECT_ID: String(boot.projectId), FLAGSMITH_API_URL: 'http://localhost:8000/api/v1' },
      stdio: 'pipe',
    });
    return 0;
  } catch (e: any) {
    return e.status ?? 1;
  }
}

const boot = bootstrap();
console.log('Tripwire end-to-end proof\n');
await freshRollout();
check('rollout running at 10% in Flagsmith', (await flagsmithAllocation(boot)) === 10, `allocation ${await flagsmithAllocation(boot)}%`);
check('CI gate passes while healthy', gate(boot) === 0);

const injected = now();
await tw('fault', { mode: 'errors', rate: 0.2 }); // Tripwire forwards to ClinicQ's chaos endpoint and logs the time
const r = await waitFor((s) => s.state.phase === 'ROLLED_BACK' && s.state.receipts[0]?.verifiedAt > injected, 60_000);
check('Tripwire rolled back automatically', r.ok, r.ok ? `${((r.at - injected) / 1000).toFixed(1)}s after fault (poll resolution 1s)` : `phase ${r.s?.state?.phase}`);
check('Flagsmith allocation is 0% (independent read)', (await flagsmithAllocation(boot)) === 0);
await sleep(1500);
check('Flagsmith Feature Health reports Unhealthy', await flagsmithUnhealthy(boot));
check('CI gate fails while Unhealthy', gate(boot) === 1);
const receipt = r.s?.state?.receipts?.[0];
check('receipt has evidence and verified read-back', Boolean(receipt && receipt.treatment > receipt.control && receipt.verifiedAt), receipt ? `treatment ${(receipt.treatment * 100).toFixed(1)}% vs control ${(receipt.control * 100).toFixed(1)}%` : '');

await chaos('off');
await tw('resume');
await sleep(1500);
check('human resume restores 10% and marks healthy', (await flagsmithAllocation(boot)) === 10 && !(await flagsmithUnhealthy(boot)));
check('CI gate passes again', gate(boot) === 0);
await tw('reset');

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`} (${results.length} checks)`);
process.exit(failed ? 1 : 0);
