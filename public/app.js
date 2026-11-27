const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

let settings = null;
let drafts = [];
let searchTasks = [];
let searchRuns = [];
let currentDraftId = null;
let collectType = 'url';
let previewVisible = false;
let autoSaveTimer = null;

async function api(path, options = {}) {
  const init = { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } };
  if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
  const response = await fetch(path, init);
  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = { ok: false, error: `服务返回异常 (${response.status})` };
  }
  if (!response.ok || data?.ok === false) throw new Error(data?.error || `请求失败 (${response.status})`);
  return data;
}

function toast(message, type = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function switchTab(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name));
  $$('.page').forEach((page) => page.classList.toggle('active', page.id === `page-${name}`));
  if (name === 'search') { loadSearchTasks(); loadSearchRuns(); }
  if (name === 'drafts') loadDrafts();
  if (name === 'jobs') loadJobs();
  if (name === 'logs') loadLogs();
}

function updateStatus(ok, text) {
  $('#statusDot').className = `status-dot ${ok ? 'ok' : 'warn'}`;
  $('#statusText').textContent = text;
}

// ---------- 配置 ----------
async function loadSettings() {
  const data = await api('/api/settings');
  settings = data.settings;
  $('#haloUrl').value = settings.halo.baseUrl || '';
  $('#haloToken').value = '';
  $('#haloToken').placeholder = settings.halo.hasToken ? '已配置，留空保持不变' : '请填写 API Token';
  $('#aiEnabled').checked = Boolean(settings.ai.enabled);
  $('#aiBaseUrl').value = settings.ai.baseUrl || '';
  $('#aiKey').value = '';
  $('#aiKey').placeholder = settings.ai.hasKey ? '已配置，留空保持不变' : '请填写 API Key';
  $('#aiModel').value = settings.ai.model || '';
  $('#aiPrompt').value = settings.ai.prompt || '';
  $('#userAgent').value = settings.collector.userAgent || '';
  $('#rssLimit').value = settings.collector.rssLimit || 10;
  $('#uploadImages').checked = Boolean(settings.collector.uploadImages);
  $('#autoAnalyze').checked = settings.collector.autoAnalyze !== false;
  $('#autoTags').checked = settings.collector.autoTags !== false;
  $('#searchProvider').value = settings.search.provider || 'tavily';
  $('#searchApiKey').value = '';
  $('#searchApiKey').placeholder = settings.search.hasKey ? '已配置，留空保持不变' : '请填写 API Key';
  $('#searchGoogleCx').value = settings.search.googleCx || '';
  $('#searchMarket').value = settings.search.market || 'zh-CN';
  $('#searchCountry').value = settings.search.country || 'cn';
  $('#searchLanguage').value = settings.search.language || 'zh-CN';
  $('#searchMaxResults').value = settings.search.maxResults || 10;
  $('#searchTimeRange').value = settings.search.timeRange || 'week';
  updateStatus(Boolean(settings.halo.hasToken), settings.halo.hasToken ? 'Halo 已配置' : 'Halo 未配置');
}

async function saveConfig(section) {
  const payload = { settings: {} };
  if (section === 'halo') {
    payload.settings.halo = { baseUrl: $('#haloUrl').value.trim(), token: $('#haloToken').value.trim() };
  } else if (section === 'ai') {
    payload.settings.ai = {
      enabled: $('#aiEnabled').checked,
      baseUrl: $('#aiBaseUrl').value.trim(),
      apiKey: $('#aiKey').value.trim(),
      model: $('#aiModel').value.trim(),
      prompt: $('#aiPrompt').value.trim(),
    };
  } else if (section === 'collector') {
    payload.settings.collector = {
      userAgent: $('#userAgent').value.trim(),
      rssLimit: Number($('#rssLimit').value) || 10,
      uploadImages: $('#uploadImages').checked,
      autoAnalyze: $('#autoAnalyze').checked,
      autoTags: $('#autoTags').checked,
    };
  } else {
    payload.settings.search = {
      provider: $('#searchProvider').value,
      apiKey: $('#searchApiKey').value.trim(),
      googleCx: $('#searchGoogleCx').value.trim(),
      market: $('#searchMarket').value.trim(),
      country: $('#searchCountry').value.trim(),
      language: $('#searchLanguage').value.trim(),
      maxResults: Number($('#searchMaxResults').value) || 10,
      timeRange: $('#searchTimeRange').value,
    };
  }
  await api('/api/settings', { method: 'POST', body: payload });
  await loadSettings();
  toast('配置已保存', 'success');
}

