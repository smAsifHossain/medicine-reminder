import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../server/index.js';
import { runJobs } from '../server/jobs.js';
import { clockGaps, occurrence, validateSchedule } from '../server/schedule.js';
import { hash, secret } from '../server/security.js';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  const wrap = (sql, args = []) => {
    const statement = () => sqlite.prepare(sql);
    return {
      bind: (...bindings) => wrap(sql, bindings.map(value => typeof value === 'boolean' ? Number(value) : value)),
      first: async () => statement().get(...args),
      all: async () => ({ results: statement().all(...args) }),
      run: async () => ({ meta: statement().run(...args) }),
      batch: () => {
        const query = statement();
        if (query.columns().length) return { results: query.all(...args) };
        return { meta: query.run(...args) };
      }
    };
  };
  return {
    sqlite, prepare: wrap,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.batch());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }
  };
}

const ORIGIN = 'https://medcheck.example';
const COOKIE = '__Host-medication_session';
function client(env, token, kind = 'web') {
  return async (path, method = 'GET', body, extra = {}) => {
    const headers = { origin: ORIGIN, 'x-app-csrf': '1', ...extra };
    if (token && kind === 'web') headers.cookie = COOKIE + '=' + token;
    if (token && kind === 'android') headers.authorization = 'Bearer ' + token;
    if (body) headers['content-type'] = 'application/json';
    const response = await worker.fetch(new Request(ORIGIN + '/api/' + path,
      { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
}

async function identity(db, id) {
  const token = secret();
  db.sqlite.prepare('INSERT INTO accounts VALUES(?,?,?,?)').run(id, id + '@example.com', id, Date.now());
  db.sqlite.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(await hash(token), id, 'web', Date.now() + 86400000);
  return token;
}

function sample() {
  return { name: 'Sample medicine', strength: 'As labeled', amount: '1',
    unit: 'tablet', times: ['08:00', '20:00'], zone: 'America/Chicago',
    start: new Date().toISOString().slice(0, 10), days: [0,1,2,3,4,5,6], grace: 30 };
}

test('wall clock scheduling identifies missing and repeated local times', () => {
  assert.equal(occurrence('2027-03-14', '02:30', 'America/Chicago'), null);
  assert.equal(occurrence('2026-11-01', '01:30', 'America/Chicago').due, Date.parse('2026-11-01T06:30:00Z'));
  const spec = validateSchedule({ ...sample(), start: '2027-03-01', times: ['02:30'] });
  assert.deepEqual(clockGaps(spec, '2027-03-14', '2027-03-14'), ['2027-03-14 02:30']);
  assert.throws(() => validateSchedule({ ...sample(), amount: '-3' }), /positive/);
});

test('pairing, authorization, confirmation, escalation, correction, and revocation work together', async () => {
  const db = database();
  const env = { DB: db, PUBLIC_ORIGIN: ORIGIN, FIREBASE_WEB_CONFIG: '{}' };
  const patient = client(env, await identity(db, 'patient'));
  const guardian = client(env, await identity(db, 'guardian'));
  const stranger = client(env, await identity(db, 'stranger'));
  const anonymous = client(env);
  assert.equal((await anonymous('dashboard')).status, 401);
  assert.equal((await patient('schedule', 'POST', sample(), { origin: 'https://elsewhere.example' })).status, 403);

  const proof = secret();
  const pairing = (await anonymous('pair/start', 'POST', { challenge: await hash(proof) })).data;
  assert.equal((await anonymous('pair/exchange', 'POST', { id: pairing.id, proof })).data.pending, true);
  assert.equal((await patient('pair/approve', 'POST', { id: pairing.id })).status, 200);
  assert.equal((await anonymous('pair/exchange', 'POST', { id: pairing.id, proof: secret() })).status, 410);
  assert.equal((await anonymous('pair/exchange', 'POST', { id: pairing.id, proof, expected: 'stranger' })).status, 409);
  const exchange = await anonymous('pair/exchange', 'POST', { id: pairing.id, proof });
  assert.equal(exchange.status, 200);
  const android = client(env, exchange.data.token, 'android');
  assert.equal((await android('me')).data.id, 'patient');
  assert.equal((await anonymous('pair/exchange', 'POST', { id: pairing.id, proof })).status, 410);

  const invitation = await patient('invite', 'POST', { email: 'guardian@example.com' });
  const code = new URL(invitation.data.url).hash.slice('#invite='.length);
  assert.equal((await stranger('invite/accept', 'POST', { code })).status, 410);
  assert.equal((await guardian('invite/accept', 'POST', { code })).status, 200);
  assert.equal((await guardian('invite/accept', 'POST', { code })).status, 410);

  const created = await patient('schedule', 'POST', sample());
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const updated = await patient('schedule', 'POST', { ...sample(), replaces: created.data.id, amount: '2' });
  assert.equal(updated.status, 201);
  assert.equal((await patient('schedule', 'POST', { ...sample(), replaces: created.data.id })).status, 409);
  const { doses } = (await android('dashboard')).data;
  assert.ok(doses.length >= 12);
  assert.ok(doses.every(dose => dose.snapshot.amount === '2'));

  const now = Date.now();
  const taken = doses[0];
  const missed = doses[1];
  db.sqlite.prepare('UPDATE doses SET due=?,deadline=? WHERE id IN (?,?)').run(now - 120000, now - 60000, taken.id, missed.id);
  db.sqlite.prepare('UPDATE guardians SET linked_at=?').run(now - 360000);
  const report = { id: taken.id, version: 0, state: 'taken', amount: '1.5', event: crypto.randomUUID() };
  assert.equal((await stranger('dose', 'POST', report)).status, 409);
  assert.equal((await android('dose', 'POST', report)).status, 200);
  assert.equal((await android('dose', 'POST', report)).status, 200);
  assert.equal((await android('dose', 'POST', { ...report, event: crypto.randomUUID() })).status, 409);

  await runJobs(env);
  await runJobs(env);
  assert.equal((await anonymous('health')).status, 200);
  const alerts = (await guardian('dashboard')).data.alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].state, 'pending');
  assert.equal(alerts[0].delivery, 'inbox_only');
  assert.equal((await stranger('dashboard')).data.alerts.length, 0);

  assert.equal((await guardian('alert/ack', 'POST', { id: alerts[0].id, followup: true })).status, 200);
  assert.ok((await guardian('dashboard')).data.alerts[0].followup);
  assert.equal((await patient('dose', 'POST', { ...report, id: missed.id, event: crypto.randomUUID() })).status, 200);
  assert.equal((await guardian('dashboard')).data.alerts[0].state, 'taken');
  assert.equal((await patient('guardian/remove', 'POST', { id: 'guardian' })).status, 200);
  assert.equal((await guardian('dashboard')).data.alerts.length, 0);

  assert.equal((await patient('schedule/stop', 'POST', { id: updated.data.id })).status, 200);
  assert.equal((await android('dashboard')).data.doses.length, 2);
  const logout = await patient('logout', 'POST', {});
  assert.match(logout.headers.get('set-cookie'), /Secure; HttpOnly; SameSite=Lax/);
  assert.equal((await patient('me')).status, 401);
  assert.equal((await android('account', 'DELETE')).status, 200);
  assert.equal((await android('me')).status, 401);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM doses').get().n, 0);
});
