const DAY = 86400000;
export { DAY };
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const amountPattern = /^(?:0|[1-9]\d{0,4})(?:\.\d{1,4})?$/;
const formats = new Map();

export function validAmount(value) {
  return typeof value === 'string' && amountPattern.test(value) && Number(value) > 0;
}

export function datePlus(day, count) {
  return new Date(Date.parse(day + 'T00:00:00Z') + DAY * count).toISOString().slice(0, 10);
}

function validDate(value) {
  return typeof value === 'string' && datePattern.test(value) &&
    Number.isFinite(Date.parse(value)) && datePlus(value, 0) === value;
}

function format(zone) {
  if (!formats.has(zone)) {
    if (formats.size >= 32) formats.clear();
    formats.set(zone, new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }));
  }
  return formats.get(zone);
}

export function localDay(now, zone) {
  return format(zone).format(now).slice(0, 10);
}

export function occurrence(date, time, zone) {
  const wall = date + ' ' + time;
  const utcGuess = Date.parse(date + 'T' + time + ':00Z');
  const formatter = format(zone);
  const offsets = new Set([-DAY, 0, DAY].map(distance => {
    const probe = utcGuess + distance;
    return Date.parse(formatter.format(probe).replace(' ', 'T') + ':00Z') - probe;
  }));
  const matches = [...offsets].map(offset => utcGuess - offset)
    .filter(candidate => formatter.format(candidate) === wall).sort((a, b) => a - b);
  return matches.length
    ? { due: matches[0], clockNote: matches.length > 1 ? 'Repeated clock time. Scheduled once, at first occurrence.' : '' }
    : null;
}

export function validateSchedule(body) {
  const field = (key, limit) => {
    const v = typeof body[key] === 'string' ? body[key].trim() : '';
    if (!v || v.length > limit || /[\x00-\x1f]/.test(v)) throw Error('Enter a valid ' + key + '.');
    return v;
  };
  const name = field('name', 100);
  const strength = field('strength', 60);
  const amount = field('amount', 12);
  if (!validAmount(amount)) throw Error('Enter a positive dose amount with up to four decimal places.');
  const unit = field('unit', 40);
  const zone = field('zone', 80);
  try { format(zone); } catch { throw Error('Enter a valid time zone, such as America/Chicago.'); }
  const start = body.start;
  const end = body.end || '';
  if (!validDate(start) || (end && (!validDate(end) || end < start))) throw Error('Check the start and end dates.');
  if (!Array.isArray(body.times) || !body.times.length || body.times.length > 6 ||
      body.times.some(time => typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw Error('Enter one to six times in 24-hour HH:MM format.');
  }
  const days = body.days;
  if (!Array.isArray(days) || !days.length || days.length > 7 ||
      days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw Error('Select at least one weekday.');
  const grace = Number(body.grace);
  if (!Number.isInteger(grace) || grace < 5 || grace > 240) throw Error('Choose a response window of 5 to 240 minutes.');
  return { name, strength, amount, unit, zone, start, end, grace,
    times: [...new Set(body.times)].sort(), days: [...new Set(days)].sort() };
}

export function dosesForDay(spec, day, after) {
  if (day < spec.start || (spec.end && day > spec.end) ||
      !spec.days.includes(new Date(day + 'T00:00:00Z').getUTCDay())) return [];
  return spec.times.flatMap(time => {
    const result = occurrence(day, time, spec.zone);
    if (!result || result.due <= after) return [];
    return [{ ...result, day, time, deadline: result.due + spec.grace * 60000 }];
  });
}

export function clockGaps(spec, start, end) {
  const gaps = [];
  for (let day = start; day <= end; day = datePlus(day, 1)) {
    if (day < spec.start || (spec.end && day > spec.end) ||
        !spec.days.includes(new Date(day + 'T00:00:00Z').getUTCDay())) continue;
    for (const time of spec.times) {
      if (!occurrence(day, time, spec.zone)) gaps.push(day + ' ' + time);
    }
  }
  return gaps;
}
