const crypto = require('node:crypto');
const { marked } = require('marked');
const sanitizeHtml = require('sanitize-html');
const TurndownService = require('turndown');

const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
});

turndown.addRule('img', {
  filter: 'img',
  replacement: (_content, node) => {
    const src = node.getAttribute('src') || '';
    const alt = (node.getAttribute('alt') || '').replace(/[\[\]]/g, '');
    if (!src || src.startsWith('data:')) return alt ? alt : '';
    return `![${alt}](${src})`;
  },
});

turndown.addRule('removeNoise', {
  filter: (node) => ['SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME', 'SVG', 'BUTTON'].includes(node.nodeName),
  replacement: () => '',
});

marked.setOptions({ gfm: true, breaks: false });

function newId() {
  return crypto.randomUUID();
}

/** 按文件头识别图片真实格式，避免接口声明的扩展名/Content-Type 与实际内容不符 */
function detectImageExt(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.toString('ascii', 4, 12) === 'ftypheic' || buf.toString('ascii', 4, 12) === 'ftypheix') return '.heic';
  return null;
}

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
};

/**
 * 按文件头识别 Office 文档真实类型。
 * wordmianfei.com 会把老版 OLE2 .doc 文件也命名为 .docx，
 * 直接上传会被 Halo/Tika 以「文件类型与扩展名不匹配」(415) 拒绝。
 */
function detectOfficeFileType(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 8) return null;
  // OLE2 复合文档：老式 .doc / .xls / .ppt
  if (buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    return { ext: 'doc', mime: 'application/msword' };
  }
  // OOXML 是 ZIP 包，通过内部入口名区分具体格式
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const head = buf.subarray(0, Math.min(buf.length, 256 * 1024)).toString('latin1');
    if (head.includes('word/document.xml')) {
      return { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    }
    if (head.includes('xl/workbook.xml')) {
      return { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    }
    if (head.includes('ppt/presentation.xml')) {
      return { ext: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
    }
  }
  return null;
}

function fetchWithTimeout(url, options = {}, timeout = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

function stripHtml(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlToMarkdown(html = '') {
  if (!html) return '';
  return turndown
    .turndown(String(html))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function markdownToHtml(markdown = '') {
  const rawHtml = marked.parse(String(markdown || ''));
  return sanitizeHtml(rawHtml, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat([
      'img', 'h1', 'h2', 'del', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ]),
    allowedAttributes: {
      ...sanitizeHtml.defaults.allowedAttributes,
      img: ['src', 'alt', 'title'],
      a: ['href', 'title', 'target', 'rel'],
      code: ['class'],
      pre: ['class'],
      th: ['align'],
      td: ['align'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
  });
}

function slugify(input = '') {
  const base = String(input)
    .trim()
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=|\\:;"'<>,.?/{}[\]]/g, '')
    .replace(/[（）【】《》、，。！？：；""'']/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return base || `post-${Date.now().toString(36)}`;
}

function truncate(text = '', max = 160) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

function toISO(value) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseJsonLoose(text = '') {
  let cleaned = String(text).trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch (_) {
        return null;
      }
    }
    return null;
  }
}

function safeError(err) {
  if (!err) return '未知错误';
  if (err.message) return String(err.message);
  return String(err);
}

// Word免费网详情页的 meta description 是站点固定 SEO 推广文案（会把模板标题拼进去），
// 不属于模板自身介绍。采集与发布阶段统一剔除，避免整段推广语进入正文/摘要。
const WMF_SEO_PROMO_PATTERNS = [
  /Word免费网提供/i,
  /Word模板\s*[，,]?\s*全部免费下载/i,
  /全部免费下载\s*[，,]?\s*无需注册/i,
  /无需注册\s*[，,]?\s*下载即用/,
  /覆盖合同\s*[、,]/,
  /种类齐全\s*[，,]?\s*每日更新/i,
  /欢迎下载使用/,
];

function stripWordMianFeiSeoText(text = '') {
  const value = String(text || '').trim();
  if (!value) return '';
  return WMF_SEO_PROMO_PATTERNS.some((re) => re.test(value)) ? '' : value;
}

/** 逐行清理正文中残留的站点推广文案，保留段落空行。 */
function stripWordMianFeiSeoLines(content = '') {
  const kept = String(content || '').split('\n')
    .filter((line) => !line.trim() || stripWordMianFeiSeoText(line));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = {
  newId,
  detectImageExt,
  detectOfficeFileType,
  MIME_BY_EXT,
  fetchWithTimeout,
  stripHtml,
  htmlToMarkdown,
  markdownToHtml,
  slugify,
  truncate,
  toISO,
  parseJsonLoose,
  safeError,
  stripWordMianFeiSeoText,
  stripWordMianFeiSeoLines,
};
