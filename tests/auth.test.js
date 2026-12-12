// Pruebas de identidad y administracion: auth, 2FA, sesiones, auditoria y panel admin.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { loadConfig, ensureDirs } from '../server/config.js';
import { openDb, prepare } from '../server/db.js';
import * as crypto from '../server/crypto.js';
import * as util from '../server/util.js';
import * as auth from '../server/auth.js';
import * as admin from '../server/admin.js';
import * as audit from '../server/audit.js';
import * as ratelimit from '../server/ratelimit.js';

// ---------- Entorno de prueba ----------
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'np-auth-'));
const config = loadConfig({
  dataDir,
  overrides: { tls: { enabled: false }, logToConsole: false, logLevel: 'error' }
});
ensureDirs(config);
const db = openDb(config.paths.dbFile);
crypto.initKeys(config.paths.masterKey);

after(() => {
  try { db.close(); } catch { /* ya cerrada */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* temporales de Windows */ }
});

const now = () => Date.now();
const PASSWORDS = {
  alice: 'ClaveSegura123!',
  admin: 'AdminSegura123!',
  bob: 'BobSegura1234!',
  carol: 'CarolSegura123!'
};

function insertUser({ username, password, isAdmin = false, quotaBytes = 0, displayName = null, email = null, status = 'active' }) {
  const ts = now();
  const res = prepare(db, `
    INSERT INTO users (username, display_name, email, pw_hash, is_admin, status, quota_bytes, used_bytes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(username, displayName, email, crypto.hashPassword(password), isAdmin ? 1 : 0, status, quotaBytes, ts, ts);
  return Number(res.lastInsertRowid);
}

const aliceId = insertUser({ username: 'alice', password: PASSWORDS.alice, displayName: 'Alicia', email: 'alice@example.com' });
const adminId = insertUser({ username: 'admin', password: PASSWORDS.admin, displayName: 'Administradora', isAdmin: true });
const bobId = insertUser({ username: 'bob', password: PASSWORDS.bob });
const carolId = insertUser({ username: 'carol', password: PASSWORDS.carol });

// ---------- Dobles de req/res ----------
function makeRes() {
  const headers = new Map();
  return {
    headers,
    setHeader(name, value) {
      const key = String(name).toLowerCase();
      if (key === 'set-cookie') {
        const prev = headers.get(key);
        const list = prev ? (Array.isArray(prev) ? prev.slice() : [prev]) : [];
        const added = Array.isArray(value) ? value : [value];
        headers.set(key, [...list, ...added]);
      } else {
        headers.set(key, value);
      }
    },
    getHeader(name) {
      return headers.get(String(name).toLowerCase());
    },
    removeHeader(name) {
      headers.delete(String(name).toLowerCase());
    }
  };
}

function makeCtx({
  ip = '127.0.0.1',
  body,
  headers = {},
  cookies = {},
  user = null,
  session = null,
  params = {},
  query = {},
  method = 'POST',
  config: cfg = config,
  db: database = db
} = {}) {
  const reqHeaders = { ...headers };
  let req;
  if (body === undefined) {
    req = Readable.from([]);
  } else {
    const raw = Buffer.from(JSON.stringify(body), 'utf8');
    req = Readable.from([raw]);
    reqHeaders['content-length'] = String(raw.length);
  }
  req.headers = reqHeaders;
  req.socket = { remoteAddress: ip };
  const res = makeRes();
  return {
    req,
    res,
    method,
    path: '/api/test',
    params,
    query,
    cookies,
    ip,
    user,
    session,
    config: cfg,
    db: database,
    services: { auth, admin, audit, ratelimit, crypto, db: database, util, config: cfg },
    log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } }
  };
}

function setCookiesOf(res) {
  const raw = res.getHeader('set-cookie');
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function jarOf(res) {
  const jar = {};
  for (const line of setCookiesOf(res)) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return jar;
}

async function expectError(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.equal(err.code, code, `se esperaba ${code}, se obtuvo ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`Se esperaba un error ${code}`);
}

async function loginUser(username, password, { ip = '127.0.0.1', totpCode } = {}) {
  const body = { username, password };
  if (totpCode !== undefined) body.totpCode = totpCode;
  const ctx = makeCtx({ ip, body });
  const result = await auth.login(ctx);
  return { result, ctx, jar: jarOf(ctx.res) };
}

