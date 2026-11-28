const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const USERS_PATH = path.join(__dirname, '..', 'data', 'users.json');

// 旧版单用户凭据哈希（仅用于首次迁移到多用户体系，不包含明文密码）
const LEGACY_ADMIN = {
  username: 'admin',
  salt: '596c078d5d18816cb880c74260965f3e',
  hash: 'a95a8d1e9e83f0384d1cf227cd6b3e4774b0ed3bd8a1c36497e094ae57f4021a97055669516ff6776de415a510f050a7fd92addcf08f60a0daae3aaa6de55694',
};

const USERNAME_RE = /^[a-zA-Z0-9_.-]{2,32}$/;
let state = null;

function newId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object'
      ? deepMerge(base[key], value)
      : value;
  }
  return result;
}

function defaultSettings() {
  return clone(store.DEFAULTS.settings);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return {
    salt,
    hash: crypto.scryptSync(String(password || ''), salt, 64).toString('hex'),
  };
}

function passwordMatches(password, salt, hash) {
  try {
    const candidate = crypto.scryptSync(String(password || ''), String(salt || ''), 64);
    const expected = Buffer.from(String(hash || ''), 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  } catch (_) {
    return false;
  }
}

function maskToken(value) {
  const text = String(value || '');
  return text ? `****${text.slice(-4)}` : '';
}

function normalizeHalo(input = {}) {
  return {
    baseUrl: String(input.baseUrl || '').trim().replace(/\/+$/, ''),
    token: String(input.token || '').trim(),
  };
}

function publicUser(user, includeSite = false) {
  if (!user) return null;
  const result = {
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    role: user.role === 'admin' ? 'admin' : 'user',
    status: user.status === 'disabled' ? 'disabled' : 'active',
    hasSite: Boolean(user.halo?.baseUrl && user.halo?.token),
    siteBaseUrl: user.halo?.baseUrl || '',
    createdAt: user.createdAt || null,
    updatedAt: user.updatedAt || null,
    lastLoginAt: user.lastLoginAt || null,
  };
  if (includeSite) {
    result.site = {
      baseUrl: user.halo?.baseUrl || '',
      token: maskToken(user.halo?.token),
      hasToken: Boolean(user.halo?.token),
    };
  }
  return result;
}

function migrateLegacy(stateData) {
  const legacyHalo = store.load().settings?.halo || {};
  const admin = {
    id: newId(),
    username: LEGACY_ADMIN.username,
    displayName: '管理员',
    role: 'admin',
    status: 'active',
    salt: LEGACY_ADMIN.salt,
    hash: LEGACY_ADMIN.hash,
    halo: normalizeHalo(legacyHalo),
    settings: deepMerge(defaultSettings(), clone(store.load().settings || {})),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastLoginAt: null,
  };
  stateData.users = [admin];
  stateData.legacyMigrated = false;
  return admin;
}

function ensureState() {
  if (state) return state;
  let loaded = null;
  try {
    if (fs.existsSync(USERS_PATH)) loaded = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
  } catch (err) {
    console.warn('[users] 无法解析 users.json，将重新初始化:', err.message);
  }
  if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.users)) {
    loaded = { users: [], legacyMigrated: false };
  }
  let adminId = null;
  if (!loaded.users.length) {
    adminId = migrateLegacy(loaded).id;
  }
  // 兼容早期 users.json：补齐每个用户的独立设置
  for (const user of loaded.users) {
    if (!user.settings || typeof user.settings !== 'object') {
      user.settings = user.role === 'admin'
        ? deepMerge(defaultSettings(), clone(store.load().settings || {}))
        : defaultSettings();
    }
  }

  // 旧数据补齐 ownerId：全部归到管理员，保证升级后不会出现“无主”草稿。
  if (!loaded.legacyMigrated) {
    adminId = adminId || loaded.users.find((u) => u.role === 'admin')?.id || loaded.users[0]?.id;
    store.update((s) => {
      for (const key of ['drafts', 'jobs', 'searchTasks', 'searchRuns', 'logs']) {
        if (!Array.isArray(s[key])) continue;
        for (const item of s[key]) {
          if (!item || typeof item !== 'object' || item.ownerId) continue;
          item.ownerId = adminId;
        }
      }
    });
    loaded.legacyMigrated = true;
  }

  state = loaded;
  persist();
  return state;
}

