const path = require('node:path');
const express = require('express');
const store = require('./store');
const { HaloClient } = require('./halo');
const { collectFromUrl, collectFromRss, collectFromFile } = require('./collector');
const { collectImages, publishPhotos } = require('./photos');
const { collectWordMianFei, CATEGORIES: WORDMIANFEI_CATEGORIES } = require('./wordmianfei');
const { downloadDraftFilesLocally, listLocalDownloads, openLocalFolder } = require('./localFiles');
const { processArticle, testConnection: testAi } = require('./ai');
const { testSearch } = require('./search');
const { runSearchTask, nextRunFromNow } = require('./searchRunner');
const { markdownToHtml, slugify, truncate, newId, safeError, stripWordMianFeiSeoText, stripWordMianFeiSeoLines } = require('./utils');
const { getClient, findDraft, updateDraft, saveToHalo, uploadCover, uploadImages, uploadAttachments } = require('./publisher');
const scheduler = require('./scheduler');
const auth = require('./auth');
const users = require('./users');

const app = express();
const PORT = Number(process.env.PORT || 3789);

app.use(express.json({ limit: '30mb' }));

// 登录相关接口：无需鉴权
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = users.verifyCredentials(username, password);
  if (!user) {
    return res.status(401).json({ ok: false, error: '用户名或密码错误，或账号已停用' });
  }
  const token = auth.createSession(user);
  res.setHeader('Set-Cookie', auth.sessionCookie(token));
  users.touchLogin(user.id);
  res.json({ ok: true, username: user.username, user: users.publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  auth.revokeToken(req);
  res.setHeader('Set-Cookie', auth.clearSessionCookie());
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = auth.requestUser(req);
  if (!user) return res.status(401).json({ ok: false, error: '未登录' });
  res.json({ ok: true, username: user.username, user: users.publicUser(user) });
});

// 登录页公开，其余所有静态资源和 API 均需登录
app.get('/login.html', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
});
app.use(auth.authMiddleware);

app.use(express.static(path.join(__dirname, '..', 'public'), {
  // 页面持续迭代，禁用缓存，避免浏览器仍执行旧版 app.js 导致新采集模式传参错误
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  },
}));

function mask(value) {
  const text = String(value || '');
  return text ? `****${text.slice(-4)}` : '';
}

function mergeNested(target, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return target;
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object') {
      mergeNested(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function splitList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value || '').split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);
}

function normalizeSearchTask(body = {}, existing = null, ownerId = null) {
  const source = { ...(existing || {}), ...body };
  const task = {
    id: existing?.id || newId(),
    ownerId: existing?.ownerId || ownerId,
    name: String(source.name || '未命名检索任务').trim(),
    keywords: splitList(source.keywords),
    excludeTerms: splitList(source.excludeTerms),
    includeSites: splitList(source.includeSites),
    excludeSites: splitList(source.excludeSites),
    timeRange: source.timeRange || 'week',
    limit: Math.max(1, Math.min(50, Number(source.limit || 10))),
    minChars: Math.max(0, Number(source.minChars || 0)),
    defaultTags: splitList(source.defaultTags),
    defaultCategories: splitList(source.defaultCategories),
    aiEnabled: Boolean(source.aiEnabled),
    aiMode: source.aiMode || 'all',
    aiPrompt: String(source.aiPrompt || ''),
    enabled: Boolean(source.enabled),
    intervalMinutes: Math.max(5, Number(source.intervalMinutes || 60)),
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastRunAt: existing?.lastRunAt || null,
    lastRunStatus: existing?.lastRunStatus || null,
    lastRunSummary: existing?.lastRunSummary || '',
    nextRunAt: existing?.nextRunAt || null,
  };
  if (!task.keywords.length) throw new Error('请至少填写一个关键词');
  if (task.enabled && (body.intervalMinutes !== undefined || !existing)) task.nextRunAt = nextRunFromNow(task);
  return task;
}

function currentUserId(req) {
  return req.user?.id || null;
}

