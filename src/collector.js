const cheerio = require('cheerio');
const Parser = require('rss-parser');
const mammoth = require('mammoth');
const { fetchWithTimeout, htmlToMarkdown, stripHtml, truncate, toISO, safeError } = require('./utils');
const { analyzeArticle } = require('./analyze');

const NOISE_SELECTORS = [
  'script', 'style', 'noscript', 'iframe', 'form', 'button', 'nav', 'footer', 'aside',
  '.advertisement', '.adsbygoogle', '.ad', '.share', '.social-share', '.related', '.comments',
  '.comment-list', '.breadcrumb', '.pagination', '.sidebar', '.menu', '.header', '.footer',
  '.date', '.tag', '.tags', '.nextlog', '#pagenavi', '[aria-hidden="true"]',
];

function metaContent($, keys) {
  for (const key of keys) {
    const byProperty = $(`meta[property="${key}"]`).attr('content');
    const byName = $(`meta[name="${key}"]`).attr('content');
    if (byProperty) return byProperty.trim();
    if (byName) return byName.trim();
  }
  return '';
}

function parseJsonLd($) {
  const nodes = [];
  $('script[type="application/ld+json"]').each((_i, el) => {
    try {
      const value = JSON.parse($(el).html() || '{}');
      const items = Array.isArray(value) ? value : [value];
      for (const item of items) {
        if (Array.isArray(item['@graph'])) nodes.push(...item['@graph']);
        nodes.push(item);
      }
    } catch (_) {
      // 忽略无效 JSON-LD。
    }
  });
  return nodes;
}

function textLength($, element) {
  return $(element).text().replace(/\s+/g, '').length;
}