function persist() {
  fs.mkdirSync(path.dirname(USERS_PATH), { recursive: true });
  const payload = JSON.stringify(state, null, 2);
  try {
    fs.writeFileSync(USERS_PATH, payload, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
    const tmp = `${USERS_PATH}.tmp`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, USERS_PATH);
  }
}

function update(mutator) {
  const current = ensureState();
  const result = mutator(current);
  persist();
  return result === undefined ? current.users : result;
}

function list() {
  return ensureState().users.map((user) => publicUser(user));
}

function getById(id) {
  if (!id) return null;
  return ensureState().users.find((user) => user.id === id) || null;
}

function getByUsername(username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return null;
  return ensureState().users.find((user) => user.username.toLowerCase() === name) || null;
}

function verifyCredentials(username, password) {
  const user = getByUsername(username);
  if (!user || user.status === 'disabled') return null;
  return passwordMatches(password, user.salt, user.hash) ? user : null;
}

function touchLogin(id) {
  update(() => {
    const user = getById(id);
    if (user) {
      user.lastLoginAt = new Date().toISOString();
      user.updatedAt = user.lastLoginAt;
    }
  });
}

function validateUsername(username, excludeId = null) {
  const name = String(username || '').trim();
  if (!USERNAME_RE.test(name)) throw new Error('用户名需为 2-32 位字母、数字、点、下划线或连字符');
  const existing = getByUsername(name);
  if (existing && existing.id !== excludeId) throw new Error('用户名已存在');
  return name;
}

function validatePassword(password) {
  const text = String(password || '');
  if (text.length < 6) throw new Error('密码至少 6 位');
  return text;
}

function createUser(input = {}) {
  const username = validateUsername(input.username);
  const password = validatePassword(input.password);
  const role = input.role === 'admin' ? 'admin' : 'user';
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const user = {
    id: newId(),
    username,
    displayName: String(input.displayName || username).trim().slice(0, 60) || username,
    role,
    status: input.status === 'disabled' ? 'disabled' : 'active',
    salt,
    hash,
    halo: normalizeHalo(input.halo),
    settings: defaultSettings(),
    createdAt: now,
    updatedAt: now,
    lastLoginAt: null,
  };
  update((s) => s.users.push(user));
  return publicUser(user);
}

function updateUser(id, patch = {}) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  if (patch.username !== undefined) {
    user.username = validateUsername(patch.username, id);
  }
  if (patch.displayName !== undefined) {
    user.displayName = String(patch.displayName || user.username).trim().slice(0, 60) || user.username;
  }
  if (patch.role !== undefined) {
    if (!['admin', 'user'].includes(patch.role)) throw new Error('角色无效');
    if (user.role === 'admin' && patch.role !== 'admin' && countAdmins() <= 1) {
      throw new Error('至少需要保留一名管理员');
    }
    user.role = patch.role;
  }
  if (patch.status !== undefined) {
    if (!['active', 'disabled'].includes(patch.status)) throw new Error('状态无效');
    if (user.role === 'admin' && patch.status === 'disabled' && countAdmins() <= 1) {
      throw new Error('至少需要启用一名管理员');
    }
    user.status = patch.status;
  }
  if (patch.halo !== undefined) {
    const incoming = { ...patch.halo };
    if (incoming.token !== undefined) {
      if (incoming.token === '__CLEAR__') incoming.token = '';
      else if (String(incoming.token).startsWith('****')) incoming.token = user.halo?.token || '';
    }
    user.halo = normalizeHalo({ ...user.halo, ...incoming });
  }
  user.updatedAt = new Date().toISOString();
  update(() => {});
  return publicUser(user);
}

