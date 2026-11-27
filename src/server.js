const path = require('node:path');
const express = require('express');
const store = require('./store');
const { HaloClient } = require('./halo');
const { collectFromUrl, collectFromRss, collectFromFile } = require('./collector');
const { processArticle, testConnection: testAi } = require('./ai');
const { testSearch } = require('./search');
const { runSearchTask, nextRunFromNow } = require('./searchRunner');
const { markdownToHtml, slugify, truncate, newId, safeError } = require('./utils');
const { getClient, findDraft, updateDraft, saveToHalo, uploadImages } = require('./publisher');
const scheduler = require('./scheduler');

const app = express();
const PORT = Number(process.env.PORT || 3789);

app.use(express.json({ limit: '30mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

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

function normalizeSearchTask(body = {}, existing = null) {
  const source = { ...(existing || {}), ...body };
  const task = {
    id: existing?.id || newId(),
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

function publicSettings() {
  const state = store.load();
  const copy = JSON.parse(JSON.stringify(state.settings));
  copy.halo.token = mask(copy.halo.token);
  copy.ai.apiKey = mask(copy.ai.apiKey);
  copy.search.apiKey = mask(copy.search.apiKey);
  copy.halo.hasToken = Boolean(state.settings.halo.token);
  copy.ai.hasKey = Boolean(state.settings.ai.apiKey);
  copy.search.hasKey = Boolean(state.settings.search.apiKey);
  return copy;
}

function jsonError(res, err, status = 500) {
  const message = safeError(err);
  store.addLog('error', '请求处理失败', message);
  res.status(status).json({ ok: false, error: message });
}

function makeDraft(article, sourceType = 'url') {
  return {
    id: newId(),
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
    publishedAt: article.publishedAt || null,
    status: 'draft',
    haloName: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    warning: article.warning || '',
  };
}

function isDuplicate(state, article) {
  if (!article.sourceUrl) return false;
  return state.drafts.some((draft) => draft.sourceUrl === article.sourceUrl);
}

// 配置
app.get('/api/settings', (_req, res) => res.json({ ok: true, settings: publicSettings() }));

app.post('/api/settings', (req, res) => {
  try {
    const incoming = req.body?.settings || {};
    const state = store.load();
    const next = JSON.parse(JSON.stringify(state.settings));
    const haloToken = incoming.halo?.token;
    const aiKey = incoming.ai?.apiKey;
    const searchKey = incoming.search?.apiKey;
    mergeNested(next, incoming);
    if (haloToken && String(haloToken).startsWith('****')) next.halo.token = state.settings.halo.token;
    if (haloToken === '__CLEAR__') next.halo.token = '';
    if (aiKey && String(aiKey).startsWith('****')) next.ai.apiKey = state.settings.ai.apiKey;
    if (aiKey === '__CLEAR__') next.ai.apiKey = '';
    if (searchKey && String(searchKey).startsWith('****')) next.search.apiKey = state.settings.search.apiKey;
    if (searchKey === '__CLEAR__') next.search.apiKey = '';
    store.update((s) => {
      s.settings = next;
    });
    store.addLog('info', '配置已保存');
    res.json({ ok: true, settings: publicSettings() });
  } catch (err) {
    jsonError(res, err);
  }
});

app.post('/api/settings/test-halo', async (req, res) => {
  try {
    const body = req.body || {};
    const settings = body.settings || store.load().settings.halo;
    const client = new HaloClient({
      baseUrl: settings.baseUrl || store.load().settings.halo.baseUrl,
      token: String(settings.token || '').startsWith('****') ? store.load().settings.halo.token : (settings.token || store.load().settings.halo.token),
    });
    res.json({ ok: true, result: await client.testConnection() });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

app.post('/api/settings/test-ai', async (req, res) => {
  try {
    const state = store.load();
    const body = req.body || {};
    const settings = mergeNested(JSON.parse(JSON.stringify(state.settings.ai)), body.settings || {});
    if (String(settings.apiKey || '').startsWith('****')) settings.apiKey = state.settings.ai.apiKey;
    settings.enabled = true;
    const result = await testAi(settings);
    res.json({ ok: true, result });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

// 自动检索配置与任务
app.post('/api/search/test', async (req, res) => {
  try {
    const state = store.load();
    const settings = mergeNested(JSON.parse(JSON.stringify(state.settings.search)), req.body?.settings || {});
    if (String(settings.apiKey || '').startsWith('****')) settings.apiKey = state.settings.search.apiKey;
    const result = await testSearch(settings);
    res.json({ ok: true, result });
  } catch (err) {
    res.json({ ok: false, error: safeError(err) });
  }
});

app.get('/api/search/tasks', (_req, res) => {
  res.json({ ok: true, tasks: store.load().searchTasks });
});

app.post('/api/search/tasks', (req, res) => {
  try {
    const task = normalizeSearchTask(req.body || {});
    store.update((s) => s.searchTasks.unshift(task));
    store.addLog('info', '已创建自动检索任务', task.name);
    res.json({ ok: true, task });
  } catch (err) {
    jsonError(res, err);
  }
});

app.put('/api/search/tasks/:id', (req, res) => {
  try {
    const existing = store.load().searchTasks.find((item) => item.id === req.params.id);
    if (!existing) return res.status(404).json({ ok: false, error: '任务不存在' });
    const task = normalizeSearchTask(req.body || {}, existing);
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
  store.update((s) => {
    s.searchTasks = s.searchTasks.filter((item) => item.id !== req.params.id);
  });
  res.json({ ok: true });
});

app.post('/api/search/tasks/:id/toggle', (req, res) => {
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
    const run = await runSearchTask(req.params.id);
    res.json({ ok: run.status === 'done', run, drafts: store.load().drafts.filter((d) => run.draftIds.includes(d.id)) });
  } catch (err) {
    jsonError(res, err);
  }
});

app.get('/api/search/runs', (_req, res) => {
  res.json({ ok: true, runs: store.load().searchRuns.slice(0, 100) });
});

// 采集
app.post('/api/collect', async (req, res) => {
  try {
    const { type = 'url', value = '', file = {}, limit } = req.body || {};
    const state = store.load();
    const options = {
      userAgent: state.settings.collector.userAgent,
      limit: limit || state.settings.collector.rssLimit,
      autoAnalyze: state.settings.collector.autoAnalyze !== false,
      autoTags: state.settings.collector.autoTags !== false,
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
        if (isDuplicate(s, article)) continue;
        const draft = makeDraft(article, type);
        s.drafts.unshift(draft);
        drafts.push(draft);
      }
      return drafts;
    });
    store.addLog('info', '采集完成', `类型 ${type}，新增 ${created.length} 篇`);
    res.json({ ok: true, drafts: created, total: articles.length });
  } catch (err) {
    jsonError(res, err);
  }
});

// 草稿
app.get('/api/drafts', (_req, res) => {
  const drafts = store.load().drafts;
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
    }, 'manual');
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
    const draft = updateDraft(req.params.id, patch);
    if (!draft) return res.status(404).json({ ok: false, error: '草稿不存在' });
    res.json({ ok: true, draft });
  } catch (err) {
    jsonError(res, err);
  }
});

app.delete('/api/drafts/:id', (req, res) => {
  store.update((s) => {
    s.drafts = s.drafts.filter((item) => item.id !== req.params.id);
    s.jobs = s.jobs.filter((item) => item.draftId !== req.params.id);
  });
  res.json({ ok: true });
});

// AI 处理
app.post('/api/drafts/:id/ai', async (req, res) => {
  try {
    const draft = findDraft(req.params.id);
    if (!draft) return res.status(404).json({ ok: false, error: '草稿不存在' });
    const settings = store.load().settings.ai;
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
    const settings = store.load().settings.ai;
    const results = [];
    for (const id of ids) {
      const draft = findDraft(id);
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

// 图片转存
app.post('/api/drafts/:id/upload-images', async (req, res) => {
  try {
    if (!store.load().settings.collector.uploadImages) {
      return res.json({ ok: false, error: '配置中未开启图片自动上传' });
    }
    const result = await uploadImages(req.params.id);
    res.json({ ok: true, result });
  } catch (err) {
    jsonError(res, err);
  }
});

// 发布与队列
app.post('/api/drafts/:id/save-halo', async (req, res) => {
  try {
    res.json({ ok: true, result: await saveToHalo(req.params.id, false) });
  } catch (err) {
    updateDraft(req.params.id, { lastError: safeError(err) });
    jsonError(res, err);
  }
});

app.post('/api/drafts/:id/publish', async (req, res) => {
  try {
    const draft = findDraft(req.params.id);
    if (!draft) return res.status(404).json({ ok: false, error: '草稿不存在' });
    const dueAt = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : null;
    if (dueAt && !Number.isNaN(dueAt.getTime()) && dueAt.getTime() > Date.now() + 10000) {
      const job = {
        id: newId(),
        draftId: draft.id,
        title: draft.title,
        dueAt: dueAt.toISOString(),
        status: 'scheduled',
        createdAt: new Date().toISOString(),
      };
      store.update((s) => {
        s.jobs.unshift(job);
        const item = s.drafts.find((d) => d.id === draft.id);
        if (item) item.status = 'scheduled';
      });
      store.addLog('info', '已创建定时任务', `${draft.title} - ${job.dueAt}`);
      return res.json({ ok: true, job, scheduled: true });
    }
    res.json({ ok: true, result: await saveToHalo(draft.id, true), scheduled: false });
  } catch (err) {
    updateDraft(req.params.id, { lastError: safeError(err) });
    jsonError(res, err);
  }
});

app.post('/api/jobs/batch', (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const dueAt = new Date(req.body?.scheduledAt);
    if (Number.isNaN(dueAt.getTime())) throw new Error('定时时间无效');
    const state = store.load();
    const jobs = [];
    for (const id of ids) {
      const draft = state.drafts.find((item) => item.id === id);
      if (!draft) continue;
      jobs.push({
        id: newId(),
        draftId: draft.id,
        title: draft.title,
        dueAt: dueAt.toISOString(),
        status: 'scheduled',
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

app.get('/api/jobs', (_req, res) => res.json({ ok: true, jobs: store.load().jobs }));

app.post('/api/jobs/:id/cancel', (req, res) => {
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
  store.update((s) => {
    s.jobs = s.jobs.filter((item) => item.id !== req.params.id);
  });
  res.json({ ok: true });
});

app.get('/api/logs', (_req, res) => res.json({ ok: true, logs: store.load().logs.slice(0, 100) }));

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

scheduler.start(
  async (draftId) => saveToHalo(draftId, true),
  async (taskId) => runSearchTask(taskId),
);

app.listen(PORT, () => {
  console.log(`Halo 内容采集发布助手已启动: http://localhost:${PORT}`);
  const settings = store.load().settings.halo;
  console.log(`Halo 配置: ${settings.baseUrl ? settings.baseUrl : '未配置'}`);
});
