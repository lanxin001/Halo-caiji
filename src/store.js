const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULTS = {
  settings: {
    halo: {
      baseUrl: '',
      token: '',
    },
    ai: {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
      prompt: '你是一个中文博客编辑。请对给定文章进行改写润色，保持原意但换一种表达，去除广告和无关内容。输出严格的 JSON：{"title":"标题","content":"改写后的 Markdown 正文","summary":"120字以内摘要","tags":["标签1","标签2"]}。只输出 JSON，不要附加解释。',
    },
    collector: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      uploadImages: true,
      imageAttribution: true,
      rssLimit: 10,
      autoAnalyze: true,
      autoTags: true,
    },
    search: {
      provider: 'tavily',
      apiKey: '',
      googleCx: '',
      market: 'zh-CN',
      country: 'cn',
      language: 'zh-CN',
      maxResults: 10,
      timeRange: 'week',
    },
    pixabay: {
      apiKey: '',
      lang: 'zh',
    },
  },
  drafts: [],
  jobs: [],
  searchTasks: [],
  searchRuns: [],
  logs: [],
};

let state = null;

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

function load() {
  if (state) return state;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let saved = {};
  if (fs.existsSync(STORE_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    } catch (err) {
      console.warn('[store] 无法解析 store.json，将使用默认配置:', err.message);
    }
  }
  state = deepMerge(DEFAULTS, saved);
  if (!Array.isArray(state.drafts)) state.drafts = [];
  if (!Array.isArray(state.jobs)) state.jobs = [];
  if (!Array.isArray(state.searchTasks)) state.searchTasks = [];
  if (!Array.isArray(state.searchRuns)) state.searchRuns = [];
  if (!Array.isArray(state.logs)) state.logs = [];
  return state;
}

function save() {
  if (!state) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(state, null, 2);
  try {
    fs.writeFileSync(STORE_PATH, payload, 'utf8');
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, STORE_PATH);
  }
}

function update(mutator) {
  const current = load();
  const result = mutator(current);
  save();
  return result === undefined ? current : result;
}

function addLog(level, message, detail = '', ownerId = null) {
  update((s) => {
    s.logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: new Date().toISOString(),
      level,
      message,
      detail: String(detail || '').slice(0, 600),
      ownerId: ownerId || null,
    });
    s.logs = s.logs.slice(0, 200);
  });
}

module.exports = { DEFAULTS, load, save, update, addLog, STORE_PATH };
