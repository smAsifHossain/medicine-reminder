import { DAY, clockGaps, datePlus, localDay, validAmount, validateSchedule } from './schedule.js';
import { fillDays, runJobs } from './jobs.js';
import { hash, secret, verifyGoogle } from './security.js';

const SID = '__Host-medication_session';
const idPattern = /^[\w:-]{1,110}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const pairPattern = /^[a-f0-9-]{36}$/;
const validId = value => typeof value === 'string' && idPattern.test(value);

class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const requireThat = (ok, status, message) => { if (!ok) throw new Problem(status, message); };

function json(payload, status = 200, headers = {}) {
  return Response.json(payload, { status, headers: {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers
  } });
}

function sessionCookie(value, age) {
  return SID + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + age;
}

async function readBody(request) {
  if (request.method === 'GET' || request.method === 'DELETE') return {};
  requireThat(request.headers.get('content-type')?.split(';')[0] === 'application/json', 415, 'Send JSON.');
  const reader = request.body?.getReader();
  requireThat(reader, 400, 'Missing request body.');
  const decoder = new TextDecoder();
  let size = 0;
  let raw = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 12000) {
      await reader.cancel();
      throw new Problem(413, 'Request is too large.');
    }
    raw += decoder.decode(value, { stream: true });
  }
  try {
    const body = JSON.parse(raw + decoder.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error();
    return body;
  } catch { throw new Problem(400, 'Invalid JSON.'); }
}

function firebaseConfig(env) {
  try { return JSON.parse(env.FIREBASE_WEB_CONFIG); } catch { return {}; }
}

