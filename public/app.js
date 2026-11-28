const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

let settings = null;
let currentUser = null;
let usersList = [];
let drafts = [];
let searchTasks = [];
let searchRuns = [];
let currentDraftId = null;
const selectedDraftIds = new Set();
let collectType = 'url';
let photoItems = [];
let previewVisible = false;
let autoSaveTimer = null;

async function api(path, options = {}) {
  const init = { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } };
  if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
  const response = await fetch(path, init);
  if (response.status === 401) {
    location.href = '/login.html';
    throw new Error('登录已过期');
  }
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
  if (name === 'photos') loadPhotoGroups();
  if (name === 'jobs') loadJobs();
  if (name === 'users') loadUsers();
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
  $('#imageAttribution').checked = settings.collector.imageAttribution !== false;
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
  if ($('#photoPixabayKey')) {
    $('#photoPixabayKey').value = '';
    $('#photoPixabayKey').placeholder = settings.pixabay?.hasKey
      ? '已配置（留空沿用已保存的 Key）'
      : '到 pixabay.com/api/docs 免费注册获取';
  }
  updateStatus(Boolean(settings.halo.hasToken), settings.halo.hasToken ? 'Halo 已配置' : 'Halo 未配置');
}

async function saveConfig(section) {
  if (section === 'halo') {
    await api('/api/me/site', {
      method: 'PUT',
      body: { baseUrl: $('#haloUrl').value.trim(), token: $('#haloToken').value.trim() },
    });
    await loadSettings();
    toast('个人站点配置已保存', 'success');
    return;
  }
  const payload = { settings: {} };
  if (section === 'ai') {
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
      imageAttribution: $('#imageAttribution').checked,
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

// ---------- 用户管理 ----------
async function loadMe() {
  const data = await api('/api/me');
  currentUser = data.user;
  const label = $('#currentUserLabel');
  if (label) {
    const name = currentUser.displayName || currentUser.username;
    label.textContent = `${name}${currentUser.role === 'admin' ? ' · 管理员' : ''}`;
  }
  const tab = $('#tab-users');
  if (tab) tab.classList.toggle('hidden', currentUser.role !== 'admin');
}

async function loadUsers() {
  if (currentUser?.role !== 'admin') return;
  const data = await api('/api/users');
  usersList = data.users || [];
  $('#userCount').textContent = usersList.length;
  renderUsers();
}

function renderUsers() {
  const el = $('#userList');
  if (!el) return;
  el.innerHTML = usersList.length ? `
    <table><thead><tr><th>用户名</th><th>显示名称</th><th>角色</th><th>状态</th><th>发布站点</th><th>最近登录</th><th>操作</th></tr></thead><tbody>
    ${usersList.map((user) => `<tr>
      <td><strong>${escapeHtml(user.username)}</strong></td>
      <td>${escapeHtml(user.displayName || '')}</td>
      <td><span class="role-pill ${user.role}">${user.role === 'admin' ? '管理员' : '普通用户'}</span></td>
      <td><span class="status-pill ${user.status === 'active' ? 'published' : 'cancelled'}">${user.status === 'active' ? '启用' : '停用'}</span></td>
      <td>${user.hasSite ? escapeHtml(user.siteBaseUrl) : '<span class="hint">未配置</span>'}</td>
      <td>${formatTime(user.lastLoginAt) || '从未登录'}</td>
      <td><div class="row-actions">
        <button class="btn small" data-edit-user="${escapeHtml(user.id)}">编辑</button>
        <button class="btn small" data-reset-user="${escapeHtml(user.id)}">重置密码</button>
        <button class="btn small" data-toggle-user="${escapeHtml(user.id)}" data-enabled="${user.status === 'active'}">${user.status === 'active' ? '停用' : '启用'}</button>
        <button class="btn small danger-ghost" data-delete-user="${escapeHtml(user.id)}">删除</button>
      </div></td>
    </tr>`).join('')}
    </tbody></table>` : '<div class="empty-state">暂无用户</div>';

  $$('[data-edit-user]').forEach((btn) => btn.addEventListener('click', () => {
    openUserEditor(usersList.find((item) => item.id === btn.dataset.editUser));
  }));
  $$('[data-reset-user]').forEach((btn) => btn.addEventListener('click', () => resetUserPassword(btn.dataset.resetUser)));
  $$('[data-toggle-user]').forEach((btn) => btn.addEventListener('click', () =>
    toggleUser(btn.dataset.toggleUser, btn.dataset.enabled !== 'true')));
  $$('[data-delete-user]').forEach((btn) => btn.addEventListener('click', () => deleteUser(btn.dataset.deleteUser)));
}

function openUserEditor(user = null) {
  $('#userEditor').classList.remove('hidden');
  $('#userId').value = user?.id || '';
  $('#userEditorTitle').textContent = user ? `编辑用户：${user.username}` : '新建用户';
  $('#userFormUsername').value = user?.username || '';
  $('#userFormUsername').disabled = Boolean(user);
  $('#userFormDisplayName').value = user?.displayName || '';
  $('#userFormRole').value = user?.role || 'user';
  $('#userFormStatus').value = user?.status || 'active';
  $('#userFormSiteUrl').value = user?.siteBaseUrl || '';
  $('#userFormSiteToken').value = '';
  $('#userFormSiteToken').placeholder = user?.hasSite ? '已配置，留空保持不变' : '编辑时留空保持不变';
  $('#userPasswordRow').classList.toggle('hidden', Boolean(user));
  $('#userFormPassword').value = '';
  $('#userResult').classList.add('hidden');
  $('#userEditor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function saveUser() {
  const id = $('#userId').value;
  const body = {
    displayName: $('#userFormDisplayName').value.trim(),
    role: $('#userFormRole').value,
    status: $('#userFormStatus').value,
    halo: {
      baseUrl: $('#userFormSiteUrl').value.trim(),
      token: $('#userFormSiteToken').value.trim(),
    },
  };
  if (!id) {
    body.username = $('#userFormUsername').value.trim();
    body.password = $('#userFormPassword').value;
  }
  try {
    if (id) await api(`/api/users/${id}`, { method: 'PUT', body });
    else await api('/api/users', { method: 'POST', body });
    await loadUsers();
    $('#userEditor').classList.add('hidden');
    toast(id ? '用户已更新' : '用户已创建', 'success');
  } catch (err) {
    const box = $('#userResult');
    box.classList.remove('hidden');
    box.classList.add('error');
    box.textContent = err.message;
    toast(err.message, 'error');
  }
}

async function toggleUser(id, enabled) {
  try {
    await api(`/api/users/${id}/toggle`, { method: 'POST', body: { enabled } });
    await loadUsers();
    toast(enabled ? '账号已启用' : '账号已停用', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function resetUserPassword(id) {
  const password = prompt('请输入该用户的新密码（至少 6 位）：');
  if (!password) return;
  try {
    await api(`/api/users/${id}/password`, { method: 'POST', body: { password } });
    toast('密码已重置，请通知用户使用新密码登录', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function deleteUser(id) {
  if (!confirm('确定删除该用户？该用户的草稿、任务、日志也会一并删除。')) return;
  try {
    await api(`/api/users/${id}`, { method: 'DELETE' });
    await loadUsers();
    toast('用户已删除', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function clearUserToken() {
  const id = $('#userId').value;
  if (!id || !confirm('确定清除该用户已保存的 API Token？')) return;
  try {
    await api(`/api/users/${id}`, { method: 'PUT', body: { halo: { token: '__CLEAR__' } } });
    await loadUsers();
    toast('Token 已清除', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function changeMyPassword() {
  const oldPassword = $('#pwdOld').value;
  const newPassword = $('#pwdNew').value;
  if (!oldPassword || !newPassword) return toast('请填写当前密码和新密码', 'error');
  if (newPassword !== $('#pwdConfirm').value) return toast('两次输入的新密码不一致', 'error');
  try {
    await api('/api/me/password', { method: 'POST', body: { oldPassword, newPassword } });
    $('#pwdOld').value = '';
    $('#pwdNew').value = '';
    $('#pwdConfirm').value = '';
    toast('密码已修改，请记住新密码', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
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
    wordmianfei: ['关键词 / 模板地址', '分类浏览时留空；搜索时填关键词；单篇时粘贴详情页地址。'],
  };
  $('#inputLabel').textContent = labels[type][0];
  $('#inputHint').textContent = labels[type][1];
  if (type === 'wordmianfei') syncWmfFields();
}

function syncWmfFields() {
  const mode = $('#wmfMode')?.value || 'category';
  const valueRow = $('#wmfValueRow');
  if (valueRow) valueRow.classList.toggle('hidden', mode === 'category');
  const label = $('#wmfValueLabel');
  if (label) label.textContent = mode === 'search' ? '搜索关键词' : '模板详情页地址';
  const input = $('#wmfValue');
  if (input) input.placeholder = mode === 'search' ? '例如：合同、简历、邀请函' : 'https://www.wordmianfei.com/word/.../123.html';
  const categoryRow = $('#wmfCategory')?.closest('.form-row');
  if (categoryRow) categoryRow.classList.toggle('hidden', mode !== 'category');
}

async function loadWmfCategories() {
  const select = $('#wmfCategory');
  if (!select) return;
  try {
    const data = await api('/api/wordmianfei/categories');
    select.innerHTML = (data.categories || []).map((item) =>
      `<option value="${String(item.name).replace(/"/g, '&quot;')}">${String(item.name).replace(/</g, '&lt;')}</option>`).join('');
  } catch (_) {
    select.innerHTML = '<option value="全部">全部</option>';
  }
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
    if (collectType === 'wordmianfei') {
      const mode = $('#wmfMode').value;
      body.wmfMode = mode;
      body.wmfCategory = $('#wmfCategory').value;
      body.limit = Number($('#wmfLimit').value) || 10;
      // 分类浏览时把分类名作为 value 传入（详情页/搜索用输入框）
      body.value = mode === 'category' ? $('#wmfCategory').value : $('#wmfValue').value.trim();
      body.downloadLocal = $('#wmfDownloadLocal')?.checked !== false;
    }
    const data = await api('/api/collect', { method: 'POST', body });
    const box = $('#collectResult');
    box.classList.remove('hidden', 'error');
    if (data.drafts.length) {
      const lines = data.drafts.slice(0, 5).map((d) => {
        const tags = (d.tags || []).length ? ` [标签：${d.tags.join('、')}]` : '';
        return `• ${d.title}${tags}`;
      });
      let text = `采集完成，新增 ${data.drafts.length} 篇草稿（重复内容已跳过）：\n${lines.join('\n')}`;
      if ((data.localDownloads || []).length) {
        const byId = new Map(data.drafts.map((d) => [d.id, d]));
        const localLines = data.localDownloads.map((item) => {
          const title = byId.get(item.draftId)?.title || item.draftId;
          if (item.error) return `↓ ${title}：下载失败 ${item.error}`;
          const failed = (item.errors || []).length ? `，失败 ${(item.errors || []).length}` : '';
          return `↓ ${title}：图片 ${(item.images || []).length} 张，Word ${(item.documents || []).length} 个${failed} → ${item.directory}`;
        });
        text += `\n\n本地文件：\n${localLines.join('\n')}`;
      }
      box.textContent = text;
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
  for (const id of [...selectedDraftIds]) {
    if (!drafts.some((d) => d.id === id)) selectedDraftIds.delete(id);
  }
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

function visibleDrafts() {
  const keyword = $('#draftSearch').value.trim().toLowerCase();
  return drafts.filter((d) => (d.title || '').toLowerCase().includes(keyword));
}

function updateSelectionUI() {
  const list = visibleDrafts();
  const selectedVisible = list.filter((d) => selectedDraftIds.has(d.id)).length;
  const total = selectedDraftIds.size;
  $('#selectedDraftCount').textContent = total ? `已选 ${total} 篇（当前列表 ${selectedVisible} 篇）` : '已选 0 篇';
  const all = $('#selectAllDrafts');
  if (all) {
    all.checked = list.length > 0 && selectedVisible === list.length;
    all.indeterminate = selectedVisible > 0 && selectedVisible < list.length;
  }
}

function renderDrafts() {
  const list = visibleDrafts();
  $('#draftList').innerHTML = list.length
    ? list.map((d) => `
        <div class="draft-item ${d.id === currentDraftId ? 'active' : ''}" data-id="${d.id}">
          <input type="checkbox" class="draft-check" data-id="${d.id}" ${selectedDraftIds.has(d.id) ? 'checked' : ''} title="选择用于批量发布">
          <div class="draft-body">
            <h3>${escapeHtml(d.title || '未命名')}</h3>
            <p><span class="status-pill ${d.status || 'draft'}">${statusLabel(d.status)}</span><span>${formatTime(d.updatedAt)}</span></p>
          </div>
        </div>`).join('')
    : '<div class="empty-state" style="padding:24px 0">暂无草稿</div>';
  $$('.draft-item').forEach((item) => item.addEventListener('click', (event) => {
    if (event.target.closest('input[type="checkbox"]')) return;
    selectDraft(item.dataset.id);
  }));
  $$('.draft-check').forEach((checkbox) => checkbox.addEventListener('change', () => {
    if (checkbox.checked) selectedDraftIds.add(checkbox.dataset.id);
    else selectedDraftIds.delete(checkbox.dataset.id);
    updateSelectionUI();
  }));
  updateSelectionUI();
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
  syncPublishCategory(draft);
  $('#draftCover').value = draft.cover || '';
  $('#draftContent').value = draft.content || '';
  setReplaceResult('');
  const infoParts = [];
  if (draft.coverSource) {
    if (draft.coverSource.status === 'ok') infoParts.push('封面：已本地化');
    else if (draft.coverSource.status === 'failed') infoParts.push(`封面：本地化失败（${draft.coverSource.error || '未知'}）`);
  } else if (draft.cover && /\/upload\//i.test(draft.cover)) {
    infoParts.push('封面：已本地化');
  }
  if (draft.haloName) infoParts.push(`Halo 文章：${draft.haloName}`);
  if (draft.localFiles?.directory) {
    infoParts.push(`本地文件：${(draft.localFiles.images || []).length} 图 / ${(draft.localFiles.documents || []).length} Word · ${draft.localFiles.directory}`);
  }
  if (draft.lastError) infoParts.push(draft.lastError);
  $('#draftHaloInfo').textContent = infoParts.join(' · ');
  $('#draftHaloInfo').title = draft.localFiles?.directory || '';
  $('#editorEmpty').classList.add('hidden');
  $('#editorBody').classList.remove('hidden');
  if (previewVisible) renderPreview();
}

function syncPublishCategory(draft) {
  const select = $('#publishCategory');
  if (!select || !haloCategories.length) return;
  const values = (draft.categories || []).map((v) => String(v).toLowerCase());
  const matched = haloCategories.find((cat) =>
    values.includes(String(cat.name).toLowerCase()) || values.includes(String(cat.displayName || '').toLowerCase()));
  select.value = matched?.name || '';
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

async function uploadDraftCover() {
  if (!currentDraftId) return toast('请先选择一篇草稿', 'error');
  await saveCurrentDraft();
  const btn = $('#doUploadCover');
  btn.disabled = true;
  btn.textContent = '本地化中...';
  try {
    const data = await api(`/api/drafts/${currentDraftId}/upload-cover`, { method: 'POST', body: {} });
    await loadDrafts();
    const result = data.result || {};
    if (result.status === 'failed') {
      toast(`封面本地化失败：${result.error || '未知错误'}`, 'error');
    } else if (result.status === 'ok') {
      toast('封面已本地化到 Halo 附件库', 'success');
      $('#draftCover').value = result.cover || $('#draftCover').value;
    } else {
      toast(`封面无需转存：${result.reason || '已本地化'}`, 'success');
      if (result.cover) $('#draftCover').value = result.cover;
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '封面本地化';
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
    toast(`图片转存完成：成功 ${data.result.uploaded}，跳过 ${data.result.skipped || 0}，失败 ${data.result.failed}，署名 ${data.result.attributed || 0}`, data.result.failed ? 'error' : 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '图片转存';
  }
}

async function uploadDraftAttachments() {
  if (!currentDraftId) return toast('请先选择一篇草稿', 'error');
  await saveCurrentDraft();
  const btn = $('#doUploadAttachments');
  btn.disabled = true;
  btn.textContent = '转存中...';
  try {
    const data = await api(`/api/drafts/${currentDraftId}/upload-attachments`, { method: 'POST', body: {} });
    await loadDrafts();
    toast(`附件转存完成：成功 ${data.result.uploaded}，跳过 ${data.result.skipped || 0}，失败 ${data.result.failed}`, data.result.failed ? 'error' : 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '附件转存';
  }
}

async function downloadDraftLocalFiles() {
  if (!currentDraftId) return toast('请先选择一篇草稿', 'error');
  const btn = $('#doDownloadLocal');
  btn.disabled = true;
  btn.textContent = '下载中...';
  try {
    const data = await api(`/api/drafts/${currentDraftId}/download-local`, { method: 'POST', body: {} });
    await loadDrafts();
    const result = data.result || {};
    const failed = (result.errors || []).length;
    toast(
      `本地下载完成：图片 ${(result.images || []).length} 张，Word ${(result.documents || []).length} 个，新下载 ${result.downloaded || 0}，复用 ${result.reused || 0}${failed ? `，失败 ${failed}` : ''}`,
      failed ? 'error' : 'success'
    );
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '下载到本地';
  }
}

async function openDraftLocalFolder() {
  if (!currentDraftId) return toast('请先选择一篇草稿', 'error');
  const draft = drafts.find((item) => item.id === currentDraftId);
  const folder = draft?.localFiles?.directory;
  if (!folder) return toast('该草稿还没有本地文件，请先点「下载到本地」', 'error');
  try {
    await api('/api/downloads/open', { method: 'POST', body: { path: folder } });
  } catch (err) {
    toast(err.message, 'error');
  }
}

let haloCategories = [];
async function loadHaloCategories() {
  const select = $('#publishCategory');
  if (!select) return;
  try {
    const data = await api('/api/taxonomy');
    haloCategories = data.categories || [];
    select.innerHTML = '<option value="">选择分类...</option>' + haloCategories.map((cat) =>
      `<option value="${String(cat.name).replace(/"/g, '&quot;')}">${String(cat.displayName || cat.name).replace(/</g, '&lt;')}</option>`).join('');
  } catch (_) {
    select.innerHTML = '<option value="">分类读取失败</option>';
  }
}

function applyPublishCategory() {
  if (!currentDraftId) return toast('请先选择一篇草稿', 'error');
  const select = $('#publishCategory');
  const name = select?.value || '';
  if (!name) return toast('请先选择一个分类', 'error');
  const draft = drafts.find((item) => item.id === currentDraftId);
  if (!draft) return toast('草稿不存在', 'error');
  // 分类输入框使用 displayName 更直观；发布时 resolveNames 支持 name 与 displayName
  const category = haloCategories.find((item) => item.name === name);
  const label = category?.displayName || name;
  const current = (draft.categories || []).filter(Boolean);
  if (!current.includes(label)) current.push(label);
  $('#draftCategories').value = current.join(',');
  saveCurrentDraft(true).then(() => {
    toast(`已应用分类：${label}`, 'success');
  }).catch((err) => toast(err.message, 'error'));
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

async function batchPublishSelected() {
  const ids = [...selectedDraftIds];
  if (!ids.length) return toast('请先在草稿列表中勾选要发布的草稿', 'error');
  if (!confirm(`确认立即发布选中的 ${ids.length} 篇草稿到 Halo？`)) return;
  const btn = $('#batchPublishNow');
  btn.disabled = true;
  btn.textContent = '发布中...';
  const box = $('#batchResult');
  box.classList.remove('hidden', 'error');
  box.textContent = `正在发布 ${ids.length} 篇...`;
  try {
    // 先保存当前正在编辑的草稿，避免未保存修改被批量发布漏掉
    await saveCurrentDraft();
    const data = await api('/api/drafts/batch-publish', { method: 'POST', body: { ids } });
    await loadDrafts();
    const lines = data.results.map((item) => {
      const status = item.ok ? '成功' : '失败';
      return `${item.ok ? '✓' : '✗'} ${item.title || item.id}：${status}${item.error ? ` - ${item.error}` : ''}`;
    });
    box.classList.toggle('error', data.failedCount > 0);
    box.textContent = `批量发布完成：成功 ${data.okCount} 篇，失败 ${data.failedCount} 篇\n${lines.join('\n')}`;
    selectedDraftIds.clear();
    renderDrafts();
    toast(`批量发布完成：成功 ${data.okCount}，失败 ${data.failedCount}`, data.failedCount ? 'error' : 'success');
  } catch (err) {
    box.classList.add('error');
    box.textContent = `批量发布失败：${err.message}`;
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '批量发布';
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
  const preselected = selectedDraftIds.size ? selectedDraftIds : new Set([currentDraftId].filter(Boolean));
  $('#batchDraftList').innerHTML = drafts.map((d) => `
    <label class="batch-item"><input type="checkbox" value="${d.id}" ${preselected.has(d.id) ? 'checked' : ''}>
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
function showPhotoResult(selector, message, ok = true) {
  const el = $(selector);
  el.textContent = message;
  el.classList.remove('hidden');
  el.classList.toggle('error', !ok);
}

function setPhotoMode(mode) {
  $$('#photoModes .seg').forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === mode));
  const isPage = mode === 'page';
  const isTimeline = mode === 'timeline';
  const isSearch = mode === 'search';
  const isPixabay = mode === 'pixabay';
  const isYesky = mode === 'yesky';
  const yeskyKind = $('#yeskyMode').value;
  $('#photoUrlRow').classList.toggle('hidden', isTimeline || (isYesky && yeskyKind === 'category'));
  $('#photoTimelineRow').classList.toggle('hidden', !isTimeline);
  $('#photoSearchRow').classList.toggle('hidden', !isSearch);
  $('#photoPixabayRow').classList.toggle('hidden', !isPixabay);
  $('#photoYeskyRow').classList.toggle('hidden', !isYesky);
  if (isYesky) {
    $('#yeskyCategoryRow').classList.toggle('hidden', yeskyKind !== 'category');
    $('#photoInputLabel').textContent = yeskyKind === 'tag' ? '标签（每行一个）' : '搜索关键词（每行一个）';
    $('#photoValue').rows = 3;
    $('#photoValue').placeholder = yeskyKind === 'tag' ? '风景\n动漫' : '风景 高清\n海边 日落';
    $('#photoInputHint').textContent = yeskyKind === 'tag'
      ? '按天极站内标签浏览图集，自动提取原图；每行一个标签。'
      : '在天极站内搜索图集，自动提取原图；每行一组关键词。站点图库有限，找不到时可换更通用的词。';
    return;
  }
  if (isTimeline) {
    $('#photoInputHint').textContent = '从拾光壁纸接口采集并自动解密真实图片地址；采集后仍需在下方点击「发布到相册」。';
    return;
  }
  if (isPixabay) {
    $('#photoInputLabel').textContent = '搜索标签（每行一组，留空则只按分类浏览）';
    $('#photoValue').rows = 3;
    $('#photoValue').placeholder = 'snow mountain\ncherry blossom';
    $('#photoInputHint').textContent = '走 Pixabay 官方 API：按标签搜索或按分类浏览，可筛横竖图与最小宽度；发布时自动带上作者与来源页面。';
    return;
  }
  if (isSearch) {
    $('#photoInputLabel').textContent = '搜索标题 / 关键词（每行一个，最多 8 个）';
    $('#photoValue').rows = 3;
    $('#photoValue').placeholder = '摄影壁纸\n城市夜景 4K';
    $('#photoInputHint').textContent = '按标题搜索图片，建议用「标题 + 关键特征」提高准确度；采集结果会带上来源页面与原图地址。';
    return;
  }
  $('#photoValue').rows = 6;
  $('#photoInputLabel').textContent = isPage ? '网页地址' : '图片地址（每行一个）';
  $('#photoValue').placeholder = isPage
    ? 'https://example.com/post-1.html'
    : 'https://example.com/a.jpg\nhttps://example.com/b.png';
  $('#photoInputHint').textContent = isPage
    ? '会解析网页中的 img 标签，自动过滤小图标并去重。'
    : '图片会先下载到本地校验类型，再发布到 Halo 相册；不会修改图片内容或水印。';
}

async function loadPhotoGroups() {
  const select = $('#photoGroup');
  const current = select.value;
  try {
    const data = await api('/api/photos/groups');
    const groups = data.groups || [];
    select.innerHTML = '<option value="">未分组</option>' + groups.map((group) => {
      const name = group?.metadata?.name || '';
      const label = group?.spec?.displayName || name;
      return `<option value="${escapeHtml(name)}" data-display="${escapeHtml(label)}">${escapeHtml(label)}</option>`;
    }).join('');
    if (current && Array.from(select.options).some((option) => option.value === current)) select.value = current;
  } catch (err) {
    select.innerHTML = `<option value="">分组读取失败：${escapeHtml(err.message.slice(0, 40))}</option>`;
  }
}

function renderPhotoList() {
  const list = $('#photoList');
  $('#photoCount').textContent = photoItems.length;
  if (!photoItems.length) {
    list.innerHTML = '<div class="empty-state">暂无采集图片，请先在上方采集。</div>';
    return;
  }
  list.innerHTML = `<table><thead><tr>
    <th style="width:40px">选</th><th style="width:80px">预览</th><th>文件名</th><th>建议标题</th><th>来源</th><th>标签</th>
  </tr></thead><tbody>${photoItems.map((item, index) => `
    <tr>
      <td><input type="checkbox" class="photo-check" data-index="${index}" ${item.selected !== false ? 'checked' : ''}></td>
      <td><img src="${escapeHtml(item.thumbUrl || item.url)}" data-full="${escapeHtml(item.url)}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=this.dataset.full" alt="" style="width:64px;height:48px;object-fit:cover;border-radius:6px" loading="lazy"></td>
      <td>${escapeHtml(item.name)}</td>
      <td>${escapeHtml(item.title || '')}</td>
      <td>${escapeHtml(item.sourceUrl || (item.keyword ? `搜索：${item.keyword}` : '手工输入'))}</td>
      <td>${escapeHtml((item.tags || []).join('、'))}</td>
    </tr>`).join('')}</tbody></table>`;
  $$('.photo-check').forEach((checkbox) => checkbox.addEventListener('change', (event) => {
    const index = Number(event.target.dataset.index);
    if (photoItems[index]) photoItems[index].selected = event.target.checked;
  }));
}

async function collectPhotos() {
  const btn = $('#doPhotoCollect');
  btn.disabled = true;
  btn.textContent = '采集中...';
  try {
    const mode = $$('#photoModes .seg').find((item) => item.classList.contains('active'))?.dataset.mode || 'urls';
    const isYesky = mode === 'yesky';
    const yeskyKind = $('#yeskyMode').value;
    const value = isYesky && yeskyKind === 'category' ? '' : $('#photoValue').value.trim();
    const isPixabay = mode === 'pixabay';
    if (isPixabay) {
      if (!value && !$('#photoCategory').value) throw new Error('请输入搜索标签，或选择一个分类');
    } else if (isYesky) {
      if (yeskyKind !== 'category' && !value) throw new Error('请输入标签或搜索关键词');
    } else if (mode !== 'timeline' && !value) {
      throw new Error(mode === 'search' ? '请输入要搜索的图片标题或关键词' : '请输入图片地址或网页地址');
    }
    const data = await api('/api/photos/collect', {
      method: 'POST',
      body: {
        mode,
        value,
        limit: Number($('#photoLimit').value) || 30,
        order: $('#photoOrder').value,
        catehow: $('#photoCatehow').value.trim(),
        catewhat: $('#photoCatewhat').value.trim(),
        deviceId: $('#photoDeviceId').value.trim(),
        provider: $('#photoEngine').value,
        size: isPixabay ? $('#photoPixabaySize').value : $('#photoSize').value,
        safeSearch: $('#photoSafeSearch').checked,
        verify: $('#photoVerify').checked,
        excludeSites: $('#photoExcludeSites').value.trim(),
        category: isYesky ? $('#yeskyCategory').value : $('#photoCategory').value,
        yeskyMode: yeskyKind,
        orientation: $('#photoOrientation').value,
        pixabayOrder: $('#photoPixabayOrder').value,
        pixabayApiKey: $('#photoPixabayKey').value.trim(),
      },
    });
    photoItems = data.items.map((item) => ({ ...item, selected: true }));
    if (!$('#photoSourceUrl').value.trim() && photoItems[0]?.sourceUrl) {
      $('#photoSourceUrl').value = photoItems[0].sourceUrl;
    }
    renderPhotoList();
    const skipped = data.skipped?.length
      ? `\n跳过 ${data.skipped.length} 个：${data.skipped.slice(0, 3).map((item) => `${item.url}（${item.error}）`).join('；')}`
      : '';
    const engineLabel = Array.isArray(data.engines) && data.engines.length
      ? data.engines.join(' + ')
      : (data.engine === 'pixabay' ? 'Pixabay' : (data.engine === 'yesky' ? `天极图片 · ${{ category: '分类', tag: '标签', search: '搜索' }[data.mode] || '采集'}` : ''));
    const engineInfo = engineLabel ? `（引擎：${engineLabel}${data.note ? `，${data.note}` : ''}）` : '';
    showPhotoResult('#photoCollectResult', `采集到 ${photoItems.length} 张图片${engineInfo}${skipped}`);
  } catch (err) {
    showPhotoResult('#photoCollectResult', err.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = '采集图片';
  }
}

async function publishPhotosToAlbum() {
  const selected = photoItems.filter((item) => item.selected !== false);
  if (!selected.length) throw new Error('请先勾选要发布的图片');
  const btn = $('#doPhotoPublish');
  btn.disabled = true;
  btn.textContent = '发布中...';
  try {
    const option = $('#photoGroup').selectedOptions[0];
    const group = option && option.value
      ? { name: option.value, displayName: option.dataset.display || option.value }
      : null;
    const tags = $('#photoTags').value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
    const items = selected.map(({ selected: _selected, ...item }) => item);
    const data = await api('/api/photos/publish', {
      method: 'POST',
      body: {
        items,
        group,
        tags,
        description: $('#photoDescription').value.trim(),
        sourceUrl: $('#photoSourceUrl').value.trim(),
        addSource: $('#photoAddSource').checked,
      },
    });
    const lines = data.results.map((item) => `${item.status === 'ok' ? '成功' : '失败'}：${item.name}${item.status === 'ok' ? `（${item.photoName || '已上传'}）` : ` — ${item.error}`}`);
    showPhotoResult('#photoPublishResult', `相册发布完成：成功 ${data.okCount}，失败 ${data.failedCount}\n${lines.join('\n')}`, data.failedCount === 0);
  } catch (err) {
    showPhotoResult('#photoPublishResult', err.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = '发布到相册';
  }
}

function bindEvents() {
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
  $$('#collectTypes .seg').forEach((btn) => btn.addEventListener('click', () => setCollectType(btn.dataset.type)));
  $$('#photoModes .seg').forEach((btn) => btn.addEventListener('click', () => setPhotoMode(btn.dataset.mode)));
  $('#yeskyMode')?.addEventListener('change', () => {
    if ($$('#photoModes .seg').find((btn) => btn.classList.contains('active'))?.dataset.mode === 'yesky') setPhotoMode('yesky');
  });
  $('#doPhotoCollect').addEventListener('click', () => collectPhotos().catch((e) => toast(e.message, 'error')));
  $('#savePixabayKey')?.addEventListener('click', async () => {
    const input = $('#photoPixabayKey');
    const key = input.value.trim();
    if (!key) return toast('请填写 Pixabay API Key', 'error');
    try {
      const data = await api('/api/settings', { method: 'POST', body: { settings: { pixabay: { apiKey: key } } } });
      settings = data.settings;
      input.value = '';
      input.placeholder = settings.pixabay?.hasKey ? '已配置（留空沿用已保存的 Key）' : '到 pixabay.com/api/docs 免费注册获取';
      toast('Pixabay API Key 已保存', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#doPhotoPublish').addEventListener('click', () => publishPhotosToAlbum().catch((e) => toast(e.message, 'error')));
  $('#clearPhotoCollect').addEventListener('click', () => {
    photoItems = [];
    renderPhotoList();
    $('#photoCollectResult').classList.add('hidden');
    $('#photoPublishResult').classList.add('hidden');
  });
  $('#photoSelectAll').addEventListener('click', () => {
    photoItems.forEach((item) => { item.selected = true; });
    renderPhotoList();
  });
  $('#photoSelectNone').addEventListener('click', () => {
    photoItems.forEach((item) => { item.selected = false; });
    renderPhotoList();
  });

  $('#saveSettings').addEventListener('click', () => saveConfig('halo').catch((e) => toast(e.message, 'error')));
  $('#saveAi').addEventListener('click', () => saveConfig('ai').catch((e) => toast(e.message, 'error')));
  $('#saveCollector').addEventListener('click', () => saveConfig('collector').catch((e) => toast(e.message, 'error')));
  $('#saveSearchSettings').addEventListener('click', () => saveConfig('search').catch((e) => toast(e.message, 'error')));
  $('#changePasswordBtn')?.addEventListener('click', () => changeMyPassword().catch((e) => toast(e.message, 'error')));
  $('#newUser')?.addEventListener('click', () => openUserEditor());
  $('#closeUserEditor')?.addEventListener('click', () => $('#userEditor').classList.add('hidden'));
  $('#refreshUsers')?.addEventListener('click', () => loadUsers().catch((e) => toast(e.message, 'error')));
  $('#saveUserBtn')?.addEventListener('click', () => saveUser().catch((e) => toast(e.message, 'error')));
  $('#clearUserTokenBtn')?.addEventListener('click', clearUserToken);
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
      const data = await api('/api/me/site/test', {
        method: 'POST',
        body: { baseUrl: $('#haloUrl').value.trim(), token: $('#haloToken').value.trim() },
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
  $('#wmfMode')?.addEventListener('change', syncWmfFields);
  $('#clearCollect').addEventListener('click', () => {
    $('#collectValue').value = '';
    $('#manualValue').value = '';
    $('#fileInput').value = '';
    $('#collectResult').classList.add('hidden');
  });

  $('#newDraft').addEventListener('click', createDraft);
  $('#draftSearch').addEventListener('input', renderDrafts);
  $('#selectAllDrafts').addEventListener('change', (event) => {
    const list = visibleDrafts();
    for (const draft of list) {
      if (event.target.checked) selectedDraftIds.add(draft.id);
      else selectedDraftIds.delete(draft.id);
    }
    renderDrafts();
  });
  $('#batchPublishNow').addEventListener('click', batchPublishSelected);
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
  $('#doUploadCover')?.addEventListener('click', uploadDraftCover);
  $('#doUploadImages').addEventListener('click', uploadDraftImages);
  $('#doUploadAttachments')?.addEventListener('click', uploadDraftAttachments);
  $('#doDownloadLocal')?.addEventListener('click', downloadDraftLocalFiles);
  $('#openLocalFolder')?.addEventListener('click', openDraftLocalFolder);
  $('#publishCategory')?.addEventListener('change', applyPublishCategory);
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
  $('#logoutBtn')?.addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch (_) { /* 忽略 */ }
    location.href = '/login.html';
  });
}

async function init() {
  bindEvents();
  setCollectType('url');
  setPhotoMode('urls');
  renderPhotoList();
  try {
    await loadMe();
    await loadSettings();
    await loadWmfCategories();
    await loadHaloCategories();
    await loadDrafts();
    await loadJobs();
    await loadSearchTasks();
    await loadSearchRuns();
  } catch (err) {
    toast(`初始化失败：${err.message}`, 'error');
  }
}

init();
