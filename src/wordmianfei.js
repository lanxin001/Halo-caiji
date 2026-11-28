const cheerio = require('cheerio');
const { fetchWithTimeout, stripHtml, truncate, toISO, safeError, stripWordMianFeiSeoText } = require('./utils');
const { analyzeArticle } = require('./analyze');

/**
 * Word免费网（www.wordmianfei.com）采集模块。
 *
 * 站点结构：
 * - 列表页：/word/ 或 /word/<分类>/，分页 ?pageNumber=N，排序 ?sort=hot|new
 * - 搜索页：/search/?keyword=<词>&pageNumber=N（结果项 .sw_item）
 * - 详情页：/word/<分类>/<id>.html
 *   - 标题 h2；预览图 .desc_img img（协议相对地址，防盗链需带站点 Referer）
 *   - 下载码在页面脚本中：$.get("/downloadfree/fileUrl/", {"code":"XXXX"})
 *   - 附件真实地址：/downloadfree/fileUrl/?code=XXX -> {state:2, data:"/downloadfree/file/?code=XXX&sign=..."}
 */

const BASE = 'https://www.wordmianfei.com';
const REFERER = `${BASE}/`;

const CATEGORIES = [
  { name: '全部', path: '/word/' },
  { name: '简历模板', path: '/word/jianli/' },
  { name: '收入证明', path: '/word/shouruzhengming/' },
  { name: '离职证明', path: '/word/lizhizhengming/' },
  { name: '会议纪要', path: '/word/huiyijiyao/' },
  { name: '田字格模板', path: '/word/tianzige/' },
  { name: '邀请函', path: '/word/yaoqing/' },
  { name: '报价单', path: '/word/baojia/' },
  { name: '毕业论文', path: '/word/biyelunwen/' },
  { name: '合同模板', path: '/word/hetong/' },
  { name: '委托书', path: '/word/weituo/' },
  { name: '离婚协议书', path: '/word/lihun/' },
  { name: '职业规划', path: '/word/zhiye/' },
  { name: '手抄报', path: '/word/bao/' },
  { name: '述职报告', path: '/word/shuzhi/' },
  { name: '发言稿', path: '/word/fayangao/' },
  { name: '商业计划书', path: '/word/shangye/' },
  { name: 'AI指令', path: '/word/AI指令/' },
  { name: '奖状模板', path: '/word/jiangzhuang/' },
  { name: '荣誉证书', path: '/word/ryzs/' },
  { name: '中文简历', path: '/word/zhongwen/' },
];

const DETAIL_PATH_RE = /^\/word\/[^/]+\/\d+\.html$/i;

function resolveUrl(value, baseUrl = BASE) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/\//.test(text)) return `https:${text}`;
  try {
    return new URL(text, baseUrl).href;
  } catch (_) {
    return '';
  }
}

function isWordMianFeiUrl(url) {
  try {
    const parsed = new URL(String(url));
    return /wordmianfei\.com$/i.test(parsed.hostname.replace(/^www\./i, ''));
  } catch (_) {
    return false;
  }
}

function normalizeInputUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/\//.test(text)) return `https:${text}`;
  if (/^\/word\//i.test(text) || /^\/search\//i.test(text)) return `${BASE}${text}`;
  return text;
}

async function fetchHtml(url, userAgent = '') {
  const response = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: REFERER,
    },
    redirect: 'follow',
  }, 30000);
  if (!response.ok) throw new Error(`页面请求失败: HTTP ${response.status}`);
  return response.text();
}

/** 分类页 URL：分类名或 path 均可；页码从 1 开始 */
function categoryPageUrl(category, page, sort = '') {
  const matched = CATEGORIES.find((item) => item.name === category || item.path === category);
  let path = matched?.path || (String(category || '').startsWith('/') ? category : `/word/${category}/`);
  if (!/\/$/.test(path)) path += '/';
  const params = new URLSearchParams();
  if (sort) params.set('sort', sort);
  if (page > 1) params.set('pageNumber', String(page));
  const query = params.toString();
  return `${BASE}${path}${query ? `?${query}` : ''}`;
}

/** 搜索页 URL */
function searchPageUrl(keyword, page) {
  const params = new URLSearchParams({ keyword: String(keyword || '').trim() });
  if (page > 1) params.set('pageNumber', String(page));
  return `${BASE}/search/?${params.toString()}`;
}

