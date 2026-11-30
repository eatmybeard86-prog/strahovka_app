'use strict';
// Скриня — облік надходжень і витрат роти.
// Дані: PostgreSQL (DATABASE_URL, напр. безкоштовна база Neon) або вбудований SQLite (Node.js 22.5+).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { openDatabase } = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATABASE_URL = process.env.DATABASE_URL || '';
// Автоматичний вихід після стількох хвилин без дій (і на сайті, і в застосунку Android).
const IDLE_MINUTES = Number(process.env.IDLE_MINUTES) || 5;
const IDLE_MS = IDLE_MINUTES * 60000;
// Сторінка повідомляє про дії не частіше ніж раз на 30–40 с, тож сервер дає невеликий запас,
// щоб не викинути людину раніше за таймер на сторінці. Точно о 5 хв виходить сама сторінка.
const SESSION_IDLE_MS = IDLE_MS + 45000;
// Сам строк сесії стежить сервер; кукі лише зберігає токен (не довше доби).
const COOKIE_MAX_AGE = 86400;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Перший адміністратор створюється з цих змінних, якщо в базі ще немає користувачів.
const ADMIN_LOGIN = (process.env.ADMIN_LOGIN || 'admin').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.APP_PASSWORD || '';

const ROLES = { admin: 'Адміністратор', editor: 'Редактор', viewer: 'Лише перегляд' };
const ACCOUNT_KINDS = { cash: 'Готівка', cashless: 'Безготівка' };
const DEFAULT_ACCOUNTS = [['Каса', 'cash'], ['Банківський рахунок', 'cashless']];
// Фото чеків: сторінка стискає їх до ~100–250 КБ; сервер приймає щонайбільше 1 МБ на фото.
const MAX_RECEIPTS = 5;
const MAX_RECEIPT_BYTES = 1024 * 1024;
const RECEIPT_MIME = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
const DEFAULT_CATEGORIES = [
  'Пальне та мастила', 'Харчування', 'Ремонт техніки', 'Засоби зв’язку',
  'Медицина', 'Спорядження та обмундирування', 'Фортифікація та будматеріали',
  'Дрони та комплектуючі', 'Інше',
];

// ---------- База і SOS-режим ----------
// Після входу з SOS-паролем увесь запит працює з окремою базою-приманкою в пам'яті:
// вона виглядає як звичайна (категорії, рахунки, операції), але справжніх даних там немає,
// і змінити справжні дані з такої сесії неможливо. Вибір бази — через AsyncLocalStorage.
let realDb; // встановлюється в init()
let decoyDb = null;
const ctx = new AsyncLocalStorage();
const curDb = () => ctx.getStore()?.db || realDb;
const isDecoy = () => Boolean(ctx.getStore()?.decoy);
const db = {
  get kind() { return curDb().kind; },
  get like() { return curDb().like; },
  all: (...a) => curDb().all(...a),
  get: (...a) => curDb().get(...a),
  run: (...a) => curDb().run(...a),
  close: () => realDb.close(),
};
const nowText = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// ---------- Паролі ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(password, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
// Для неіснуючого логіна теж рахуємо хеш, щоб час відповіді не видавав, чи є такий користувач.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

// ---------- Ініціалізація ----------
async function init() {
  realDb = await openDatabase({ databaseUrl: DATABASE_URL, dataDir: DATA_DIR });
  decoyDb = null;
  if ((await db.get('SELECT COUNT(*) AS n FROM categories')).n === 0) {
    for (const name of DEFAULT_CATEGORIES) await db.run('INSERT INTO categories (name) VALUES ($1)', [name]);
  }
  if ((await db.get('SELECT COUNT(*) AS n FROM accounts')).n === 0) {
    for (const [name, kind] of DEFAULT_ACCOUNTS) await db.run('INSERT INTO accounts (name, kind) VALUES ($1, $2)', [name, kind]);
  }
  if ((await db.get('SELECT COUNT(*) AS n FROM users')).n === 0) {
    if (!ADMIN_PASSWORD) {
      throw new Error('Користувачів ще немає. Задайте пароль першого адміністратора в ADMIN_PASSWORD.');
    }
    await db.run("INSERT INTO users (login, name, role, password_hash) VALUES ($1, 'Адміністратор', 'admin', $2)",
      [ADMIN_LOGIN, hashPassword(ADMIN_PASSWORD)]);
    console.log(`Створено адміністратора з логіном «${ADMIN_LOGIN}».`);
  }
  // Сесії, видані з довшим строком (до автовиходу), закриваємо: далі всі живуть лише IDLE_MINUTES без дій.
  for (const t of ['sessions', 'sos_sessions']) {
    await realDb.run(`DELETE FROM ${t} WHERE expires_at > $1`, [Date.now() + SESSION_IDLE_MS + 60000]);
  }
  return db;
}

// ---------- SOS-пароль і база-приманка ----------
async function sosHash() {
  return (await realDb.get("SELECT value FROM settings WHERE key = 'sos_password'"))?.value || '';
}
// Кілька скромних витрат на продукти й пальне; надходження покривають їх рівно, тож баланс 0.
const DECOY_EXPENSES = [
  [40, 'Харчування', 'АТБ', 'Продукти', 1000, 'Коваленко'],
  [33, 'Пальне та мастила', 'АЗС ОККО', 'Дизпаливо', 5000, 'Мельник'],
  [21, 'Харчування', 'АТБ', 'Продукти', 1000, 'Коваленко'],
  [12, 'Пальне та мастила', 'АЗС WOG', 'Бензин', 1000, 'Мельник'],
  [5, 'Харчування', 'Сільпо', 'Продукти', 5000, 'Коваленко'],
];
async function decoyDatabase() {
  if (decoyDb) return decoyDb;
  const d = await openDatabase({ memory: true });
  for (const name of DEFAULT_CATEGORIES) await d.run('INSERT INTO categories (name) VALUES ($1)', [name]);
  for (const [name, kind] of DEFAULT_ACCOUNTS) await d.run('INSERT INTO accounts (name, kind) VALUES ($1, $2)', [name, kind]);
  const cats = Object.fromEntries((await d.all('SELECT id, name FROM categories')).map((c) => [c.name, c.id]));
  const cash = (await d.get("SELECT id FROM accounts WHERE kind = 'cash' ORDER BY id")).id;
  const day = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  const rows = [];
  // Перед кожною витратою — надходження на ту саму суму в ту саму категорію.
  for (const [ago, cat, cp, desc, hrn, who] of DECOY_EXPENSES) {
    rows.push([day(ago + 1), 'income', hrn * 100, cats[cat], cash, 'Збір в особового складу', '', '']);
    rows.push([day(ago), 'expense', hrn * 100, cats[cat], cash, cp, who, desc]);
  }
  for (const r of rows) {
    await d.run(`INSERT INTO transactions (date, type, amount, category_id, account_id, counterparty, spent_by, description,
      created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`, [...r, `${r[0]} 12:00:00`]);
  }
  decoyDb = d;
  return d;
}
// Користувач-двійник у приманці: той самий логін і ім'я, що в справжнього адміністратора.
async function decoyUser(d, login) {
  let u = await d.get('SELECT id, login, name, role FROM users WHERE login = $1', [login]);
  if (!u) {
    const real = await realDb.get('SELECT login, name FROM users WHERE login = $1', [login]);
    if (!real) return null;
    u = await d.get("INSERT INTO users (login, name, role, password_hash) VALUES ($1, $2, 'admin', $3) RETURNING id, login, name, role",
      [real.login, real.name, (await sosHash()) || DUMMY_HASH]);
    await d.run('UPDATE transactions SET created_by = COALESCE(created_by, $1), updated_by = COALESCE(updated_by, $1)', [u.id]);
  }
  return u;
}

