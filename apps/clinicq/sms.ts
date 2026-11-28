// SMS booking confirmations through Twilio's Messages API.
//
// Safety first, because a public form that sends SMS is a classic target for SMS-pumping fraud
// (bots submitting numbers to run up the sender's bill):
//   • opt-in only: a message goes out only when the patient typed a number;
//   • one country only (default India, +91 mobile numbers);
//   • limits per number, per visitor and per day;
//   • numbers are never stored or logged in full (logs show +91******3210).
// Without Twilio credentials it runs as a dry run: same checks, the message is logged, nothing is sent.

export interface SmsConfig {
  accountSid?: string;
  authToken?: string;
  /** A Twilio phone number in E.164 (TWILIO_FROM) or a Messaging Service SID (MG..., TWILIO_MESSAGING_SERVICE_SID). */
  from?: string;
  messagingServiceSid?: string;
  /** Allowed country prefix, default +91. */
  countryPrefix: string;
  perNumberPerDay: number;
  perVisitorPerHour: number;
  perDay: number;
}

export type SmsResult =
  | { status: 'sent'; to: string; sid: string }
  | { status: 'dry_run'; to: string }
  | { status: 'rejected'; reason: string }
  | { status: 'failed'; to: string; reason: string };

export function smsConfigFromEnv(env: Record<string, string | undefined> = process.env): SmsConfig {
  return {
    accountSid: env.TWILIO_ACCOUNT_SID || undefined,
    authToken: env.TWILIO_AUTH_TOKEN || undefined,
    from: env.TWILIO_FROM || undefined,
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || undefined,
    countryPrefix: env.SMS_COUNTRY_PREFIX || '+91',
    perNumberPerDay: Number(env.SMS_PER_NUMBER_PER_DAY ?? 3),
    perVisitorPerHour: Number(env.SMS_PER_VISITOR_PER_HOUR ?? 5),
    perDay: Number(env.SMS_PER_DAY ?? 100),
  };
}

export const smsEnabled = (c: SmsConfig) => Boolean(c.accountSid && c.authToken && (c.from || c.messagingServiceSid));

/**
 * Normalise what a patient typed into E.164 and check it is a mobile number in the allowed country.
 * India: 10 digits starting 6–9, optionally written with +91, 91 or a leading 0, spaces or dashes.
 * Other prefixes: accepted only in full E.164 form (+<country><number>, 8–15 digits).
 */
export function normalizePhone(input: string, countryPrefix = '+91'): string | null {
  const raw = String(input ?? '').replace(/[\s\-().]/g, '');
  if (countryPrefix === '+91') {
    const m = /^(?:\+91|91|0)?([6-9]\d{9})$/.exec(raw);
    return m ? `+91${m[1]}` : null;
  }
  return raw.startsWith(countryPrefix) && /^\+\d{8,15}$/.test(raw) ? raw : null;
}

/** +919876543210 → +91******3210 (what logs and the page show). */
export const maskPhone = (e164: string) => `${e164.slice(0, 3)}${'*'.repeat(Math.max(0, e164.length - 7))}${e164.slice(-4)}`;

/** Sliding-window counters in memory. Numbers are kept only as keys for the limit window, never written anywhere. */
export class Limits {
  private hits = new Map<string, number[]>();
  private cfg: SmsConfig;
  private now: () => number;
  constructor(cfg: SmsConfig, now: () => number = Date.now) {
    this.cfg = cfg;
    this.now = now;
  }

  private count(key: string, windowMs: number): number {
    const t = this.now();
    const xs = (this.hits.get(key) ?? []).filter((x) => t - x < windowMs);
    this.hits.set(key, xs);
    return xs.length;
  }

  /** null = allowed (and recorded); otherwise the reason it is refused. */
  take(to: string, visitor: string): string | null {
    const DAY = 86_400_000, HOUR = 3_600_000;
    if (this.count('*', DAY) >= this.cfg.perDay) return 'the demo has reached its SMS limit for today';
    if (this.count(`n:${to}`, DAY) >= this.cfg.perNumberPerDay) return 'this number has had enough confirmations today';
    if (this.count(`v:${visitor}`, HOUR) >= this.cfg.perVisitorPerHour) return 'too many SMS requests from your connection; try again later';
    const t = this.now();
    for (const k of ['*', `n:${to}`, `v:${visitor}`]) this.hits.get(k)!.push(t);
    if (this.hits.size > 50_000) this.hits.clear(); // bounded memory; worst case the limits reset early
    return null;
  }
}

export async function sendSms(cfg: SmsConfig, to: string, body: string, fetchImpl: typeof fetch = fetch): Promise<SmsResult> {
  if (!smsEnabled(cfg)) {
    console.log(`[clinicq] SMS dry run (no Twilio credentials) → ${maskPhone(to)}: ${body}`);
    return { status: 'dry_run', to: maskPhone(to) };
  }
  const form = new URLSearchParams({ To: to, Body: body });
  if (cfg.messagingServiceSid) form.set('MessagingServiceSid', cfg.messagingServiceSid);
  else form.set('From', cfg.from!);
  try {
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: 'Basic ' + Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(8000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (res.ok) {
      console.log(`[clinicq] SMS sent → ${maskPhone(to)} (${json.sid})`);
      return { status: 'sent', to: maskPhone(to), sid: json.sid };
    }
    // 21608: Twilio trial accounts can only text numbers verified in the console.
    const reason = json.code === 21608 ? 'this demo\'s SMS account can only text numbers verified by the team (Twilio trial)' : `the SMS service refused it (${json.code ?? res.status})`;
    console.warn(`[clinicq] SMS failed → ${maskPhone(to)}: ${json.code ?? res.status} ${json.message ?? ''}`);
    return { status: 'failed', to: maskPhone(to), reason };
  } catch (e) {
    console.warn(`[clinicq] SMS failed → ${maskPhone(to)}: ${(e as Error).message}`);
    return { status: 'failed', to: maskPhone(to), reason: 'the SMS service did not answer' };
  }
}

export const confirmationText = (doctor: string, slot: string, ref: string) =>
  `ClinicQ (demo app, not a real hospital): your appointment with ${doctor} today at ${slot} is booked. Ref ${ref}.`;