/** 列表页解析：兼容分类页 .mb_item 与搜索页 .sw_item */
function parseList(html, pageUrl) {
  const $ = cheerio.load(html);
  const items = [];
  const seen = new Set();

  $('.mb_item').each((_index, element) => {
    const link = resolveUrl($(element).find('.title_box a').first().attr('href')
      || $(element).find('.img_box').first().attr('href'), pageUrl);
    const title = $(element).find('.title_box a').first().attr('title')
      || $(element).find('.title_box a').first().text().trim();
    let parsed = null;
    try { parsed = new URL(link); } catch (_) { return; }
    if (!DETAIL_PATH_RE.test(parsed.pathname)) return;
    if (seen.has(link)) return;
    seen.add(link);
    items.push({
      url: link,
      title: stripHtml(title) || '未命名模板',
      thumbUrl: resolveUrl($(element).find('.img_box img').first().attr('src')
        || $(element).find('img').first().attr('src'), pageUrl),
      sourceUrl: link,
    });
  });

  $('.sw_item').each((_index, element) => {
    const link = resolveUrl($(element).find('a.title_a').first().attr('href'), pageUrl);
    const title = $(element).find('a.title_a').first().text().trim();
    let parsed = null;
    try { parsed = new URL(link); } catch (_) { return; }
    if (!DETAIL_PATH_RE.test(parsed.pathname)) return;
    if (seen.has(link)) return;
    seen.add(link);
    items.push({
      url: link,
      title: stripHtml(title) || '未命名模板',
      thumbUrl: resolveUrl($(element).find('img').first().attr('src'), pageUrl),
      sourceUrl: link,
    });
  });

  return items;
}