// ---------- 自动检索 ----------
function commaValues(selector) {
  return String($(selector).value || '').split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);
}

function renderSearchTasks() {
  $('#searchTaskCount').textContent = searchTasks.length;
  $('#searchTaskList').innerHTML = searchTasks.length ? `
    <table><thead><tr><th>任务</th><th>关键词</th><th>间隔</th><th>下次运行</th><th>最近结果</th><th>状态</th><th>操作</th></tr></thead><tbody>
    ${searchTasks.map((task) => `<tr>
      <td><strong>${escapeHtml(task.name)}</strong></td>
      <td>${escapeHtml((task.keywords || []).join('、'))}</td>
      <td>${task.intervalMinutes} 分钟</td>
      <td>${task.enabled ? formatTime(task.nextRunAt) : '已停用'}</td>
      <td>${escapeHtml(task.lastRunSummary || '未运行')}</td>
      <td><span class="status-pill ${task.enabled ? 'scheduled' : 'draft'}">${task.enabled ? '运行中' : '已停用'}</span></td>
      <td><div class="row-actions">
        <button class="btn small primary" data-run-task="${task.id}">立即运行</button>
        <button class="btn small" data-edit-task="${task.id}">编辑</button>
        <button class="btn small" data-toggle-task="${task.id}" data-enabled="${task.enabled}">${task.enabled ? '停用' : '启用'}</button>
        <button class="btn small danger-ghost" data-delete-task="${task.id}">删除</button>
      </div></td>
    </tr>`).join('')}
    </tbody></table>` : '<div class="empty-state">还没有检索任务，点「新建任务」开始。</div>';

  $$('[data-run-task]').forEach((btn) => btn.addEventListener('click', () => runTask(btn.dataset.runTask)));
  $$('[data-edit-task]').forEach((btn) => btn.addEventListener('click', () => {
    openSearchTask(searchTasks.find((t) => t.id === btn.dataset.editTask));
  }));
  $$('[data-toggle-task]').forEach((btn) => btn.addEventListener('click', () => toggleTask(btn.dataset.toggleTask, btn.dataset.enabled !== 'true')));
  $$('[data-delete-task]').forEach((btn) => btn.addEventListener('click', () => deleteTask(btn.dataset.deleteTask)));
}

async function loadSearchTasks() {
  const data = await api('/api/search/tasks');
  searchTasks = data.tasks;
  renderSearchTasks();
}

