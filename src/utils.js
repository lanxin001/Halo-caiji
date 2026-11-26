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

module.exports = {
  newId,
  fetchWithTimeout,
  stripHtml,
  htmlToMarkdown,
  markdownToHtml,
  slugify,
  truncate,
  toISO,
  parseJsonLoose,
  safeError,
};