/** 详情页解析：标题、预览图、下载码、面包屑分类 */
function parseDetail(html, pageUrl, { autoAnalyze = true, autoTags = true, userAgent = '' } = {}) {
  const $ = cheerio.load(html);
  const title = $('h2').first().text().trim()
    || $('meta[property="og:title"]').attr('content')
    || $('title').text().replace(/\s*-\s*Word免费网\s*$/i, '').trim()
    || '未命名模板';

  const images = [];
  const imageSeen = new Set();
  $('.desc_img img').each((_i, element) => {
    const src = resolveUrl($(element).attr('src') || $(element).attr('data-src') || '', pageUrl);
    if (!/^https?:\/\//i.test(src) || imageSeen.has(src)) return;
    imageSeen.add(src);
    images.push(src);
  });

  // 下载码通常写在页尾脚本：$.get("/downloadfree/fileUrl/",{"code":"XXXX"},...)
  let code = '';
  const scriptMatch = html.match(/["']code["']\s*:\s*["']([^"']+)["']/);
  if (scriptMatch) code = scriptMatch[1];
  if (!code) {
    const alt = $('.desc_img img').first().attr('alt') || '';
    code = (alt.match(/([A-Z0-9]+-\d+)/i) || [])[1] || '';
  }

  const crumbs = $('.nav_box a').map((_i, el) => $(el).text().trim().replace(/[>›]+$/g, '').trim()).get()
    .filter((text) => text && !/当前位置|首页|WORD模板/.test(text));
  const siteCategory = (crumbs.length > 1 ? crumbs[crumbs.length - 2] : (crumbs[0] || '')).replace(/[>›]+$/g, '').trim();

  const metaKeywords = $('meta[name="keywords"]').attr('content') || '';
  const rawHtml = $('.desc_img').html() || '';
  // 站点 SEO 推广文案不是模板介绍，直接剔除，正文/摘要都不再保留。
  const description = stripWordMianFeiSeoText(stripHtml($('meta[name="description"]').attr('content') || '').trim());

  // 正文：预览图 + 附件下载入口（下载链接在转存阶段会被替换为 Halo 托管地址）
  const lines = [];
  if (description) lines.push(truncate(description, 180), '');
  images.forEach((image, index) => {
    lines.push(`![](${image})`, '');
  });
  if (code) {
    lines.push(`**模板下载：** [${title}.docx](${BASE}/downloadfree/file/?code=${encodeURIComponent(code)})`, '');
  }
  lines.push(`*模板来源：[Word免费网](${pageUrl}) · 版权归原作者所有，转载请保留来源*`, '');
  const content = lines.join('\n').trim() || `# ${title}`;

  const article = {
    title: String(title).replace(/\s+/g, ' ').trim(),
    content,
    summary: truncate(description || `Word 模板：${title}`, 220),
    cover: images[0] || '',
    tags: [],
    author: '',
    sourceUrl: pageUrl,
    sourceType: 'wordmianfei',
    sourceCategory: siteCategory,
    publishedAt: toISO($('.sw_item .time').first().text().replace(/时间[:：]/, '').trim()) || undefined,
    rawType: 'MARKDOWN',
    rawHtml,
    // 附件元信息：转存阶段据此获取签名地址并上传到 Halo
    attachments: code ? [{
      code,
      name: `${title.replace(/[\\/:*?"<>|]/g, '_')}.docx`,
      apiUrl: `${BASE}/downloadfree/fileUrl/?code=${encodeURIComponent(code)}`,
      downloadUrl: `${BASE}/downloadfree/file/?code=${encodeURIComponent(code)}`,
      sourceUrl: pageUrl,
    }] : [],
    imageUrls: images,
    imageReferer: REFERER,
    metaKeywords,
  };

  if (autoAnalyze) {
    const analyzed = analyzeArticle(article, rawHtml);
    delete analyzed.rawHtml;
    // analyzeArticle 可能丢弃自定义字段，显式合并回去
    return {
      ...analyzed,
      attachments: article.attachments,
      imageUrls: article.imageUrls,
      imageReferer: article.imageReferer,
      sourceCategory: article.sourceCategory,
      sourceType: article.sourceType,
      metaKeywords: article.metaKeywords,
      tags: autoTags ? analyzed.tags : (article.tags || []),
    };
  }
  delete article.rawHtml;
  return article;
}

/** 获取附件签名下载地址（签名有时效，转存时实时获取） */
async function resolveAttachmentUrl(attachment, userAgent = '') {
  const apiUrl = String(attachment?.apiUrl || '').trim();
  if (!apiUrl) throw new Error('附件缺少下载地址');
  const response = await fetchWithTimeout(apiUrl, {
    headers: {
      'User-Agent': userAgent || 'Mozilla/5.0',
      Referer: attachment.sourceUrl || REFERER,
      'X-Requested-With': 'XMLHttpRequest',
    },
  }, 20000);
  if (!response.ok) throw new Error(`获取附件地址失败: HTTP ${response.status}`);
  const data = await response.json();
  if (Number(data?.state) !== 2 || !data?.data) {
    throw new Error(data?.msg || '附件地址获取失败');
  }
  return resolveUrl(data.data, BASE);
}

/**
 * 统一采集入口。
 * mode: category（分类浏览）| search（站内搜索）| detail（单篇链接）
 */
async function collectWordMianFei({
  mode = 'category',
  value = '',
  category = '',
  limit = 10,
  sort = '',
  userAgent = '',
  autoAnalyze = true,
  autoTags = true,
} = {}) {
  const requestedMode = String(mode || 'category').toLowerCase();
  const input = normalizeInputUrl(value);
  const limitNum = Math.max(1, Math.min(50, Number(limit) || 10));

  let detailUrls = [];
  if (requestedMode === 'detail' || (input && DETAIL_PATH_RE.test((() => { try { return new URL(input).pathname; } catch (_) { return ''; } })()))) {
    if (!isWordMianFeiUrl(input)) throw new Error('请粘贴 wordmianfei.com 的模板详情页地址');
    detailUrls = [input];
  } else {
    let pageUrl = '';
    if (requestedMode === 'search') {
      const keyword = String(value || '').trim();
      if (!keyword) throw new Error('请输入搜索关键词');
      pageUrl = searchPageUrl(keyword, 1);
    } else {
      // 分类页也允许直接粘贴完整 URL
      if (isWordMianFeiUrl(input) && /\/word\//i.test(input)) {
        pageUrl = input;
      } else {
        const wanted = String(category || '全部').trim() || '全部';
        pageUrl = categoryPageUrl(wanted, 1, sort);
      }
    }

    const maxPages = 5;
    const seen = new Set();
    for (let page = 1; page <= maxPages && detailUrls.length < limitNum; page += 1) {
      const url = page > 1
        ? (() => {
          const parsed = new URL(pageUrl);
          parsed.searchParams.set('pageNumber', String(page));
          return parsed.href;
        })()
        : pageUrl;
      let html = '';
      try {
        html = await fetchHtml(url, userAgent);
      } catch (err) {
        if (page === 1) throw err;
        break;
      }
      const found = parseList(html, url);
      if (!found.length) break;
      let added = 0;
      for (const item of found) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        detailUrls.push(item.url);
        added += 1;
        if (detailUrls.length >= limitNum) break;
      }
      if (!added) break;
    }
  }

  if (!detailUrls.length) throw new Error('没有找到可采集的模板，请更换分类或关键词');

  const articles = [];
  const skipped = [];
  for (const url of detailUrls.slice(0, limitNum)) {
    try {
      const html = await fetchHtml(url, userAgent);
      const article = parseDetail(html, url, { autoAnalyze, autoTags, userAgent });
      if (!article.attachments.length) {
        skipped.push({ url, error: '未找到模板下载码' });
      }
      articles.push(article);
    } catch (err) {
      skipped.push({ url, error: safeError(err) });
    }
  }
  if (!articles.length) throw new Error(skipped[0]?.error || '详情页采集失败');

  return {
    articles,
    skipped,
    mode: requestedMode,
    engine: 'wordmianfei',
    total: detailUrls.length,
  };
}

module.exports = {
  collectWordMianFei,
  resolveAttachmentUrl,
  parseList,
  parseDetail,
  categoryPageUrl,
  searchPageUrl,
  CATEGORIES,
  BASE,
  REFERER,
  isWordMianFeiUrl,
};
