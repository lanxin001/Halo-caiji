const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fetchWithTimeout, safeError, detectOfficeFileType } = require('./utils');
const { resolveAttachmentUrl } = require('./wordmianfei');
const store = require('./store');

// 所有采集文件统一放在项目 data/downloads 下，便于备份与迁移。
const DOWNLOAD_ROOT = path.join(__dirname, '..', 'data', 'downloads');

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

function safePath(...segments) {
  const target = path.resolve(DOWNLOAD_ROOT, ...segments);
  if (target !== DOWNLOAD_ROOT && !target.startsWith(DOWNLOAD_ROOT + path.sep)) {
    throw new Error('文件路径超出下载目录，已拒绝');
  }
  return target;
}

function safeName(value, fallback = 'untitled', maxLength = 80) {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
  return cleaned || fallback;
}

function extensionFrom(url, contentType, fallback) {
  const clean = String(url || '').split(/[?#]/)[0];
  const matched = clean.match(/\.([a-zA-Z0-9]{1,6})$/);
  if (matched) {
    const ext = `.${matched[1].toLowerCase()}`;
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[mime] || fallback;
}

async function fetchBuffer(url, { referer = '', userAgent = '', timeout = 90000 } = {}) {
  const response = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
      Referer: referer || '',
      Accept: '*/*',
    },
    redirect: 'follow',
  }, timeout);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('下载内容为空');
  return { buffer, contentType: response.headers.get('content-type') || '' };
}

function withCorrectExtension(relative, extension) {
  return relative.replace(/\.[a-z0-9]+$/i, '') + `.${extension}`;
}

/**
 * 若目标文件已存在且非空，直接复用（签名下载地址有时效，重复点击不会失败）。
 * 同时按文件头纠正误标的扩展名（例如站点把 OLE2 .doc 存成 .docx）。
 */
async function saveIfAbsent(directory, initialRelative, fetcher) {
  const resolveTarget = (relative) => safePath(path.relative(DOWNLOAD_ROOT, directory), relative);
  let relative = initialRelative;
  let target = resolveTarget(relative);
  try {
    const stat = await fsp.stat(target);
    if (stat.isFile() && stat.size > 0) {
      const detected = detectOfficeFileType(await fsp.readFile(target));
      if (detected) {
        const corrected = withCorrectExtension(relative, detected.ext);
        if (corrected !== relative) {
          await fsp.rename(target, resolveTarget(corrected));
          relative = corrected;
          target = resolveTarget(relative);
        }
      }
      return { bytes: stat.size, reused: true, relative };
    }
  } catch (_) {
    // 文件不存在或不可读，继续下载
  }
  const { buffer, contentType } = await fetcher();
  const detected = detectOfficeFileType(buffer);
  if (detected) {
    relative = withCorrectExtension(relative, detected.ext);
    target = resolveTarget(relative);
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, buffer);
  return { bytes: buffer.length, reused: false, contentType, relative };
}

/**
 * 把一篇草稿的预览图与 Word 附件下载到本地。
 * 返回 { directory, images, documents, errors, downloaded, reused }
 */
