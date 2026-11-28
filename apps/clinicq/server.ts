// ClinicQ: a small hospital's appointment-booking app, used to demo Tripwire.
// A new "one-tap booking" flow ships behind the Flagsmith multivariate flag `one_tap_booking`.
// Every request is evaluated per patient identity and EVERY metric carries the `variant` label;
// that label is what lets Tripwire compare treatment against control.
import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultFlag, Flagsmith } from 'flagsmith-nodejs';
import client from 'prom-client';
import { Limits, confirmationText, normalizePhone, sendSms, smsConfigFromEnv, smsEnabled, type SmsResult } from './sms.ts';

const FLAG = 'one_tap_booking';
const bootPath = process.env.TRIPWIRE_BOOTSTRAP ?? '/config/bootstrap.json';

async function environmentKey(): Promise<string> {
  // In docker compose the key is written by the bootstrap container; wait for it.
  for (let i = 0; i < 120; i++) {
    if (process.env.FLAGSMITH_ENVIRONMENT_KEY) return process.env.FLAGSMITH_ENVIRONMENT_KEY;
    if (existsSync(bootPath)) return JSON.parse(readFileSync(bootPath, 'utf8')).environmentKey;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('no Flagsmith environment key');
}

const flagsmith = new Flagsmith({
  environmentKey: await environmentKey(),
  apiUrl: process.env.FLAGSMITH_SDK_URL ?? 'http://localhost:8000/api/v1/',
  requestTimeoutSeconds: 3,
  // Fail safe: if Flagsmith is unreachable, everyone gets the old, known-good flow.
  defaultFlagHandler: () => new DefaultFlag('control', true),
});

type Variant = 'control' | 'treatment';
async function variantFor(patientId: string): Promise<Variant> {
  const flags = await flagsmith.getIdentityFlags(patientId);
  return flags.getFeatureValue(FLAG) === 'treatment' ? 'treatment' : 'control';
}

// ---- metrics ----
client.collectDefaultMetrics();
const requests = new client.Counter({
  name: 'http_requests_total',
  help: 'Booking API requests',
  labelNames: ['route', 'status', 'variant', 'source'],
});
const latency = new client.Histogram({
  name: 'booking_latency_seconds',
  help: 'Booking latency by variant',
  labelNames: ['variant', 'source'],
  buckets: [0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 5],
});
const completed = new client.Counter({
  name: 'booking_completed_total',
  help: 'Completed bookings',
  labelNames: ['variant', 'source'],
});
const smsCounter = new client.Counter({ name: 'sms_confirmations_total', help: 'Booking confirmation SMS by result', labelNames: ['result'] });

// ---- SMS confirmations (opt-in; see sms.ts for the fraud and privacy rules) ----
const sms = smsConfigFromEnv();
const smsLimits = new Limits(sms);
console.log(`[clinicq] SMS confirmations: ${smsEnabled(sms) ? 'LIVE via Twilio' : 'dry run (set TWILIO_* in .env to send)'}, ${sms.countryPrefix} numbers only`);

// ---- chaos (fault injection for the demo; only affects the NEW flow) ----
const chaos = { mode: 'off' as 'off' | 'errors' | 'latency', rate: 0 };
const BASELINE_ERROR_RATE = Number(process.env.BASELINE_ERROR_RATE ?? 0.01); // background noise, both variants
const CHAOS_TOKEN = process.env.CHAOS_TOKEN;

// ---- the domain ----
const DOCTORS = [
  { id: 'dr-mehta', name: 'Dr. Anjali Mehta', dept: 'General Medicine' },
  { id: 'dr-rao', name: 'Dr. Vikram Rao', dept: 'Paediatrics' },
  { id: 'dr-khan', name: 'Dr. Sana Khan', dept: 'Cardiology' },
  { id: 'dr-iyer', name: 'Dr. Arjun Iyer', dept: 'Orthopaedics' },
];
const SLOTS = ['09:30', '10:00', '10:30', '11:00', '11:30', '14:00', '14:30', '15:00', '16:00', '16:30'];
const recent: { patient: string; doctor: string; slot: string; variant: Variant; at: number }[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = () => 60 + Math.random() * 90 + (Math.random() < 0.05 ? 250 : 0);

const app = express();
app.use(express.json({ limit: '4kb' }));

// ---- public exposure guard ----
// ClinicQ can be shared with real patients through a Cloudflare tunnel. Cloudflare adds Cf-Connecting-Ip to every
// request it forwards, and a visitor cannot remove it, so its presence marks a request as coming from the internet.
// Internet visitors get the booking page and its API only: never fault injection or metrics, and a per-visitor
// booking limit so one person cannot flood the "real traffic" numbers.
const publicIp = (req: express.Request) => req.get('cf-connecting-ip');
const bookings = new Map<string, number[]>();
app.use((req, res, next) => {
  const ip = publicIp(req);
  if (!ip) return next();
  if (req.path.startsWith('/admin') || req.path === '/metrics') return res.status(404).end();
  if (req.method === 'POST' && req.path === '/api/book') {
    const now = Date.now();
    const recentForIp = (bookings.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (recentForIp.length >= 20) return res.status(429).json({ error: 'too many bookings from your connection; wait a minute' });
    recentForIp.push(now);
    bookings.set(ip, recentForIp);
    if (bookings.size > 10_000) bookings.clear();
  }
  next();
});
app.use(express.static(join(import.meta.dirname, 'public')));

app.get('/api/doctors', (_req, res) => res.json({ doctors: DOCTORS, slots: SLOTS }));

app.get('/api/variant', async (req, res) => {
  const patient = String(req.query.patient ?? '');
  if (!/^[\w-]{3,64}$/.test(patient)) return res.status(400).json({ error: 'patient id required' });
  res.json({ variant: await variantFor(patient) });
});

app.post('/api/book', async (req, res) => {
  const started = performance.now();
  // Internet visitors are always "real", even if they send the generator's header.
  const source = !publicIp(req) && req.get('x-traffic-source') === 'synthetic' ? 'synthetic' : 'real';
  const { patientId, doctorId, slot, phone } = req.body ?? {};
  if (!/^[\w-]{3,64}$/.test(String(patientId)) || !DOCTORS.some((d) => d.id === doctorId)) {
    return res.status(400).json({ error: 'bad request' });
  }
  // Optional SMS confirmation: only if the patient typed a number. Validate it before booking anything.
  const smsTo = phone ? normalizePhone(String(phone), sms.countryPrefix) : null;
  if (phone && !smsTo) {
    return res.status(400).json({ error: sms.countryPrefix === '+91' ? 'enter a 10-digit Indian mobile number, or leave the field empty' : `enter a ${sms.countryPrefix} mobile number, or leave the field empty` });
  }
  const variant = await variantFor(String(patientId));
  const finish = async (status: number, body: any) => {
    // Metrics first: the booking's latency must not include the SMS provider's response time.
    requests.inc({ route: '/book', status: String(status), variant, source });
    latency.observe({ variant, source }, (performance.now() - started) / 1000);
    let smsResult: SmsResult | undefined;
    if (status === 200 && smsTo) {
      const refused = smsLimits.take(smsTo, publicIp(req) ?? req.ip ?? 'local');
      smsResult = refused
        ? { status: 'rejected', reason: refused }
        : await sendSms(sms, smsTo, confirmationText(DOCTORS.find((d) => d.id === body.doctorId)!.name, body.slot, body.ref));
      smsCounter.inc({ result: smsResult.status });
    }
    res.status(status).json({ ...body, variant, ...(smsResult ? { sms: smsResult } : {}) });
  };

  // Control: the 3-step flow re-validates the slot. Treatment: one-tap books "next available".
  await sleep(jitter() + (variant === 'treatment' && chaos.mode === 'latency' ? 900 : 0));
  if (variant === 'treatment' && chaos.mode === 'errors' && Math.random() < chaos.rate) {
    return finish(500, { error: 'slot lock conflict: one-tap booking could not reserve the slot' });
  }
  if (Math.random() < BASELINE_ERROR_RATE) {
    return finish(503, { error: 'EHR gateway timeout, please retry' });
  }
  const chosen = variant === 'treatment' ? SLOTS[Math.floor(Math.random() * 3)] : String(slot ?? SLOTS[0]);
  recent.unshift({ patient: String(patientId), doctor: doctorId, slot: chosen, variant, at: Date.now() });
  recent.length = Math.min(recent.length, 50);
  completed.inc({ variant, source });
  return finish(200, { ok: true, doctorId, slot: chosen, ref: `CQ-${Math.random().toString(36).slice(2, 8).toUpperCase()}` });
});

app.get('/admin/chaos', (_req, res) => res.json(chaos));
app.post('/admin/chaos', (req, res) => {
  if (CHAOS_TOKEN && req.get('authorization') !== `Bearer ${CHAOS_TOKEN}`) return res.status(401).json({ error: 'unauthorized' });
  const mode = req.body?.mode;
  if (!['off', 'errors', 'latency'].includes(mode)) return res.status(400).json({ error: 'mode: off|errors|latency' });
  chaos.mode = mode;
  chaos.rate = mode === 'off' ? 0 : Math.max(0, Math.min(1, Number(req.body?.rate ?? 0.2)));
  console.log(`[clinicq] chaos → ${chaos.mode} ${chaos.rate}`);
  res.json(chaos);
});

app.get('/metrics', async (_req, res) => {
  res.set('content-type', client.register.contentType);
  res.end(await client.register.metrics());
});
app.get('/healthz', (_req, res) => res.json({ ok: true }));

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`[clinicq] listening on :${port}`));
