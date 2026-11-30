const get = id => document.getElementById(id);
const scheduleForm = get('schedule-form');
const doseForm = get('dose-form');
const dialog = get('dose-dialog');
const input = (form, name) => form.elements.namedItem(name);
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const locationUrl = new URL(location.href);
let pairId = locationUrl.searchParams.get('pair') || '';
let invite = new URLSearchParams(locationUrl.hash.slice(1)).get('invite') || '';
let dashboard;
let editing = '';
let selectedDose;
let firebaseSignIn;
let clockOffset = 0;

function status(message, error = false) {
  get('status').textContent = message;
  get('status').classList.toggle('error', error);
}

function node(tag, text = '', style = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = style;
  return element;
}

function button(title, action, style = 'quiet') {
  const element = node('button', title, style);
  element.type = 'button';
  element.addEventListener('click', () => perform(element, action));
  return element;
}

async function perform(element, action, onError = error => status(error.message, true)) {
  element.disabled = true;
  try { await action(); }
  catch (error) { onError(error); }
  finally { element.disabled = false; }
}

async function api(path, method = 'GET', body) {
  const headers = { 'x-app-csrf': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch('/api/' + path, {
    method, headers, credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'The service is unavailable. Try again shortly.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

function dayAt(value, zone = browserZone) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' }).format(value);
}
const timeAt = (value, zone = browserZone) => new Intl.DateTimeFormat(undefined, {
  timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
}).format(value);
const when = value => value ? new Date(value).toLocaleString() : '';
const now = () => Date.now() + clockOffset;
const dateInput = value => new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const quantity = (amount, unit) => amount + ' ' + unit;

function renderSession(signedIn) {
  get('signin').hidden = signedIn;
  get('dashboard').hidden = !signedIn;
  get('logout').hidden = !signedIn;
  get('pairing').hidden = !signedIn || !/^[a-f0-9-]{36}$/.test(pairId);
  get('invitation').hidden = !signedIn || !/^[A-Za-z0-9_-]{43}$/.test(invite);
  get('pair-reference').textContent = pairId.slice(0, 8).toUpperCase();
  if (!signedIn) {
    dashboard = undefined;
    editing = '';
    selectedDose = undefined;
    clockOffset = 0;
    get('headline').textContent = 'Your medication schedule';
    for (const id of ['doses', 'plans', 'alerts', 'guardians', 'push-state', 'patients', 'account-label']) get(id).replaceChildren();
    get('share').hidden = true;
    get('invite-url').value = '';
    get('invite-form').reset();
    scheduleForm.reset();
    doseForm.reset();
    scheduleForm.hidden = true;
    if (dialog.open) dialog.close();
  }
}

async function refresh() {
  try { dashboard = await api('dashboard'); }
  catch (error) {
    if (error.status === 401) { renderSession(false); return; }
    throw error;
  }
  clockOffset = dashboard.now - Date.now();
  get('headline').textContent = dashboard.user.name ? 'Welcome, ' + dashboard.user.name : 'Your medication schedule';
  get('account-label').textContent = dashboard.user.email;
  renderSession(true);
  renderDoses();
  renderSchedules();
  renderCare();
  if (!dashboard.schedulerHealthy) status('Guardian alert checks are currently delayed. Check back shortly.', true);
}

function doseState(dose) {
  if (dose.state === 'taken') return 'Reported taken';
  if (dose.state === 'skipped') return 'Reported skipped';
  if (dose.due > now()) return 'Upcoming';
  return dose.deadline <= now() ? 'Unconfirmed' : 'Due';
}

function renderDoses() {
  const today = dayAt(now());
  const selected = get('day').value || today;
  const atDay = (dose, date) => dayAt(dose.due, dose.snapshot.zone) === date;
  const todays = dashboard.doses.filter(dose => atDay(dose, today));
  get('due-count').textContent = todays.filter(dose => dose.state === 'pending' && dose.due <= now()).length;
  get('taken-count').textContent = todays.filter(dose => dose.state === 'taken').length;
  const items = dashboard.doses.filter(dose => atDay(dose, selected)).map(dose => {
    const med = dose.snapshot;
    const label = doseState(dose);
    const row = node('article', '', 'row');
    row.append(node('h3', med.name),
      node('p', timeAt(dose.due, med.zone) + ' · ' + quantity(med.amount, med.unit) + ' · Label strength ' + med.strength, 'meta'),
      node('span', label, 'badge' + (label === 'Unconfirmed' ? ' late' : '')));
    if (dose.reported) row.append(node('p', (dose.amount ? quantity(dose.amount, med.unit) + ' · ' : '') + when(dose.reported), 'meta'));
    if (med.clockNote) row.append(node('p', med.clockNote, 'meta'));
    if (dose.due <= now()) {
      const actions = node('div', '', 'actions');
      actions.append(button(dose.state === 'pending' ? 'Record dose' : 'Correct report', () => openDose(dose)));
      if (dose.state === 'pending' && dose.deadline > now() && 'speechSynthesis' in window) {
        actions.append(button('Read aloud', () => {
          speechSynthesis.cancel();
          const voices = speechSynthesis.getVoices();
          const voice = voices.find(item => item.localService && item.lang.toLowerCase().startsWith('en'));
          if (!voice) { status('No local English voice is available in this browser.', true); return; }
          const sound = new SpeechSynthesisUtterance('It is time for ' + med.name + '. Your recorded dose is ' + quantity(med.amount, med.unit) + '.');
          sound.voice = voice;
          speechSynthesis.speak(sound);
        }));
      }
      row.append(actions);
    }
    return row;
  });
  get('doses').replaceChildren(...(items.length ? items : [node('p', 'No recorded or scheduled doses for this date.')]));
}

function renderSchedules() {
  const rows = dashboard.schedules.map(plan => {
    const spec = plan.spec;
    const row = node('article', '', 'row');
    row.append(node('h3', spec.name), node('p',
      quantity(spec.amount, spec.unit) + ' · ' + spec.times.join(', ') + ' · ' + spec.zone, 'meta'));
    const actions = node('div', '', 'actions');
    actions.append(button('Edit', () => editSchedule(plan)), button('Stop', async () => {
      if (!confirm('Stop future doses for ' + spec.name + '?')) return;
      await api('schedule/stop', 'POST', { id: plan.id });
      status('Schedule stopped. Reconnect the Android app to update its saved reminders.');
      await refresh();
    }, 'danger'));
    row.append(actions);
    return row;
  });
  get('plans').replaceChildren(...(rows.length ? rows : [node('p', 'No active schedules.')]));
}

function renderCare() {
  get('guardians').replaceChildren(...dashboard.guardians.map(person => {
    const row = node('div', '', 'row');
    row.append(node('p', person.name || person.email), button('Remove access', async () => {
      if (!confirm('Remove this guardian’s access?')) return;
      await api('guardian/remove', 'POST', { id: person.id });
      status('Guardian access removed.');
      await refresh();
    }, 'danger'));
    return row;
  }));
  get('patients').textContent = dashboard.patients.length ? 'Supporting ' +
    dashboard.patients.map(person => person.name || person.email).join(', ') : 'No linked patients.';
  get('push-state').textContent = dashboard.pushRegistered
    ? 'An Android push device is registered. Send a test to check delivery.'
    : 'No Android push device is registered. You can still read alerts here.';
  const unresolved = alert => alert.due && !alert.followup && !['taken', 'cancelled'].includes(alert.state);
  get('alerts-count').textContent = dashboard.alerts.filter(unresolved).length;
  const delivery = { queued: 'Push queued', sending: 'Sending push', accepted: 'Accepted by push service',
    failed: 'Push failed', inbox_only: 'Inbox only', invalid_device: 'Android device needs to reconnect',
    suppressed: 'Push suppressed' };
  const rows = dashboard.alerts.map(alert => {
    const row = node('article', '', 'row');
    const title = !alert.due ? 'Test alert' : alert.state === 'taken' ? 'Intake reported after alert' :
      alert.state === 'skipped' ? 'Dose reported skipped' : 'Dose not confirmed';
    row.append(node('h3', title), node('p', alert.due ?
      (alert.patient_name || 'Patient') + ' · Scheduled ' + when(alert.due) : when(alert.created), 'meta'),
      node('p', delivery[alert.delivery] || alert.delivery, 'meta'));
    if (alert.acknowledged) row.append(node('p', 'Acknowledged ' + when(alert.acknowledged), 'meta'));
    if (alert.followup) row.append(node('p', 'Check-in recorded ' + when(alert.followup), 'meta'));
    const actions = node('div', '', 'actions');
    const ack = async followup => { await api('alert/ack', 'POST', { id: alert.id, followup }); await refresh(); };
    if (!alert.acknowledged) actions.append(button('Acknowledge', () => ack(false)));
    if (unresolved(alert)) actions.append(button('Record check-in', () => ack(true)));
    row.append(actions);
    return row;
  });
  get('alerts').replaceChildren(...(rows.length ? rows : [node('p', 'No guardian alerts.')]));
}

function editSchedule(plan) {
  editing = plan?.id || '';
  scheduleForm.reset();
  const spec = plan?.spec || { zone: browserZone, start: dayAt(now()), grace: 30, days: [0,1,2,3,4,5,6], times: [] };
  for (const field of ['name','strength','amount','unit','zone','start','end','grace']) input(scheduleForm, field).value = spec[field] ?? '';
  input(scheduleForm, 'times').value = spec.times.join(', ');
  get('weekdays').querySelectorAll('input').forEach(box => { box.checked = spec.days.includes(Number(box.value)); });
  get('form-title').textContent = editing ? 'Edit future doses' : 'Add a schedule';
  scheduleForm.hidden = false;
  input(scheduleForm, 'name').focus();
}

function openDose(dose) {
  selectedDose = dose;
  get('dose-error').textContent = '';
  get('dose-dialog-detail').textContent = dose.snapshot.name + ' · ' +
    quantity(dose.snapshot.amount, dose.snapshot.unit) + ' scheduled';
  input(doseForm, 'state').value = dose.state === 'skipped' ? 'skipped' : 'taken';
  input(doseForm, 'amount').value = dose.amount || dose.snapshot.amount;
  input(doseForm, 'reported').value = dateInput(dose.reported || now());
  toggleAmount();
  dialog.showModal();
}

function toggleAmount() {
  const skipped = input(doseForm, 'state').value === 'skipped';
  get('amount-field').hidden = skipped;
  input(doseForm, 'amount').required = !skipped;
}

function submit(event, action, onError) {
  event.preventDefault();
  perform(event.submitter || event.currentTarget.querySelector('button'), action, onError);
}

get('day').value = dayAt(Date.now());
get('day').addEventListener('change', () => { if (dashboard) renderDoses(); });
get('refresh').onclick = () => perform(get('refresh'), async () => { status(''); await refresh(); });
get('new-schedule').onclick = () => editSchedule();
get('cancel-form').onclick = () => { scheduleForm.hidden = true; };
get('close-dialog').onclick = () => dialog.close();
input(doseForm, 'state').addEventListener('change', toggleAmount);

['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].forEach((name, index) => {
  const label = node('label');
  const box = node('input');
  box.type = 'checkbox'; box.name = 'days'; box.value = index;
  label.append(box, document.createTextNode(name));
  get('weekdays').append(label);
});
scheduleForm.onsubmit = event => submit(event, async () => {
  const fields = new FormData(scheduleForm);
  const spec = Object.fromEntries(fields);
  spec.days = fields.getAll('days').map(Number);
  spec.times = spec.times.split(',').map(value => value.trim()).filter(Boolean);
  spec.replaces = editing;
  const result = await api('schedule', 'POST', spec);
  scheduleForm.hidden = true;
  status(result.gaps.length ? 'Review clock-change times with no local occurrence: ' + result.gaps.join(', ') :
    'Schedule saved. Reconnect the Android app to update its saved reminders.');
  await refresh();
});
doseForm.onsubmit = event => submit(event, async () => {
  const data = Object.fromEntries(new FormData(doseForm));
  await api('dose', 'POST', { ...data, id: selectedDose.id, version: selectedDose.version,
    event: crypto.randomUUID(), reported: new Date(data.reported).getTime() });
  dialog.close();
  status('Dose report saved.');
  await refresh();
}, error => { get('dose-error').textContent = error.message; });

get('invite-form').onsubmit = event => submit(event, async () => {
  const email = input(get('invite-form'), 'email').value;
  const result = await api('invite', 'POST', { email });
  get('invite-url').value = result.url;
  get('share').hidden = false;
  status('Invitation created. Share the link directly with your guardian. It expires in two days.');
});
get('copy').onclick = () => perform(get('copy'), async () => {
  await navigator.clipboard.writeText(get('invite-url').value);
  status('Invitation link copied.');
});
get('test-alert').onclick = () => perform(get('test-alert'), async () => {
  await api('alert/test', 'POST', {});
  status('Test alert queued. Check the Android notification and refresh the inbox.');
  await refresh();
});
get('approve').onclick = () => perform(get('approve'), async () => {
  await api('pair/approve', 'POST', { id: pairId });
  pairId = '';
  const clean = new URL(location.href); clean.searchParams.delete('pair');
  history.replaceState(null, '', clean);
  renderSession(true);
  status('Device approved. Return to the Android app to finish signing in.');
});
get('accept').onclick = () => perform(get('accept'), async () => {
  await api('invite/accept', 'POST', { code: invite });
  invite = '';
  history.replaceState(null, '', location.pathname + location.search);
  status('Guardian invitation accepted.');
  await refresh();
});
get('logout').onclick = () => perform(get('logout'), async () => {
  await api('logout', 'POST', {});
  window.speechSynthesis?.cancel();
  renderSession(false);
  status('Signed out.');
});
get('delete-account').onclick = () => perform(get('delete-account'), async () => {
  if (prompt('This permanently deletes the account and its cloud records. Type DELETE to continue.') !== 'DELETE') return;
  await api('account', 'DELETE');
  renderSession(false);
  status('Account deleted.');
});

async function setup() {
  const config = await api('config');
  if (config.firebase.apiKey) {
    const root = 'https://www.gstatic.com/firebasejs/12.5.0/';
    const [{ initializeApp }, auth] = await Promise.all([import(root + 'firebase-app.js'), import(root + 'firebase-auth.js')]);
    const client = auth.initializeAuth(initializeApp(config.firebase), {
      persistence: auth.inMemoryPersistence, popupRedirectResolver: auth.browserPopupRedirectResolver
    });
    firebaseSignIn = async () => {
      const provider = new auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const credential = await auth.signInWithPopup(client, provider);
      try { await api('login', 'POST', { idToken: await credential.user.getIdToken() }); }
      finally { await auth.signOut(client); }
    };
    get('google').disabled = false;
  }
  await refresh();
  if (!firebaseSignIn && !dashboard) status('Google sign-in is waiting for the deployment’s Firebase configuration.');
}
get('google').onclick = () => perform(get('google'), async () => {
  await firebaseSignIn();
  status('Signed in.');
  await refresh();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) refresh().catch(error => status(error.message, true));
});
setInterval(() => {
  if (dashboard && !document.hidden && !dialog.open && scheduleForm.hidden) refresh().catch(() => {});
}, 60000);
setup().catch(error => status(error.message, true));