async function api(request, env, url) {
  const db = env.DB;
  const now = Date.now();
  const method = request.method;
  const path = url.pathname;
  const route = method + ' ' + path;
  const authorization = request.headers.get('authorization') || '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const cookie = (request.headers.get('cookie') || '').split(';').map(c => c.trim())
    .find(c => c.startsWith(SID + '='))?.slice(SID.length + 1);
  const value = bearer || cookie;
  const tokenHash = secretPattern.test(value || '') ? await hash(value) : '';
  const bind = (sql, ...args) => args.length ? db.prepare(sql).bind(...args) : db.prepare(sql);
  const session = () => bind(`SELECT a.id,a.email,a.name,s.kind FROM sessions s JOIN accounts a ON a.id=s.uid
    WHERE s.hash=? AND s.expires>? AND s.kind=?`, tokenHash, now, bearer ? 'android' : 'web').first();
  const newSession = async (uid, kind) => {
    const token = secret();
    const age = kind === 'web' ? 7 * DAY : 30 * DAY;
    await bind('INSERT INTO sessions VALUES(?,?,?,?)', await hash(token), uid, kind, now + age).run();
    return { token, age };
  };
  const pairRoute = route === 'POST /api/pair/start' || route === 'POST /api/pair/exchange';
  if (method !== 'GET' && !bearer && !pairRoute) {
    const origin = env.PUBLIC_ORIGIN || url.origin;
    requireThat(request.headers.get('origin') === origin && request.headers.get('x-app-csrf') === '1',
      403, 'Open the app directly and try again.');
  }
  if (route === 'GET /api/config') {
    return json({ firebase: firebaseConfig(env), android: JSON.parse(env.FIREBASE_ANDROID_CONFIG || '{}') });
  }
  if (route === 'GET /api/health') {
    const check = await bind('SELECT last_run FROM scheduler_health WHERE id=1').first();
    const healthy = Boolean(check && now - check.last_run < 5 * 60000);
    return json({ schedulerHealthy: healthy, lastRun: check?.last_run ?? null }, healthy ? 200 : 503);
  }
  const body = await readBody(request);

  if (route === 'POST /api/login') {
    requireThat(!bearer, 403, 'Use the web sign-in page.');
    let account;
    try { account = await verifyGoogle(body.idToken, firebaseConfig(env).projectId); }
    catch { throw new Problem(401, 'Google sign-in could not be verified. Sign in again.'); }
    const capacity = Math.min(100, Math.max(2, Number(env.PILOT_CAPACITY) || 20));
    await bind(`INSERT INTO accounts(id,email,name,created) SELECT ?,?,?,?
      WHERE EXISTS(SELECT 1 FROM accounts WHERE id=?) OR (SELECT COUNT(*) FROM accounts)<?
      ON CONFLICT(id) DO UPDATE SET email=excluded.email,name=excluded.name`,
      account.id, account.email, account.name, now, account.id, capacity).run();
    requireThat(await bind('SELECT 1 FROM accounts WHERE id=?', account.id).first(), 429, 'The pilot is full.');
    if (tokenHash) await bind("DELETE FROM sessions WHERE hash=? AND kind='web'", tokenHash).run();
    const { token, age } = await newSession(account.id, 'web');
    return json(account, 200, { 'set-cookie': sessionCookie(token, age / 1000) });
  }
  if (route === 'POST /api/pair/start') {
    requireThat(secretPattern.test(body.challenge), 400, 'Invalid device challenge.');
    const id = crypto.randomUUID();
    const result = await bind(`INSERT INTO pairing(id,challenge,expires) SELECT ?,?,?
      WHERE (SELECT COUNT(*) FROM pairing WHERE expires>?)<150`, id, body.challenge, now + 5 * 60000, now).run();
    requireThat(result.meta.changes, 429, 'Too many active device requests. Try again in five minutes.');
    return json({ id, url: url.origin + '/?pair=' + id });
  }
  if (route === 'POST /api/pair/exchange') {
    requireThat(pairPattern.test(body.id) && secretPattern.test(body.proof), 400, 'Invalid pairing request.');
    const challenge = await hash(body.proof);
    const pairing = await bind('SELECT expires, approved_by FROM pairing WHERE id=? AND challenge=?', body.id, challenge).first();
    requireThat(pairing && pairing.expires > now, 410, 'Pairing expired. Start again.');
    if (!pairing.approved_by) return json({ pending: true });
    requireThat(!body.expected || body.expected === pairing.approved_by, 409, 'Reconnect using the original Google account.');
    const token = secret();
    const sessionHash = await hash(token);
    const results = await db.batch([
      bind(`INSERT INTO sessions(hash,uid,kind,expires)
        SELECT ?,approved_by,'android',? FROM pairing WHERE id=? AND challenge=? AND expires>? AND approved_by IS NOT NULL`,
        sessionHash, now + 30 * DAY, body.id, challenge, now),
      bind('DELETE FROM pairing WHERE id=? AND challenge=?', body.id, challenge)
    ]);
    requireThat(results[0].meta.changes, 410, 'Pairing expired. Start again.');
    return json({ token });
  }

  const user = tokenHash ? await session() : null;
  requireThat(user, 401, 'Sign in to continue.');
  switch (route) {
    case 'GET /api/me':
      return json(user);
    case 'POST /api/logout':
      await bind('DELETE FROM sessions WHERE hash=?', tokenHash).run();
      return json({}, 200, bearer ? {} : { 'set-cookie': sessionCookie('', 0) });
    case 'DELETE /api/account':
      await bind('DELETE FROM accounts WHERE id=?', user.id).run();
      return json({}, 200, bearer ? {} : { 'set-cookie': sessionCookie('', 0) });
    case 'POST /api/pair/approve': {
      requireThat(user.kind === 'web' && pairPattern.test(body.id), 400, 'Invalid pairing request.');
      const result = await bind('UPDATE pairing SET approved_by=? WHERE id=? AND expires>? AND approved_by IS NULL',
        user.id, body.id, now).run();
      requireThat(result.meta.changes, 410, 'This device request has expired or was already approved.');
      return json({});
    }
    case 'GET /api/dashboard': {
      const [schedules, doses, guardians, patients, alerts, device, health] = await db.batch([
        bind('SELECT id,spec,filled_through FROM schedules WHERE patient=? AND active=1 ORDER BY id', user.id),
        bind("SELECT id,due,deadline,snapshot,state,version,amount,reported,received FROM doses WHERE patient=? AND due>=? AND state<>'cancelled' ORDER BY due LIMIT 2500",
          user.id, now - 14 * DAY),
        bind('SELECT a.id,a.name,a.email FROM guardians g JOIN accounts a ON a.id=g.guardian WHERE g.patient=?', user.id),
        bind('SELECT a.id,a.name,a.email FROM guardians g JOIN accounts a ON a.id=g.patient WHERE g.guardian=?', user.id),
        bind(`SELECT a.id,a.created,a.acknowledged,a.followup,a.delivery,d.due,d.state,d.reported,p.name AS patient_name
          FROM alerts a LEFT JOIN doses d ON d.id=a.dose_id LEFT JOIN accounts p ON p.id=d.patient
          WHERE a.guardian=? AND (a.dose_id IS NULL OR EXISTS(SELECT 1 FROM guardians g WHERE g.patient=d.patient AND g.guardian=a.guardian))
          ORDER BY a.created DESC LIMIT 100`, user.id),
        bind('SELECT 1 AS registered FROM devices dv JOIN sessions s ON s.hash=dv.session_hash WHERE dv.uid=? AND s.expires>?', user.id, now),
        bind('SELECT last_run FROM scheduler_health WHERE id=1')
      ]);
      return json({
        user, now, schedules: schedules.results.map(row => ({ ...row, spec: JSON.parse(row.spec) })),
        doses: doses.results.map(row => ({ ...row, snapshot: JSON.parse(row.snapshot) })),
        guardians: guardians.results, patients: patients.results, alerts: alerts.results,
        pushRegistered: !!device.results.length, schedulerHealthy: now - (health.results[0]?.last_run || 0) < 5 * 60000
      });
    }
    case 'POST /api/schedule': {
      let spec;
      try { spec = validateSchedule(body); } catch (error) { throw new Problem(400, error.message); }
      const today = localDay(now, spec.zone);
      requireThat(!spec.end || spec.end >= today, 400, 'The schedule must include a future date or time.');
      const last = datePlus(today, 7);
      const replaces = body.replaces || '';
      if (replaces) requireThat(validId(replaces) && await bind('SELECT id FROM schedules WHERE id=? AND patient=? AND active=1',
        replaces, user.id).first(), 409, 'This schedule has changed. Refresh and try again.');
      const id = crypto.randomUUID();
      const fills = fillDays(db, id, user.id, spec, today, last, now);
      const gaps = clockGaps(spec, today, last);
      const fields = [id, user.id, JSON.stringify(spec),
        spec.end && spec.end <= last ? 8640000000000000 : now + DAY, last, replaces || null];
      const condition = replaces
        ? 'EXISTS(SELECT 1 FROM schedules WHERE id=? AND patient=? AND active=1)'
        : '(SELECT COUNT(*) FROM schedules WHERE patient=? AND active=1)<10';
      const record = bind('INSERT OR IGNORE INTO schedules(id,patient,spec,next_fill,filled_through,replaces) SELECT ?,?,?,?,?,? WHERE ' +
        condition, ...fields, ...(replaces ? [replaces, user.id] : [user.id]));
      const steps = replaces ? [
        bind('UPDATE schedules SET active=0 WHERE id=? AND patient=? AND EXISTS(SELECT 1 FROM schedules WHERE id=?)',
          replaces, user.id, id),
        bind("UPDATE doses SET state='cancelled',version=version+1 WHERE schedule_id=? AND patient=? AND due>? AND state='pending' " +
          'AND EXISTS(SELECT 1 FROM schedules WHERE id=?)', replaces, user.id, now, id)
      ] : [];
      const saved = await db.batch([record, ...steps, ...fills]);
      requireThat(saved[0].meta.changes, replaces ? 409 : 429,
        replaces ? 'This schedule has changed. Refresh and try again.' : 'This account already has ten active schedules.');
      return json({ id, gaps }, 201);
    }
    case 'POST /api/schedule/stop': {
      requireThat(validId(body.id), 400, 'Invalid schedule.');
      await db.batch([
        bind('UPDATE schedules SET active=0 WHERE id=? AND patient=?', body.id, user.id),
        bind("UPDATE doses SET state='cancelled',version=version+1 WHERE schedule_id=? AND patient=? AND due>? AND state='pending'",
          body.id, user.id, now)
      ]);
      return json({});
    }
    case 'POST /api/dose': {
      requireThat(validId(body.id) && pairPattern.test(body.event) && Number.isSafeInteger(body.version) &&
        ['taken', 'skipped'].includes(body.state), 400, 'Invalid dose update.');
      const amount = body.state === 'taken' ? body.amount : null;
      requireThat(amount === null || validAmount(amount), 400, 'Enter the positive amount you took.');
      requireThat(body.state !== 'taken' || amount !== null, 400, 'Enter the amount you took.');
      const replay = await bind(`SELECT 1 FROM dose_events e JOIN doses d ON d.id=e.dose_id
        WHERE e.id=? AND e.dose_id=? AND d.patient=?`, body.event, body.id, user.id).first();
      if (replay) return json({ recorded: true });
      const reported = body.reported ?? now;
      requireThat(Number.isSafeInteger(reported) && reported <= now + 5 * 60000 && reported >= now - 30 * DAY,
        400, 'Check the reported time and your device clock.');
      const result = await bind(`UPDATE doses SET state=?,amount=?,reported=?,received=?,last_event=?,version=version+1
        WHERE id=? AND patient=? AND version=? AND state<>'cancelled' AND due<=? AND ? >= due-?`,
        body.state, amount, reported, now, body.event, body.id, user.id, body.version, now, reported, 12 * 3600000).run();
      if (!result.meta.changes) {
        const retry = await bind(`SELECT 1 FROM dose_events e JOIN doses d ON d.id=e.dose_id
          WHERE e.id=? AND e.dose_id=? AND d.patient=?`, body.event, body.id, user.id).first();
        requireThat(retry, 409, 'This dose changed or cannot be logged yet. Refresh and review it.');
      }
      return json({ recorded: true });
    }
    case 'POST /api/invite': {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      requireThat(email !== user.email && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 400, 'Enter your guardian’s email address.');
      const code = secret();
      await db.batch([
        bind('DELETE FROM invites WHERE patient=? AND guardian_email=?', user.id, email),
        bind('INSERT INTO invites VALUES(?,?,?,?)', await hash(code), user.id, email, now + 2 * DAY)
      ]);
      return json({ url: url.origin + '/#invite=' + code });
    }
    case 'POST /api/invite/accept': {
      requireThat(secretPattern.test(body.code), 400, 'Invalid invitation.');
      const digest = await hash(body.code);
      const result = await db.batch([
        bind(`INSERT OR IGNORE INTO guardians(patient,guardian,linked_at) SELECT patient,?,? FROM invites
          WHERE hash=? AND expires>? AND guardian_email=? AND patient<>?`, user.id, now, digest, now, user.email, user.id),
        bind('DELETE FROM invites WHERE hash=? AND expires>? AND guardian_email=?', digest, now, user.email)
      ]);
      requireThat(result[1].meta.changes, 410, 'This invitation expired or belongs to a different Google account.');
      return json({});
    }
    case 'POST /api/guardian/remove': {
      requireThat(typeof body.id === 'string' && body.id.length <= 128, 400, 'Invalid account.');
      await db.batch([
        bind(`DELETE FROM alerts WHERE dose_id IN(SELECT id FROM doses WHERE patient=?)
          AND guardian=?`, user.id, body.id),
        bind('DELETE FROM guardians WHERE patient=? AND guardian=?', user.id, body.id)
      ]);
      return json({});
    }
    case 'DELETE /api/device':
      requireThat(user.kind === 'android', 403, 'Use the Android app.');
      await bind('DELETE FROM devices WHERE uid=? AND session_hash=?', user.id, tokenHash).run();
      return json({});
    case 'POST /api/device': {
      requireThat(user.kind === 'android' && typeof body.token === 'string' &&
        body.token.length >= 20 && body.token.length <= 1000, 400, 'Invalid Android device token.');
      await db.batch([
        bind('DELETE FROM devices WHERE token=? AND uid<>?', body.token, user.id),
        bind(`INSERT INTO devices VALUES(?,?,?,?) ON CONFLICT(uid)
          DO UPDATE SET token=excluded.token,session_hash=excluded.session_hash,updated=excluded.updated`,
          user.id, tokenHash, body.token, now)
      ]);
      return json({});
    }
    case 'POST /api/alert/test': {
      const prior = await bind('SELECT 1 FROM alerts WHERE guardian=? AND dose_id IS NULL AND created>?', user.id, now - 60000).first();
      requireThat(!prior, 429, 'Wait one minute before sending another test.');
      await bind('INSERT INTO alerts(id,guardian,created,next_attempt) VALUES(?,?,?,?)',
        crypto.randomUUID(), user.id, now, now).run();
      return json({});
    }
    case 'POST /api/alert/ack': {
      requireThat(validId(body.id), 400, 'Invalid alert.');
      await bind(`UPDATE alerts SET acknowledged=COALESCE(acknowledged,?),followup=CASE WHEN ? THEN COALESCE(followup,?) ELSE followup END
        WHERE id=? AND guardian=? AND (dose_id IS NULL OR EXISTS(SELECT 1 FROM doses d JOIN guardians g ON g.patient=d.patient
          WHERE d.id=alerts.dose_id AND g.guardian=?))`, now, body.followup === true, now, body.id, user.id, user.id).run();
      return json({});
    }
    default:
      throw new Problem(404, 'This endpoint does not exist.');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try { return await api(request, env, url); }
    catch (error) {
      if (error instanceof Problem) return json({ error: error.message }, error.status);
      console.error('API operation failed', request.method, url.pathname, error?.name);
      return json({ error: 'The service is temporarily unavailable. Try again shortly.' }, 503);
    }
  },
  async scheduled(controller, env) {
    await runJobs(env, Date.now());
  }
};