async function sessionContext(jar, ip = '127.0.0.1') {
  const ctx = makeCtx({ ip, cookies: jar });
  const who = await auth.authenticate(ctx);
  assert.ok(who, 'la sesion deberia autenticar');
  return makeCtx({ ip, user: who.user, session: who.session, cookies: jar });
}

async function loginAndSession(username, password, { ip, totpCode } = {}) {
  const { result, jar } = await loginUser(username, password, { ip, totpCode });
  assert.equal(result.status, 200);
  const ctx = await sessionContext(jar, ip);
  return { result, jar, ctx };
}

function sessionsOf(userId) {
  return prepare(db, 'SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at ASC').all(userId);
}

async function expectSuccessfulLogin(username, password, ip, totpCode) {
  const { result } = await loginUser(username, password, { ip, totpCode });
  return result;
}

// ---------- Rate limit ----------
test('ratelimit: ventana fija, bloqueo, reset y sweep', async () => {
  const key = `prueba:${now()}:${Math.random()}`;
  assert.deepEqual(ratelimit.hit(key, 2, 60_000).allowed, true);
  assert.deepEqual(ratelimit.hit(key, 2, 60_000).allowed, true);
  const blocked = ratelimit.hit(key, 2, 60_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60);
  ratelimit.reset(key);
  assert.equal(ratelimit.hit(key, 1, 60_000).allowed, true);

  const shortKey = `${key}:sweep`;
  assert.equal(ratelimit.hit(shortKey, 1, 1).allowed, true);
  assert.equal(ratelimit.hit(shortKey, 1, 1).allowed, false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  ratelimit.sweep();
  assert.equal(ratelimit.hit(shortKey, 1, 60_000).allowed, true);
});

// ---------- Login y sesiones ----------
test('login correcto: cookie HttpOnly/SameSite/Path, CSRF y authenticate (cookie y Bearer)', async () => {
  const ip = '10.1.0.1';
  const { result, ctx, jar } = await loginUser('alice', PASSWORDS.alice, { ip });
  assert.equal(result.status, 200);
  assert.equal(result.json.user.username, 'alice');
  assert.equal(result.json.user.displayName, 'Alicia');
  assert.equal(result.json.user.isAdmin, false);
  assert.equal(result.json.user.email, 'alice@example.com');
  assert.equal(result.json.user.pw_hash, undefined, 'no debe exponer el hash');
  assert.equal(result.json.user.totp_secret_enc, undefined);
  assert.equal(typeof result.json.csrf, 'string');
  assert.ok(result.json.csrf.length >= 20);

  const rawCookie = setCookiesOf(ctx.res);
  assert.equal(rawCookie.length, 1);
  const line = rawCookie[0];
  assert.match(line, /^np_session=/);
  assert.match(line, /; HttpOnly/);
  assert.match(line, /SameSite=Strict/);
  assert.match(line, /Path=\//);
  assert.match(line, /Max-Age=43200/);
  assert.ok(!/(^|; )Secure/.test(line), 'con TLS desactivado la cookie no debe ser Secure');
  const token = jar.np_session;
  assert.ok(token && token.length > 30);

  const row = prepare(db, 'SELECT * FROM sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(aliceId);
  assert.equal(row.kind, 'web');
  assert.equal(row.id, crypto.sha256Hex(token));
  assert.equal(row.csrf, result.json.csrf);
  assert.ok(row.expires_at > now() + 11 * 60 * 60 * 1000);
  assert.equal(row.revoked_at, null);

  // authenticate por cookie (parseando cabecera como hace el servidor)
  const header = `np_session=${encodeURIComponent(token)}`;
  const cookieWho = await auth.authenticate(makeCtx({ ip, cookies: util.parseCookies(header) }));
  assert.ok(cookieWho);
  assert.equal(cookieWho.user.id, aliceId);
  assert.equal(cookieWho.session.kind, 'web');
  assert.equal(cookieWho.session.csrf, result.json.csrf);

  // authenticate por Authorization: Bearer
  const bearerWho = await auth.authenticate(makeCtx({ ip, headers: { authorization: `Bearer ${token}` } }));
  assert.ok(bearerWho);
  assert.equal(bearerWho.user.id, aliceId);

  // token invalido / cookie ausente -> null
  assert.equal(await auth.authenticate(makeCtx({ ip })), null);
  assert.equal(await auth.authenticate(makeCtx({ ip, cookies: { np_session: 'token-falso' } })), null);

  // last_seen se actualiza como maximo una vez por minuto
  prepare(db, 'UPDATE sessions SET last_seen = ? WHERE id = ?').run(now() - 120_000, row.id);
  assert.ok(await auth.authenticate(makeCtx({ ip, cookies: { np_session: token } })));
  const touched = prepare(db, 'SELECT last_seen FROM sessions WHERE id = ?').get(row.id);
  assert.ok(touched.last_seen > now() - 5_000, 'last_seen deberia refrescarse');
  const seenValue = touched.last_seen;
  assert.ok(await auth.authenticate(makeCtx({ ip, cookies: { np_session: token } })));
  assert.equal(prepare(db, 'SELECT last_seen FROM sessions WHERE id = ?').get(row.id).last_seen, seenValue);

  // la auditoria no contiene contrasenas ni tokens
  const auditDump = JSON.stringify(prepare(db, 'SELECT * FROM audit').all());
  assert.ok(!auditDump.includes(PASSWORDS.alice));
  assert.ok(!auditDump.includes(token));
});

test('login incorrecto responde igual para usuario inexistente y contrasena mala', async () => {
  const ip = '10.1.0.2';
  const before = sessionsOf(aliceId).length;
  const badPassword = await expectError(auth.login(makeCtx({ ip, body: { username: 'alice', password: 'ClaveEquivocada123!' } })), 'UNAUTHORIZED');
  assert.equal(badPassword.status, 401);
  const noUser = await expectError(auth.login(makeCtx({ ip, body: { username: 'noexiste', password: 'ClaveEquivocada123!' } })), 'UNAUTHORIZED');
  assert.equal(noUser.status, 401);
  assert.equal(badPassword.message, noUser.message, 'no debe filtrar si el usuario existe');
  assert.equal(sessionsOf(aliceId).length, before, 'no debe crear sesion');

  // validaciones del cuerpo sin perder la misma respuesta
  await expectError(auth.login(makeCtx({ ip, body: { username: '', password: '' } })), 'UNAUTHORIZED');

  const actions = prepare(db, "SELECT action FROM audit WHERE action IN ('login.fail')").all();
  assert.ok(actions.length >= 2);
});

test('bloqueo de 15 minutos tras 5 fallos y desbloqueo al expirar', async () => {
  const ip = '10.1.0.3';
  for (let i = 1; i <= 4; i += 1) {
    await expectError(auth.login(makeCtx({ ip, body: { username: 'bob', password: 'ClaveIncorrecta123!' } })), 'UNAUTHORIZED');
  }
  const locked = await expectError(
    auth.login(makeCtx({ ip, body: { username: 'bob', password: 'ClaveIncorrecta123!' } })),
    'LOCKED'
  );
  assert.equal(locked.status, 423);

  const lockedRow = prepare(db, 'SELECT failed_logins, locked_until FROM users WHERE id = ?').get(bobId);
  assert.equal(lockedRow.failed_logins, 0);
  assert.ok(lockedRow.locked_until > now());

  // incluso con la contrasena correcta sigue bloqueada
  await expectError(auth.login(makeCtx({ ip, body: { username: 'bob', password: PASSWORDS.bob } })), 'LOCKED');
  assert.equal(prepare(db, "SELECT COUNT(*) AS c FROM audit WHERE action = 'login.locked'").get().c >= 2, true);

  // al expirar el bloqueo puede entrar
  prepare(db, 'UPDATE users SET locked_until = ? WHERE id = ?').run(now() - 1, bobId);
  const ok = await expectSuccessfulLogin('bob', PASSWORDS.bob, '10.1.0.4');
  assert.equal(ok.status, 200);
  const counters = prepare(db, 'SELECT failed_logins, locked_until FROM users WHERE id = ?').get(bobId);
  assert.equal(counters.failed_logins, 0);
  assert.equal(counters.locked_until, null);
});

test('me devuelve el usuario publico y el CSRF de la sesion', async () => {
  const ip = '10.1.0.5';
  const { result, ctx } = await loginAndSession('alice', PASSWORDS.alice, { ip });
  const me = await auth.me(ctx);
  assert.equal(me.status, 200);
  assert.equal(me.json.user.id, aliceId);
  assert.equal(me.json.csrf, result.json.csrf);
  assert.equal(me.json.user.quotaBytes, 0);
  assert.equal(me.json.user.totpEnabled, false);
  assert.equal(typeof me.json.user.createdAt, 'number');
});

test('changePassword verifica la actual, valida la nueva y revoca las demas sesiones', async () => {
  const first = await loginAndSession('alice', PASSWORDS.alice, { ip: '10.1.0.10' });
  const second = await loginAndSession('alice', PASSWORDS.alice, { ip: '10.1.0.11' });

  await expectError(
    auth.changePassword(makeCtx({ ip: '10.1.0.10', user: first.ctx.user, session: first.ctx.session, body: { currentPassword: 'MalaActual123!', newPassword: 'NuevaClave456!' } })),
    'UNAUTHORIZED'
  );
  await expectError(
    auth.changePassword(makeCtx({ ip: '10.1.0.10', user: first.ctx.user, session: first.ctx.session, body: { currentPassword: PASSWORDS.alice, newPassword: 'corta' } })),
    'BAD_REQUEST'
  );

  const newPassword = 'NuevaClaveAlfa456!';
  const changed = await auth.changePassword(makeCtx({
    ip: '10.1.0.10',
    user: first.ctx.user,
    session: first.ctx.session,
    body: { currentPassword: PASSWORDS.alice, newPassword }
  }));
  assert.equal(changed.status, 204);
  assert.equal(changed.noContent, true);

  // la sesion actual sigue viva; la otra quedo revocada
  assert.ok(await auth.authenticate(makeCtx({ ip: '10.1.0.10', cookies: first.jar })));
  assert.equal(await auth.authenticate(makeCtx({ ip: '10.1.0.11', cookies: second.jar })), null);

  // la contrasena anterior ya no sirve y la nueva si
  await expectError(auth.login(makeCtx({ ip: '10.1.0.12', body: { username: 'alice', password: PASSWORDS.alice } })), 'UNAUTHORIZED');
  const relogin = await expectSuccessfulLogin('alice', newPassword, '10.1.0.13');
  assert.equal(relogin.status, 200);

  // listSessions y revokeSession (solo propias)
  const third = await loginAndSession('alice', newPassword, { ip: '10.1.0.14' });
  const listed = await auth.listSessions(makeCtx({ ip: '10.1.0.13', user: first.ctx.user, session: first.ctx.session }));
  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.json.sessions));
  assert.ok(listed.json.sessions.length >= 2);
  const current = listed.json.sessions.filter((s) => s.current);
  assert.equal(current.length, 1);
  assert.equal(current[0].id, first.ctx.session.id);
  for (const s of listed.json.sessions) {
    assert.ok(s.id && s.kind && typeof s.createdAt === 'number' && typeof s.lastSeen === 'number');
  }

  const thirdSession = sessionsOf(aliceId).find((s) => s.revoked_at === null && s.id !== first.ctx.session.id && s.id !== third.ctx.session.id);
  assert.ok(thirdSession, 'deberia existir una tercera sesion');
  const revoked = await auth.revokeSession(makeCtx({
    ip: '10.1.0.13',
    user: first.ctx.user,
    session: first.ctx.session,
    params: { id: thirdSession.id }
  }));
  assert.equal(revoked.status, 204);
  assert.ok(prepare(db, 'SELECT revoked_at FROM sessions WHERE id = ?').get(thirdSession.id).revoked_at, 'revoked_at debe estar marcado');

  // una sesion ajena no se puede revocar
  const bobSession = sessionsOf(bobId)[0];
  await expectError(auth.revokeSession(makeCtx({
    ip: '10.1.0.13',
    user: first.ctx.user,
    session: first.ctx.session,
    params: { id: bobSession.id }
  })), 'NOT_FOUND');

  PASSWORDS.alice = newPassword;
});

test('logout revoca la sesion y borra la cookie', async () => {
  const { ctx, jar } = await loginAndSession('alice', PASSWORDS.alice, { ip: '10.1.0.15' });
  const result = await auth.logout(ctx);
  assert.equal(result.status, 204);
  assert.equal(await auth.authenticate(makeCtx({ ip: '10.1.0.15', cookies: jar })), null);
  const raw = setCookiesOf(ctx.res).join('\n');
  assert.match(raw, /np_session=;.*Max-Age=0/);
});

// ---------- 2FA ----------
test('2FA: setup, enable, login TOTP, anti-replay, codigo de recuperacion y disable', async () => {
  const ip = '10.1.0.20';
  const { ctx: carolCtx } = await loginAndSession('carol', PASSWORDS.carol, { ip });

  const setup = await auth.setup2fa(makeCtx({ ip, user: carolCtx.user, session: carolCtx.session }));
  assert.equal(setup.status, 200);
  const { secret, otpauthUrl, recoveryCodes } = setup.json;
  assert.match(secret, /^[A-Z2-7]+$/);
  assert.ok(otpauthUrl.startsWith('otpauth://totp/'));
  assert.equal(recoveryCodes.length, 10);
  for (const code of recoveryCodes) assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

  const stored = prepare(db, 'SELECT totp_secret_enc, totp_enabled, recovery_codes FROM users WHERE id = ?').get(carolId);
  assert.equal(stored.totp_enabled, 0);
  assert.ok(stored.totp_secret_enc && !stored.totp_secret_enc.includes(secret), 'el secreto debe estar cifrado');
  const storedHashes = JSON.parse(stored.recovery_codes);
  assert.equal(storedHashes.length, 10);
  assert.ok(!storedHashes.includes(recoveryCodes[0]), 'solo se guardan los HMAC');
  assert.equal(storedHashes[0], crypto.recoveryHash(recoveryCodes[0]));

  await expectError(
    auth.enable2fa(makeCtx({ ip, user: carolCtx.user, session: carolCtx.session, body: { code: 'abcdef' } })),
    'UNAUTHORIZED'
  );
  const enable = await auth.enable2fa(makeCtx({ ip, user: carolCtx.user, session: carolCtx.session, body: { code: crypto.totpCode(secret) } }));
  assert.equal(enable.status, 204);
  assert.equal(prepare(db, 'SELECT totp_enabled FROM users WHERE id = ?').get(carolId).totp_enabled, 1);

  // sin codigo -> 401 con codigo 2FA_REQUIRED
  const missing = await loginUser('carol', PASSWORDS.carol, { ip: '10.1.0.21' });
  assert.equal(missing.result.status, 401);
  assert.equal(missing.result.json.error.code, '2FA_REQUIRED');

  // codigo invalido -> UNAUTHORIZED
  await expectError(auth.login(makeCtx({ ip: '10.1.0.22', body: { username: 'carol', password: PASSWORDS.carol, totpCode: 'abcdef' } })), 'UNAUTHORIZED');

  // codigo TOTP del siguiente paso -> login correcto
  const nextCode = crypto.totpCode(secret, now() + 30_000);
  const okLogin = await expectSuccessfulLogin('carol', PASSWORDS.carol, '10.1.0.23', nextCode);
  assert.equal(okLogin.status, 200);
  assert.equal(okLogin.json.user.totpEnabled, true);

  // anti-replay: el mismo codigo ya no vale
  await expectError(auth.login(makeCtx({ ip: '10.1.0.23', body: { username: 'carol', password: PASSWORDS.carol, totpCode: nextCode } })), 'UNAUTHORIZED');

  // codigo de recuperacion: funciona una sola vez
  const recovery = await expectSuccessfulLogin('carol', PASSWORDS.carol, '10.1.0.24', recoveryCodes[0]);
  assert.equal(recovery.status, 200);
  await expectError(auth.login(makeCtx({ ip: '10.1.0.24', body: { username: 'carol', password: PASSWORDS.carol, totpCode: recoveryCodes[0] } })), 'UNAUTHORIZED');
  assert.equal(JSON.parse(prepare(db, 'SELECT recovery_codes FROM users WHERE id = ?').get(carolId).recovery_codes).length, 9);

  // disable con contrasena: limpia secreto y codigos
  const recoveryJar = jarOf((await loginUser('carol', PASSWORDS.carol, { ip: '10.1.0.24', totpCode: recoveryCodes[1] })).ctx.res);
  const third = await loginUser('carol', PASSWORDS.carol, { ip: '10.1.0.25', totpCode: recoveryCodes[2] });
  assert.equal(third.result.status, 200);
  const carolSess = await sessionContext(third.jar, '10.1.0.25');
  await expectError(auth.disable2fa(makeCtx({ ip: '10.1.0.25', user: carolSess.user, session: carolSess.session, body: { password: 'MalaClave123!' } })), 'UNAUTHORIZED');
  const disabled = await auth.disable2fa(makeCtx({ ip: '10.1.0.25', user: carolSess.user, session: carolSess.session, body: { password: PASSWORDS.carol } }));
  assert.equal(disabled.status, 204);
  const cleared = prepare(db, 'SELECT totp_secret_enc, totp_enabled, recovery_codes, totp_last_step FROM users WHERE id = ?').get(carolId);
  assert.equal(cleared.totp_secret_enc, null);
  assert.equal(cleared.totp_enabled, 0);
  assert.equal(cleared.recovery_codes, null);
  assert.equal(cleared.totp_last_step, null);

  // ya sin 2FA el login no pide codigo
  const plain = await expectSuccessfulLogin('carol', PASSWORDS.carol, '10.1.0.26');
  assert.equal(plain.status, 200);
  assert.ok(recoveryJar.np_session);
});

test('loginToken emite un token Bearer de tipo api sin cookie', async () => {
  const ip = '10.1.0.30';
  const ctx = makeCtx({ ip, body: { username: 'alice', password: PASSWORDS.alice } });
  const result = await auth.loginToken(ctx);
  assert.equal(result.status, 200);
  assert.equal(typeof result.json.token, 'string');
  assert.ok(result.json.token.length > 30);
  assert.ok(result.json.expiresAt > now() + 60 * 24 * 60 * 60 * 1000);
  assert.equal(result.json.user.username, 'alice');
  assert.equal(setCookiesOf(ctx.res).length, 0, 'el token no debe usar cookie');

  const who = await auth.authenticate(makeCtx({ ip, headers: { authorization: `Bearer ${result.json.token}` } }));
  assert.ok(who);
  assert.equal(who.session.kind, 'api');
  assert.equal(prepare(db, 'SELECT kind FROM sessions WHERE id = ?').get(crypto.sha256Hex(result.json.token)).kind, 'api');

  const badCtx = makeCtx({ ip: '10.1.0.31', body: { username: 'alice', password: 'ClaveMala123!' } });
  await expectError(auth.loginToken(badCtx), 'UNAUTHORIZED');

  // 2FA tambien aplica al login por token
  prepare(db, 'UPDATE users SET totp_enabled = 1, totp_secret_enc = ? WHERE id = ?')
    .run(crypto.encryptMeta(crypto.generateTotpSecret(), 'np-totp-v1'), carolId);
  const carolToken = makeCtx({ ip: '10.1.0.32', body: { username: 'carol', password: PASSWORDS.carol } });
  const need = await auth.loginToken(carolToken);
  assert.equal(need.status, 401);
  assert.equal(need.json.error.code, '2FA_REQUIRED');
  prepare(db, 'UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL WHERE id = ?').run(carolId);
});

test('register solo funciona con registrationEnabled', async () => {
  const ip = '10.1.0.35';
  await expectError(
    auth.register(makeCtx({ ip, body: { username: 'nuevo.user', password: 'NuevaClave123!' } })),
    'FORBIDDEN'
  );

  const enabledConfig = loadConfig({
    dataDir,
    overrides: { tls: { enabled: false }, registrationEnabled: true, logToConsole: false, logLevel: 'error' }
  });
  const ctx = makeCtx({ ip, body: { username: 'nuevo.user', password: 'NuevaClave123!', displayName: 'Nuevo', email: 'nuevo@example.com' }, config: enabledConfig });
  const result = await auth.register(ctx);
  assert.equal(result.status, 201);
  assert.equal(result.json.user.username, 'nuevo.user');
  assert.equal(result.json.user.isAdmin, false);
  assert.equal(typeof result.json.csrf, 'string');
  const jar = jarOf(ctx.res);
  assert.ok(jar.np_session);
  const who = await auth.authenticate(makeCtx({ ip, cookies: jar }));
  assert.ok(who);
  assert.equal(who.user.username, 'nuevo.user');
  assert.equal(prepare(db, "SELECT action FROM audit WHERE action = 'register'").get().action, 'register');

  // duplicado y contrasena debil
  await expectError(
    auth.register(makeCtx({ ip: '10.1.0.36', body: { username: 'nuevo.user', password: 'NuevaClave123!' }, config: enabledConfig })),
    'CONFLICT'
  );
  await expectError(
    auth.register(makeCtx({ ip: '10.1.0.36', body: { username: 'otro.user', password: 'corta' }, config: enabledConfig })),
    'BAD_REQUEST'
  );
});

// ---------- Administracion ----------
test('admin: CRUD de usuarios, cuotas, protecciones, estadisticas y auditoria', async () => {
  const ip = '10.1.0.40';
  const adminSession = await loginAndSession('admin', PASSWORDS.admin, { ip });

  const users = await admin.listUsers(makeCtx({ ip, user: adminSession.ctx.user, session: adminSession.ctx.session }));
  assert.equal(users.status, 200);
  assert.ok(users.json.users.length >= 4);
  const adminEntry = users.json.users.find((u) => u.id === adminId);
  assert.equal(adminEntry.isAdmin, true);
  assert.equal(typeof adminEntry.quotaBytes, 'number');

  // sin permisos -> FORBIDDEN
  const aliceSession = await loginAndSession('alice', PASSWORDS.alice, { ip: '10.1.0.41' });
  await expectError(admin.listUsers(makeCtx({ ip: '10.1.0.41', user: aliceSession.ctx.user, session: aliceSession.ctx.session })), 'FORBIDDEN');
  await expectError(admin.createUser(makeCtx({ ip: '10.1.0.41', user: aliceSession.ctx.user, session: aliceSession.ctx.session, body: { username: 'x.user', password: 'XClave12345!' } })), 'FORBIDDEN');

  // crear usuario
  const created = await admin.createUser(makeCtx({
    ip,
    user: adminSession.ctx.user,
    session: adminSession.ctx.session,
    body: { username: 'empleado', password: 'Empleado1234!', displayName: 'Empleado', email: 'empleado@example.com', quotaBytes: 5000 }
  }));
  assert.equal(created.status, 201);
  const empleadoId = created.json.user.id;
  assert.equal(created.json.user.username, 'empleado');
  assert.equal(created.json.user.quotaBytes, 5000);
  assert.equal(created.json.user.isAdmin, false);

  await expectError(admin.createUser(makeCtx({
    ip,
    user: adminSession.ctx.user,
    session: adminSession.ctx.session,
    body: { username: 'empleado', password: 'Empleado1234!' }
  })), 'CONFLICT');
  await expectError(admin.createUser(makeCtx({
    ip,
    user: adminSession.ctx.user,
    session: adminSession.ctx.session,
    body: { username: 'mal user', password: 'Empleado1234!' }
  })), 'BAD_REQUEST');

  // actualizar usuario
  const updated = await admin.updateUser(makeCtx({
    ip,
    user: adminSession.ctx.user,
    session: adminSession.ctx.session,
    params: { id: String(empleadoId) },
    body: { displayName: 'Empleado Dos', quotaBytes: 9000, email: 'empleado2@example.com' }
  }));
  assert.equal(updated.status, 200);
  assert.equal(updated.json.user.displayName, 'Empleado Dos');
  assert.equal(updated.json.user.quotaBytes, 9000);
  assert.equal(updated.json.user.email, 'empleado2@example.com');
  assert.equal(prepare(db, 'SELECT display_name FROM users WHERE id = ?').get(empleadoId).display_name, 'Empleado Dos');

  // protecciones del propio administrador
  await expectError(admin.updateUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(adminId) }, body: { isAdmin: false }
  })), 'FORBIDDEN');
  await expectError(admin.updateUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(adminId) }, body: { status: 'disabled' }
  })), 'FORBIDDEN');
  await expectError(admin.deleteUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(adminId) }
  })), 'FORBIDDEN');

  // estado invalido y usuario inexistente
  await expectError(admin.updateUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(empleadoId) }, body: { status: 'raro' }
  })), 'BAD_REQUEST');
  await expectError(admin.updateUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: '99999' }, body: { quotaBytes: 1 }
  })), 'NOT_FOUND');

  // deshabilitar por updateUser revoca sesiones
  const empleadoSession = await loginAndSession('empleado', 'Empleado1234!', { ip: '10.1.0.42' });
  const disabled = await admin.updateUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(empleadoId) }, body: { status: 'disabled' }
  }));
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.user.status, 'disabled');
  assert.equal(await auth.authenticate(makeCtx({ ip: '10.1.0.42', cookies: empleadoSession.jar })), null);
  await expectError(auth.login(makeCtx({ ip: '10.1.0.43', body: { username: 'empleado', password: 'Empleado1234!' } })), 'UNAUTHORIZED');

  // deleteUser = deshabilitar + revocar sesiones
  const borrable = await admin.createUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, body: { username: 'borrable', password: 'Borrable1234!' }
  }));
  const borrableSession = await loginAndSession('borrable', 'Borrable1234!', { ip: '10.1.0.44' });
  const deleted = await admin.deleteUser(makeCtx({
    ip, user: adminSession.ctx.user, session: adminSession.ctx.session, params: { id: String(borrable.json.user.id) }
  }));
  assert.equal(deleted.status, 204);
  assert.equal(prepare(db, 'SELECT status FROM users WHERE id = ?').get(borrable.json.user.id).status, 'disabled');
  assert.equal(await auth.authenticate(makeCtx({ ip: '10.1.0.44', cookies: borrableSession.jar })), null);

  // estadisticas
  const stats = await admin.stats(makeCtx({ ip, user: adminSession.ctx.user, session: adminSession.ctx.session }));
  assert.equal(stats.status, 200);
  for (const key of ['users', 'files', 'folders', 'bytesUsed', 'shares', 'diskFree', 'diskTotal', 'uptimeSec']) {
    assert.equal(typeof stats.json[key], 'number', `stats.${key} debe ser numerico`);
  }
  assert.ok(stats.json.users >= 5);
  assert.ok(stats.json.diskTotal > 0);
  assert.ok(stats.json.uptimeSec >= 0);

  // auditoria
  const listed = await admin.listAudit(makeCtx({ ip, user: adminSession.ctx.user, session: adminSession.ctx.session, query: { limit: '5', offset: '0' } }));
  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.json.entries));
  assert.ok(listed.json.entries.length <= 5);
  assert.ok(listed.json.total >= listed.json.entries.length);
  if (listed.json.entries.length > 1) {
    assert.ok(listed.json.entries[0].id > listed.json.entries[1].id, 'orden descendente por id');
  }
  const verified = await admin.verifyAudit(makeCtx({ ip, user: adminSession.ctx.user, session: adminSession.ctx.session }));
  assert.equal(verified.status, 200);
  assert.equal(verified.json.ok, true);
  assert.equal(verified.json.brokenAt, null);
  assert.ok(verified.json.checked > 0);
});

