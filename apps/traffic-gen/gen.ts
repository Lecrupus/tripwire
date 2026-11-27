// traffic-gen: simulated patients booking appointments.
// Every request is labelled `x-traffic-source: synthetic`, so real and simulated traffic
// stay separate in the metrics (source="real" vs source="synthetic").
const TARGET = process.env.TARGET_URL ?? 'http://localhost:3000';
const RPS = Number(process.env.RPS ?? 30);
const PATIENTS = Number(process.env.PATIENTS ?? 5000);
const DOCTORS = ['dr-mehta', 'dr-rao', 'dr-khan', 'dr-iyer'];
const SLOTS = ['09:30', '10:00', '10:30', '11:00', '14:00', '15:00'];

let ok = 0;
let failed = 0;

async function once() {
  const patientId = `sim-${Math.floor(Math.random() * PATIENTS)}`;
  try {
    const res = await fetch(`${TARGET}/api/book`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-traffic-source': 'synthetic' },
      body: JSON.stringify({ patientId, doctorId: DOCTORS[Math.floor(Math.random() * DOCTORS.length)], slot: SLOTS[Math.floor(Math.random() * SLOTS.length)] }),
      signal: AbortSignal.timeout(10_000),
    });
    res.ok ? ok++ : failed++;
  } catch {
    failed++;
  }
}

console.log(`[traffic-gen] ${RPS} req/s against ${TARGET} from ${PATIENTS} simulated patients`);
setInterval(() => {
  for (let i = 0; i < RPS / 10; i++) void once();
}, 100);
setInterval(() => {
  console.log(`[traffic-gen] last 30s: ok=${ok} failed=${failed}`);
  ok = failed = 0;
}, 30_000);
