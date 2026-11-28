import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Limits, confirmationText, maskPhone, normalizePhone, sendSms, smsConfigFromEnv, type SmsConfig } from './sms.ts';

const cfg = (over: Partial<SmsConfig> = {}): SmsConfig => ({ ...smsConfigFromEnv({}), ...over });

test('normalizePhone: Indian mobiles in the ways people type them', () => {
  for (const s of ['9876543210', '+91 98765 43210', '+919876543210', '919876543210', '09876543210', '98765-43210']) {
    assert.equal(normalizePhone(s), '+919876543210', s);
  }
});

test('normalizePhone: refuses landlines, short numbers, other countries and junk', () => {
  for (const s of ['5876543210', '987654321', '+14155550100', '+449876543210', 'call me', '', '98765432101']) {
    assert.equal(normalizePhone(s), null, s);
  }
});

test('maskPhone never shows the full number', () => {
  assert.equal(maskPhone('+919876543210'), '+91******3210');
});

test('limits: per number per day, per visitor per hour, global per day', () => {
  let now = 0;
  const l = new Limits(cfg({ perNumberPerDay: 2, perVisitorPerHour: 3, perDay: 4 }), () => now);
  assert.equal(l.take('+919000000001', 'a'), null);
  assert.equal(l.take('+919000000001', 'a'), null);
  assert.match(l.take('+919000000001', 'a')!, /this number/);
  assert.equal(l.take('+919000000002', 'a'), null);
  assert.match(l.take('+919000000003', 'a')!, /your connection/); // visitor a: 3 this hour
  now += 3_600_001;
  assert.equal(l.take('+919000000003', 'a'), null); // hour passed; 4th today
  assert.match(l.take('+919000000004', 'b')!, /limit for today/); // global cap 4
  now += 86_400_001;
  assert.equal(l.take('+919000000004', 'b'), null); // new day
});

test('sendSms: dry run without credentials, nothing fetched', async () => {
  let called = false;
  const r = await sendSms(cfg(), '+919876543210', 'hi', (async () => { called = true; }) as any);
  assert.deepEqual(r, { status: 'dry_run', to: '+91******3210' });
  assert.equal(called, false);
});

test('sendSms: calls Twilio Messages API with basic auth and form body', async () => {
  let seen: any;
  const fake = (async (url: string, init: any) => {
    seen = { url, init };
    return new Response(JSON.stringify({ sid: 'SM123' }), { status: 201 });
  }) as any;
  const c = cfg({ accountSid: 'AC1', authToken: 'tok', from: '+15005550006' });
  const r = await sendSms(c, '+919876543210', confirmationText('Dr. A', '09:30', 'CQ-1'), fake);
  assert.deepEqual(r, { status: 'sent', to: '+91******3210', sid: 'SM123' });
  assert.equal(seen.url, 'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
  assert.equal(seen.init.headers.authorization, 'Basic ' + Buffer.from('AC1:tok').toString('base64'));
  const form = new URLSearchParams(seen.init.body);
  assert.equal(form.get('To'), '+919876543210');
  assert.equal(form.get('From'), '+15005550006');
  assert.match(form.get('Body')!, /demo app, not a real hospital.*Dr\. A today at 09:30.*CQ-1/);
});

test('sendSms: explains the Twilio trial restriction (21608)', async () => {
  const fake = (async () => new Response(JSON.stringify({ code: 21608, message: 'unverified' }), { status: 400 })) as any;
  const r = await sendSms(cfg({ accountSid: 'AC1', authToken: 't', from: '+1' }), '+919876543210', 'x', fake);
  assert.equal(r.status, 'failed');
  assert.match((r as any).reason, /verified/);
});