// ---------- Сесії ----------
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.run('DELETE FROM sessions WHERE expires_at < $1', [Date.now()]);
  await db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [tokenHash(token), userId, Date.now() + SESSION_IDLE_MS]);
  return token;
}
// null означає доступ до всіх категорій; інакше масив дозволених id.
async function allowedCategories(user) {
  if (user.role !== 'editor') return null;
  const ids = (await db.all('SELECT category_id FROM user_categories WHERE user_id = $1', [user.id]))
    .map((r) => r.category_id);
  return ids.length ? ids : null;
}
// Кожен запит із сесією — це дія користувача: відсуваємо строк ще на IDLE_MINUTES.
// Щоб не писати в базу на кожен запит, оновлюємо, коли з останнього продовження минуло понад 15 с.
async function touchSession(table, hash, expiresAt) {
  const next = Date.now() + SESSION_IDLE_MS;
  if (next - Number(expiresAt) > 15000) {
    await realDb.run(`UPDATE ${table} SET expires_at = $1 WHERE token_hash = $2`, [next, hash]);
  }
}
// Повертає { user, db, decoy }: справжня сесія або сесія входу з SOS-паролем.
async function currentSession(req) {
  const token = getCookie(req, 'sid');
  if (!token) return null;
  const hash = tokenHash(token);
  const u = await realDb.get(`
    SELECT u.id, u.login, u.name, u.role, u.personal_access, u.can_change_password, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.active = 1`, [hash, Date.now()]);
  if (u) {
    await touchSession('sessions', hash, u.expires_at);
    const { personal_access: pa, can_change_password: cp, expires_at: _e, ...rest } = u;
    const user = { ...rest, personal: u.role === 'admin' || Boolean(pa),
      canChangePassword: u.role === 'admin' || Boolean(cp), categories: await allowedCategories(u) };
    return { user, db: realDb, decoy: false };
  }
  const sos = await realDb.get('SELECT login, expires_at FROM sos_sessions WHERE token_hash = $1 AND expires_at > $2',
    [hash, Date.now()]);
  if (!sos) return null;
  await touchSession('sos_sessions', hash, sos.expires_at);
  const d = await decoyDatabase();
  const du = await decoyUser(d, sos.login);
  return du ? { user: { ...du, personal: true, canChangePassword: true, categories: null }, db: d, decoy: true } : null;
}
function getCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function sessionCookie(value, maxAge) {
  return `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;
}

// Обмеження спроб входу: 10 невдалих спроб за 15 хвилин з однієї адреси.
const attempts = new Map();
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || '';
}
function tooManyAttempts(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > 15 * 60000) { attempts.delete(ip); return false; }
  return rec.count >= 10;
}
function recordFailure(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > 15 * 60000) attempts.set(ip, { first: Date.now(), count: 1 });
  else rec.count++;
}

// ---------- Допоміжні ----------
function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function readJson(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new HttpError(415, 'Очікується JSON');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100000) throw new HttpError(413, 'Запит завеликий');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new HttpError(400, 'Некоректний JSON'); }
}
// Тіло запиту як є (фото чека). Стискає фото сама сторінка, сервер лише обмежує розмір.
async function readBinary(req, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, 'Фото завелике');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isDate(s) {
  return typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
}
function parseAmount(v) {
  // Сума в гривнях (число або рядок з комою) → копійки.
  const s = String(v ?? '').replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const kop = Math.round(Number(s) * 100);
  return kop > 0 && kop <= 1e13 ? kop : null;
}
const toId = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const hrn = (kop) => (kop / 100).toFixed(2).replace('.', ',') + ' грн';
function cleanText(v, max) {
  return String(v ?? '').trim().slice(0, max);
}
async function audit(user, action, details = '') {
  await db.run('INSERT INTO audit_log (at, user_id, user_name, action, details) VALUES ($1, $2, $3, $4, $5)',
    [nowText(), user?.id ?? null, user ? `${user.name} (${user.login})` : '—', action, details]);
}

// ---------- Права ----------
// Глядач («лише перегляд») бачить лише форму коштів (готівка / безготівка):
// без назв рахунків (у кого і де лежать) і без опису операцій.
const seesAccounts = (user) => user.role !== 'viewer';
const HIDDEN_FOR_VIEWER = ['account_id', 'account', 'description'];
const forViewer = (rows) => rows.map((r) => { const o = { ...r }; for (const k of HIDDEN_FOR_VIEWER) delete o[k]; return o; });

function requireRole(user, ...roles) {
  if (!roles.includes(user.role)) throw new HttpError(403, 'Недостатньо прав для цієї дії');
}
function requireCategory(user, categoryId) {
  if (user.categories && !user.categories.includes(categoryId)) {
    throw new HttpError(403, 'У вас немає доступу до цієї категорії');
  }
}

async function validateTx(body, user) {
  const date = body.date;
  if (!isDate(date)) throw new HttpError(400, 'Вкажіть коректну дату');
  if (body.type !== 'income' && body.type !== 'expense') throw new HttpError(400, 'Вкажіть тип операції');
  const amount = parseAmount(body.amount);
  if (amount === null) throw new HttpError(400, 'Вкажіть суму більше нуля (до 2 знаків після коми)');
  const categoryId = toId(body.category_id);
  if (!categoryId || !(await db.get('SELECT 1 AS x FROM categories WHERE id = $1', [categoryId]))) {
    throw new HttpError(400, 'Оберіть категорію');
  }
  requireCategory(user, categoryId);
  const accountId = toId(body.account_id);
  if (!accountId || !(await db.get('SELECT 1 AS x FROM accounts WHERE id = $1', [accountId]))) {
    throw new HttpError(400, body.type === 'income' ? 'Оберіть, на який рахунок надійшли кошти' : 'Оберіть, з якого рахунку витрачено кошти');
  }
  return {
    date, type: body.type, amount, category_id: categoryId, account_id: accountId,
    counterparty: cleanText(body.counterparty, 200),
    spent_by: body.type === 'expense' ? cleanText(body.spent_by, 200) : '',
    description: cleanText(body.description, 1000),
  };
}
function txFilters(q, limited = false) {
  const where = [];
  const params = [];
  const add = (cond, value) => { params.push(value); where.push(cond.replace('?', '$' + params.length)); };
  if (isDate(q.get('from'))) add('t.date >= ?', q.get('from'));
  if (isDate(q.get('to'))) add('t.date <= ?', q.get('to'));
  if (['income', 'expense'].includes(q.get('type'))) add('t.type = ?', q.get('type'));
  // «Лише переміщення»: це не операції, тож у списку операцій і CSV нічого немає.
  if (q.get('type') === 'transfer') where.push('1 = 0');
  if (toId(q.get('category_id'))) add('t.category_id = ?', toId(q.get('category_id')));
  if (!limited && q.get('account_id') === 'none') where.push('t.account_id IS NULL');
  else if (!limited && toId(q.get('account_id'))) add('t.account_id = ?', toId(q.get('account_id')));
  if (['cash', 'cashless'].includes(q.get('kind'))) add('a.kind = ?', q.get('kind'));
  const search = cleanText(q.get('q'), 100);
  if (search) {
    params.push(`%${search}%`);
    const n = '$' + params.length;
    where.push(limited ? `(t.counterparty ${db.like} ${n} OR t.spent_by ${db.like} ${n})` : `(t.description ${db.like} ${n} OR t.counterparty ${db.like} ${n} OR t.spent_by ${db.like} ${n})`);
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}
function listTx(q, limited = false) {
  const f = txFilters(q, limited);
  return db.all(`
    SELECT t.id, t.date, t.type, t.amount, t.category_id, c.name AS category,
           t.account_id, a.name AS account, a.kind AS account_kind,
           t.counterparty, t.spent_by, t.description, t.created_at, t.updated_at,
           cu.name AS created_by_name, uu.name AS updated_by_name,
           (SELECT COUNT(*) FROM receipts r WHERE r.transaction_id = t.id) AS receipts
    FROM transactions t
    JOIN categories c ON c.id = t.category_id
    LEFT JOIN accounts a ON a.id = t.account_id
    LEFT JOIN users cu ON cu.id = t.created_by
    LEFT JOIN users uu ON uu.id = t.updated_by
    ${f.sql} ORDER BY t.date DESC, t.id DESC LIMIT 5000`, f.params);
}
async function txLabel(t) {
  const cat = (await db.get('SELECT name FROM categories WHERE id = $1', [t.category_id]))?.name ?? '?';
  const acc = t.account_id ? (await db.get('SELECT name FROM accounts WHERE id = $1', [t.account_id]))?.name : null;
  const income = t.type === 'income';
  return `${income ? 'Надходження' : 'Витрата'} ${hrn(t.amount)}, ${t.date}, «${cat}»`
    + (income && t.counterparty ? `, від кого: ${t.counterparty}` : '')
    + (!income && t.spent_by ? `, витратив: ${t.spent_by}` : '')
    + (!income && t.counterparty ? `, кому: ${t.counterparty}` : '')
    + (acc ? `, ${income ? 'на' : 'з'} «${acc}»` : '')
    + (t.description ? `, ${t.description}` : '');
}
// ---------- Переміщення між рахунками ----------
// Кошти лише змінюють місце (напр. з готівки на картку): загальний залишок роти, надходження,
// витрати й залишки категорій не змінюються; змінюються лише залишки двох рахунків.
// Вносять адміністратор і редактор без обмеження категорій (бо переміщення не має категорії).
function requireTransferRights(user) {
  requireRole(user, 'admin', 'editor');
  if (user.categories) throw new HttpError(403, 'Переміщувати кошти між рахунками може адміністратор або редактор з доступом до всіх категорій');
}
async function validateTransfer(body, old = null) {
  if (!isDate(body.date)) throw new HttpError(400, 'Вкажіть коректну дату');
  const amount = parseAmount(body.amount);
  if (amount === null) throw new HttpError(400, 'Вкажіть суму більше нуля (до 2 знаків після коми)');
  const fromId = toId(body.from_account_id);
  const toAccId = toId(body.to_account_id);
  // Архівний рахунок можна лишити лише в тому переміщенні, де він уже був.
  const usable = async (id, was) => {
    const a = id ? await db.get('SELECT id, archived FROM accounts WHERE id = $1', [id]) : null;
    return a && (!a.archived || id === was);
  };
  if (!(await usable(fromId, old?.from_account_id))) throw new HttpError(400, 'Оберіть, з якого рахунку переміщено кошти');
  if (!(await usable(toAccId, old?.to_account_id))) throw new HttpError(400, 'Оберіть, на який рахунок переміщено кошти');
  if (fromId === toAccId) throw new HttpError(400, 'Рахунки «звідки» і «куди» мають бути різними');
  return { date: body.date, amount, from_account_id: fromId, to_account_id: toAccId, note: cleanText(body.note, 1000) };
}
async function transferLabel(t) {
  const acc = async (id) => {
    const a = await db.get('SELECT name, kind FROM accounts WHERE id = $1', [id]);
    return a ? `«${a.name}» (${ACCOUNT_KINDS[a.kind].toLowerCase()})` : '?';
  };
  return `${hrn(t.amount)}, ${t.date}, з ${await acc(t.from_account_id)} → на ${await acc(t.to_account_id)}`
    + (t.note ? `, ${t.note}` : '');
}
function listTransfers(q) {
  const where = []; const params = [];
  const add = (cond, v) => { params.push(v); where.push(cond.replace(/\?/g, '$' + params.length)); };
  if (isDate(q.get('from'))) add('t.date >= ?', q.get('from'));
  if (isDate(q.get('to'))) add('t.date <= ?', q.get('to'));
  if (toId(q.get('account_id'))) add('(t.from_account_id = ? OR t.to_account_id = ?)', toId(q.get('account_id')));
  return db.all(`
    SELECT t.id, t.date, t.amount, t.note, t.from_account_id, t.to_account_id,
           fa.name AS from_account, fa.kind AS from_kind, ta.name AS to_account, ta.kind AS to_kind,
           t.created_at, t.updated_at, cu.name AS created_by_name, uu.name AS updated_by_name
    FROM transfers t
    JOIN accounts fa ON fa.id = t.from_account_id
    JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN users cu ON cu.id = t.created_by
    LEFT JOIN users uu ON uu.id = t.updated_by
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.date DESC, t.id DESC LIMIT 5000`, params);
}
// Глядач бачить лише дату, суму, звідки й куди за формою (готівка / безготівка) — без назв рахунків і приміток.
const transfersForViewer = (rows) => rows.map(({ id, date, amount, from_kind, to_kind, created_at, updated_at, created_by_name, updated_by_name }) =>
  ({ id, date, amount, from_kind, to_kind, created_at, updated_at, created_by_name, updated_by_name }));

function csvCell(v) {
  const s = String(v ?? '');
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Назви категорій і рахунків порівнюємо без урахування регістру (і для кирилиці).
async function nameTaken(name, exceptId = 0, table = 'categories') {
  const key = name.toLocaleLowerCase('uk');
  return (await db.all(`SELECT id, name FROM ${table === 'accounts' ? 'accounts' : 'categories'}`))
    .some((c) => c.id !== exceptId && c.name.toLocaleLowerCase('uk') === key);
}

// ---------- Особисті борги та витрати ----------
// Окремо від коштів роти: не потрапляють у звіт, залишки категорій і рахунків.
// Люди вказуються іменами (не обов'язково користувачі застосунку).
const personName = (v) => cleanText(v, 100).replace(/\s+/g, ' ');
const personKey = (n) => n.toLocaleLowerCase('uk');
function validateDebt(body) {
  if (!isDate(body.date)) throw new HttpError(400, 'Вкажіть коректну дату');
  const debtor = personName(body.debtor);
  const creditor = personName(body.creditor);
  if (!debtor) throw new HttpError(400, 'Вкажіть, хто винен');
  if (!creditor) throw new HttpError(400, 'Вкажіть, кому винен');
  if (personKey(debtor) === personKey(creditor)) throw new HttpError(400, 'Боржник і кредитор мають бути різними людьми');
  const amount = parseAmount(body.amount);
  if (amount === null) throw new HttpError(400, 'Вкажіть суму більше нуля (до 2 знаків після коми)');
  return { date: body.date, debtor, creditor, amount, note: cleanText(body.note, 1000) };
}
function validatePersonalExpense(body) {
  if (!isDate(body.date)) throw new HttpError(400, 'Вкажіть коректну дату');
  const person = personName(body.person);
  if (!person) throw new HttpError(400, 'Вкажіть, чия це витрата');
  const amount = parseAmount(body.amount);
  if (amount === null) throw new HttpError(400, 'Вкажіть суму більше нуля (до 2 знаків після коми)');
  return { date: body.date, person, amount, note: cleanText(body.note, 1000) };
}
const debtLabel = (d) => `${d.debtor} винен ${d.creditor} ${hrn(d.amount)}, ${d.date}${d.note ? `, ${d.note}` : ''}`;
const pexpLabel = (e) => `${e.person}: ${hrn(e.amount)}, ${e.date}${e.note ? `, ${e.note}` : ''}`;

// Підсумок неповернених боргів: хто кому винен (взаємні борги згортаються) і сальдо кожної людини.
function debtBalances(debts) {
  const names = new Map(); // ключ → як написано вперше
  const nameOf = (n) => { const k = personKey(n); if (!names.has(k)) names.set(k, n); return k; };
  const pairs = new Map();
  const people = new Map();
  const person = (k) => { if (!people.has(k)) people.set(k, { owes: 0, owed: 0 }); return people.get(k); };
  for (const d of debts) {
    if (d.repaid_at) continue;
    const a = nameOf(d.debtor); const b = nameOf(d.creditor);
    person(a).owes += d.amount; person(b).owed += d.amount;
    const [x, y, sign] = a < b ? [a, b, 1] : [b, a, -1];
    pairs.set(x + '\u0000' + y, (pairs.get(x + '\u0000' + y) || 0) + sign * d.amount);
  }
  const who = [];
  for (const [key, net] of pairs) {
    if (!net) continue;
    const [x, y] = key.split('\u0000');
    who.push(net > 0 ? { debtor: names.get(x), creditor: names.get(y), amount: net }
      : { debtor: names.get(y), creditor: names.get(x), amount: -net });
  }
  who.sort((p, q) => q.amount - p.amount);
  const balances = [...people].map(([k, v]) => ({ name: names.get(k), owes: v.owes, owed: v.owed, net: v.owed - v.owes }))
    .sort((p, q) => q.net - p.net || p.name.localeCompare(q.name, 'uk'));
  return { pairs: who, balances, total: who.reduce((s, p) => s + p.amount, 0) };
}
function personalFilters(q) {
  const where = []; const params = [];
  const add = (cond, v) => { params.push(v); where.push(cond.replace('?', '$' + params.length)); };
  if (isDate(q.get('from'))) add('d.date >= ?', q.get('from'));
  if (isDate(q.get('to'))) add('d.date <= ?', q.get('to'));
  return { where, params };
}
// Пошук за ім'ям без урахування регістру й для кирилиці (SQLite LIKE так не вміє).
function byPerson(rows, q, cols) {
  const who = personKey(personName(q.get('person')));
  return who ? rows.filter((r) => cols.some((c) => personKey(r[c]).includes(who))) : rows;
}
const PERSONAL_SELECT = (table) => `
  SELECT d.*, cu.name AS created_by_name, uu.name AS updated_by_name
  FROM ${table} d LEFT JOIN users cu ON cu.id = d.created_by LEFT JOIN users uu ON uu.id = d.updated_by`;
// Глядач бачить імена й суми, але не примітки (як і опис операцій роти).
const hideNotes = (user, rows) => (seesAccounts(user) ? rows : rows.map(({ note, ...r }) => r));

// ---------- Користувачі ----------
const LOGIN_RE = /^[a-z0-9._-]{3,32}$/;
function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Пароль має містити щонайменше 8 символів');
  if (pw.length > 200) throw new HttpError(400, 'Пароль задовгий');
}
// Справжній пароль не може збігатися з SOS-паролем, інакше вхід був би неоднозначним.
async function rejectSosPassword(pw) {
  if (isDecoy()) return;
  const sos = await sosHash();
  if (sos && verifyPassword(pw, sos)) throw new HttpError(400, 'Цей пароль не можна використати, оберіть інший');
}
async function setUserCategories(userId, ids) {
  await db.run('DELETE FROM user_categories WHERE user_id = $1', [userId]);
  const existing = new Set((await db.all('SELECT id FROM categories')).map((c) => c.id));
  const unique = new Set((Array.isArray(ids) ? ids : []).map(toId).filter((id) => existing.has(id)));
  for (const id of unique) {
    await db.run('INSERT INTO user_categories (user_id, category_id) VALUES ($1, $2)', [userId, id]);
  }
}
async function activeAdmins(exceptId = 0) {
  return (await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id != $1", [exceptId])).n;
}
async function listUsers() {
  const users = await db.all('SELECT id, login, name, role, active, personal_access, can_change_password, created_at FROM users ORDER BY active DESC, name');
  const links = await db.all('SELECT user_id, category_id FROM user_categories');
  return users.map(({ personal_access: pa, can_change_password: cp, ...u }) => ({
    ...u,
    personal: u.role === 'admin' || Boolean(pa),
    canChangePassword: u.role === 'admin' || Boolean(cp),
    categories: u.role === 'editor' ? links.filter((l) => l.user_id === u.id).map((l) => l.category_id) : [],
  }));
}

// Звіт: залишок на початок періоду і рух за період по кожній категорії та по кожному рахунку.
async function summary(from, to) {
  const cats = await db.all('SELECT id, name, archived FROM categories ORDER BY archived, name');
  const accs = await db.all('SELECT id, name, kind, archived FROM accounts ORDER BY archived, name');
  const sumBy = async (column, where, params) => {
    const rows = await db.all(`
      SELECT ${column} AS k,
        COALESCE(SUM(CASE WHEN type = 'income' THEN amount END), 0) AS income,
        COALESCE(SUM(CASE WHEN type = 'expense' THEN amount END), 0) AS expense
      FROM transactions ${where} GROUP BY ${column}`, params);
    return new Map(rows.map((r) => [r.k, r]));
  };
  const conds = []; const params = [];
  if (from) { params.push(from); conds.push('date >= $' + params.length); }
  if (to) { params.push(to); conds.push('date <= $' + params.length); }
  const duringWhere = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

  const rowsFor = async (column, items) => {
    const before = from ? await sumBy(column, 'WHERE date < $1', [from]) : new Map();
    const during = await sumBy(column, duringWhere, params);
    return items.map((c) => {
      const b = before.get(c.id); const d = during.get(c.id);
      const opening = b ? b.income - b.expense : 0;
      const income = d ? d.income : 0;
      const expense = d ? d.expense : 0;
      return { ...c, opening, income, expense, closing: opening + income - expense };
    });
  };
  const visible = (r) => !r.archived || r.opening || r.income || r.expense || r.transfer_in || r.transfer_out || r.closing;
  const totalOf = (rows) => rows.reduce((a, r) => ({
    opening: a.opening + r.opening, income: a.income + r.income, expense: a.expense + r.expense,
    transfer_in: a.transfer_in + (r.transfer_in || 0), transfer_out: a.transfer_out + (r.transfer_out || 0),
    closing: a.closing + r.closing,
  }), { opening: 0, income: 0, expense: 0, transfer_in: 0, transfer_out: 0, closing: 0 });

  // Переміщення між рахунками: по рахунку «надійшло сюди» і «пішло звідси»; на категорії й разом не впливають.
  const movesBy = async (where, prm) => {
    const rows = await db.all(`
      SELECT account_id AS k, COALESCE(SUM(t_in), 0) AS t_in, COALESCE(SUM(t_out), 0) AS t_out FROM (
        SELECT to_account_id AS account_id, amount AS t_in, 0 AS t_out FROM transfers ${where}
        UNION ALL
        SELECT from_account_id AS account_id, 0 AS t_in, amount AS t_out FROM transfers ${where}
      ) m GROUP BY account_id`, prm);
    return new Map(rows.map((r) => [r.k, r]));
  };
  const movesBefore = from ? await movesBy('WHERE date < $1', [from]) : new Map();
  const movesDuring = await movesBy(duringWhere, params);
  const withMoves = (rows) => rows.map((r) => {
    const b = movesBefore.get(r.id); const d = movesDuring.get(r.id);
    const opening = r.opening + (b ? b.t_in - b.t_out : 0);
    const transferIn = d ? d.t_in : 0;
    const transferOut = d ? d.t_out : 0;
    return { ...r, opening, transfer_in: transferIn, transfer_out: transferOut,
      closing: opening + r.income - r.expense + transferIn - transferOut };
  });

  const categories = (await rowsFor('category_id', cats)).filter(visible);
  // Операції без рахунку (внесені до появи рахунків) показуємо окремим рядком.
  const accounts = withMoves(await rowsFor('account_id', [...accs, { id: null, name: 'Рахунок не вказано', kind: null, archived: 1 }]))
    .filter(visible);
  const byKind = {};
  for (const kind of [...Object.keys(ACCOUNT_KINDS), 'none']) {
    byKind[kind] = totalOf(accounts.filter((a) => (a.kind || 'none') === kind));
  }
  // Разом по роті переміщення не змінюють нічого: скільки пішло з одних рахунків, стільки прийшло на інші.
  const { transfer_in: _i, transfer_out: _o, ...total } = totalOf(categories);
  return { from, to, categories, total, accounts, byKind, kinds: ACCOUNT_KINDS };
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    if (tooManyAttempts(ip)) throw new HttpError(429, 'Забагато спроб. Спробуйте за 15 хвилин.');
    const body = await readJson(req);
    const login = cleanText(body.login, 64).toLowerCase();
    const user = await db.get('SELECT * FROM users WHERE login = $1', [login]);
    const ok = verifyPassword(body.password ?? '', user ? user.password_hash : DUMMY_HASH);
    // SOS-пароль діє з логіном будь-якого активного адміністратора і відкриває базу-приманку.
    const sos = !ok && user?.active && user.role === 'admin' ? await sosHash() : '';
    if (sos && verifyPassword(body.password ?? '', sos)) {
      attempts.delete(ip);
      await audit(user, 'Вхід із SOS-паролем', `адреса: ${ip}`);
      const token = crypto.randomBytes(32).toString('base64url');
      await realDb.run('DELETE FROM sos_sessions WHERE expires_at < $1', [Date.now()]);
      await realDb.run('INSERT INTO sos_sessions (token_hash, login, expires_at) VALUES ($1, $2, $3)',
        [tokenHash(token), user.login, Date.now() + SESSION_IDLE_MS]);
      const d = await decoyDatabase();
      const du = await decoyUser(d, user.login);
      await d.run('UPDATE users SET password_hash = $1, active = 1 WHERE id = $2', [sos, du.id]);
      await ctx.run({ db: d, decoy: true }, () => audit(du, 'Вхід'));
      return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, COOKIE_MAX_AGE) });
    }
    if (!user || !ok || !user.active) {
      recordFailure(ip);
      throw new HttpError(401, 'Невірний логін або пароль');
    }
    attempts.delete(ip);
    await audit(user, 'Вхід');
    const token = await createSession(user.id);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, COOKIE_MAX_AGE) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const token = getCookie(req, 'sid');
    if (token) {
      await realDb.run('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)]);
      await realDb.run('DELETE FROM sos_sessions WHERE token_hash = $1', [tokenHash(token)]);
    }
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  const session = await currentSession(req);
  if (!session) throw new HttpError(401, 'Потрібен вхід');
  return ctx.run({ db: session.db, decoy: session.decoy }, () => authedApi(req, res, url, session.user));
}

async function authedApi(req, res, url, user) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/session' && m === 'GET') return send(res, 200, { user, roles: ROLES, idleMinutes: IDLE_MINUTES });

  if (p === '/api/me/password' && m === 'POST') {
    if (!user.canChangePassword) throw new HttpError(403, 'Адміністратор заборонив вам змінювати пароль. Зверніться до адміністратора.');
    const body = await readJson(req);
    const row = await db.get('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!verifyPassword(body.current ?? '', row.password_hash)) throw new HttpError(400, 'Поточний пароль невірний');
    validatePassword(body.password);
    await rejectSosPassword(body.password);
    await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(body.password), user.id]);
    // Завершуємо інші сесії цього користувача, поточну залишаємо.
    await db.run('DELETE FROM sessions WHERE user_id = $1 AND token_hash != $2', [user.id, tokenHash(getCookie(req, 'sid'))]);
    await audit(user, 'Зміна власного пароля');
    return send(res, 200, { ok: true });
  }

  // SOS-пароль: налаштовує адміністратор. У сесії-приманці цього розділу «не існує».
  if (p === '/api/sos' && !isDecoy()) {
    requireRole(user, 'admin');
    if (m === 'GET') return send(res, 200, { set: Boolean(await sosHash()) });
    const body = await readJson(req);
    const row = await db.get('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!verifyPassword(body.current ?? '', row.password_hash)) throw new HttpError(400, 'Ваш поточний пароль невірний');
    if (m === 'PUT') {
      validatePassword(body.password);
      for (const a of await db.all("SELECT password_hash FROM users WHERE role = 'admin'")) {
        if (verifyPassword(body.password, a.password_hash)) throw new HttpError(400, 'SOS-пароль має відрізнятися від справжнього пароля адміністратора');
      }
      await db.run(`INSERT INTO settings (key, value) VALUES ('sos_password', $1)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [hashPassword(body.password)]);
      await audit(user, 'Зміна SOS-пароля');
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      await db.run("DELETE FROM settings WHERE key = 'sos_password'");
      await db.run('DELETE FROM sos_sessions');
      await audit(user, 'Вимкнення SOS-пароля');
      return send(res, 200, { ok: true });
    }
  }

  // Категорії: переглядати можуть усі, змінювати — адміністратор.
  if (p === '/api/categories' && m === 'GET') {
    return send(res, 200, await db.all(`
      SELECT c.id, c.name, c.archived, COUNT(t.id) AS tx_count
      FROM categories c LEFT JOIN transactions t ON t.category_id = c.id
      GROUP BY c.id, c.name, c.archived ORDER BY c.archived, c.name`));
  }
  if (p === '/api/categories' && m === 'POST') {
    requireRole(user, 'admin');
    const body = await readJson(req);
    const name = cleanText(body.name, 100);
    if (!name) throw new HttpError(400, 'Вкажіть назву категорії');
    if (await nameTaken(name)) throw new HttpError(409, 'Така категорія вже є');
    const r = await db.get('INSERT INTO categories (name) VALUES ($1) RETURNING id', [name]);
    await audit(user, 'Нова категорія', name);
    return send(res, 201, { id: r.id });
  }
  let mm = p.match(/^\/api\/categories\/(\d+)$/);
  if (mm) {
    requireRole(user, 'admin');
    const id = toId(mm[1]);
    const cat = await db.get('SELECT * FROM categories WHERE id = $1', [id]);
    if (!cat) throw new HttpError(404, 'Категорію не знайдено');
    if (m === 'PUT') {
      const body = await readJson(req);
      const name = body.name === undefined ? cat.name : cleanText(body.name, 100);
      if (!name) throw new HttpError(400, 'Вкажіть назву категорії');
      if (await nameTaken(name, id)) throw new HttpError(409, 'Така категорія вже є');
      const archived = body.archived === undefined ? cat.archived : (body.archived ? 1 : 0);
      await db.run('UPDATE categories SET name = $1, archived = $2 WHERE id = $3', [name, archived, id]);
      if (name !== cat.name) await audit(user, 'Перейменування категорії', `«${cat.name}» → «${name}»`);
      if (archived !== cat.archived) await audit(user, archived ? 'Категорію архівовано' : 'Категорію відновлено', name);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      const used = (await db.get('SELECT COUNT(*) AS n FROM transactions WHERE category_id = $1', [id])).n;
      if (used) throw new HttpError(409, 'У категорії є операції. Її можна лише архівувати.');
      await db.run('DELETE FROM categories WHERE id = $1', [id]);
      await audit(user, 'Категорію видалено', cat.name);
      return send(res, 200, { ok: true });
    }
  }

  // Рахунки (де лежать кошти): бачать адміністратор і редактор, змінює — адміністратор.
  if (p === '/api/accounts' && m === 'GET') {
    requireRole(user, 'admin', 'editor');
    return send(res, 200, await db.all(`
      SELECT a.id, a.name, a.kind, a.archived,
        (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id)
        + (SELECT COUNT(*) FROM transfers m WHERE m.from_account_id = a.id OR m.to_account_id = a.id) AS tx_count
      FROM accounts a ORDER BY a.archived, a.name`));
  }
  if (p === '/api/accounts' && m === 'POST') {
    requireRole(user, 'admin');
    const body = await readJson(req);
    const name = cleanText(body.name, 100);
    if (!name) throw new HttpError(400, 'Вкажіть назву рахунку');
    if (!ACCOUNT_KINDS[body.kind]) throw new HttpError(400, 'Оберіть: готівка чи безготівка');
    if (await nameTaken(name, 0, 'accounts')) throw new HttpError(409, 'Такий рахунок уже є');
    const r = await db.get('INSERT INTO accounts (name, kind) VALUES ($1, $2) RETURNING id', [name, body.kind]);
    await audit(user, 'Новий рахунок', `${name} (${ACCOUNT_KINDS[body.kind]})`);
    return send(res, 201, { id: r.id });
  }
  mm = p.match(/^\/api\/accounts\/(\d+)$/);
  if (mm) {
    requireRole(user, 'admin');
    const id = toId(mm[1]);
    const acc = await db.get('SELECT * FROM accounts WHERE id = $1', [id]);
    if (!acc) throw new HttpError(404, 'Рахунок не знайдено');
    if (m === 'PUT') {
      const body = await readJson(req);
      const name = body.name === undefined ? acc.name : cleanText(body.name, 100);
      if (!name) throw new HttpError(400, 'Вкажіть назву рахунку');
      if (await nameTaken(name, id, 'accounts')) throw new HttpError(409, 'Такий рахунок уже є');
      const kind = body.kind === undefined ? acc.kind : body.kind;
      if (!ACCOUNT_KINDS[kind]) throw new HttpError(400, 'Оберіть: готівка чи безготівка');
      const archived = body.archived === undefined ? acc.archived : (body.archived ? 1 : 0);
      await db.run('UPDATE accounts SET name = $1, kind = $2, archived = $3 WHERE id = $4', [name, kind, archived, id]);
      const changes = [];
      if (name !== acc.name) changes.push(`назва: «${name}»`);
      if (kind !== acc.kind) changes.push(ACCOUNT_KINDS[kind]);
      if (archived !== acc.archived) changes.push(archived ? 'архівовано' : 'відновлено');
      if (changes.length) await audit(user, 'Зміна рахунку', `«${acc.name}»: ${changes.join(', ')}`);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      const used = (await db.get('SELECT COUNT(*) AS n FROM transactions WHERE account_id = $1', [id])).n
        + (await db.get('SELECT COUNT(*) AS n FROM transfers WHERE from_account_id = $1 OR to_account_id = $1', [id])).n;
      if (used) throw new HttpError(409, 'На рахунку є операції або переміщення. Його можна лише архівувати.');
      await db.run('DELETE FROM accounts WHERE id = $1', [id]);
      await audit(user, 'Рахунок видалено', acc.name);
      return send(res, 200, { ok: true });
    }
  }

  // Операції: переглядати можуть усі, вносити — адміністратор і редактор.
  if (p === '/api/transactions' && m === 'GET') {
    const full = seesAccounts(user);
    const rows = await listTx(url.searchParams, !full);
    return send(res, 200, full ? rows : forViewer(rows));
  }
  if (p === '/api/transactions' && m === 'POST') {
    requireRole(user, 'admin', 'editor');
    const t = await validateTx(await readJson(req), user);
    const now = nowText();
    const r = await db.get(`INSERT INTO transactions
      (date, type, amount, category_id, account_id, counterparty, spent_by, description, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $10) RETURNING id`,
      [t.date, t.type, t.amount, t.category_id, t.account_id, t.counterparty, t.spent_by, t.description, user.id, now]);
    await audit(user, 'Нова операція', await txLabel(t));
    return send(res, 201, { id: r.id });
  }
  // Фото чеків до витрат: переглядають усі, додають і видаляють — адміністратор і редактор
  // (з доступом до категорії операції). У SOS-сесії працює база-приманка, де справжніх фото немає.
  mm = p.match(/^\/api\/transactions\/(\d+)\/receipts$/);
  if (mm) {
    const tx = await db.get('SELECT * FROM transactions WHERE id = $1', [toId(mm[1])]);
    if (!tx) throw new HttpError(404, 'Операцію не знайдено');
    if (m === 'GET') {
      return send(res, 200, await db.all(`SELECT r.id, r.size, r.created_at, u.name AS created_by_name
        FROM receipts r LEFT JOIN users u ON u.id = r.created_by WHERE r.transaction_id = $1 ORDER BY r.id`, [tx.id]));
    }
    if (m === 'POST') {
      requireRole(user, 'admin', 'editor');
      requireCategory(user, tx.category_id);
      if (tx.type !== 'expense') throw new HttpError(400, 'Фото чека можна додати лише до витрати');
      const mime = (req.headers['content-type'] || '').split(';')[0].trim();
      if (!RECEIPT_MIME[mime]) throw new HttpError(415, 'Підтримуються фото JPEG або WebP');
      const n = (await db.get('SELECT COUNT(*) AS n FROM receipts WHERE transaction_id = $1', [tx.id])).n;
      if (n >= MAX_RECEIPTS) throw new HttpError(400, `До однієї витрати можна додати не більше ${MAX_RECEIPTS} фото`);
      const data = await readBinary(req, MAX_RECEIPT_BYTES);
      if (!RECEIPT_MIME[mime](data)) throw new HttpError(400, 'Файл не схожий на фото');
      const r = await db.get(`INSERT INTO receipts (transaction_id, mime, size, data, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [tx.id, mime, data.length, data, user.id, nowText()]);
      await audit(user, 'Додано фото чека', `${await txLabel(tx)} (${Math.round(data.length / 1024)} КБ)`);
      return send(res, 201, { id: r.id });
    }
  }
  mm = p.match(/^\/api\/receipts\/(\d+)$/);
  if (mm) {
    const r = await db.get(`SELECT r.id, r.mime, r.data, r.transaction_id, t.category_id
      FROM receipts r JOIN transactions t ON t.id = r.transaction_id WHERE r.id = $1`, [toId(mm[1])]);
    if (!r) throw new HttpError(404, 'Фото не знайдено');
    // no-store: щоб після входу з SOS-паролем браузер не показав із кешу справжнє фото з тим самим номером.
    if (m === 'GET') return send(res, 200, Buffer.from(r.data), { 'Content-Type': r.mime });
    if (m === 'DELETE') {
      requireRole(user, 'admin', 'editor');
      requireCategory(user, r.category_id);
      await db.run('DELETE FROM receipts WHERE id = $1', [r.id]);
      const tx = await db.get('SELECT * FROM transactions WHERE id = $1', [r.transaction_id]);
      await audit(user, 'Видалено фото чека', await txLabel(tx));
      return send(res, 200, { ok: true });
    }
  }
  mm = p.match(/^\/api\/transactions\/(\d+)$/);
  if (mm) {
    requireRole(user, 'admin', 'editor');
    const id = toId(mm[1]);
    const old = await db.get('SELECT * FROM transactions WHERE id = $1', [id]);
    if (!old) throw new HttpError(404, 'Операцію не знайдено');
    requireCategory(user, old.category_id);
    if (m === 'PUT') {
      const t = await validateTx(await readJson(req), user);
      await db.run(`UPDATE transactions SET date = $1, type = $2, amount = $3, category_id = $4, counterparty = $5,
        description = $6, updated_by = $7, updated_at = $8, account_id = $9, spent_by = $10 WHERE id = $11`,
        [t.date, t.type, t.amount, t.category_id, t.counterparty, t.description, user.id, nowText(), t.account_id, t.spent_by, id]);
      await audit(user, 'Зміна операції', `було: ${await txLabel(old)}; стало: ${await txLabel(t)}`);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      await db.run('DELETE FROM transactions WHERE id = $1', [id]);
      await audit(user, 'Видалення операції', await txLabel(old));
      return send(res, 200, { ok: true });
    }
  }

  // Переміщення між рахунками: переглядають усі (глядач — лише готівка / безготівка), вносять — див. requireTransferRights.
  if (p === '/api/transfers' && m === 'GET') {
    const rows = await listTransfers(seesAccounts(user) ? url.searchParams : new URLSearchParams(
      [...url.searchParams].filter(([k]) => k !== 'account_id')));
    return send(res, 200, seesAccounts(user) ? rows : transfersForViewer(rows));
  }
  if (p === '/api/transfers' && m === 'POST') {
    requireTransferRights(user);
    const t = await validateTransfer(await readJson(req));
    const now = nowText();
    const r = await db.get(`INSERT INTO transfers (date, from_account_id, to_account_id, amount, note, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $7) RETURNING id`, [t.date, t.from_account_id, t.to_account_id, t.amount, t.note, user.id, now]);
    await audit(user, 'Переміщення коштів', await transferLabel(t));
    return send(res, 201, { id: r.id });
  }
  mm = p.match(/^\/api\/transfers\/(\d+)$/);
  if (mm) {
    requireTransferRights(user);
    const id = toId(mm[1]);
    const old = await db.get('SELECT * FROM transfers WHERE id = $1', [id]);
    if (!old) throw new HttpError(404, 'Переміщення не знайдено');
    if (m === 'PUT') {
      const t = await validateTransfer(await readJson(req), old);
      await db.run(`UPDATE transfers SET date = $1, from_account_id = $2, to_account_id = $3, amount = $4, note = $5,
        updated_by = $6, updated_at = $7 WHERE id = $8`, [t.date, t.from_account_id, t.to_account_id, t.amount, t.note, user.id, nowText(), id]);
      await audit(user, 'Зміна переміщення коштів', `було: ${await transferLabel(old)}; стало: ${await transferLabel(t)}`);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      await db.run('DELETE FROM transfers WHERE id = $1', [id]);
      await audit(user, 'Видалення переміщення коштів', await transferLabel(old));
      return send(res, 200, { ok: true });
    }
  }

  if (p === '/api/summary' && m === 'GET') {
    const q = url.searchParams;
    const s = await summary(isDate(q.get('from')) ? q.get('from') : null, isDate(q.get('to')) ? q.get('to') : null);
    if (!seesAccounts(user)) delete s.accounts;
    return send(res, 200, s);
  }

  // Експорт у CSV (для Excel: роздільник «;», UTF-8 з BOM)
  if (p === '/api/export.csv' && m === 'GET') {
    const full = seesAccounts(user);
    const rows = (await listTx(url.searchParams, !full)).reverse();
    const head = ['Дата', 'Тип', 'Категорія', 'Рахунок', 'Готівка / безготівка', 'Сума, грн', 'Від кого / кому', 'Хто витратив', 'Опис', 'Вніс'];
    const drop = (a) => { a.splice(8, 1); a.splice(3, 1); }; // без опису й назви рахунку
    if (!full) drop(head);
    const lines = [head.join(';')];
    for (const r of rows) {
      const cells = [
        r.date, r.type === 'income' ? 'Надходження' : 'Витрата', r.category,
        r.account ?? '', ACCOUNT_KINDS[r.account_kind] ?? '',
        (r.amount / 100).toFixed(2).replace('.', ','), r.counterparty, r.spent_by, r.description, r.created_by_name,
      ];
      if (!full) drop(cells);
      lines.push(cells.map(csvCell).join(';'));
    }
    const name = `oblik-${new Date().toISOString().slice(0, 10)}.csv`;
    return send(res, 200, '﻿' + lines.join('\r\n'), {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
    });
  }

  // Розділ «Особисте» відкритий адміністратору і тим, кому адміністратор дозволив доступ.
  if (p.startsWith('/api/debts') || p.startsWith('/api/personal-expenses')) {
    if (!user.personal) throw new HttpError(403, 'Немає доступу до розділу «Особисте»');
  }
  // Особисті борги: переглядають ті, хто має доступ; вносять і змінюють — адміністратор і редактор.
  if (p === '/api/debts' && m === 'GET') {
    const q = url.searchParams;
    const f = personalFilters(q);
    if (q.get('status') === 'open') f.where.push('d.repaid_at IS NULL');
    if (q.get('status') === 'repaid') f.where.push('d.repaid_at IS NOT NULL');
    const rows = await db.all(`${PERSONAL_SELECT('debts')} ${f.where.length ? 'WHERE ' + f.where.join(' AND ') : ''}
      ORDER BY (CASE WHEN d.repaid_at IS NULL THEN 0 ELSE 1 END), d.date DESC, d.id DESC LIMIT 5000`, f.params);
    return send(res, 200, hideNotes(user, byPerson(rows, q, ['debtor', 'creditor'])));
  }
  if (p === '/api/debts/summary' && m === 'GET') {
    return send(res, 200, debtBalances(await db.all('SELECT debtor, creditor, amount, repaid_at FROM debts')));
  }
  if (p === '/api/debts' && m === 'POST') {
    requireRole(user, 'admin', 'editor');
    const d = validateDebt(await readJson(req));
    const now = nowText();
    const r = await db.get(`INSERT INTO debts (date, debtor, creditor, amount, note, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $7) RETURNING id`, [d.date, d.debtor, d.creditor, d.amount, d.note, user.id, now]);
    await audit(user, 'Новий особистий борг', debtLabel(d));
    return send(res, 201, { id: r.id });
  }
  mm = p.match(/^\/api\/debts\/(\d+)(\/repaid)?$/);
  if (mm) {
    requireRole(user, 'admin', 'editor');
    const id = toId(mm[1]);
    const old = await db.get('SELECT * FROM debts WHERE id = $1', [id]);
    if (!old) throw new HttpError(404, 'Борг не знайдено');
    if (mm[2] && m === 'POST') {
      const repaid = (await readJson(req)).repaid !== false;
      const now = nowText();
      await db.run('UPDATE debts SET repaid_at = $1, repaid_by = $2, updated_by = $3, updated_at = $4 WHERE id = $5',
        [repaid ? now : null, repaid ? user.id : null, user.id, now, id]);
      await audit(user, repaid ? 'Борг повернуто' : 'Борг знову активний', debtLabel(old));
      return send(res, 200, { ok: true });
    }
    if (!mm[2] && m === 'PUT') {
      const d = validateDebt(await readJson(req));
      await db.run(`UPDATE debts SET date = $1, debtor = $2, creditor = $3, amount = $4, note = $5, updated_by = $6, updated_at = $7
        WHERE id = $8`, [d.date, d.debtor, d.creditor, d.amount, d.note, user.id, nowText(), id]);
      await audit(user, 'Зміна особистого боргу', `було: ${debtLabel(old)}; стало: ${debtLabel(d)}`);
      return send(res, 200, { ok: true });
    }
    if (!mm[2] && m === 'DELETE') {
      await db.run('DELETE FROM debts WHERE id = $1', [id]);
      await audit(user, 'Видалення особистого боргу', debtLabel(old));
      return send(res, 200, { ok: true });
    }
  }

  // Особисті витрати: окремо від коштів роти.
  if (p === '/api/personal-expenses' && m === 'GET') {
    const f = personalFilters(url.searchParams);
    const rows = await db.all(`${PERSONAL_SELECT('personal_expenses')} ${f.where.length ? 'WHERE ' + f.where.join(' AND ') : ''}
      ORDER BY d.date DESC, d.id DESC LIMIT 5000`, f.params);
    return send(res, 200, hideNotes(user, byPerson(rows, url.searchParams, ['person'])));
  }
  if (p === '/api/personal-expenses' && m === 'POST') {
    requireRole(user, 'admin', 'editor');
    const e = validatePersonalExpense(await readJson(req));
    const now = nowText();
    const r = await db.get(`INSERT INTO personal_expenses (date, person, amount, note, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $5, $6, $6) RETURNING id`, [e.date, e.person, e.amount, e.note, user.id, now]);
    await audit(user, 'Нова особиста витрата', pexpLabel(e));
    return send(res, 201, { id: r.id });
  }
  mm = p.match(/^\/api\/personal-expenses\/(\d+)$/);
  if (mm) {
    requireRole(user, 'admin', 'editor');
    const id = toId(mm[1]);
    const old = await db.get('SELECT * FROM personal_expenses WHERE id = $1', [id]);
    if (!old) throw new HttpError(404, 'Витрату не знайдено');
    if (m === 'PUT') {
      const e = validatePersonalExpense(await readJson(req));
      await db.run(`UPDATE personal_expenses SET date = $1, person = $2, amount = $3, note = $4, updated_by = $5, updated_at = $6
        WHERE id = $7`, [e.date, e.person, e.amount, e.note, user.id, nowText(), id]);
      await audit(user, 'Зміна особистої витрати', `було: ${pexpLabel(old)}; стало: ${pexpLabel(e)}`);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      await db.run('DELETE FROM personal_expenses WHERE id = $1', [id]);
      await audit(user, 'Видалення особистої витрати', pexpLabel(old));
      return send(res, 200, { ok: true });
    }
  }

  // Користувачі та журнал — лише для адміністратора.
  if (p === '/api/users' && m === 'GET') {
    requireRole(user, 'admin');
    return send(res, 200, await listUsers());
  }
  if (p === '/api/users' && m === 'POST') {
    requireRole(user, 'admin');
    const body = await readJson(req);
    const login = cleanText(body.login, 64).toLowerCase();
    if (!LOGIN_RE.test(login)) throw new HttpError(400, 'Логін: 3–32 символи, латинські літери, цифри, крапка, дефіс або підкреслення');
    const name = cleanText(body.name, 100);
    if (!name) throw new HttpError(400, 'Вкажіть ім’я та посаду');
    if (!ROLES[body.role]) throw new HttpError(400, 'Оберіть роль');
    validatePassword(body.password);
    if (await db.get('SELECT 1 AS x FROM users WHERE login = $1', [login])) throw new HttpError(409, 'Такий логін уже зайнятий');
    const canPw = body.canChangePassword === undefined ? 1 : (body.canChangePassword ? 1 : 0);
    const r = await db.get(`INSERT INTO users (login, name, role, password_hash, personal_access, can_change_password)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [login, name, body.role, hashPassword(body.password), body.personal ? 1 : 0, canPw]);
    if (body.role === 'editor') await setUserCategories(r.id, body.categories);
    const pers = body.role !== 'admin' && body.personal ? ', доступ до «Особисте»' : '';
    const pw = body.role !== 'admin' && !canPw ? ', без права змінювати пароль' : '';
    await audit(user, 'Новий користувач', `${name} (${login}), роль: ${ROLES[body.role]}${pers}${pw}`);
    return send(res, 201, { id: r.id });
  }
  mm = p.match(/^\/api\/users\/(\d+)$/);
  if (mm && m === 'PUT') {
    requireRole(user, 'admin');
    const id = toId(mm[1]);
    const target = await db.get('SELECT * FROM users WHERE id = $1', [id]);
    if (!target) throw new HttpError(404, 'Користувача не знайдено');
    const body = await readJson(req);
    const name = body.name === undefined ? target.name : cleanText(body.name, 100);
    if (!name) throw new HttpError(400, 'Вкажіть ім’я та посаду');
    const role = body.role === undefined ? target.role : body.role;
    if (!ROLES[role]) throw new HttpError(400, 'Оберіть роль');
    const active = body.active === undefined ? target.active : (body.active ? 1 : 0);
    const personal = body.personal === undefined ? target.personal_access : (body.personal ? 1 : 0);
    const canPw = body.canChangePassword === undefined ? target.can_change_password : (body.canChangePassword ? 1 : 0);
    if (body.password) { validatePassword(body.password); await rejectSosPassword(body.password); }
    if (target.role === 'admin' && target.active && (role !== 'admin' || !active) && (await activeAdmins(id)) === 0) {
      throw new HttpError(409, 'Має залишитися хоча б один активний адміністратор');
    }
    await db.run('UPDATE users SET name = $1, role = $2, active = $3, personal_access = $4, can_change_password = $5 WHERE id = $6',
      [name, role, active, personal, canPw, id]);
    if (role === 'editor' && body.categories !== undefined) await setUserCategories(id, body.categories);
    if (role !== 'editor') await setUserCategories(id, []);
    const changes = [];
    if (name !== target.name) changes.push(`ім’я: ${name}`);
    if (role !== target.role) changes.push(`роль: ${ROLES[role]}`);
    if (active !== target.active) changes.push(active ? 'увімкнено' : 'вимкнено');
    if (personal !== target.personal_access && role !== 'admin') {
      changes.push(personal ? 'доступ до «Особисте» надано' : 'доступ до «Особисте» закрито');
    }
    if (canPw !== target.can_change_password && role !== 'admin') {
      changes.push(canPw ? 'дозволено змінювати пароль' : 'заборонено змінювати пароль');
    }
    if (body.password) {
      await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(body.password), id]);
      changes.push('новий пароль');
    }
    // Вимкнений користувач або новий пароль — завершуємо його сесії.
    if (!active || body.password) await db.run('DELETE FROM sessions WHERE user_id = $1', [id]);
    if (body.categories !== undefined && role === 'editor') changes.push('доступ до категорій');
    await audit(user, 'Зміна користувача', `${target.name} (${target.login})${changes.length ? ': ' + changes.join(', ') : ''}`);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/audit' && m === 'GET') {
    requireRole(user, 'admin');
    return send(res, 200, await db.all(
      'SELECT id, at, user_name, action, details FROM audit_log ORDER BY id DESC LIMIT 500'));
  }

  throw new HttpError(404, 'Не знайдено');
}

