const store = require('./store');
const users = require('./users');
const { searchWeb } = require('./search');
const { collectFromUrl } = require('./collector');
const { processArticle } = require('./ai');
const { newId, slugify, truncate, safeError } = require('./utils');

function splitList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value || '').split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);
}

function normalizeTitle(value = '') {
  return String(value).replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

function isDuplicate(state, article, ownerId = null) {
  const owned = state.drafts.filter((draft) => !ownerId || draft.ownerId === ownerId);
  if (article.sourceUrl && owned.some((draft) => draft.sourceUrl === article.sourceUrl)) return true;
  const title = normalizeTitle(article.title);
  return Boolean(title && owned.some((draft) => normalizeTitle(draft.title) === title));
}

function passesFilters(article, task) {
  const minChars = Number(task.minChars || 0);
  if (minChars && String(article.content || '').replace(/\s/g, '').length < minChars) return false;
  const excluded = splitList(task.excludeTerms);
  if (!excluded.length) return true;
  const haystack = `${article.title || ''} ${article.content || ''}`;
  return !excluded.some((term) => haystack.toLowerCase().includes(term.toLowerCase()));
}

function makeDraft(article, task, rank) {
  const tags = [...new Set([...splitList(task.defaultTags), ...(article.tags || [])])].slice(0, 8);
  const categories = [...new Set([...splitList(task.defaultCategories), ...(article.categories || [])])].slice(0, 4);
  return {
    id: newId(),
    title: article.title || '未命名文章',
    slug: slugify(article.title || `search-${Date.now()}`),
    summary: article.summary || '',
    content: article.content || '',
    cover: article.cover || '',
    tags,
    categories,
    author: article.author || '',
    sourceUrl: article.sourceUrl || '',
    sourceType: 'search',
    ownerId: task.ownerId || null,
    searchTaskId: task.id,
    searchTaskName: task.name || '',
    searchRank: rank,
    publishedAt: article.publishedAt || null,
    status: 'draft',
    haloName: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    warning: article.warning || '',
  };
}

function nextRunFromNow(task) {
  const minutes = Math.max(5, Number(task.intervalMinutes || 60));
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

async function runSearchTask(taskId) {
  const state = store.load();
  const task = state.searchTasks.find((item) => item.id === taskId);
  if (!task) throw new Error('检索任务不存在');
  const settings = users.getSettings(task.ownerId);

  const run = {
    id: newId(),
    taskId,
    taskName: task.name || '',
    startedAt: new Date().toISOString(),
    status: 'running',
    found: 0,
    collected: 0,
    skipped: 0,
    errors: [],
    draftIds: [],
  };
  store.update((s) => s.searchRuns.unshift(run));

  try {
    const results = await searchWeb(task, settings.search);
    run.found = results.length;
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const current = store.load();
      if (isDuplicate(current, { title: result.title, sourceUrl: result.url }, task.ownerId)) {
        run.skipped += 1;
        continue;
      }
      try {
        let article = await collectFromUrl(result.url, {
          userAgent: settings.collector.userAgent,
          autoAnalyze: settings.collector.autoAnalyze !== false,
          autoTags: settings.collector.autoTags !== false,
        });
        article.title = article.title || result.title;
        article.summary = article.summary || truncate(result.snippet, 220);
        if (!passesFilters(article, task)) {
          run.skipped += 1;
          continue;
        }

        const aiSettings = settings.ai;
        if (task.aiEnabled && aiSettings.enabled && aiSettings.apiKey) {
          const outcome = await processArticle(article, task.aiMode || 'all', aiSettings, task.aiPrompt || '');
          article = outcome.article;
          if (outcome.warning) run.errors.push({ url: result.url, error: outcome.warning });
        }

        const draft = makeDraft(article, task, index + 1);
        store.update((s) => s.drafts.unshift(draft));
        run.draftIds.push(draft.id);
        run.collected += 1;
      } catch (err) {
        run.errors.push({ url: result.url, error: safeError(err) });
      }
    }
    run.status = 'done';
  } catch (err) {
    run.status = 'failed';
    run.error = safeError(err);
  } finally {
    run.finishedAt = new Date().toISOString();
    store.update((s) => {
      const index = s.searchRuns.findIndex((item) => item.id === run.id);
      if (index >= 0) s.searchRuns[index] = run;
      const savedTask = s.searchTasks.find((item) => item.id === taskId);
      if (savedTask) {
        savedTask.lastRunAt = run.startedAt;
        savedTask.lastRunStatus = run.status;
        savedTask.lastRunSummary = `找到 ${run.found}，新增 ${run.collected}，跳过 ${run.skipped}`;
        if (savedTask.enabled) savedTask.nextRunAt = nextRunFromNow(savedTask);
      }
      s.searchRuns = s.searchRuns.slice(0, 100);
    });
    store.addLog(
      run.status === 'failed' ? 'error' : 'info',
      run.status === 'failed' ? '自动检索失败' : '自动检索完成',
      `${task.name || taskId}：${run.error || `找到 ${run.found}，新增 ${run.collected}，跳过 ${run.skipped}`}`,
      task.ownerId,
    );
  }
  return run;
}

module.exports = { runSearchTask, nextRunFromNow, passesFilters };
