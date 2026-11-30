const utf8 = new TextEncoder();
const text = new TextDecoder();
let certs = { keys: new Map(), expires: 0 };
let messaging = { token: '', expires: 0 };

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

export function secret() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hash(value) {
  return base64url(await crypto.subtle.digest('SHA-256', utf8.encode(value)));
}

export async function verifyGoogle(token, project) {
  if (typeof token !== 'string' || token.length > 7500 || !project) throw Error('Invalid sign-in.');
  const sections = token.split('.');
  if (sections.length !== 3) throw Error('Invalid sign-in.');
  const [header, payload, signature] = sections;
  const { alg, kid } = JSON.parse(text.decode(decode(header)));
  const claims = JSON.parse(text.decode(decode(payload)));
  const now = Math.floor(Date.now() / 1000);
  if (alg !== 'RS256' || typeof kid !== 'string' || claims.aud !== project ||
      claims.iss !== 'https://securetoken.google.com/' + project ||
      typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
      !(claims.exp > now) || !(claims.iat <= now) || !(claims.auth_time <= now) ||
      claims.email_verified !== true || typeof claims.email !== 'string' ||
      claims.firebase?.sign_in_provider !== 'google.com') throw Error('Use a verified Google account.');
  if (Date.now() >= certs.expires) {
    const response = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
    if (!response.ok) throw Error('Sign-in is temporarily unavailable.');
    const ttl = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] || '300');
    certs = { keys: new Map((await response.json()).keys.map(key => [key.kid, key])),
      expires: Date.now() + ttl * 1000 };
  }
  const jwk = certs.keys.get(kid);
  if (!jwk) throw Error('Invalid sign-in.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(signature), utf8.encode(header + '.' + payload)))) {
    throw Error('Invalid sign-in.');
  }
  return { id: claims.sub, email: claims.email.toLowerCase(), name: String(claims.name || '').slice(0, 120) };
}

async function messagingToken(account) {
  const now = Math.floor(Date.now() / 1000);
  if (messaging.email === account.client_email && now < messaging.expires) return messaging.token;
  const encode = value => base64url(utf8.encode(JSON.stringify(value)));
  const statement = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  });
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', decode(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8.encode(statement));
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: statement + '.' + base64url(signature) })
  });
  if (!response.ok) throw Error('Messaging authorization failed.');
  const result = await response.json();
  messaging = { email: account.client_email, token: result.access_token, expires: now + result.expires_in - 120 };
  return messaging.token;
}

export async function sendPush(env, token, id, isTest) {
  const account = JSON.parse(env.FCM_SERVICE_ACCOUNT || '{}');
  if (!account.private_key || !account.client_email || !account.project_id) return 'inbox_only';
  const access = await messagingToken(account);
  const response = await fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(account.project_id) + '/messages:send', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' },
    body: JSON.stringify({ message: {
      token,
      notification: { title: isTest ? 'Medication alert test' : 'Medication check-in',
        body: isTest ? 'Your device can receive guardian alerts.' : 'Open the app to review a check-in.' },
      android: { priority: 'HIGH', ttl: '900s', notification: { tag: id, channel_id: 'guardian' } },
      data: { alert_id: id }
    } })
  });
  if (response.ok) return 'accepted';
  const error = await response.json().catch(() => ({}));
  if (error.error?.details?.some(item => item.errorCode === 'UNREGISTERED')) return 'invalid_device';
  throw Error('Push service rejected the request.');
}