// ---------- Статичні файли ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };
function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return send(res, 404, 'Не знайдено');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Метод не підтримується');
    return serveStatic(res, url.pathname);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    return send(res, 500, { error: 'Внутрішня помилка сервера' });
  }
});

// ---------- Щоб безкоштовний Render не «засинав» у робочий час ----------
// Render присипляє безкоштовний сервіс після 15 хв без зовнішніх запитів. Поки сервіс працює,
// він сам звертається до своєї публічної адреси кожні 10 хв, але лише в години KEEPALIVE_HOURS
// (за київським часом), щоб уночі засинати й не витрачати ліміт 750 безкоштовних годин на місяць.
const KEEPALIVE_URL = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '';
const KEEPALIVE_HOURS = process.env.KEEPALIVE_HOURS || '7-23';
function kyivHour(date = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' }).format(date));
}
function inKeepaliveWindow(hour, spec = KEEPALIVE_HOURS) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(spec.trim());
  if (!m) return false;
  const from = Number(m[1]); const to = Number(m[2]);
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}
function startKeepalive() {
  if (!KEEPALIVE_URL || KEEPALIVE_HOURS === 'off') return;
  const ping = () => {
    if (!inKeepaliveWindow(kyivHour())) return;
    fetch(KEEPALIVE_URL.replace(/\/$/, '') + '/api/health', { signal: AbortSignal.timeout(30000) })
      .catch((e) => console.error('Keepalive не вдався:', e.message));
  };
  setInterval(ping, 10 * 60000).unref();
  console.log(`Keepalive: ${KEEPALIVE_URL}, години ${KEEPALIVE_HOURS} за Києвом.`);
}

if (require.main === module) {
  init().then((d) => {
    server.listen(PORT, () => console.log(`Скриня працює: http://localhost:${PORT} (база: ${d.kind})`));
    startKeepalive();
  }).catch((e) => {
    console.error('Помилка запуску:', e.message);
    process.exit(1);
  });
}
module.exports = { server, init, getDb: () => db, inKeepaliveWindow, kyivHour };
