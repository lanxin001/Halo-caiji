const store = require('./store');
const users = require('./users');
const { HaloClient } = require('./halo');
const { resolveAttachmentUrl } = require('./wordmianfei');
const { safeError, stripWordMianFeiSeoText } = require('./utils');

// 图片转存缓存按用户隔离，避免多用户站点串用同一转存地址。
const imageCache = new Map();

function cacheKey(ownerId, url) {
  return `${ownerId || '_'}::${url}`;
}

function cachedHaloUrl(ownerId, url) {
  return imageCache.get(cacheKey(ownerId, url)) || '';
}

function ownerCachedTargets(ownerId) {
  const prefix = `${ownerId || '_'}::`;
  const targets = [];
  for (const [key, value] of imageCache) {
    if (key.startsWith(prefix)) targets.push(value);
  }
  return targets;
}

function getClient(ownerId = null) {
  // 有 owner 时使用其个人站点配置；无 owner 仅用于兼容旧调用。
  const config = ownerId ? users.getHaloConfig(ownerId) : store.load().settings.halo;
  return new HaloClient(config);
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

// 发布正文需要移除的来源/版权署名行（采集与图片转存阶段自动插入）
const SOURCE_LINE_RE = /^\s*\*?(?:图片|模板|文章|内容|本文)?来源[：:][^\n]*\*?\s*$/i;
const COPYRIGHT_LINE_RE = /^\s*\*?版权归原作者所有[^\n]*\*?\s*$/;

function stripSourceInfo(content = '') {
  const lines = String(content).split('\n');
  const kept = lines.filter((line) => {
    if (!line.trim()) return true; // 保留段落空行
    // 清理旧草稿里已采集的 Word免费网站点推广文案
    if (!stripWordMianFeiSeoText(line)) return false;
    return !SOURCE_LINE_RE.test(line) && !COPYRIGHT_LINE_RE.test(line);
  });
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 发布前准备：转存封面、图片和附件，并清除来源署名。单步失败只记录日志，不阻断发布。 */
async function prepareForPublish(id) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const transfer = { cover: null, images: null, attachments: null, stripped: false, errors: [] };
  try {
    transfer.cover = await uploadCover(id);
  } catch (err) {
    const error = safeError(err);
    transfer.errors.push(`封面本地化：${error}`);
    store.addLog('warn', '发布前封面本地化失败', `${draft.title}：${error}`, draft.ownerId);
  }
  try {
    transfer.images = await uploadImages(id, { addAttribution: false });
  } catch (err) {
    const error = safeError(err);
    transfer.errors.push(`图片转存：${error}`);
    store.addLog('warn', '发布前图片转存失败', `${draft.title}：${error}`, draft.ownerId);
  }
  try {
    transfer.attachments = await uploadAttachments(id);
  } catch (err) {
    const error = safeError(err);
    transfer.errors.push(`附件转存：${error}`);
    store.addLog('warn', '发布前附件转存失败', `${draft.title}：${error}`, draft.ownerId);
  }
  const refreshed = findDraft(id);
  if (refreshed) {
    const cleaned = stripSourceInfo(refreshed.content);
    if (cleaned !== refreshed.content) {
      updateDraft(id, { content: cleaned });
      transfer.stripped = true;
    }
  }
  return transfer;
}

async function saveToHalo(id, published = false) {
  let transfer = null;
  if (published) transfer = await prepareForPublish(id);
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const client = getClient(draft.ownerId);
  const result = await client.createOrUpdatePost(draft, published);
  const name = result?.metadata?.name || draft.haloName || '';
  updateDraft(id, {
    haloName: name,
    lastSyncAt: new Date().toISOString(),
    lastError: '',
    status: published ? 'published' : 'synced',
    publishedAt: published ? new Date().toISOString() : draft.publishedAt,
  });
  store.addLog('info', published ? '文章已发布到 Halo' : '草稿已同步到 Halo', `${draft.title} (${name})`, draft.ownerId);
  return {
    name,
    permalink: result?.status?.permalink || '',
    published,
    ...(transfer ? { transfer } : {}),
  };
}

/**
 * 把草稿封面（外链地址）转存到当前用户的 Halo 附件库，并把 draft.cover 换成站内地址。
 * - 已经是本站地址 / 转存过的封面会跳过，保证幂等。
 * - 封面与正文图片是同一地址时，复用图片转存结果，避免重复上传。
 * - 转存失败保留原封面，不阻断发布。
 */
async function uploadCover(id) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const original = String(draft.cover || '').trim();
  const result = {
    total: original ? 1 : 0, uploaded: 0, failed: 0, skipped: 0,
    cover: original, haloUrl: '', status: 'skipped', reason: '', error: '',
  };
  if (!original) {
    result.reason = '未设置封面';
    return result;
  }
  if (!/^https?:\/\//i.test(original)) {
    result.reason = '封面不是外链地址，无需转存';
    return result;
  }

  const ownerId = draft.ownerId || null;
  const config = users.getHaloConfig(ownerId);
  const baseUrl = String(config.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  // 已指向本站（含 /upload/ 附件地址），视为已本地化。
  if (/\/upload\//i.test(original) || (baseUrl && original.toLowerCase().startsWith(baseUrl))) {
    result.reason = '封面已是本站地址';
    result.haloUrl = original;
    return result;
  }

  const coverSource = draft.coverSource || {};
  if (coverSource.status === 'ok' && coverSource.haloUrl && coverSource.originalUrl === original) {
    updateDraft(id, { cover: coverSource.haloUrl });
    result.reason = '封面已转存过，复用记录';
    result.haloUrl = coverSource.haloUrl;
    result.cover = coverSource.haloUrl;
    result.skipped = 1;
    return result;
  }

  // 正文图片转存缓存或已记录的图片来源中若已有该封面，直接复用。
  const imageSources = Array.isArray(draft.imageSources) ? draft.imageSources : [];
  const reused = cachedHaloUrl(ownerId, original)
    || imageSources.find((item) => item.originalUrl === original && item.haloUrl)?.haloUrl;
  if (reused) {
    updateDraft(id, {
      cover: reused,
      coverSource: { originalUrl: original, haloUrl: reused, status: 'ok', source: 'image', updatedAt: new Date().toISOString() },
    });
    result.reason = '复用正文图片转存结果';
    result.haloUrl = reused;
    result.cover = reused;
    result.skipped = 1;
    return result;
  }

  try {
    const client = getClient(ownerId);
    const collectorSettings = users.getSettings(ownerId).collector;
    const uploaded = await client.uploadImageFromUrl(original, collectorSettings.userAgent, {
      referer: draft.imageReferer || '',
    });
    const haloUrl = uploaded.url;
    updateDraft(id, {
      cover: haloUrl,
      coverSource: {
        originalUrl: original, haloUrl, status: 'ok',
        source: uploaded.source || 'upload', updatedAt: new Date().toISOString(),
      },
    });
    result.uploaded = 1;
    result.status = 'ok';
    result.haloUrl = haloUrl;
    result.cover = haloUrl;
    store.addLog('info', '封面已本地化', `${draft.title}：${original} → ${haloUrl}`, ownerId);
  } catch (err) {
    const error = safeError(err);
    result.failed = 1;
    result.status = 'failed';
    result.error = error;
    updateDraft(id, {
      coverSource: { originalUrl: original, haloUrl: '', status: 'failed', error, updatedAt: new Date().toISOString() },
    });
    store.addLog('warn', '封面本地化失败', `${draft.title}：${error}`, ownerId);
  }
  return result;
}

function markdownUrl(url = '') {
  return `<${String(url).replace(/>/g, '%3E').replace(/\s/g, '%20')}>`;
}

function buildAttribution(originalUrl, sourceUrl) {
  const links = [];
  if (sourceUrl) links.push(`[原文](${markdownUrl(sourceUrl)})`);
  links.push(`[原图](${markdownUrl(originalUrl)})`);
  return `*图片来源：${links.join(' · ')}*`;
}

function upsertImageSource(sources, record) {
  const index = sources.findIndex((item) => item.originalUrl === record.originalUrl);
  if (index >= 0) sources[index] = { ...sources[index], ...record };
  else sources.push(record);
}

async function uploadImages(id, { addAttribution } = {}) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const collectorSettings = users.getSettings(draft.ownerId).collector;
  const client = getClient(draft.ownerId);
  // 发布前转存不添加署名（发布阶段会统一清理来源信息）；手动转存仍遵循设置。
  const attributionEnabled = addAttribution === undefined
    ? collectorSettings.imageAttribution !== false
    : Boolean(addAttribution);
  const imageRegex = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g;
  const matches = [...String(draft.content || '').matchAll(imageRegex)];
  const sources = Array.isArray(draft.imageSources) ? draft.imageSources.slice() : [];
  const transferred = new Set([
    ...ownerCachedTargets(draft.ownerId),
    ...sources.map((item) => item.haloUrl).filter(Boolean),
  ]);
  if (!matches.length) {
    return { total: 0, uploaded: 0, failed: 0, skipped: 0, attributed: 0, content: draft.content, results: [], imageSources: sources };
  }

  let content = draft.content;
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;
  let attributed = 0;
  const results = [];
  for (const match of matches) {
    const [full, alt, url] = match;
    let target = url;
    let status = 'ok';
    let errorMessage = '';

    if (transferred.has(url)) {
      status = 'skipped';
      skipped += 1;
      results.push({ url, status, target: url, reason: '已是转存后的 Halo 附件' });
    } else {
      try {
        const result = await client.uploadImageFromUrl(url, collectorSettings.userAgent, {
          referer: draft.imageReferer || '',
        });
        target = result.url;
        imageCache.set(cacheKey(draft.ownerId, url), target);
        uploaded += 1;
        results.push({ url, status: 'ok', target });
      } catch (err) {
        failed += 1;
        status = 'failed';
        errorMessage = safeError(err);
        results.push({ url, status, error: errorMessage });
      }
    }

    content = content.replace(full, `![${alt || ''}](${target})`);

    // 保留原图水印，只在图片下方补充来源署名；重复执行不会重复插入。
    const line = buildAttribution(url, draft.sourceUrl);
    let inserted = false;
    if (attributionEnabled && !content.includes(line)) {
      content = content.replace(`![${alt || ''}](${target})`, `![${alt || ''}](${target})\n\n${line}`);
      inserted = true;
      attributed += 1;
    }

    upsertImageSource(sources, {
      originalUrl: url,
      haloUrl: status === 'ok' ? target : '',
      sourceUrl: draft.sourceUrl || '',
      sourceTitle: draft.title || '',
      status,
      error: errorMessage,
      attribution: inserted,
      updatedAt: new Date().toISOString(),
    });
  }

  const sourcesChanged = JSON.stringify(sources) !== JSON.stringify(draft.imageSources || []);
  if (content !== draft.content || sourcesChanged) {
    updateDraft(id, { content, imageSources: sources });
  }
  // 有失败时把第一张失败原因写进日志，便于在日志页直接定位（如 Token 无附件权限）。
  const firstError = results.find((r) => r.status === 'failed')?.error;
  store.addLog(
    failed ? 'warn' : 'info',
    '图片转存完成',
    `${draft.title}：成功 ${uploaded}，跳过 ${skipped}，失败 ${failed}，署名 ${attributed}${firstError ? `；首个失败原因：${firstError}` : ''}`,
    draft.ownerId
  );
  return { total: matches.length, uploaded, failed, skipped, attributed, content, results, imageSources: sources };
}