async function downloadDraftFilesLocally(draftId, { silent = false } = {}) {
  const state = store.load();
  const draft = state.drafts.find((item) => item.id === draftId);
  if (!draft) throw new Error('草稿不存在');

  const userAgent = state.settings.collector?.userAgent || '';
  const imageReferer = draft.imageReferer || 'https://www.wordmianfei.com/';
  const title = safeName(draft.title || '未命名模板');
  let directory = safePath('wordmianfei', title);

  // 同名标题（不同文章）使用草稿 ID 后缀区分，避免覆盖。
  try {
    const manifestPath = path.join(directory, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      if (manifest.draftId && manifest.draftId !== draft.id) {
        directory = safePath('wordmianfei', `${title}-${String(draft.id).slice(0, 8)}`);
      }
    }
  } catch (_) {
    // manifest 损坏时改用带 ID 的目录，保证不覆盖已有文件
    directory = safePath('wordmianfei', `${title}-${String(draft.id).slice(0, 8)}`);
  }

  await fsp.mkdir(path.join(directory, 'images'), { recursive: true });
  await fsp.mkdir(path.join(directory, 'files'), { recursive: true });

  const images = [];
  const documents = [];
  const errors = [];
  let downloaded = 0;
  let reused = 0;

  const imageUrls = Array.isArray(draft.imageUrls) ? draft.imageUrls : [];
  for (let index = 0; index < imageUrls.length; index += 1) {
    const url = String(imageUrls[index] || '').trim();
    if (!url) continue;
    const ext = extensionFrom(url, '', '.png');
    const relative = `images/${String(index + 1).padStart(2, '0')}${ext}`;
    try {
      const result = await saveIfAbsent(directory, relative, () => fetchBuffer(url, { referer: imageReferer, userAgent }));
      if (result.reused) reused += 1; else downloaded += 1;
      images.push({ file: result.relative, url, bytes: result.bytes, reused: !!result.reused });
    } catch (err) {
      errors.push({ file: relative, url, error: safeError(err) });
    }
  }

  const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  for (const attachment of attachments) {
    const code = String(attachment?.code || '').trim();
    if (!code && !String(attachment?.downloadUrl || '').trim()) continue;
    const name = safeName(attachment.name || `${draft.title || '模板'}.docx`, 'template.docx');
    const relative = `files/${name}`;
    try {
      const result = await saveIfAbsent(directory, relative, async () => {
        const signedUrl = await resolveAttachmentUrl(attachment, userAgent);
        return fetchBuffer(signedUrl, {
          referer: attachment.sourceUrl || draft.sourceUrl || 'https://www.wordmianfei.com/',
          userAgent,
          timeout: 120000,
        });
      });
      if (result.reused) reused += 1; else downloaded += 1;
      documents.push({
        file: result.relative,
        code,
        name: path.basename(result.relative),
        sourceUrl: attachment.sourceUrl || draft.sourceUrl || '',
        bytes: result.bytes,
        reused: !!result.reused,
      });
    } catch (err) {
      errors.push({ file: relative, code, error: safeError(err) });
    }
  }

  const manifest = {
    draftId: draft.id,
    ownerId: draft.ownerId || null,
    title: draft.title,
    sourceUrl: draft.sourceUrl || '',
    sourceCategory: draft.sourceCategory || '',
    tags: Array.isArray(draft.tags) ? draft.tags : [],
    downloadedAt: new Date().toISOString(),
    images,
    documents,
    errors,
  };
  await fsp.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const summary = {
    directory,
    images,
    documents,
    errors,
    downloaded,
    reused,
    total: images.length + documents.length,
    manifest: 'manifest.json',
  };

  store.update((s) => {
    const target = s.drafts.find((item) => item.id === draftId);
    if (target) {
      target.localFiles = {
        directory,
        images: images.map((item) => item.file),
        documents: documents.map((item) => item.file),
        errorCount: errors.length,
        updatedAt: summary.downloadedAt,
      };
    }
  });

  if (!silent) {
    store.addLog(
      errors.length ? 'warn' : 'info',
      '本地文件下载完成',
      `${draft.title}：新下载 ${downloaded}，复用 ${reused}，失败 ${errors.length}，目录 ${directory}`,
      draft.ownerId
    );
  }
  return summary;
}

/** 列出已下载的目录（供前端展示） */
function listLocalDownloads() {
  const result = [];
  const readManifest = (dir) => {
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      result.push({
        directory: dir,
        draftId: manifest.draftId || '',
        ownerId: manifest.ownerId || null,
        title: manifest.title || path.basename(dir),
        downloadedAt: manifest.downloadedAt || '',
        imageCount: (manifest.images || []).length,
        documentCount: (manifest.documents || []).length,
        errorCount: (manifest.errors || []).length,
      });
    } catch (_) {
      // 忽略损坏的 manifest
    }
  };
  try {
    if (!fs.existsSync(DOWNLOAD_ROOT)) return result;
    for (const name of fs.readdirSync(DOWNLOAD_ROOT)) {
      const group = path.join(DOWNLOAD_ROOT, name);
      if (!fs.statSync(group).isDirectory()) continue;
      // 兼容分组目录（如 wordmianfei/<标题>）与直接放在根目录的 manifest
      readManifest(group);
      for (const child of fs.readdirSync(group)) {
        const dir = path.join(group, child);
        if (fs.statSync(dir).isDirectory()) readManifest(dir);
      }
    }
  } catch (_) {
    // 目录不可读时返回已有结果
  }
  return result.sort((a, b) => String(b.downloadedAt).localeCompare(String(a.downloadedAt)));
}

/** 在系统文件管理器中打开目录（仅 Windows 桌面环境有效） */
function openLocalFolder(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  if (!resolved.startsWith(DOWNLOAD_ROOT + path.sep)) throw new Error('只能打开下载目录内的文件夹');
  if (!fs.existsSync(resolved)) throw new Error('文件夹不存在');
  if (process.platform !== 'win32') throw new Error('当前系统不支持自动打开文件夹');
  const child = spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' });
  child.unref();
  return resolved;
}

module.exports = {
  DOWNLOAD_ROOT,
  downloadDraftFilesLocally,
  listLocalDownloads,
  openLocalFolder,
  safeName,
};
