import { DAY, datePlus, dosesForDay, localDay } from './schedule.js';
import { sendPush } from './security.js';

export function fillDays(db, scheduleId, uid, spec, first, last, after) {
  const values = [];
  for (let day = first; day <= last; day = datePlus(day, 1)) {
    for (const result of dosesForDay(spec, day, after)) {
      values.push([
        scheduleId + ':' + result.day + ':' + result.time, scheduleId, uid, result.due, result.deadline,
        JSON.stringify({ name: spec.name, strength: spec.strength, amount: spec.amount,
          unit: spec.unit, zone: spec.zone, clockNote: result.clockNote })
      ]);
    }
  }
  const queries = [];
  while (values.length) {
    const chunk = values.splice(0, 15);
    queries.push(db.prepare('WITH batch(id,schedule_id,patient,due,deadline,snapshot) AS (VALUES ' +
      chunk.map(() => '(?,?,?,?,?,?)').join(',') + ') ' +
      'INSERT OR IGNORE INTO doses(id,schedule_id,patient,due,deadline,snapshot) SELECT * FROM batch ' +
      'WHERE EXISTS(SELECT 1 FROM schedules WHERE id=? AND active=1)').bind(...chunk.flat(), scheduleId));
  }
  return queries;
}

export async function runJobs(env, now = Date.now()) {
  const db = env.DB;
  const fillable = await db.prepare('SELECT * FROM schedules WHERE active=1 AND next_fill<=? ORDER BY next_fill LIMIT 4').bind(now).all();
  for (const row of fillable.results) {
    const spec = JSON.parse(row.spec);
    const target = datePlus(localDay(now, spec.zone), 7);
    const from = datePlus(row.filled_through, 1);
    const last = from < target ? from : target;
    const done = spec.end && last >= spec.end;
    const next = last < target ? now + 60000 : now + DAY;
    await db.batch([
      ...fillDays(db, row.id, row.patient, spec, from, last, 0),
      db.prepare('UPDATE schedules SET next_fill=?, filled_through=? WHERE id=? AND active=1 AND filled_through=?')
        .bind(done ? 8640000000000000 : next, last < from ? row.filled_through : last, row.id, row.filled_through)
    ]);
  }
  await db.prepare(`INSERT OR IGNORE INTO alerts(id,dose_id,guardian,created,next_attempt,delivery)
    SELECT lower(hex(randomblob(16))), d.id, g.guardian, ?, ?, CASE WHEN d.deadline < ? THEN 'inbox_only' ELSE 'queued' END
    FROM doses d JOIN guardians g ON g.patient=d.patient
    WHERE d.state IN ('pending','skipped') AND d.deadline<=? AND d.deadline>? AND g.linked_at<=d.deadline
      AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.dose_id=d.id AND a.guardian=g.guardian)
    ORDER BY d.deadline LIMIT 30`).bind(now, now, now - 2 * 3600000, now, now - 7 * DAY).run();
  const due = await db.prepare(`SELECT id FROM alerts WHERE delivery IN ('queued','sending') AND next_attempt<=?
    ORDER BY next_attempt LIMIT 6`).bind(now).all();
  for (const { id } of due.results) {
    const lease = crypto.randomUUID();
    const claimed = await db.prepare(`UPDATE alerts SET delivery='sending',next_attempt=?,lease=?,attempts=attempts+1
      WHERE id=? AND delivery IN ('queued','sending') AND next_attempt<=? RETURNING *`)
      .bind(now + 90000, lease, id, now).first();
    if (!claimed) continue;
    const target = await db.prepare(`SELECT a.dose_id, d.state, g.guardian AS linked, dev.token
      FROM alerts a LEFT JOIN doses d ON d.id=a.dose_id
      LEFT JOIN guardians g ON g.patient=d.patient AND g.guardian=a.guardian
      LEFT JOIN devices dev ON dev.uid=a.guardian
      LEFT JOIN sessions s ON s.hash=dev.session_hash
      WHERE a.id=? AND (dev.token IS NULL OR s.expires>?)`).bind(id, now).first();
    let status = 'inbox_only';
    if (!target || (target.dose_id && (!target.linked || ['taken','cancelled'].includes(target.state)))) status = 'suppressed';
    else if (target.token && claimed.created > now - 2 * 3600000) {
      try {
        status = await sendPush(env, target.token, id, !target.dose_id);
        if (status === 'invalid_device') {
          await db.prepare('DELETE FROM devices WHERE uid=? AND token=?').bind(claimed.guardian, target.token).run();
        }
      } catch {
        status = claimed.attempts < 4 ? 'queued' : 'failed';
      }
    }
    await db.prepare('UPDATE alerts SET delivery=?,next_attempt=?,lease=NULL WHERE id=? AND lease=?')
      .bind(status, status === 'queued' ? now + claimed.attempts * 60000 : now, id, lease).run();
  }
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM pairing WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM invites WHERE expires<=?').bind(now),
    db.prepare('INSERT INTO scheduler_health VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_run=excluded.last_run').bind(now)
  ]);
}