/**
 * 将草稿中的外部附件（docx 等）上传到 Halo，并替换正文中的下载链接。
 * 采集阶段记录 attachments 元信息，签名地址有时效，转存时实时获取。
 */
async function uploadAttachments(id) {
  const draft = findDraft(id);
  if (!draft) throw new Error('草稿不存在');
  const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  if (!attachments.length) {
    return { total: 0, uploaded: 0, failed: 0, skipped: 0, content: draft.content, results: [], attachmentSources: [] };
  }
  const client = getClient(draft.ownerId);
  const userAgent = users.getSettings(draft.ownerId).collector.userAgent;
  let content = draft.content;
  const sources = Array.isArray(draft.attachmentSources) ? draft.attachmentSources.slice() : [];
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;
  const results = [];

  for (const attachment of attachments) {
    const code = String(attachment.code || '').trim();
    const originalUrl = String(attachment.downloadUrl || '').trim();
    if (!code && !originalUrl) continue;

    const existing = sources.find((item) => item.code === code && item.status === 'ok' && item.haloUrl);
    if (existing) {
      skipped += 1;
      results.push({ code, status: 'skipped', target: existing.haloUrl, reason: '已转存' });
      if (existing.haloUrl && originalUrl) {
        content = content.split(originalUrl).join(existing.haloUrl);
      }
      continue;
    }

    try {
      const signedUrl = await resolveAttachmentUrl(attachment, userAgent);
      const result = await client.uploadAttachmentFromUrl(signedUrl, {
        userAgent,
        referer: attachment.sourceUrl || draft.imageReferer || '',
        filename: attachment.name || '',
      });
      uploaded += 1;
      content = content.split(originalUrl).join(result.url);
      // 站点可能把老版 .doc 误命名为 .docx；链接文字与记录里的文件名同步为真实扩展名。
      const extMatch = String(result.url || '').match(/\.([a-z0-9]+)$/i);
      const correctedName = extMatch && attachment.name
        ? `${attachment.name.replace(/\.[a-z0-9]+$/i, '')}.${extMatch[1]}`
        : (attachment.name || '');
      if (correctedName && correctedName !== attachment.name) {
        content = content.split(attachment.name).join(correctedName);
      }
      results.push({ code, status: 'ok', target: result.url, name: correctedName || result.name });
      const index = sources.findIndex((item) => item.code === code);
      const record = {
        code,
        name: correctedName,
        originalUrl,
        haloUrl: result.url,
        sourceUrl: attachment.sourceUrl || draft.sourceUrl || '',
        status: 'ok',
        error: '',
        updatedAt: new Date().toISOString(),
      };
      if (index >= 0) sources[index] = record;
      else sources.push(record);
    } catch (err) {
      failed += 1;
      const error = safeError(err);
      results.push({ code, status: 'failed', error });
      const index = sources.findIndex((item) => item.code === code);
      const record = {
        code,
        name: attachment.name || '',
        originalUrl,
        haloUrl: '',
        sourceUrl: attachment.sourceUrl || draft.sourceUrl || '',
        status: 'failed',
        error,
        updatedAt: new Date().toISOString(),
      };
      if (index >= 0) sources[index] = record;
      else sources.push(record);
    }
  }

  const sourcesChanged = JSON.stringify(sources) !== JSON.stringify(draft.attachmentSources || []);
  if (content !== draft.content || sourcesChanged) {
    updateDraft(id, { content, attachmentSources: sources });
  }
  const firstError = results.find((item) => item.status === 'failed')?.error;
  store.addLog(
    failed ? 'warn' : 'info',
    '附件转存完成',
    `${draft.title}：成功 ${uploaded}，跳过 ${skipped}，失败 ${failed}${firstError ? `；首个失败原因：${firstError}` : ''}`,
    draft.ownerId
  );
  return {
    total: attachments.length,
    uploaded,
    failed,
    skipped,
    content,
    results,
    attachmentSources: sources,
  };
}

module.exports = {
  getClient, findDraft, updateDraft, saveToHalo,
  uploadCover, uploadImages, uploadAttachments, prepareForPublish, stripSourceInfo,
};