function publicSettings(req) {
  return users.publicSettings(currentUserId(req));
}

// 所有业务数据按 ownerId 隔离；旧数据在 users.js 初始化时已归属管理员。
function ownItems(req, key) {
  const id = currentUserId(req);
  const items = store.load()[key] || [];
  if (!id) return items;
  return items.filter((item) => item && typeof item === 'object' && item.ownerId === id);
}

function ownEntity(req, key, id) {
  return ownItems(req, key).find((item) => item.id === id) || null;
}

function ownDraft(req, id) {
  return ownEntity(req, 'drafts', id);
}

function requireOwn(req, res, key, id, label = '记录') {
  const entity = ownEntity(req, key, id);
  if (!entity) {
    res.status(404).json({ ok: false, error: `${label}不存在或无权限` });
    return null;
  }
  return entity;
}

function jsonError(res, err, status = 500) {
  const message = safeError(err);
  store.addLog('error', '请求处理失败', message);
  res.status(status).json({ ok: false, error: message });
}

function makeDraft(article, sourceType = 'url', ownerId = null) {
  return {
    id: newId(),
    ownerId,
    title: article.title || '未命名文章',
    slug: slugify(article.title || `post-${Date.now()}`),
    summary: article.summary || '',
    content: article.content || '',
    cover: article.cover || '',
    tags: Array.isArray(article.tags) ? article.tags : [],
    categories: Array.isArray(article.categories) ? article.categories : [],
    author: article.author || '',
    sourceUrl: article.sourceUrl || '',
    sourceType,
    sourceCategory: article.sourceCategory || '',
    imageUrls: Array.isArray(article.imageUrls) ? article.imageUrls : [],
    imageReferer: article.imageReferer || '',
    attachments: Array.isArray(article.attachments) ? article.attachments : [],
    attachmentSources: Array.isArray(article.attachmentSources) ? article.attachmentSources : [],
    publishedAt: article.publishedAt || null,
    status: 'draft',
    haloName: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    warning: article.warning || '',
  };
}

function isDuplicate(state, article, ownerId = null) {
  if (!article.sourceUrl) return false;
  return state.drafts.some((draft) => (!ownerId || draft.ownerId === ownerId) && draft.sourceUrl === article.sourceUrl);
}

// ---------- 当前用户与个人设置 ----------
app.get('/api/me', (req, res) => {
  res.json({ ok: true, user: users.publicUser(req.userRecord, true) });
});

app.get('/api/me/site', (req, res) => {
  res.json({ ok: true, site: users.siteView(currentUserId(req)) });
});

