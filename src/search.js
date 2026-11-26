const { fetchWithTimeout, toISO, safeError } = require('./utils');

const TIME_RANGES = {
  all: { bing: '', google: '', brave: '', tavily: undefined, serper: '' },
  day: { bing: 'Day', google: 'd1', brave: 'pd', tavily: 'day', serper: 'qdr:d' },
  week: { bing: 'Week', google: 'd7', brave: 'pw', tavily: 'week', serper: 'qdr:w' },
  month: { bing: 'Month', google: 'm1', brave: 'pm', tavily: 'month', serper: 'qdr:m' },
  year: { bing: 'YYYY-MM-DD..YYYY-MM-DD', google: 'y1', brave: 'py', tavily: 'year', serper: 'qdr:y' },
};

function splitList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value || '').split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);
}

function cleanDomain(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

function domainAllowed(url, includeDomains, excludeDomains) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch (_) {
    return false;
  }
  const include = (includeDomains || []).map(cleanDomain).filter(Boolean);
  const exclude = (excludeDomains || []).map(cleanDomain).filter(Boolean);
  if (exclude.some((domain) => host === domain || host.endsWith(`.${domain}`))) return false;
  if (include.length && !include.some((domain) => host === domain || host.endsWith(`.${domain}`))) return false;
  return true;
}

function buildQuery(task = {}, provider = '') {
  const keywords = splitList(task.keywords);
  const excludedTerms = splitList(task.excludeTerms);
  const includeSites = splitList(task.includeSites);
  const excludeSites = splitList(task.excludeSites);
  const parts = [...keywords];
  if (provider !== 'tavily') {
    parts.push(...includeSites.map((site) => `site:${cleanDomain(site)}`));
    parts.push(...excludeSites.map((site) => `-site:${cleanDomain(site)}`));
  }
  parts.push(...excludedTerms.map((term) => `-${term}`));
  return parts.join(' ').trim();
}