function openSearchTask(task = null) {
  $('#searchTaskEditor').classList.remove('hidden');
  $('#searchTaskEditorTitle').textContent = task ? '编辑检索任务' : '新建检索任务';
  $('#taskId').value = task?.id || '';
  $('#taskName').value = task?.name || '';
  $('#taskKeywords').value = (task?.keywords || []).join(',');
  $('#taskExcludeTerms').value = (task?.excludeTerms || []).join(',');
  $('#taskIncludeSites').value = (task?.includeSites || []).join(',');
  $('#taskExcludeSites').value = (task?.excludeSites || []).join(',');
  $('#taskTimeRange').value = task?.timeRange || 'week';
  $('#taskLimit').value = task?.limit || 10;
  $('#taskMinChars').value = task?.minChars || 100;
  $('#taskDefaultTags').value = (task?.defaultTags || []).join(',');
  $('#taskDefaultCategories').value = (task?.defaultCategories || []).join(',');
  $('#taskAiEnabled').checked = Boolean(task?.aiEnabled);
  $('#taskAiMode').value = task?.aiMode || 'all';
  $('#taskAiPrompt').value = task?.aiPrompt || '';
  $('#taskEnabled').checked = Boolean(task?.enabled);
  $('#taskInterval').value = task?.intervalMinutes || 60;
  $('#searchTaskEditor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function taskPayload() {
  return {
    name: $('#taskName').value.trim(),
    keywords: commaValues('#taskKeywords'),
    excludeTerms: commaValues('#taskExcludeTerms'),
    includeSites: commaValues('#taskIncludeSites'),
    excludeSites: commaValues('#taskExcludeSites'),
    timeRange: $('#taskTimeRange').value,
    limit: Number($('#taskLimit').value) || 10,
    minChars: Number($('#taskMinChars').value) || 0,
    defaultTags: commaValues('#taskDefaultTags'),
    defaultCategories: commaValues('#taskDefaultCategories'),
    aiEnabled: $('#taskAiEnabled').checked,
    aiMode: $('#taskAiMode').value,
    aiPrompt: $('#taskAiPrompt').value.trim(),
    enabled: $('#taskEnabled').checked,
    intervalMinutes: Number($('#taskInterval').value) || 60,
  };
}

async function saveSearchTask(runAfter = false) {
  const id = $('#taskId').value;
  const payload = taskPayload();
  try {
    let savedId = id;
    if (id) {
      await api(`/api/search/tasks/${id}`, { method: 'PUT', body: payload });
    } else {
      const result = await api('/api/search/tasks', { method: 'POST', body: payload });
      savedId = result.task.id;
    }
    await loadSearchTasks();
    toast('检索任务已保存', 'success');
    if (runAfter) {
      $('#searchTaskEditor').classList.add('hidden');
      await runTask(savedId);
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function runTask(id) {
  toast('正在检索并采集，请稍候...');
  try {
    const data = await api(`/api/search/tasks/${id}/run`, { method: 'POST', body: {} });
    await loadSearchTasks();
    await loadSearchRuns();
    await loadDrafts();
    toast(`检索完成：找到 ${data.run.found}，新增草稿 ${data.run.collected}，跳过 ${data.run.skipped}`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function toggleTask(id, enabled) {
  try {
    await api(`/api/search/tasks/${id}/toggle`, { method: 'POST', body: { enabled } });
    await loadSearchTasks();
    toast(enabled ? '任务已启用' : '任务已停用');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function deleteTask(id) {
  if (!confirm('确定删除这个检索任务？已采集的草稿会保留。')) return;
  await api(`/api/search/tasks/${id}`, { method: 'DELETE' });
  await loadSearchTasks();
  toast('任务已删除');
}

function renderSearchRuns() {
  $('#searchRunList').innerHTML = searchRuns.length ? `
    <table><thead><tr><th>任务</th><th>开始时间</th><th>状态</th><th>找到</th><th>新增</th><th>跳过</th><th>说明</th></tr></thead><tbody>
    ${searchRuns.map((run) => `<tr>
      <td>${escapeHtml(run.taskName || '')}</td>
      <td>${formatTime(run.startedAt)}</td>
      <td><span class="status-pill ${run.status}">${run.status}</span></td>
      <td>${run.found}</td><td>${run.collected}</td><td>${run.skipped}</td>
      <td>${escapeHtml(run.error || run.errors?.map((e) => e.error).slice(0, 2).join('；') || '')}</td>
    </tr>`).join('')}
    </tbody></table>` : '<div class="empty-state">暂无运行记录</div>';
}

async function loadSearchRuns() {
  const data = await api('/api/search/runs');
  searchRuns = data.runs;
  renderSearchRuns();
}

// ---------- 采集 ----------
function setCollectType(type) {
  collectType = type;
  $$('#collectTypes .seg').forEach((btn) => btn.classList.toggle('active', btn.dataset.type === type));
  $$('[data-source]').forEach((row) => row.classList.toggle('hidden', !row.dataset.source.split(' ').includes(type)));
  const labels = {
    url: ['文章地址', '支持普通网页文章，自动提取标题、正文和封面。'],
    rss: ['RSS 订阅地址', '会按设置的条数抓取订阅中的文章。'],
    wechat: ['公众号文章地址', '针对微信公众号文章优化正文提取。'],
    manual: ['', ''],
    file: ['', ''],
  };
  $('#inputLabel').textContent = labels[type][0];
  $('#inputHint').textContent = labels[type][1];
}

async function doCollect() {
  const btn = $('#doCollect');
  btn.disabled = true;
  btn.textContent = '采集中...';
  try {
    const body = { type: collectType, value: $('#collectValue').value.trim() };
    if (collectType === 'manual') body.value = $('#manualValue').value;
    if (collectType === 'file') {
      const file = $('#fileInput').files[0];
      if (!file) throw new Error('请选择文件');
      if (/\.docx$/i.test(file.name)) {
        body.file = { name: file.name, base64: await fileToBase64(file) };
      } else {
        body.file = { name: file.name, text: await file.text() };
      }
    }
    if (collectType === 'rss') body.limit = Number($('#rssLimit').value) || 10;
    const data = await api('/api/collect', { method: 'POST', body });
    const box = $('#collectResult');
    box.classList.remove('hidden', 'error');
    if (data.drafts.length) {
      const lines = data.drafts.slice(0, 5).map((d) => {
        const tags = (d.tags || []).length ? ` [标签：${d.tags.join('、')}]` : '';
        return `• ${d.title}${tags}`;
      });
      box.textContent = `采集完成，新增 ${data.drafts.length} 篇草稿（重复内容已跳过）：\n${lines.join('\n')}`;
    } else {
      box.textContent = '采集完成，但内容全部重复或为空，未新增草稿。';
    }
    if (data.drafts.length) {
      await loadDrafts();
      toast(`已采集 ${data.drafts.length} 篇文章`, 'success');
    }
  } catch (err) {
    const box = $('#collectResult');
    box.classList.remove('hidden');
    box.classList.add('error');
    box.textContent = `采集失败：${err.message}`;
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '开始采集';
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

// ---------- 草稿 ----------
async function loadDrafts() {
  const data = await api('/api/drafts');
  drafts = data.drafts;
  $('#draftCount').textContent = drafts.length;
  renderDrafts();
  if (currentDraftId && drafts.some((d) => d.id === currentDraftId)) {
    fillEditor(drafts.find((d) => d.id === currentDraftId));
  } else if (drafts.length) {
    selectDraft(drafts[0].id);
  } else {
    clearEditor();
  }
}

function renderDrafts() {
  const keyword = $('#draftSearch').value.trim().toLowerCase();
  const list = drafts.filter((d) => (d.title || '').toLowerCase().includes(keyword));
  $('#draftList').innerHTML = list.length
    ? list.map((d) => `
        <div class="draft-item ${d.id === currentDraftId ? 'active' : ''}" data-id="${d.id}">
          <h3>${escapeHtml(d.title || '未命名')}</h3>
          <p><span class="status-pill ${d.status || 'draft'}">${statusLabel(d.status)}</span><span>${formatTime(d.updatedAt)}</span></p>
        </div>`).join('')
    : '<div class="empty-state" style="padding:24px 0">暂无草稿</div>';
  $$('.draft-item').forEach((item) => item.addEventListener('click', () => selectDraft(item.dataset.id)));
}

function statusLabel(status) {
  return { draft: '草稿', synced: '已同步', scheduled: '待发布', published: '已发布', failed: '失败' }[status] || status || '草稿';
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function selectDraft(id) {
  currentDraftId = id;
  renderDrafts();
  const draft = drafts.find((d) => d.id === id);
  if (draft) fillEditor(draft);
}

function fillEditor(draft) {
  $('#editorTitle').textContent = draft.title || '未命名文章';
  $('#editorMeta').textContent = `${statusLabel(draft.status)} · ${draft.sourceType || 'manual'} · ${formatTime(draft.updatedAt)}`;
  $('#draftTitle').value = draft.title || '';
  $('#draftSlug').value = draft.slug || '';
  $('#draftSummary').value = draft.summary || '';
  $('#draftTags').value = (draft.tags || []).join(',');
  $('#draftCategories').value = (draft.categories || []).join(',');
  $('#draftCover').value = draft.cover || '';
  $('#draftContent').value = draft.content || '';
  setReplaceResult('');
  $('#draftHaloInfo').textContent = draft.haloName ? `Halo 文章：${draft.haloName}` : (draft.lastError || '');
  $('#editorEmpty').classList.add('hidden');
  $('#editorBody').classList.remove('hidden');
  if (previewVisible) renderPreview();
}

function clearEditor() {
  currentDraftId = null;
  $('#editorTitle').textContent = '选择或新建一篇草稿';
  $('#editorMeta').textContent = '';
  $('#editorEmpty').classList.remove('hidden');
  $('#editorBody').classList.add('hidden');
  $('#previewPane').classList.add('hidden');
}

function editorPatch() {
  return {
    title: $('#draftTitle').value.trim(),
    slug: $('#draftSlug').value.trim(),
    summary: $('#draftSummary').value.trim(),
    tags: $('#draftTags').value.split(/[,，]/).map((v) => v.trim()).filter(Boolean),
    categories: $('#draftCategories').value.split(/[,，]/).map((v) => v.trim()).filter(Boolean),
    cover: $('#draftCover').value.trim(),
    content: $('#draftContent').value,
  };
}

async function saveCurrentDraft(showToast = false) {
  if (!currentDraftId) return null;
  const data = await api(`/api/drafts/${currentDraftId}`, { method: 'PUT', body: editorPatch() });
  const idx = drafts.findIndex((d) => d.id === currentDraftId);
  if (idx >= 0) drafts[idx] = data.draft;
  if (showToast) toast('草稿已保存', 'success');
  return data.draft;
}

function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => saveCurrentDraft().catch(() => {}), 1200);
}

// ---------- 内容替换 ----------
function replaceTargets() {
  const scope = $('#replaceScope').value;
  const map = {
    title: ['draftTitle'],
    summary: ['draftSummary'],
    content: ['draftContent'],
    all: ['draftTitle', 'draftSummary', 'draftContent'],
  };
  return (map[scope] || map.content).map((id) => ({ id, el: $(`#${id}`) })).filter((t) => t.el);
}

function buildReplaceRegex() {
  const find = $('#replaceFind').value;
  if (!find) return null;
  const isRegex = $('#replaceRegex').checked;
  const caseSensitive = $('#replaceCase').checked;
  const wholeWord = $('#replaceWord').checked;
  let source = isRegex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord && !isRegex) source = `\\b${source}\\b`;
  try {
    return new RegExp(source, caseSensitive ? 'g' : 'gi');
  } catch (err) {
    throw new Error(`正则表达式无效：${err.message}`);
  }
}

function setReplaceResult(text) {
  $('#replaceResult').textContent = text;
}

function countReplaceMatches() {
  if (!currentDraftId) { setReplaceResult('请先选择一篇草稿'); return 0; }
  let re;
  try { re = buildReplaceRegex(); } catch (err) { setReplaceResult(err.message); return 0; }
  if (!re) { setReplaceResult('请输入查找内容'); return 0; }
  let total = 0;
  for (const t of replaceTargets()) total += (t.el.value.match(re) || []).length;
  setReplaceResult(`共 ${total} 处匹配`);
  return total;
}

function applyReplace(all = false) {
  if (!currentDraftId) { setReplaceResult('请先选择一篇草稿'); return; }
  let re;
  try { re = buildReplaceRegex(); } catch (err) { setReplaceResult(err.message); return; }
  if (!re) { setReplaceResult('请输入查找内容'); return; }
  const replacement = $('#replaceWith').value;
  // 正则模式下把字面 \n 转成换行，便于替换成多行内容。
  const finalReplacement = $('#replaceRegex').checked ? replacement.replace(/\\n/g, '\n') : replacement;
  let changed = 0;
  for (const t of replaceTargets()) {
    const original = t.el.value;
    if (all) {
      t.el.value = original.replace(re, finalReplacement);
    } else {
      // 只替换第一处：用不带 g 的正则，避免匹配位置残留。
      const one = new RegExp(re.source, re.flags.replace('g', ''));
      t.el.value = original.replace(one, finalReplacement);
    }
    if (t.el.value !== original) {
      changed += all ? (original.match(re) || []).length : 1;
      if (t.id === 'draftContent') t.el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  if (!changed) { setReplaceResult('没有找到匹配内容'); return; }
  countReplaceMatches();
  saveCurrentDraft().then(() => {
    setReplaceResult(`已替换 ${changed} 处并保存${all ? '' : '（可继续点「替换下一处」）'}`);
    $('#editorTitle').textContent = $('#draftTitle').value.trim() || '未命名文章';
    if (previewVisible) renderPreview();
    toast(`已替换 ${changed} 处`, 'success');
  }).catch((e) => setReplaceResult(`替换成功但保存失败：${e.message}`));
}

async function createDraft() {
  const data = await api('/api/drafts', { method: 'POST', body: { title: '未命名文章', content: '' } });
  await loadDrafts();
  selectDraft(data.draft.id);
  $('#draftTitle').focus();
}

async function deleteCurrentDraft() {
  if (!currentDraftId || !confirm('确定删除这篇草稿？')) return;
  await api(`/api/drafts/${currentDraftId}`, { method: 'DELETE' });
  currentDraftId = null;
  await loadDrafts();
  toast('草稿已删除', 'success');
}

async function renderPreview() {
  if (!currentDraftId) return;
  const data = await api('/api/preview', { method: 'POST', body: editorPatch() });
  $('#previewPane').innerHTML = data.html;
}

// ---------- AI / 图片 / 发布 ----------
async function runAi() {
  await saveCurrentDraft();
  const btn = $('#doAi');
  btn.disabled = true;
  btn.textContent = '处理中...';
  try {
    const data = await api(`/api/drafts/${currentDraftId}/ai`, { method: 'POST', body: { mode: $('#aiMode').value } });
    if (data.skipped) {
      toast(data.warning || 'AI 未启用，请先在配置页填写 API Key', 'error');
    } else {
      await loadDrafts();
      toast(data.warning || 'AI 处理完成', data.warning ? 'error' : 'success');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 处理';
  }
}

async function uploadDraftImages() {
  await saveCurrentDraft();
  const btn = $('#doUploadImages');
  btn.disabled = true;
  btn.textContent = '转存中...';
  try {
    const data = await api(`/api/drafts/${currentDraftId}/upload-images`, { method: 'POST', body: {} });
    await loadDrafts();
    toast(`图片转存完成：成功 ${data.result.uploaded}，失败 ${data.result.failed}`, data.result.failed ? 'error' : 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '图片转存';
  }
}

async function saveHaloDraft() {
  await saveCurrentDraft();
  try {
    const data = await api(`/api/drafts/${currentDraftId}/save-halo`, { method: 'POST', body: {} });
    await loadDrafts();
    toast(data.result.name ? `已同步为 Halo 草稿：${data.result.name}` : '已同步到 Halo', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function publishNow() {
  if (!confirm('确认立即发布到 Halo？')) return;
  await saveCurrentDraft();
  try {
    const data = await api(`/api/drafts/${currentDraftId}/publish`, { method: 'POST', body: {} });
    await loadDrafts();
    toast(data.scheduled ? '已加入定时任务' : '文章已发布', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function scheduleOne() {
  const value = $('#scheduleTime').value;
  if (!value) return toast('请先选择发布时间', 'error');
  await saveCurrentDraft();
  try {
    await api(`/api/drafts/${currentDraftId}/publish`, { method: 'POST', body: { scheduledAt: new Date(value).toISOString() } });
    await loadDrafts();
    toast('已加入定时发布队列', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function openBatch() {
  $('#batchDraftList').innerHTML = drafts.map((d) => `
    <label class="batch-item"><input type="checkbox" value="${d.id}" ${d.id === currentDraftId ? 'checked' : ''}>
      <span>${escapeHtml(d.title || '未命名')}</span><span class="hint">${statusLabel(d.status)}</span></label>`).join('') || '<div class="empty-state">暂无草稿</div>';
  const future = new Date(Date.now() + 3600 * 1000);
  $('#batchTime').value = toLocalInput(future);
  $('#batchModal').classList.remove('hidden');
}

function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function confirmBatch() {
  const ids = $$('#batchDraftList input:checked').map((el) => el.value);
  const value = $('#batchTime').value;
  if (!ids.length) return toast('请至少选择一篇草稿', 'error');
  if (!value) return toast('请选择发布时间', 'error');
  try {
    const data = await api('/api/jobs/batch', { method: 'POST', body: { ids, scheduledAt: new Date(value).toISOString() } });
    $('#batchModal').classList.add('hidden');
    await loadDrafts();
    toast(`已将 ${data.count} 篇加入队列`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------- 队列与日志 ----------
async function loadJobs() {
  const data = await api('/api/jobs');
  $('#jobCount').textContent = data.jobs.filter((j) => ['scheduled', 'running', 'failed'].includes(j.status)).length;
  $('#jobList').innerHTML = data.jobs.length ? `
    <table><thead><tr><th>文章</th><th>计划时间</th><th>状态</th><th>结果</th><th>操作</th></tr></thead><tbody>
    ${data.jobs.map((job) => `<tr>
      <td>${escapeHtml(job.title || '')}</td>
      <td>${formatTime(job.dueAt)}</td>
      <td><span class="status-pill ${job.status}">${job.status}</span></td>
      <td>${escapeHtml(job.error || job.result?.name || '')}</td>
      <td><div class="row-actions">
        ${['scheduled', 'failed'].includes(job.status) ? `<button class="btn small" data-cancel="${job.id}">取消</button>` : ''}
        <button class="btn small danger-ghost" data-delete-job="${job.id}">删除</button>
      </div></td>
    </tr>`).join('')}
    </tbody></table>` : '<div class="empty-state">暂无发布任务</div>';
  $$('[data-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
    await api(`/api/jobs/${btn.dataset.cancel}/cancel`, { method: 'POST', body: {} });
    await loadJobs(); await loadDrafts(); toast('任务已取消');
  }));
  $$('[data-delete-job]').forEach((btn) => btn.addEventListener('click', async () => {
    await api(`/api/jobs/${btn.dataset.deleteJob}`, { method: 'DELETE' });
    await loadJobs(); toast('任务已删除');
  }));
}

async function loadLogs() {
  const data = await api('/api/logs');
  $('#logList').innerHTML = data.logs.map((log) => `
    <div class="log-item ${log.level === 'error' ? 'error' : log.level === 'warn' ? 'warn' : ''}">
      <span class="log-time">${formatTime(log.time)}</span>
      <span>${escapeHtml(log.message)} ${escapeHtml(log.detail || '')}</span>
    </div>`).join('') || '<div class="empty-state">暂无日志</div>';
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
  $$('#collectTypes .seg').forEach((btn) => btn.addEventListener('click', () => setCollectType(btn.dataset.type)));

  $('#saveSettings').addEventListener('click', () => saveConfig('halo').catch((e) => toast(e.message, 'error')));
  $('#saveAi').addEventListener('click', () => saveConfig('ai').catch((e) => toast(e.message, 'error')));
  $('#saveCollector').addEventListener('click', () => saveConfig('collector').catch((e) => toast(e.message, 'error')));
  $('#saveSearchSettings').addEventListener('click', () => saveConfig('search').catch((e) => toast(e.message, 'error')));
  $('#testSearchBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/search/test', {
        method: 'POST',
        body: { settings: { provider: $('#searchProvider').value, apiKey: $('#searchApiKey').value.trim(), googleCx: $('#searchGoogleCx').value.trim() } },
      });
      toast(`搜索连接正常，返回 ${data.result.count} 条结果`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#newSearchTask').addEventListener('click', () => openSearchTask());
  $('#closeSearchTask').addEventListener('click', () => $('#searchTaskEditor').classList.add('hidden'));
  $('#saveSearchTask').addEventListener('click', () => saveSearchTask(false));
  $('#runSearchTaskFromEditor').addEventListener('click', () => saveSearchTask(true));
  $('#refreshSearchRuns').addEventListener('click', loadSearchRuns);
  $('#testHalo').addEventListener('click', async () => {
    try {
      const data = await api('/api/settings/test-halo', {
        method: 'POST',
        body: { settings: { baseUrl: $('#haloUrl').value.trim(), token: $('#haloToken').value.trim() } },
      });
      toast(data.result.message, 'success');
      updateStatus(true, 'Halo 连接正常');
    } catch (err) {
      toast(err.message, 'error');
      updateStatus(false, 'Halo 连接失败');
    }
  });
  $('#testAi').addEventListener('click', async () => {
    try {
      const data = await api('/api/settings/test-ai', {
        method: 'POST',
        body: { settings: { baseUrl: $('#aiBaseUrl').value.trim(), apiKey: $('#aiKey').value.trim(), model: $('#aiModel').value.trim() } },
      });
      toast(`AI 连通正常：${data.result.reply}`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#doCollect').addEventListener('click', doCollect);
  $('#clearCollect').addEventListener('click', () => {
    $('#collectValue').value = '';
    $('#manualValue').value = '';
    $('#fileInput').value = '';
    $('#collectResult').classList.add('hidden');
  });

  $('#newDraft').addEventListener('click', createDraft);
  $('#draftSearch').addEventListener('input', renderDrafts);
  $('#deleteDraft').addEventListener('click', deleteCurrentDraft);
  $('#saveDraftLocal').addEventListener('click', () => saveCurrentDraft(true).catch((e) => toast(e.message, 'error')));
  ['draftTitle', 'draftSlug', 'draftSummary', 'draftTags', 'draftCategories', 'draftCover', 'draftContent'].forEach((id) => {
    $(`#${id}`).addEventListener('input', scheduleAutoSave);
  });
  // 内容替换
  $('#toggleReplace').addEventListener('click', () => {
    const panel = $('#replacePanel');
    const hidden = panel.classList.toggle('hidden');
    $('#toggleReplace').textContent = hidden ? '🔍 内容替换' : '🔼 收起替换';
    $('#replaceHint').textContent = hidden ? '' : '在当前草稿内查找并替换文字';
    if (!hidden) countReplaceMatches();
  });
  ['replaceFind', 'replaceWith', 'replaceRegex', 'replaceCase', 'replaceWord', 'replaceScope'].forEach((id) => {
    $(`#${id}`).addEventListener('input', countReplaceMatches);
    $(`#${id}`).addEventListener('change', countReplaceMatches);
  });
  $('#replaceFind').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyReplace(false); }
  });
  $('#replaceCount').addEventListener('click', countReplaceMatches);
  $('#replaceOne').addEventListener('click', () => applyReplace(false));
  $('#replaceAll').addEventListener('click', () => applyReplace(true));

  $('#doAi').addEventListener('click', runAi);
  $('#doUploadImages').addEventListener('click', uploadDraftImages);
  $('#saveHalo').addEventListener('click', saveHaloDraft);
  $('#publishNow').addEventListener('click', publishNow);
  $('#scheduleOne').addEventListener('click', scheduleOne);
  $('#openBatch').addEventListener('click', openBatch);
  $('#togglePreview').addEventListener('click', async () => {
    previewVisible = !previewVisible;
    $('#previewPane').classList.toggle('hidden', !previewVisible);
    $('#togglePreview').textContent = previewVisible ? '关闭预览' : '预览';
    if (previewVisible) await renderPreview();
  });
  $('#closeBatch').addEventListener('click', () => $('#batchModal').classList.add('hidden'));
  $('#confirmBatch').addEventListener('click', confirmBatch);
  $('#refreshJobs').addEventListener('click', loadJobs);
  $('#refreshLogs').addEventListener('click', loadLogs);
}

async function init() {
  bindEvents();
  setCollectType('url');
  try {
    await loadSettings();
    await loadDrafts();
    await loadJobs();
    await loadSearchTasks();
    await loadSearchRuns();
  } catch (err) {
    toast(`初始化失败：${err.message}`, 'error');
  }
}

init();