app.put('/api/me/site', (req, res) => {
  try {
    const site = users.updateSite(currentUserId(req), req.body || {});
    store.addLog('info', '个人站点配置已保存', site.baseUrl, currentUserId(req));
    res.json({ ok: true, site });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.post('/api/me/site/test', async (req, res) => {
  try {
    const saved = users.getHaloConfig(currentUserId(req));
    const incoming = req.body || {};
    const baseUrl = String(incoming.baseUrl || '').trim() || saved.baseUrl;
    let token = String(incoming.token || '').trim();
    if (!token || token.startsWith('****')) token = saved.token;
    if (token === '__CLEAR__') token = '';
    res.json({ ok: true, result: await new HaloClient({ baseUrl, token }).testConnection() });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

app.post('/api/me/password', (req, res) => {
  try {
    users.changePassword(currentUserId(req), req.body?.oldPassword, req.body?.newPassword);
    store.addLog('info', '密码已修改', '', currentUserId(req));
    res.json({ ok: true });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

// ---------- 用户管理（管理员专用） ----------
app.get('/api/users', auth.requireAdmin, (_req, res) => {
  res.json({ ok: true, users: users.list() });
});

app.post('/api/users', auth.requireAdmin, (req, res) => {
  try {
    const user = users.createUser(req.body || {});
    store.addLog('info', '已创建用户', `${user.username}（${user.role}）`, currentUserId(req));
    res.json({ ok: true, user });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.put('/api/users/:id', auth.requireAdmin, (req, res) => {
  try {
    res.json({ ok: true, user: users.updateUser(req.params.id, req.body || {}) });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.delete('/api/users/:id', auth.requireAdmin, (req, res) => {
  try {
    if (req.params.id === currentUserId(req)) throw new Error('不能删除当前登录的账号');
    users.deleteUser(req.params.id);
    store.update((s) => {
      for (const key of ['drafts', 'jobs', 'searchTasks', 'searchRuns', 'logs']) {
        if (Array.isArray(s[key])) s[key] = s[key].filter((item) => item?.ownerId !== req.params.id);
      }
    });
    res.json({ ok: true });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.post('/api/users/:id/password', auth.requireAdmin, (req, res) => {
  try {
    users.setPassword(req.params.id, req.body?.password);
    res.json({ ok: true });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.post('/api/users/:id/toggle', auth.requireAdmin, (req, res) => {
  try {
    res.json({ ok: true, user: users.updateUser(req.params.id, { status: req.body?.enabled ? 'active' : 'disabled' }) });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

// ---------- 配置（按用户隔离） ----------
app.get('/api/settings', (req, res) => res.json({ ok: true, settings: publicSettings(req) }));

app.post('/api/settings', (req, res) => {
  try {
    const settings = users.updateSettings(currentUserId(req), req.body?.settings || {});
    store.addLog('info', '配置已保存', '', currentUserId(req));
    res.json({ ok: true, settings });
  } catch (err) {
    jsonError(res, err, 400);
  }
});

app.post('/api/settings/test-halo', async (req, res) => {
  try {
    const saved = users.getHaloConfig(currentUserId(req));
    const incoming = req.body?.settings || {};
    const baseUrl = String(incoming.baseUrl || '').trim() || saved.baseUrl;
    let token = String(incoming.token || '').trim();
    if (!token || token.startsWith('****')) token = saved.token;
    if (token === '__CLEAR__') token = '';
    res.json({ ok: true, result: await new HaloClient({ baseUrl, token }).testConnection() });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

app.post('/api/settings/test-ai', async (req, res) => {
  try {
    const real = users.getSettings(currentUserId(req)).ai;
    const settings = mergeNested(JSON.parse(JSON.stringify(real)), req.body?.settings || {});
    if (String(settings.apiKey || '').startsWith('****')) settings.apiKey = real.apiKey;
    settings.enabled = true;
    res.json({ ok: true, result: await testAi(settings) });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

// 自动检索配置与任务
app.post('/api/search/test', async (req, res) => {
  try {
    const real = users.getSettings(currentUserId(req)).search;
    const settings = mergeNested(JSON.parse(JSON.stringify(real)), req.body?.settings || {});
    if (String(settings.apiKey || '').startsWith('****')) settings.apiKey = real.apiKey;
    res.json({ ok: true, result: await testSearch(settings) });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

app.get('/api/search/tasks', (req, res) => {
  res.json({ ok: true, tasks: ownItems(req, 'searchTasks') });
});

app.post('/api/search/tasks', (req, res) => {
  try {
    const task = normalizeSearchTask(req.body || {}, null, currentUserId(req));
    store.update((s) => s.searchTasks.unshift(task));
    store.addLog('info', '已创建自动检索任务', task.name, currentUserId(req));
    res.json({ ok: true, task });
  } catch (err) {
    jsonError(res, err);
  }
});

app.put('/api/search/tasks/:id', (req, res) => {
  try {
    const existing = requireOwn(req, res, 'searchTasks', req.params.id, '任务');
    if (!existing) return;
    const task = normalizeSearchTask(req.body || {}, existing, currentUserId(req));
    store.update((s) => {
      const index = s.searchTasks.findIndex((item) => item.id === existing.id);
      if (index >= 0) s.searchTasks[index] = task;
    });
    res.json({ ok: true, task });
  } catch (err) {
    jsonError(res, err);
  }
});

app.delete('/api/search/tasks/:id', (req, res) => {
  if (!requireOwn(req, res, 'searchTasks', req.params.id, '任务')) return;
  store.update((s) => {
    s.searchTasks = s.searchTasks.filter((item) => item.id !== req.params.id);
  });
  res.json({ ok: true });
});

app.post('/api/search/tasks/:id/toggle', (req, res) => {
  if (!requireOwn(req, res, 'searchTasks', req.params.id, '任务')) return;
  store.update((s) => {
    const task = s.searchTasks.find((item) => item.id === req.params.id);
    if (!task) return;
    task.enabled = Boolean(req.body?.enabled);
    task.nextRunAt = task.enabled ? nextRunFromNow(task) : null;
    task.updatedAt = new Date().toISOString();
  });
  res.json({ ok: true });
});

app.post('/api/search/tasks/:id/run', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'searchTasks', req.params.id, '任务')) return;
    const run = await runSearchTask(req.params.id);
    res.json({ ok: run.status === 'done', run, drafts: ownItems(req, 'drafts').filter((d) => run.draftIds.includes(d.id)) });
  } catch (err) {
    jsonError(res, err);
  }
});

app.get('/api/search/runs', (req, res) => {
  res.json({ ok: true, runs: ownItems(req, 'searchRuns').slice(0, 100) });
});

// 采集
app.post('/api/collect', async (req, res) => {
  try {
    const { type = 'url', value = '', file = {}, limit } = req.body || {};
    const collectorSettings = users.getSettings(currentUserId(req)).collector;
    const options = {
      userAgent: collectorSettings.userAgent,
      limit: limit || collectorSettings.rssLimit,
      autoAnalyze: collectorSettings.autoAnalyze !== false,
      autoTags: collectorSettings.autoTags !== false,
    };
    let articles = [];
    if (type === 'rss') {
      articles = await collectFromRss(value, options);
    } else if (type === 'wechat') {
      articles = [await collectFromUrl(value, { ...options, kind: 'wechat' })];
    } else if (type === 'url') {
      articles = [await collectFromUrl(value, options)];
    } else if (type === 'file') {
      articles = [await collectFromFile({ ...file, autoAnalyze: options.autoAnalyze, autoTags: options.autoTags })];
    } else if (type === 'wordmianfei') {
      const result = await collectWordMianFei({
        mode: req.body?.wmfMode || 'category',
        value,
        category: req.body?.wmfCategory || '',
        limit: limit || 10,
        sort: req.body?.wmfSort || '',
        userAgent: options.userAgent,
        autoAnalyze: options.autoAnalyze,
        autoTags: options.autoTags,
      });
      articles = result.articles;
      if (result.skipped?.length) {
        articles.forEach((article, index) => {
          const skipped = result.skipped.find((item) => item.url === article.sourceUrl);
          if (skipped) article.warning = skipped.error;
        });
      }
    } else if (type === 'manual') {
      const raw = String(value || '');
      articles = [{
        title: raw.split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^#{1,6}\s*/, '').slice(0, 120) || '手动创建文章',
        content: raw,
        summary: truncate(raw, 220),
        tags: [],
      }];
      if (options.autoAnalyze) {
        const { analyzeArticle } = require('./analyze');
        articles = articles.map((a) => analyzeArticle(a, ''));
        if (!options.autoTags) articles = articles.map((a) => ({ ...a, tags: [] }));
      }
    } else {
      throw new Error('不支持的采集类型');
    }

    const created = store.update((s) => {
      const drafts = [];
      for (const article of articles) {
        if (isDuplicate(s, article, currentUserId(req))) continue;
        const draft = makeDraft(article, type, currentUserId(req));
        s.drafts.unshift(draft);
        drafts.push(draft);
      }
      return drafts;
    });
    // Word 模板采集：可选同时把预览图和 docx 下载到本地 data/downloads
    const localDownloads = [];
    if (type === 'wordmianfei' && req.body?.downloadLocal && created.length) {
      for (const draft of created) {
        try {
          const result = await downloadDraftFilesLocally(draft.id, { silent: true });
          draft.localFiles = result;
          localDownloads.push({ draftId: draft.id, ...result });
        } catch (err) {
          localDownloads.push({ draftId: draft.id, error: safeError(err) });
          store.addLog('warn', '本地文件下载失败', `${draft.title}：${safeError(err)}`, currentUserId(req));
        }
      }
    }
    store.addLog('info', '采集完成', `类型 ${type}，新增 ${created.length} 篇${localDownloads.length ? `，本地下载 ${localDownloads.length} 篇` : ''}`, currentUserId(req));
    res.json({ ok: true, drafts: created, total: articles.length, localDownloads });
  } catch (err) {
    jsonError(res, err);
  }
});

// 图片采集与相册发布
app.get('/api/photos/groups', async (req, res) => {
  try {
    const groups = await getClient(currentUserId(req)).listPhotoGroups();
    res.json({ ok: true, groups });
  } catch (err) {
    jsonError(res, err);
  }
});

// Halo 分类/标签列表（供草稿发布下拉选择）
app.get('/api/taxonomy', async (req, res) => {
  try {
    const data = await getClient(currentUserId(req)).listTaxonomy();
    const simplify = (items = []) => items.map((item) => ({
      name: item?.metadata?.name || '',
      displayName: item?.spec?.displayName || item?.metadata?.name || '',
      slug: item?.spec?.slug || '',
    })).filter((item) => item.name);
    res.json({
      ok: true,
      categories: simplify(data.categories),
      tags: simplify(data.tags),
    });
  } catch (err) {
    jsonError(res, err);
  }
});

// Word免费网采集配置（分类列表）
app.get('/api/wordmianfei/categories', (_req, res) => {
  res.json({ ok: true, categories: WORDMIANFEI_CATEGORIES });
});

app.post('/api/photos/collect', async (req, res) => {
  try {
    const settings = users.getSettings(currentUserId(req));
    const result = await collectImages({
      mode: req.body?.mode || 'urls',
      value: req.body?.value || '',
      limit: req.body?.limit || 30,
      order: req.body?.order || 'date',
      catehow: req.body?.catehow || '',
      catewhat: req.body?.catewhat || '',
      deviceId: req.body?.deviceId || '',
      excludeIds: Array.isArray(req.body?.excludeIds) ? req.body.excludeIds : [],
      provider: req.body?.provider || '360',
      size: req.body?.size || 'all',
      safeSearch: req.body?.safeSearch !== false,
      verify: req.body?.verify !== false,
      excludeSites: Array.isArray(req.body?.excludeSites)
        ? req.body.excludeSites
        : String(req.body?.excludeSites || '').split(/[,，\n]/).map((site) => site.trim()).filter(Boolean),
      searchSettings: settings.search,
      category: req.body?.category || '',
      orientation: req.body?.orientation || 'all',
      pixabayOrder: req.body?.pixabayOrder || 'popular',
      pixabayLang: settings.pixabay?.lang || 'zh',
      yeskyMode: req.body?.yeskyMode || '',
      yeskyCategory: req.body?.yeskyCategory || req.body?.category || '',
      pixabayApiKey: (() => {
        const incoming = String(req.body?.pixabayApiKey || '').trim();
        if (incoming && !incoming.startsWith('****') && incoming !== '__CLEAR__') return incoming;
        return settings.pixabay?.apiKey || '';
      })(),
      userAgent: settings.collector.userAgent,
    });
    store.addLog('info', '图片采集完成', `采集到 ${result.items.length} 张图片，跳过 ${result.skipped.length} 个地址`, currentUserId(req));
    res.json({ ok: true, ...result });
  } catch (err) {
    jsonError(res, err);
  }
});

app.post('/api/photos/publish', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) throw new Error('请先选择要发布的图片');
    const results = await publishPhotos(getClient(currentUserId(req)), items, {
      group: req.body?.group || null,
      tags: Array.isArray(req.body?.tags) ? req.body.tags : [],
      description: req.body?.description || '',
      sourceUrl: req.body?.sourceUrl || '',
      addSource: req.body?.addSource !== false,
      userAgent: users.getSettings(currentUserId(req)).collector.userAgent,
    });
    const okCount = results.filter((item) => item.status === 'ok').length;
    const failedCount = results.length - okCount;
    store.addLog(failedCount ? 'warn' : 'info', '相册发布完成', `成功 ${okCount}，失败 ${failedCount}`, currentUserId(req));
    res.json({ ok: true, results, okCount, failedCount });
  } catch (err) {
    jsonError(res, err);
  }
});

// 草稿
app.get('/api/drafts', (req, res) => {
  const drafts = ownItems(req, 'drafts');
  res.json({ ok: true, drafts });
});

app.post('/api/drafts', (req, res) => {
  try {
    const body = req.body || {};
    const draft = makeDraft({
      title: body.title || '未命名文章',
      content: body.content || '',
      summary: body.summary || '',
      cover: body.cover || '',
      tags: body.tags || [],
      categories: body.categories || [],
    }, 'manual', currentUserId(req));
    store.update((s) => s.drafts.unshift(draft));
    res.json({ ok: true, draft });
  } catch (err) {
    jsonError(res, err);
  }
});

app.put('/api/drafts/:id', (req, res) => {
  try {
    const allowed = ['title', 'slug', 'summary', 'content', 'cover', 'tags', 'categories', 'author', 'status'];
    const patch = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) patch[key] = req.body[key];
    }
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    const draft = updateDraft(req.params.id, patch);
    res.json({ ok: true, draft });
  } catch (err) {
    jsonError(res, err);
  }
});

app.delete('/api/drafts/:id', (req, res) => {
  if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
  store.update((s) => {
    s.drafts = s.drafts.filter((item) => item.id !== req.params.id);
    s.jobs = s.jobs.filter((item) => item.draftId !== req.params.id);
  });
  res.json({ ok: true });
});

// AI 处理
app.post('/api/drafts/:id/ai', async (req, res) => {
  try {
    const draft = requireOwn(req, res, 'drafts', req.params.id, '草稿');
    if (!draft) return;
    const settings = users.getSettings(currentUserId(req)).ai;
    const { article, skipped, warning } = await processArticle(draft, req.body?.mode || 'all', settings);
    if (!skipped) updateDraft(draft.id, article);
    res.json({ ok: true, draft: findDraft(draft.id), skipped, warning });
  } catch (err) {
    jsonError(res, err);
  }
});

app.post('/api/ai/batch', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const mode = req.body?.mode || 'all';
    const settings = users.getSettings(currentUserId(req)).ai;
    const results = [];
    for (const id of ids) {
      const draft = ownDraft(req, id);
      if (!draft) continue;
      try {
        const { article, skipped, warning } = await processArticle(draft, mode, settings);
        if (!skipped) updateDraft(id, article);
        results.push({ id, ok: true, skipped, warning });
      } catch (err) {
        results.push({ id, ok: false, error: safeError(err) });
      }
    }
    res.json({ ok: true, results });
  } catch (err) {
    jsonError(res, err);
  }
});

// 封面本地化
app.post('/api/drafts/:id/upload-cover', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    const result = await uploadCover(req.params.id);
    res.json({ ok: result.status !== 'failed', result });
  } catch (err) {
    jsonError(res, err);
  }
});

// 图片转存
app.post('/api/drafts/:id/upload-images', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    if (!users.getSettings(currentUserId(req)).collector.uploadImages) {
      return res.json({ ok: false, error: '配置中未开启图片自动上传' });
    }
    const result = await uploadImages(req.params.id);
    res.json({ ok: true, result });
  } catch (err) {
    jsonError(res, err);
  }
});

app.post('/api/drafts/:id/upload-attachments', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    const result = await uploadAttachments(req.params.id);
    res.json({ ok: true, result });
  } catch (err) {
    jsonError(res, err);
  }
});

// 把草稿中的图片与 Word 附件下载到项目 data/downloads 目录
app.post('/api/drafts/:id/download-local', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    const result = await downloadDraftFilesLocally(req.params.id);
    res.json({ ok: true, result });
  } catch (err) {
    jsonError(res, err);
  }
});

// 已下载的本地文件列表
app.get('/api/downloads', (req, res) => {
  const ownIds = new Set(ownItems(req, 'drafts').map((draft) => draft.id));
  const downloads = listLocalDownloads().filter((item) =>
    item.ownerId === currentUserId(req) || ownIds.has(item.draftId));
  res.json({ ok: true, downloads });
});

// 在系统文件管理器中打开下载目录
app.post('/api/downloads/open', (req, res) => {
  try {
    const requested = path.resolve(String(req.body?.path || ''));
    const allowed = ownItems(req, 'drafts').some((draft) =>
      draft.localFiles?.directory && path.resolve(draft.localFiles.directory) === requested);
    if (!allowed) return res.status(403).json({ ok: false, error: '只能打开自己草稿的下载目录' });
    const target = openLocalFolder(requested);
    res.json({ ok: true, path: target });
  } catch (err) {
    jsonError(res, err);
  }
});

// 发布与队列
app.post('/api/drafts/:id/save-halo', async (req, res) => {
  try {
    if (!requireOwn(req, res, 'drafts', req.params.id, '草稿')) return;
    res.json({ ok: true, result: await saveToHalo(req.params.id, false) });
  } catch (err) {
    updateDraft(req.params.id, { lastError: safeError(err) });
    jsonError(res, err);
  }
});

app.post('/api/drafts/:id/publish', async (req, res) => {
  try {
    const draft = requireOwn(req, res, 'drafts', req.params.id, '草稿');
    if (!draft) return;
    const dueAt = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : null;
    if (dueAt && !Number.isNaN(dueAt.getTime()) && dueAt.getTime() > Date.now() + 10000) {
      const job = {
        id: newId(),
        draftId: draft.id,
        title: draft.title,
        dueAt: dueAt.toISOString(),
        status: 'scheduled',
        ownerId: draft.ownerId,
        createdAt: new Date().toISOString(),
      };
      store.update((s) => {
        s.jobs.unshift(job);
        const item = s.drafts.find((d) => d.id === draft.id);
        if (item) item.status = 'scheduled';
      });
      store.addLog('info', '已创建定时任务', `${draft.title} - ${job.dueAt}`, currentUserId(req));
      return res.json({ ok: true, job, scheduled: true });
    }
    res.json({ ok: true, result: await saveToHalo(draft.id, true), scheduled: false });
  } catch (err) {
    updateDraft(req.params.id, { lastError: safeError(err) });
    jsonError(res, err);
  }
});

// 批量立即发布：逐篇写入 Halo，单篇失败不影响其余草稿
app.post('/api/drafts/batch-publish', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) throw new Error('请先选择要发布的草稿');
    const results = [];
    let okCount = 0;
    let failedCount = 0;
    for (const id of ids) {
      const draft = ownDraft(req, id);
      if (!draft) {
        failedCount += 1;
        results.push({ id, ok: false, title: '', error: '草稿不存在或无权限' });
        continue;
      }
      try {
        const result = await saveToHalo(id, true);
        okCount += 1;
        results.push({ id, ok: true, title: draft.title, name: result.name, permalink: result.permalink });
      } catch (err) {
        failedCount += 1;
        const error = safeError(err);
        updateDraft(id, { lastError: error });
        results.push({ id, ok: false, title: draft.title, error });
      }
    }
    store.addLog(
      failedCount ? 'warn' : 'info',
      '批量发布完成',
      `共 ${ids.length} 篇，成功 ${okCount}，失败 ${failedCount}${failedCount ? `；首个失败原因：${results.find((item) => !item.ok)?.error || ''}` : ''}`,
      currentUserId(req)
    );
    res.json({ ok: true, total: ids.length, okCount, failedCount, results });
  } catch (err) {
    jsonError(res, err);
  }
});

app.post('/api/jobs/batch', (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const dueAt = new Date(req.body?.scheduledAt);
    if (Number.isNaN(dueAt.getTime())) throw new Error('定时时间无效');
    const jobs = [];
    for (const id of ids) {
      const draft = ownDraft(req, id);
      if (!draft) continue;
      jobs.push({
        id: newId(),
        draftId: draft.id,
        title: draft.title,
        dueAt: dueAt.toISOString(),
        status: 'scheduled',
        ownerId: draft.ownerId,
        createdAt: new Date().toISOString(),
      });
    }
    store.update((s) => {
      s.jobs.unshift(...jobs);
      for (const job of jobs) {
        const item = s.drafts.find((d) => d.id === job.draftId);
        if (item) item.status = 'scheduled';
      }
    });
    res.json({ ok: true, jobs, count: jobs.length });
  } catch (err) {
    jsonError(res, err);
  }
});

app.get('/api/jobs', (req, res) => res.json({ ok: true, jobs: ownItems(req, 'jobs') }));

app.post('/api/jobs/:id/cancel', (req, res) => {
  if (!requireOwn(req, res, 'jobs', req.params.id, '任务')) return;
  store.update((s) => {
    const job = s.jobs.find((item) => item.id === req.params.id);
    if (job) {
      job.status = 'cancelled';
      const draft = s.drafts.find((item) => item.id === job.draftId);
      if (draft && draft.status === 'scheduled') draft.status = 'draft';
    }
  });
  res.json({ ok: true });
});

app.delete('/api/jobs/:id', (req, res) => {
  if (!requireOwn(req, res, 'jobs', req.params.id, '任务')) return;
  store.update((s) => {
    s.jobs = s.jobs.filter((item) => item.id !== req.params.id);
  });
  res.json({ ok: true });
});

app.get('/api/logs', (req, res) => res.json({ ok: true, logs: ownItems(req, 'logs').slice(0, 100) }));

function innerHtml(html = '', tag = 'p') {
  const match = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  return match ? match[1].trim() : '';
}

app.post('/api/preview', (req, res) => {
  try {
    const markup = markdownToHtml(req.body?.content || '');
    const title = String(req.body?.title || '文章预览');
    const summary = String(req.body?.summary || '');
    const titleHtml = innerHtml(markdownToHtml(`# ${title}`), 'h1') || title;
    const summaryHtml = summary ? (innerHtml(markdownToHtml(summary), 'p') || summary) : '';
    res.json({
      ok: true,
      html: `<article class="preview-article"><h1>${titleHtml}</h1>${summaryHtml ? `<p class="preview-summary">${summaryHtml}</p>` : ''}${markup}</article>`,
    });
  } catch (err) {
    jsonError(res, err);
  }
});

app.use((err, _req, res, _next) => {
  jsonError(res, err, 400);
});

// 启动迁移：清理历史草稿中残留的 Word免费网站点 SEO 推广文案（旧版本采集时写入）。
// 只处理确有变化的草稿，避免每次启动都无谓写盘。
function cleanupLegacySeoText() {
  const changed = store.update((s) => {
    let count = 0;
    for (const draft of s.drafts) {
      const cleanedContent = stripWordMianFeiSeoLines(draft.content);
      if (cleanedContent !== draft.content) {
        draft.content = cleanedContent;
        count += 1;
      }
      if (draft.summary) {
        const cleanedSummary = stripWordMianFeiSeoText(draft.summary);
        if (cleanedSummary !== draft.summary) {
          draft.summary = cleanedSummary || `Word 模板：${draft.title}`;
        }
      }
    }
    return count;
  });
  if (changed) console.log(`已清理 ${changed} 篇历史草稿中的站点推广文案`);
}
cleanupLegacySeoText();

scheduler.start(
  async (draftId) => saveToHalo(draftId, true),
  async (taskId) => runSearchTask(taskId),
);

app.listen(PORT, () => {
  console.log(`Halo 内容采集发布助手已启动: http://localhost:${PORT}`);
  console.log(`已注册用户: ${users.list().length} 个`);
});