// ---------- Auditoria ----------
test('audit: log encadenado, list y verify detecta manipulacion', async () => {
  const entry = audit.log(db, {
    userId: aliceId,
    username: 'alice',
    ip: '127.0.0.1',
    action: 'test.audit',
    target: 'prueba',
    detail: { z: 1, a: 'texto', lista: [1, 2] }
  });
  assert.ok(Number.isInteger(entry.id) && entry.id > 0);
  assert.equal(entry.action, 'test.audit');
  assert.equal(typeof entry.hmac, 'string');
  assert.equal(entry.hmac.length, 64);
  assert.equal(typeof entry.prevHmac, 'string');

  const listed = audit.list(db, { limit: 10, offset: 0 });
  assert.equal(listed.entries[0].id, entry.id);
  assert.equal(typeof listed.total, 'number');
  const total = prepare(db, 'SELECT COUNT(*) AS c FROM audit').get().c;
  assert.equal(listed.total, total);

  const before = audit.verify(db);
  assert.equal(before.ok, true);
  assert.equal(before.brokenAt, null);
  assert.equal(before.checked, total);

  // manipular el detalle de una fila rompe la cadena en esa fila
  prepare(db, "UPDATE audit SET target = 'manipulado' WHERE id = ?").run(entry.id);
  const broken = audit.verify(db);
  assert.equal(broken.ok, false);
  assert.equal(broken.brokenAt, entry.id);

  // restaurar el valor original vuelve a dejar la cadena valida
  prepare(db, "UPDATE audit SET target = 'prueba' WHERE id = ?").run(entry.id);
  assert.equal(audit.verify(db).ok, true);

  // alterar el hmac de una fila intermedia tambien se detecta
  const middle = prepare(db, 'SELECT id FROM audit ORDER BY id ASC LIMIT 1 OFFSET 2').get();
  assert.ok(middle);
  prepare(db, "UPDATE audit SET hmac = 'deadbeef' WHERE id = ?").run(middle.id);
  const tampered = audit.verify(db);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.brokenAt, middle.id);
  // (se deja sin restaurar: es la ultima prueba)
});