function countAdmins() {
  return ensureState().users.filter((u) => u.role === 'admin' && u.status !== 'disabled').length;
}

function setPassword(id, password) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  const hashed = hashPassword(validatePassword(password));
  user.salt = hashed.salt;
  user.hash = hashed.hash;
  user.updatedAt = new Date().toISOString();
  update(() => {});
  return true;
}

function changePassword(id, oldPassword, newPassword) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  if (!passwordMatches(oldPassword, user.salt, user.hash)) throw new Error('当前密码不正确');
  return setPassword(id, newPassword);
}

function deleteUser(id) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  if (user.role === 'admin' && countAdmins() <= 1) throw new Error('不能删除最后一名管理员');
  update((s) => {
    s.users = s.users.filter((item) => item.id !== id);
  });
  return true;
}

function updateSite(id, incoming = {}) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  const next = normalizeHalo({ ...user.halo, ...incoming });
  const token = String(incoming.token ?? '');
  if (!token || token.startsWith('****')) next.token = user.halo?.token || '';
  if (token === '__CLEAR__') next.token = '';
  user.halo = next;
  user.updatedAt = new Date().toISOString();
  update(() => {});
  return publicUser(user, true).site;
}

function siteView(id) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  return publicUser(user, true).site;
}

/** 发布时使用的 Halo 配置：优先用户自己的站点；老管理员可回退到旧全局配置。 */
function getHaloConfig(id) {
  const user = getById(id);
  if (!user) return { baseUrl: '', token: '' };
  const halo = normalizeHalo(user.halo);
  if (halo.baseUrl || halo.token) return halo;
  // 完全未填写过时才回退旧全局配置，避免误用其他用户的站点
  if (user.role === 'admin') return normalizeHalo(store.load().settings?.halo || {});
  return halo;
}

/** 原始设置（含真实密钥），仅供服务端内部使用。 */
function getSettings(id) {
  const user = getById(id);
  if (!user) return defaultSettings();
  return deepMerge(defaultSettings(), clone(user.settings || {}));
}

/** 展示用设置：密钥打码，并带上 hasToken / hasKey 标记。 */
function publicSettings(id) {
  const user = getById(id);
  const copy = getSettings(id);
  copy.halo = {
    baseUrl: user?.halo?.baseUrl || '',
    token: maskToken(user?.halo?.token),
    hasToken: Boolean(user?.halo?.token),
  };
  for (const key of ['ai', 'search', 'pixabay']) {
    if (!copy[key] || typeof copy[key] !== 'object') copy[key] = {};
    copy[key].apiKey = maskToken(copy[key].apiKey);
    copy[key].hasKey = Boolean(getSettings(id)[key]?.apiKey);
  }
  return copy;
}

/** 合并保存用户设置；站点信息单独写入 user.halo。 */
function updateSettings(id, incoming = {}) {
  const user = getById(id);
  if (!user) throw new Error('用户不存在');
  const patch = clone(incoming || {});
  if (patch.halo !== undefined) {
    updateSite(id, patch.halo);
    delete patch.halo;
  }
  const current = getSettings(id);
  for (const key of ['ai', 'search', 'pixabay']) {
    const incomingKey = patch[key]?.apiKey;
    if (incomingKey === undefined) continue;
    if (incomingKey === '__CLEAR__') patch[key].apiKey = '';
    else if (String(incomingKey).startsWith('****')) patch[key].apiKey = current[key]?.apiKey || '';
  }
  const next = deepMerge(current, patch);
  user.settings = next;
  user.updatedAt = new Date().toISOString();
  update(() => {});
  return publicSettings(id);
}

module.exports = {
  USERS_PATH,
  list,
  getSettings,
  publicSettings,
  updateSettings,
  getById,
  getByUsername,
  publicUser,
  verifyCredentials,
  touchLogin,
  createUser,
  updateUser,
  setPassword,
  changePassword,
  deleteUser,
  updateSite,
  siteView,
  getHaloConfig,
  countAdmins,
};