async function readJson(response, provider) {
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    throw new Error(`${provider} 返回非 JSON 内容: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    const message = data?.error?.message || data?.message || data?.error || text.slice(0, 200);
    throw new Error(`${provider} API ${response.status}: ${message}`);
  }
  return data;
}

function normalize(items, provider, includeDomains, excludeDomains) {
  const results = [];
  for (const item of items || []) {
    const url = item?.url || item?.link || '';
    if (!/^https?:\/\//i.test(url)) continue;
    if (!domainAllowed(url, includeDomains, excludeDomains)) continue;
    results.push({
      title: String(item.title || item.name || url).replace(/\s+/g, ' ').trim(),
      url,
      snippet: String(item.snippet || item.description || item.content || '').replace(/\s+/g, ' ').trim(),
      source: provider,
      publishedAt: toISO(item.publishedAt || item.published_date || item.date || item.datePublished) || null,
    });
  }
  return results;
}

async function searchBing(config, query, options) {
  const url = new URL('https://api.bing.microsoft.com/v7.0/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(options.limit || 10, 50)));
  const freshness = TIME_RANGES[options.timeRange]?.bing;
  if (freshness && options.timeRange !== 'year') url.searchParams.set('freshness', freshness);
  if (options.market) url.searchParams.set('mkt', options.market);
  if (options.language) url.searchParams.set('setLang', options.language);
  const response = await fetchWithTimeout(url.toString(), {
    headers: {
      Accept: 'application/json',
      'Ocp-Apim-Subscription-Key': config.apiKey,
    },
  }, 30000);
  const data = await readJson(response, 'Bing');
  return normalize(data?.webPages?.value, 'bing', options.includeDomains, options.excludeDomains);
}

async function searchGoogle(config, query, options) {
  if (!config.googleCx) throw new Error('Google CSE 需要配置搜索引擎 ID（cx）');
  const url = new URL('https://www.googleapis.com/customsearch/v1');
  url.searchParams.set('key', config.apiKey);
  url.searchParams.set('cx', config.googleCx);
  url.searchParams.set('q', query);
  url.searchParams.set('num', String(Math.min(options.limit || 10, 10)));
  const dateRestrict = TIME_RANGES[options.timeRange]?.google;
  if (dateRestrict) url.searchParams.set('dateRestrict', dateRestrict);
  const excludeTerms = splitList(options.excludeTerms);
  if (excludeTerms.length) url.searchParams.set('excludeTerms', excludeTerms.join(' '));
  const response = await fetchWithTimeout(url.toString(), { headers: { Accept: 'application/json' } }, 30000);
  const data = await readJson(response, 'Google CSE');
  const items = (data?.items || []).map((item) => ({
    title: item.title,
    link: item.link,
    snippet: item.snippet,
    datePublished: item.pagemap?.metatags?.[0]?.datePublished,
  }));
  return normalize(items, 'google', options.includeDomains, options.excludeDomains);
}

async function searchBrave(config, query, options) {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(options.limit || 10, 20)));
  const freshness = TIME_RANGES[options.timeRange]?.brave;
  if (freshness) url.searchParams.set('freshness', freshness);
  if (options.country) url.searchParams.set('country', options.country);
  if (options.language) url.searchParams.set('search_lang', options.language);
  const response = await fetchWithTimeout(url.toString(), {
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': config.apiKey,
    },
  }, 30000);
  const data = await readJson(response, 'Brave');
  const items = (data?.web?.results || []).map((item) => ({
    title: item.title,
    url: item.url,
    description: item.description,
    age: item.age,
    datePublished: item.page_age,
  }));
  return normalize(items, 'brave', options.includeDomains, options.excludeDomains);
}

async function searchTavily(config, query, options) {
  const response = await fetchWithTimeout('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic',
      topic: 'general',
      max_results: Math.min(options.limit || 10, 20),
      time_range: TIME_RANGES[options.timeRange]?.tavily,
      include_domains: (options.includeDomains || []).map(cleanDomain),
      exclude_domains: (options.excludeDomains || []).map(cleanDomain),
      include_answer: false,
      include_raw_content: false,
    }),
  }, 30000);
  const data = await readJson(response, 'Tavily');
  return normalize(data?.results, 'tavily', options.includeDomains, options.excludeDomains);
}

async function searchSerper(config, query, options) {
  const body = {
    q: query,
    num: Math.min(options.limit || 10, 20),
  };
  const tbs = TIME_RANGES[options.timeRange]?.serper;
  if (tbs) body.tbs = tbs;
  if (options.country) body.gl = options.country.toLowerCase().slice(0, 2);
  if (options.language) body.hl = options.language.split('-')[0];
  const response = await fetchWithTimeout('https://google.serper.dev/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-API-KEY': config.apiKey,
    },
    body: JSON.stringify(body),
  }, 30000);
  const data = await readJson(response, 'Serper');
  return normalize(data?.organic, 'serper', options.includeDomains, options.excludeDomains);
}

const PROVIDERS = {
  bing: searchBing,
  google: searchGoogle,
  brave: searchBrave,
  tavily: searchTavily,
  serper: searchSerper,
};

async function searchWeb(task = {}, settings = {}) {
  const provider = String(settings.provider || 'tavily').toLowerCase();
  const handler = PROVIDERS[provider];
  if (!handler) throw new Error(`不支持的搜索服务: ${provider}`);
  if (!settings.apiKey) throw new Error(`请先在「自动检索 → 搜索配置」填写 ${provider} 的 API Key`);
  const includeDomains = splitList(task.includeSites).map(cleanDomain).filter(Boolean);
  const excludeDomains = splitList(task.excludeSites).map(cleanDomain).filter(Boolean);
  const query = buildQuery(task, provider);
  if (!buildQuery({ keywords: task.keywords }, provider)) throw new Error('检索任务需要至少一个关键词');
  const options = {
    limit: Number(task.limit || settings.maxResults || 10),
    timeRange: task.timeRange || settings.timeRange || 'week',
    market: settings.market || 'zh-CN',
    country: settings.country || '',
    language: settings.language || 'zh-CN',
    includeDomains,
    excludeDomains,
    excludeTerms: splitList(task.excludeTerms),
  };
  const results = await handler(settings, query, options);
  return results.slice(0, options.limit);
}

async function testSearch(settings = {}) {
  const results = await searchWeb({ keywords: ['测试'], limit: 1, timeRange: 'all' }, settings);
  return { ok: true, count: results.length, sample: results[0] || null };
}

module.exports = { searchWeb, testSearch, PROVIDERS, TIME_RANGES, buildQuery, domainAllowed };