function extractArticle(html, { kind = 'auto', url = '', autoAnalyze = true, autoTags = true } = {}) {
  const $ = cheerio.load(html);
  const jsonLd = parseJsonLd($);
  const articleLd = jsonLd.find((item) => /article|blogposting|newsarticle/i.test(item?.['@type'] || '')) || {};
  const authorLd = articleLd.author;
  const authorName = Array.isArray(authorLd)
    ? authorLd.map((a) => a?.name).filter(Boolean).join('、')
    : authorLd?.name || '';

  const cover = metaContent($, ['og:image', 'twitter:image', 'twitter:image:src'])
    || (Array.isArray(articleLd.image) ? articleLd.image[0] : articleLd.image)
    || '';

  const publishedAt = toISO(
    metaContent($, ['article:published_time', 'date', 'datePublished'])
    || articleLd.datePublished
    || $('time[datetime]').first().attr('datetime')
  );

  const author = metaContent($, ['author', 'article:author'])
    || authorName
    || $('p.date a[href*="/author/"]').first().text().trim()
    || $('.author').first().text().trim()
    || '';

  const selectors = kind === 'wechat'
    ? ['#js_content', '.rich_media_content', 'article', 'main', 'body']
    : ['article', '[itemprop="articleBody"]', '#contentleft', '.entry-content', '.post-content',
      '.article-content', '.rich_media_content', '#js_content', '.post', '.entry', '.log',
      '.content', 'main', 'body'];

  let container = null;
  for (const selector of selectors) {
    const candidate = $(selector).first();
    if (candidate.length && textLength($, candidate) > 100) {
      container = candidate;
      break;
    }
  }
  if (!container) container = $('body').first();

  // 站点标题常为“文章标题 - 站点名”，优先使用正文容器内的 h1/h2 作为文章标题。
  const title = metaContent($, ['og:title', 'twitter:title'])
    || articleLd.headline
    || container.find('h1, h2').first().text().trim()
    || container.find('.post-title, .entry-title, .article-title').first().text().trim()
    || $('h1').first().text().trim()
    || $('title').text().trim()
    || '未命名文章';

  const clone = cheerio.load($.html(container));
  clone('*').each((_i, el) => {
    const node = clone(el);
    const src = node.attr('data-src') || node.attr('data-original') || node.attr('data-url');
    if (src && !node.attr('src')) node.attr('src', src);
    node.removeAttr('srcset').removeAttr('data-src').removeAttr('data-original');
  });
  for (const selector of NOISE_SELECTORS) clone(selector).remove();

  let content = htmlToMarkdown(clone.html() || '');
  if (content.length < 80) {
    content = htmlToMarkdown($('body').html() || '');
  }
  content = content
    .replace(/!\[\]\(data:[^)]*\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const summary = stripHtml(articleLd.description || metaContent($, ['description', 'og:description']))
    || truncate(content, 160);

  const article = {
    title: String(title).replace(/\s+/g, ' ').trim(),
    content,
    summary: truncate(summary, 220),
    cover: typeof cover === 'string' ? cover : '',
    author,
    sourceUrl: url,
    publishedAt,
    rawType: 'MARKDOWN',
    rawHtml: html,
  };
  return applyAnalysis(article, { autoAnalyze: autoAnalyze !== false, autoTags: autoTags !== false });
}

// 统一应用智能识别，可通过 options.autoAnalyze / autoTags 关闭。
function applyAnalysis(article, { autoAnalyze = true, autoTags = true } = {}) {
  if (!autoAnalyze) return article;
  const analyzed = analyzeArticle(article, article.rawHtml || '');
  delete analyzed.rawHtml;
  if (!autoTags) analyzed.tags = Array.isArray(article.tags) ? article.tags : [];
  return analyzed;
}

async function collectFromUrl(inputUrl, { kind = 'auto', userAgent = '', autoAnalyze = true, autoTags = true } = {}) {
  const url = String(inputUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入以 http:// 或 https:// 开头的网址');
  const headers = { 'User-Agent': userAgent || 'Mozilla/5.0', Accept: 'text/html,application/xhtml+xml' };
  if (/mp\.weixin\.qq\.com|qq\.com/i.test(url)) headers.Referer = 'https://mp.weixin.qq.com/';
  const response = await fetchWithTimeout(url, { headers, redirect: 'follow' }, 25000);
  if (!response.ok) throw new Error(`网页请求失败: HTTP ${response.status}`);
  const html = await response.text();
  if (!html || html.length < 100) throw new Error('网页内容为空');
  return extractArticle(html, { kind, url: response.url || url, autoAnalyze, autoTags });
}

async function collectFromRss(inputUrl, { limit = 10, userAgent = '', autoAnalyze = true, autoTags = true } = {}) {
  const url = String(inputUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入以 http:// 或 https:// 开头的 RSS 地址');
  const parser = new Parser({
    timeout: 20000,
    headers: { 'User-Agent': userAgent || 'Mozilla/5.0' },
    customFields: { item: [['content:encoded', 'contentEncoded'], ['dc:creator', 'creator']] },
  });
  const feed = await parser.parseURL(url);
  const items = (feed.items || []).slice(0, Math.max(1, Number(limit) || 10));
  const results = [];
  for (const item of items) {
    try {
      const sourceUrl = item.link || item.guid || '';
      const html = item.contentEncoded || item['content:encoded'] || item.content || '';
      let article;
      if (html && stripHtml(html).length > 120) {
        article = extractArticle(`<html><head><meta property="og:title" content="${String(item.title || '').replace(/"/g, '&quot;')}"></head><body>${html}</body></html>`, { kind: 'auto', url: sourceUrl, autoAnalyze, autoTags });
        article.summary = truncate(stripHtml(item.contentSnippet || item.summary || article.summary), 220);
        article.author = item.creator || item.author || article.author;
        article.publishedAt = toISO(item.isoDate || item.pubDate) || article.publishedAt;
      } else if (sourceUrl) {
        article = await collectFromUrl(sourceUrl, { kind: 'auto', userAgent, autoAnalyze, autoTags });
      } else {
        continue;
      }
      article.title = item.title || article.title;
      article.cover = article.cover || item.enclosure?.url || item.itunes?.image || '';
      results.push(article);
    } catch (err) {
      results.push({
        title: item.title || '未命名文章',
        content: stripHtml(item.contentSnippet || item.summary || ''),
        summary: truncate(item.contentSnippet || '', 220),
        cover: '',
        author: item.creator || '',
        sourceUrl: item.link || '',
        publishedAt: toISO(item.isoDate || item.pubDate),
        warning: safeError(err),
      });
    }
  }
  if (!results.length) throw new Error('RSS 中没有可用文章');
  return results;
}

async function collectFromFile({ name = '', text = '', base64 = '', autoAnalyze = true, autoTags = true }) {
  const filename = String(name || 'import.txt');
  let content = String(text || '');
  if (!content && base64) {
    const buffer = Buffer.from(base64, 'base64');
    if (/\.docx$/i.test(filename)) {
      const result = await mammoth.convertToHtml({ buffer });
      content = htmlToMarkdown(result.value || '');
    } else {
      content = buffer.toString('utf8');
    }
  }
  if (/\.html?$/i.test(filename)) content = htmlToMarkdown(content);
  if (!content.trim()) throw new Error('文件内容为空');
  const firstLine = content.split('\n').map((line) => line.trim()).find(Boolean) || '';
  const title = firstLine.replace(/^#{1,6}\s*/, '').slice(0, 120) || filename.replace(/\.[^.]+$/, '');
  return applyAnalysis({
    title,
    content: content.trim(),
    summary: truncate(content.replace(/^#{1,6}\s*/gm, ''), 220),
    cover: '',
    author: '',
    sourceUrl: '',
    publishedAt: undefined,
    rawType: 'MARKDOWN',
  }, { autoAnalyze, autoTags });
}

module.exports = { collectFromUrl, collectFromRss, collectFromFile, extractArticle };
