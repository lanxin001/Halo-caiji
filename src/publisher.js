const store = require('./store');
const { HaloClient } = require('./halo');
const { safeError } = require('./utils');

const imageCache = new Map();

function getClient() {
  const state = store.load();
  return new HaloClient(state.settings.halo);
}

function findDraft(id) {
  return store.load().drafts.find((item) => item.id === id);
}

function updateDraft(id, patch) {
  return store.update((state) => {
    const draft = state.drafts.find((item) => item.id === id);
    if (!draft) return null;
    Object.assign(draft, patch, { updatedAt: new Date().toISOString() });
    return draft;
  });
}

async function saveToHalo(id, published = false) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const client = getClient();
  const result = await client.createOrUpdatePost(draft, published);
  const name = result?.metadata?.name || draft.haloName || '';
  updateDraft(id, {
    haloName: name,
    lastSyncAt: new Date().toISOString(),
    lastError: '',
    status: published ? 'published' : 'synced',
    publishedAt: published ? new Date().toISOString() : draft.publishedAt,
  });
  store.addLog('info', published ? '文章已发布到 Halo' : '草稿已同步到 Halo', `${draft.title} (${name})`);
  return {
    name,
    permalink: result?.status?.permalink || '',
    published,
  };
}

async function uploadImages(id) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const state = store.load();
  const client = getClient();
  const imageRegex = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g;
  const matches = [...String(draft.content || '').matchAll(imageRegex)];
  if (!matches.length) return { total: 0, uploaded: 0, failed: 0, content: draft.content, results: [] };

  let content = draft.content;
  let uploaded = 0;
  let failed = 0;
  const results = [];
  for (const match of matches) {
    const [full, alt, url] = match;
    let target = imageCache.get(url);
    if (!target) {
      try {
        const result = await client.uploadImageFromUrl(url, state.settings.collector.userAgent);
        target = result.url;
        imageCache.set(url, target);
        uploaded += 1;
        results.push({ url, status: 'ok', target });
      } catch (err) {
        failed += 1;
        results.push({ url, status: 'failed', error: safeError(err) });
        continue;
      }
    } else {
      results.push({ url, status: 'cached', target });
    }
    content = content.replace(full, `![${alt || ''}](${target})`);
  }
  if (content !== draft.content) updateDraft(id, { content });
  // 有失败时把第一张失败原因写进日志，便于在日志页直接定位（如 Token 无附件权限）。
  const firstError = results.find((r) => r.status === 'failed')?.error;
  store.addLog(
    failed ? 'warn' : 'info',
    '图片转存完成',
    `${draft.title}：成功 ${uploaded}，失败 ${failed}${firstError ? `；首个失败原因：${firstError}` : ''}`
  );
  return { total: matches.length, uploaded, failed, content, results };
}

module.exports = { getClient, findDraft, updateDraft, saveToHalo, uploadImages };
