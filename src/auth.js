const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const users = require('./users');

const SESSION_COOKIE = 'halo_publisher_session';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 天
const SECRET_PATH = path.join(__dirname, '..', 'data', '.auth-secret');
const revokedTokens = new Set(); // 登出后立即失效的 token（进程内有效）

function parseCookies(header = '') {
  const result = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(value);
  }
  return result;
}

function loadSecret() {
  try {
    const existing = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (existing) return existing;
  } catch (_) {
    // 首次运行，生成新密钥
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(SECRET_PATH), { recursive: true });
  fs.writeFileSync(SECRET_PATH, secret, { mode: 0o600 });
  return secret;
}

const SECRET = loadSecret();

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}

function verifyPassword(username, password) {
  return Boolean(users.verifyCredentials(username, password));
}

function createSession(user) {
  const record = typeof user === 'string' ? users.getByUsername(user) : user;
  if (!record) return null;
  const payload = Buffer.from(JSON.stringify({
    u: record.username,
    id: record.id,
    iat: Date.now(),
    exp: Date.now() + SESSION_MAX_AGE,
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function parseSession(token) {
  if (!token || typeof token !== 'string') return null;
  if (revokedTokens.has(token)) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = sign(payload);
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!(Number(data.exp) > Date.now())) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function isSessionValid(token) {
  return Boolean(sessionFromToken(token));
}

function sessionFromToken(token) {
  const data = parseSession(token);
  if (!data) return null;
  // 老会话没有 id 字段，按用户名兼容
  const user = data.id ? users.getById(data.id) : users.getByUsername(data.u);
  if (!user || user.status === 'disabled') return null;
  return user;
}

function requestUser(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return sessionFromToken(token);
}

function requestIsAuthed(req) {
  return Boolean(requestUser(req));
}

function sessionCookie(token) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MAX_AGE / 1000)}`;
}

function revokeToken(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) revokedTokens.add(token);
  // 控制内存占用：只保留最近 500 个失效 token
  if (revokedTokens.size > 500) {
    const arr = Array.from(revokedTokens);
    for (const t of arr.slice(0, revokedTokens.size - 500)) revokedTokens.delete(t);
  }
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function authMiddleware(req, res, next) {
  const user = requestUser(req);
  if (user) {
    req.user = users.publicUser(user);
    req.userRecord = user;
    return next();
  }

  // API 请求返回 401，页面请求跳转到登录页
  if (req.path.startsWith('/api/') || req.method !== 'GET') {
    return res.status(401).json({ ok: false, error: '未登录或登录已过期，请重新登录' });
  }
  return res.redirect(302, '/login.html');
}

function requireAdmin(req, res, next) {
  if (req.user?.role === 'admin') return next();
  return res.status(403).json({ ok: false, error: '仅管理员可执行此操作' });
}

module.exports = {
  USERNAME: 'admin', // 兼容旧调用；实际用户列表以 users.js 为准
  SESSION_COOKIE,
  verifyPassword,
  createSession,
  isSessionValid,
  requestUser,
  requestIsAuthed,
  sessionCookie,
  clearSessionCookie,
  revokeToken,
  authMiddleware,
  requireAdmin,
};
