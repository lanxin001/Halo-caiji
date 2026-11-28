// 图片采集：从图片地址列表、网页或拾光壁纸接口中提取图片，并批量发布到 Halo 相册（plugin-photos）。
const crypto = require('node:crypto');
const path = require('node:path');
const cheerio = require('cheerio');
const { fetchWithTimeout, stripHtml, truncate, safeError, detectImageExt } = require('./utils');
const { extractTags } = require('./analyze');

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif|bmp|avif)(?:\?|$)/i;
const SMALL_IMAGE_RE = /(avatar|icon|logo|spacer|loading|emoji|blank|placeholder)/i;

/** 电商/图库素材站：多为带水印缩略图或商品图，标题搜索默认跳过 */
const BLOCKED_IMAGE_HOSTS = [
  'alicdn.com', 'taobao.com', 'tmall.com', '1688.com', 'jd.com', 'jd.hk',
  'shutterstock.com', 'gettyimages.com', 'istockphoto.com', 'alamy.com',
  'dreamstime.com', '123rf.com', 'depositphotos.com', 'veer.com', 'bigstockphoto.com',
  'amazon.com', 'media-amazon.com',
  // 国内素材/图库站：缩略图普遍带水印
  '699pic.com', '58pic.com', '51miz.com', 'lovepik.com', 'pngtree.com',
  'gaoding.com', 'chuangkit.com', 'tuke88.com', 'huke88.com', '16pic.com', 'nipic.com',
];

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function resolveUrl(raw, base) {
  try {
    return new URL(String(raw).trim(), base).href;
  } catch (_) {
    return '';
  }
}

function cleanName(value) {
  return String(value || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function filenameFromUrl(url, index) {
  try {
    const pathname = decodeURIComponent(new URL(url).pathname);
    const base = pathname.split('/').pop() || '';
    if (base && IMAGE_EXT.test(base)) return base;
  } catch (_) {
    // 忽略无效 URL。
  }
  return `photo-${Date.now().toString(36)}-${index + 1}.jpg`;
}

async function probeImage(url, userAgent) {
  const headers = {
    'User-Agent': userAgent || 'Mozilla/5.0',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  };
  try {
    const response = await fetchWithTimeout(url, { method: 'HEAD', headers, redirect: 'follow' }, 15000);
    const type = response.headers.get('content-type') || '';
    if (response.ok && (type.startsWith('image/') || IMAGE_EXT.test(url))) {
      return { ok: true, type };
    }
  } catch (_) {
    // HEAD 不被支持时改用带 Range 的 GET。
  }
  try {
    const response = await fetchWithTimeout(url, {
      headers: { ...headers, Range: 'bytes=0-0' },
      redirect: 'follow',
    }, 20000);
    const type = response.headers.get('content-type') || '';
    if (response.ok && (type.startsWith('image/') || IMAGE_EXT.test(url))) return { ok: true, type };
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
  } catch (err) {
    return { ok: false, error: safeError(err) };
  }
  return { ok: false, error: '不是可识别的图片地址' };
}

async function collectFromUrls(value, limit, userAgent) {
  const urls = String(value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^[#;]/.test(line))
    .slice(0, limit);
  if (!urls.length) throw new Error('请至少输入一个图片地址');

  const items = [];
  const skipped = [];
  for (let i = 0; i < urls.length; i += 1) {
    const raw = urls[i];
    const url = isHttpUrl(raw) ? raw : resolveUrl(raw, 'http://localhost/');
    if (!isHttpUrl(url)) {
      skipped.push({ url: raw, error: '地址必须以 http:// 或 https:// 开头' });
      continue;
    }
    const probe = await probeImage(url, userAgent);
    if (!probe.ok) {
      skipped.push({ url, error: probe.error });
      continue;
    }
    const name = cleanName(filenameFromUrl(url, i));
    items.push({
      url,
      name,
      title: name.replace(/\.[^.]+$/, ''),
      description: '',
      sourceUrl: '',
      tags: [],
      type: probe.type,
    });
  }
  if (!items.length) throw new Error('没有采集到可用图片');
  return { items, skipped };
}

async function collectFromPage(pageUrl, limit, userAgent) {
  const url = String(pageUrl || '').trim();
  if (!isHttpUrl(url)) throw new Error('请输入以 http:// 或 https:// 开头的网页地址');
  const response = await fetchWithTimeout(url, {
    headers: { 'User-Agent': userAgent || 'Mozilla/5.0', Accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
  }, 25000);
  if (!response.ok) throw new Error(`网页请求失败: HTTP ${response.status}`);
  const html = await response.text();
  const $ = cheerio.load(html);
  const pageTitle = $('h1').first().text().trim() || $('title').text().trim() || '网页图片';
  const metaKeywords = $('meta[name="keywords"]').attr('content') || '';
  const tags = extractTags({
    metaKeywords,
    title: pageTitle,
    content: stripHtml($('body').text()).slice(0, 4000),
  }).slice(0, 6);

  const found = new Map();
  $('img').each((_i, el) => {
    const node = $(el);
    let src = node.attr('data-src') || node.attr('data-original') || node.attr('data-url') || node.attr('src') || '';
    if (!src && node.attr('srcset')) src = node.attr('srcset').split(',')[0].trim().split(/\s+/)[0];
    if (!src || /^data:/i.test(src)) return;
    const width = Number(node.attr('width')) || 0;
    const height = Number(node.attr('height')) || 0;
    if ((width && width < 40) || (height && height < 40)) return;
    const absolute = resolveUrl(src, response.url || url);
    if (!isHttpUrl(absolute) || SMALL_IMAGE_RE.test(absolute)) return;
    const alt = cleanName(node.attr('alt') || '');
    const titleAttr = cleanName(node.attr('title') || '');
    const name = cleanName(filenameFromUrl(absolute, found.size));
    if (!found.has(absolute)) {
      found.set(absolute, {
        url: absolute,
        name,
        title: alt || titleAttr || name.replace(/\.[^.]+$/, '') || `${pageTitle} 图片 ${found.size + 1}`,
        description: titleAttr || alt || '',
        sourceUrl: response.url || url,
        tags: [...tags],
        type: '',
      });
    }
  });

  const items = [...found.values()].slice(0, limit);
  if (!items.length) throw new Error('网页中没有可采集的图片');
  return { items, skipped: [] };
}

const TIMELINE_API = 'https://api.nguaduot.cn/snake/v4';
const TIMELINE_REFERER = 'https://gallery.timeline.ink/';

/** 拾光壁纸的图片地址：文件名前 32 位十六进制是按图源密钥加密的 AES-CBC 密文 */
function decryptTimelineUrl(url, provider) {
  if (!url || !provider) return url;
  try {
    const qIndex = url.indexOf('?');
    const base = qIndex === -1 ? url : url.slice(0, qIndex);
    const query = qIndex === -1 ? '' : url.slice(qIndex);
    const parts = base.split('/');
    const fileParts = parts[parts.length - 1].split('.');
    if (fileParts[0].length < 32) return url;
    const key = String(provider).repeat(16).slice(-16);
    const iv = crypto.createHash('md5').update(key).digest('hex').slice(8, 24);
    const decipher = crypto.createDecipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(fileParts[0].slice(0, 32), 'hex')),
      decipher.final(),
    ]).toString('utf8').replace(/\0+$/, '');
    fileParts[0] = plain + fileParts[0].slice(32);
    parts[parts.length - 1] = fileParts.join('.');
    return parts.join('/') + query;
  } catch (_) {
    return url;
  }
}

async function collectFromTimeline({
  limit = 30,
  order = 'date',
  catehow = '',
  catewhat = '',
  deviceId = '',
  userAgent = '',
  excludeIds = [],
} = {}) {
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String));
  const device = /^[0-9a-fA-F]{32}$/.test(String(deviceId || '')) ? deviceId : crypto.randomBytes(16).toString('hex');
  const items = [];
  const skipped = [];
  const seen = new Set();
  const seed = Date.now();
  let no = 99999999;

  for (let page = 0; page < 100 && items.length < limit; page += 1) {
    const apiUrl = new URL(TIMELINE_API);
    apiUrl.searchParams.set('order', order || 'date');
    apiUrl.searchParams.set('seed', String(seed));
    apiUrl.searchParams.set('no', String(no));
    apiUrl.searchParams.set('id', '');
    apiUrl.searchParams.set('catehow', catehow || '');
    apiUrl.searchParams.set('catewhat', catewhat || '');
    const response = await fetchWithTimeout(apiUrl.href, {
      headers: {
        'User-Agent': userAgent || 'Mozilla/5.0',
        Accept: 'application/json',
        Referer: TIMELINE_REFERER,
        'Timeline-Client': 'timelineweb',
        'Timeline-Device': device,
      },
    }, 25000);
    if (!response.ok) throw new Error(`拾光壁纸接口请求失败: HTTP ${response.status}`);
    const data = await response.json();
    if (data.status !== 1 || !Array.isArray(data.data)) {
      throw new Error(`拾光壁纸接口返回异常：${data.msg || '未知错误'}`);
    }
    if (!data.data.length) break;

    for (const entry of data.data) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (excluded.has(String(entry.id))) continue;
      const url = decryptTimelineUrl(entry.imgurl, entry.rawprovider);
      if (!/^https?:\/\//i.test(url)) {
        skipped.push({ url: String(entry.imgurl || '').slice(0, 120), error: '图片地址无效' });
        continue;
      }
      const ext = path.extname(new URL(url).pathname) || '.jpg';
      const tags = String(entry.topic || '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 6);
      items.push({
        id: String(entry.id),
        url,
        name: `${String(entry.id).slice(0, 12)}${ext}`,
        title: String(entry.title || entry.story || '').trim() || `拾光壁纸 ${entry.reldate || ''}`.trim(),
        description: [entry.story, entry.copyrightrich || entry.copyright].filter(Boolean).join('\n'),
        sourceUrl: entry.srcurl || '',
        tags,
        type: '',
        copyright: entry.copyright || entry.rawprovider || '',
        thumbUrl: decryptTimelineUrl(entry.thumburl || entry.imgurl, entry.rawprovider),
      });
      if (items.length >= limit) break;
    }

    const nextNo = Math.min(...data.data.map((entry) => Number(entry.no) || 0)) - 1;
    if (!Number.isFinite(nextNo) || nextNo < 1 || nextNo >= no) break;
    no = nextNo;
  }
  return { items, skipped };
}

const BING_IMAGE_SEARCH = 'https://cn.bing.com/images/search';
const BING_PAGE_SIZE = 35;
const BING_SIZE_FILTER = { large: '+filterui:imagesize-large', wall: '+filterui:imagesize-wall' };
const IMAGE_360_SEARCH = 'https://image.so.com/j';
const IMAGE_360_REFERER = 'https://image.so.com/';
const PIXABAY_API = 'https://pixabay.com/api/';
const PIXABAY_CATEGORIES = [
  'backgrounds', 'fashion', 'nature', 'science', 'education', 'feelings', 'health',
  'people', 'religion', 'places', 'animals', 'industry', 'computer', 'food', 'sports',
  'transportation', 'travel', 'buildings', 'business', 'music',
];
const PIXABAY_ORDERS = ['popular', 'latest'];
const PIXABAY_ORIENTATIONS = ['all', 'horizontal', 'vertical'];
/** 天极图片站：分类页 / 标签页 / 搜索页均为 gb2312 编码，缩略图换成 pic-image 域名即为原图 */
const YESKY_BASE = 'https://pic.yesky.com';
const YESKY_CATEGORIES = [
  { name: '风景', path: '/c/6_25153.shtml' },
  { name: '山水风景', path: '/c/6_25169.shtml' },
  { name: '草原风景', path: '/c/6_25178.shtml' },
  { name: '海边风景', path: '/c/6_25177.shtml' },
  { name: '日出图片', path: '/c/6_25172.shtml' },
  { name: '雪景图片', path: '/c/6_25174.shtml' },
  { name: '沙漠图片', path: '/c/6_25175.shtml' },
  { name: '动漫风景', path: '/c/6_25199.shtml' },
  { name: '美女', path: '/c/6_25152.shtml' },
  { name: '清纯', path: '/c/6_25157.shtml' },
  { name: '动漫', path: '/c/6_25180.shtml' },
  { name: '动漫美女', path: '/c/6_25181.shtml' },
  { name: '动漫情侣', path: '/c/6_25182.shtml' },
  { name: '古装美女', path: '/c/6_25168.shtml' },
  { name: '校园美女', path: '/c/6_25200.shtml' },
  { name: '泳装美女', path: '/c/6_25165.shtml' },
  { name: '比基尼', path: '/c/6_25156.shtml' },
  { name: '性感', path: '/c/6_25154.shtml' },
  { name: '吸睛美女', path: '/c/6_25166.shtml' },
  { name: '翘臀美女', path: '/c/6_25167.shtml' },
  { name: '丝袜美女', path: '/c/6_25155.shtml' },
  { name: '短裙美女', path: '/c/6_25179.shtml' },
];
const YESKY_MODES = ['category', 'tag', 'search'];
/** 缩略图地址特征：.thumb.400、/thumb/、@small 等，画质不足以进相册 */
const THUMB_URL_RE = /\.thumb[.\/_-]|\/thumbs?\/|@(?:small|thumb|s_\d+)|\/(?:small|thumb)\//i;
/** 最小宽度：大图 1200px，壁纸 1920px */
const MIN_WIDTH_BY_SIZE = { large: 1200, wall: 1920 };
const SEARCH_ENGINES = ['360', 'bing', 'web'];

function splitKeywords(value, max = 8) {
  const seen = new Set();
  return String(value || '')
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter((line) => {
      const key = line.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function cleanHost(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./i, '')
    .toLowerCase();
}

function isBlockedHost(url, extraHosts = []) {
  const host = hostOf(url);
  if (!host) return true;
  const blocked = [...BLOCKED_IMAGE_HOSTS, ...extraHosts.map(cleanHost)].filter(Boolean);
  return blocked.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Bing 图片结果里的标题常带「_图片编号xxx-站点」这类后缀，这里只保留主标题 */
function cleanSearchTitle(raw, fallback) {
  const text = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s*[_|]\s*(图片编号|编号|第\s*\d+\s*页|图库|图片下载|素材).*$/g, '')
    .replace(/\s*[_|][^_|]{1,14}$/g, '')
    .replace(/\s*[-–—]\s*[^-–—]{1,12}$/g, '')
    .replace(/\s*[(（]\s*第\s*\d+\s*页\s*[)）]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanName(text).slice(0, 60) || fallback;
}

const TAG_NOISE_RE = /(图片编号|编号|壁纸网|图库|下载|大全|专区|第\s*\d+\s*页|壁纸图片|免费|素材|图集|社区|收藏|分享|原图|私信|微信|关注|公众号|推荐)/;

function buildSearchTags(keyword, title) {
  const tags = [];
  const push = (tag, maxLength = 12) => {
    const value = String(tag || '').trim();
    if (!value || value.length < 2 || value.length > maxLength) return;
    if (tags.includes(value) || tags.length >= 6) return;
    tags.push(value);
  };
  const tokens = keywordTokens(keyword);
  // 关键词由用户指定，直接作为标签
  String(keyword || '').split(/[\s,，]+/).forEach((tag) => push(tag));
  // 标题派生的标签：必须与关键词相关、不含站点噪音词，且不超过 6 字
  for (const tag of extractTags({ title: String(title || ''), content: '' })) {
    if (TAG_NOISE_RE.test(tag)) continue;
    if (tokens.length && !tokens.some((token) => tag.toLowerCase().includes(token))) continue;
    push(tag, 6);
  }
  return tags;
}

async function fetchBingImageEntries(keyword, first, options = {}) {
  const url = new URL(BING_IMAGE_SEARCH);
  url.searchParams.set('q', keyword);
  url.searchParams.set('first', String(first));
  url.searchParams.set('count', String(BING_PAGE_SIZE));
  url.searchParams.set('adlt', options.safeSearch === false ? 'off' : 'strict');
  const sizeFilter = BING_SIZE_FILTER[options.size];
  if (sizeFilter) url.searchParams.set('qft', sizeFilter);

  const response = await fetchWithTimeout(url.href, {
    headers: {
      'User-Agent': options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: 'https://cn.bing.com/images/',
    },
    redirect: 'follow',
  }, 25000);
  if (!response.ok) throw new Error(`Bing 图片搜索请求失败: HTTP ${response.status}`);
  const html = await response.text();
  if (/验证您是人类|verify you are human|unusual traffic/i.test(html)) {
    throw new Error('Bing 触发了人机验证，请稍后重试或改用「网页图片」引擎');
  }
  const $ = cheerio.load(html);
  const entries = [];
  $('a.iusc').each((_i, el) => {
    const raw = $(el).attr('m');
    if (!raw) return;
    let meta = null;
    try {
      meta = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (!meta?.murl) return;
    entries.push({
      url: String(meta.murl),
      title: String(meta.t || ''),
      sourceUrl: String(meta.purl || ''),
      thumbUrl: String(meta.turl || ''),
      width: 0,
      height: 0,
      key: String(meta.md5 || meta.murl),
    });
  });
  return entries;
}

/** 360 图片搜索：返回真实尺寸，适合按大图/壁纸筛选 */
async function fetch360ImageEntries(keyword, offset, size, options = {}) {
  const url = new URL(IMAGE_360_SEARCH);
  url.searchParams.set('q', keyword);
  url.searchParams.set('src', 'srp');
  url.searchParams.set('sn', String(offset));
  url.searchParams.set('pn', '30');
  const response = await fetchWithTimeout(url.href, {
    headers: {
      'User-Agent': options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: IMAGE_360_REFERER,
    },
    redirect: 'follow',
  }, 25000);
  if (!response.ok) throw new Error(`360 图片搜索请求失败: HTTP ${response.status}`);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('360 图片搜索返回内容异常，请稍后重试');
  }
  const list = Array.isArray(data?.list) ? data.list : [];
  return list.map((entry) => ({
    url: String(entry.img || ''),
    title: String(entry.title || entry.litetitle || ''),
    sourceUrl: String(entry.link || ''),
    thumbUrl: String(entry.thumb || entry._thumb || ''),
    width: Number(entry.width) || 0,
    height: Number(entry.height) || 0,
    key: String(entry.imgkey || entry.id || entry.img || ''),
    sizeText: String(entry.imgsize || ''),
  }));
}

/** 关键词相关性：标题或来源地址命中至少一个关键词分词，避免搜索引擎返回串号结果 */
function keywordTokens(keyword) {
  return String(keyword || '')
    .split(/[\s,，、]+/)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 2);
}

/** 关键词相关性：优先命中主体词（第一个词），否则要求所有分词都命中，避免搜到串号结果 */
function isRelevant(entry, tokens) {
  if (!tokens.length) return true;
  const hay = `${entry.title || ''} ${entry.sourceUrl || ''}`.toLowerCase();
  if (tokens[0] && hay.includes(tokens[0])) return true;
  return tokens.every((token) => hay.includes(token));
}
/** 校验搜索到的原图是否真的能下载：优先 HEAD，失败再用 Range GET 读文件头 */
async function checkImageAvailable(url, sourceUrl, userAgent) {
  const headers = {
    'User-Agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  };
  if (sourceUrl) headers.Referer = sourceUrl;
  try {
    const head = await fetchWithTimeout(url, { method: 'HEAD', headers, redirect: 'follow' }, 12000);
    const type = head.headers.get('content-type') || '';
    if (head.ok && /^image\//i.test(type)) return { ok: true, type };
  } catch (_) {
    // 部分站点不支持 HEAD，继续用 Range GET。
  }
  try {
    const response = await fetchWithTimeout(url, {
      headers: { ...headers, Range: 'bytes=0-2047' },
      redirect: 'follow',
    }, 18000);
    const type = response.headers.get('content-type') || '';
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const buffer = Buffer.from(await response.arrayBuffer());
    const detected = detectImageExt(buffer) || (/^image\//i.test(type) ? type : '');
    return detected
      ? { ok: true, type: /^image\//i.test(detected) ? detected : type }
      : { ok: false, error: '内容不是图片' };
  } catch (err) {
    return { ok: false, error: safeError(err) };
  }
}

/** 并发校验候选图片，按原顺序返回可用的前 limit 个 */
async function verifyItems(items, limit, { concurrency = 6, userAgent = '', skipped = [] } = {}) {
  const verified = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length && verified.length < limit) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (!item) continue;
      let check = await checkImageAvailable(item.url, item.sourceUrl, userAgent);
      // 大图失效时退回备用地址（如 Pixabay 的 webformat 尺寸）
      if (!check.ok && item.fallbackUrl && item.fallbackUrl !== item.url) {
        const fallback = await checkImageAvailable(item.fallbackUrl, item.sourceUrl, userAgent);
        if (fallback.ok) {
          item.url = item.fallbackUrl;
          check = fallback;
        }
      }
      if (!check.ok) {
        skipped.push({ url: item.url.slice(0, 140), error: check.error || '图片不可下载' });
        continue;
      }
      if (!item.type && check.type) item.type = check.type;
      verified.push({ index, item });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return verified.sort((a, b) => a.index - b.index).slice(0, limit).map((entry) => entry.item);
}

async function collectFromTitleSearch({
  value = '',
  limit = 30,
  size = 'all',
  safeSearch = true,
  excludeSites = [],
  userAgent = '',
  verify = true,
  engine = '360',
} = {}) {
  const keywords = splitKeywords(value);
  if (!keywords.length) throw new Error('请输入要搜索的图片标题或关键词');
  const useBing = engine === 'bing';
  const minWidth = MIN_WIDTH_BY_SIZE[size] || 0;
  // 开启校验时多抓候选，避免原图失效导致数量不足
  const candidateCap = verify ? Math.min(limit * 3, 90) : limit;
  const perKeyword = Math.max(1, Math.ceil(candidateCap / keywords.length));
  const excludeHosts = (Array.isArray(excludeSites) ? excludeSites : String(excludeSites || '').split(/[,，\n]/));

  const candidates = [];
  const skipped = [];
  const seenUrls = new Set();
  const seenKeys = new Set();
  const seenTitles = new Set();
  let irrelevant = 0;

  for (const keyword of keywords) {
    const tokens = keywordTokens(keyword);
    let produced = 0;
    let offset = 0;
    for (let page = 0; page < 6 && produced < perKeyword && candidates.length < candidateCap; page += 1) {
      let entries = [];
      try {
        entries = useBing
          ? await fetchBingImageEntries(keyword, page * BING_PAGE_SIZE + 1, { userAgent, size, safeSearch })
          : await fetch360ImageEntries(keyword, offset, size, { userAgent });
      } catch (err) {
        skipped.push({ url: `搜索：${keyword}`, error: safeError(err) });
        break;
      }
      if (!entries.length) break;
      offset += entries.length;

      for (const entry of entries) {
        const url = entry.url;
        if (!/^https?:\/\//i.test(url)) continue;
        if (seenUrls.has(url)) continue;
        if (entry.key && seenKeys.has(entry.key)) continue;
        if (!isRelevant(entry, tokens)) {
          irrelevant += 1;
          continue;
        }
        if (isBlockedHost(url, excludeHosts)) {
          skipped.push({ url: url.slice(0, 120), error: '素材/电商站已跳过' });
          continue;
        }
        if (minWidth && entry.width && entry.width < minWidth) {
          skipped.push({ url: url.slice(0, 120), error: `宽度 ${entry.width}px 低于 ${minWidth}px` });
          continue;
        }
        if (minWidth && !entry.width && THUMB_URL_RE.test(url)) {
          skipped.push({ url: url.slice(0, 120), error: '缩略图地址已跳过' });
          continue;
        }
        seenUrls.add(url);
        if (entry.key) seenKeys.add(entry.key);
        const title = cleanSearchTitle(entry.title, `${keyword} 图片`);
        // 同标题同尺寸多为同一张图的镜像，去重
        const titleKey = entry.width ? `${title}|${entry.width}x${entry.height}` : '';
        if (titleKey) {
          if (seenTitles.has(titleKey)) continue;
          seenTitles.add(titleKey);
        }
        candidates.push({
          url,
          name: cleanName(filenameFromUrl(url, candidates.length)),
          title,
          description: entry.width && entry.height ? `${entry.width}×${entry.height}` : '',
          sourceUrl: entry.sourceUrl || '',
          keyword,
          tags: buildSearchTags(keyword, title),
          type: '',
          width: entry.width || 0,
          height: entry.height || 0,
          thumbUrl: entry.thumbUrl || '',
          copyright: hostOf(entry.sourceUrl || url),
        });
        produced += 1;
        if (produced >= perKeyword || candidates.length >= candidateCap) break;
      }
    }
  }

  const items = verify
    ? await verifyItems(candidates, limit, { userAgent, skipped })
    : candidates.slice(0, limit);

  if (!items.length) {
    if (irrelevant && !candidates.length) {
      throw new Error(`搜索引擎没有返回与「${keywords[0]}」相关的图片，请换个更具体的关键词（如「水墨风景 高清壁纸」）或切换引擎重试`);
    }
    const reason = skipped.length ? `；原因：${skipped[0].error}` : '';
    throw new Error(`没有搜索到可用图片${reason}`);
  }
  return { items, skipped, irrelevant };
}

/** Pixabay 官方接口：https://pixabay.com/api/docs/ ，需要免费 API Key */
async function fetchPixabayPage(params = {}) {
  const url = new URL(PIXABAY_API);
  url.searchParams.set('key', String(params.apiKey || '').trim());
  url.searchParams.set('image_type', 'photo');
  url.searchParams.set('safesearch', params.safeSearch === false ? 'false' : 'true');
  url.searchParams.set('order', PIXABAY_ORDERS.includes(params.order) ? params.order : 'popular');
  url.searchParams.set('page', String(params.page || 1));
  url.searchParams.set('per_page', String(Math.max(3, Math.min(Number(params.perPage) || 20, 200))));
  if (params.q) url.searchParams.set('q', params.q);
  if (params.category) url.searchParams.set('category', params.category);
  if (params.orientation && params.orientation !== 'all') url.searchParams.set('orientation', params.orientation);
  if (params.minWidth) url.searchParams.set('min_width', String(params.minWidth));
  if (params.lang) url.searchParams.set('lang', params.lang);

  const response = await fetchWithTimeout(url.href, {
    headers: {
      Accept: 'application/json',
      'User-Agent': params.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
  }, 30000);
  const text = await response.text();
  if (response.status === 429) {
    throw new Error('Pixabay 请求过于频繁（免费 Key 每分钟 100 次），请稍等片刻再试');
  }
  if (response.status === 400 && /INVALID_OR_MISSING_API_KEY|Invalid or missing API key/i.test(text)) {
    throw new Error('Pixabay API Key 无效：请到 https://pixabay.com/api/docs/ 免费注册获取后重新填写');
  }
  if (!response.ok) throw new Error(`Pixabay 接口请求失败: HTTP ${response.status} ${text.slice(0, 120)}`);
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error('Pixabay 返回内容不是 JSON，请稍后重试');
  }
}

function pixabayItem(hit = {}, keyword = '') {
  const tags = String(hit.tags || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 8);
  const title = cleanName(tags.slice(0, 4).join(' ')).slice(0, 60) || `Pixabay 图片 ${hit.id}`;
  const url = hit.largeImageURL || hit.fullHDURL || hit.imageURL || hit.webformatURL || '';
  const dimensions = hit.imageWidth && hit.imageHeight ? `${hit.imageWidth}×${hit.imageHeight}` : '';
  return {
    id: String(hit.id || ''),
    url,
    // 大图失效时退回 webformat 尺寸
    fallbackUrl: hit.webformatURL || hit.previewURL || '',
    thumbUrl: hit.webformatURL || hit.previewURL || '',
    title,
    description: [
      `Pixabay · 作者 ${hit.user || '未知'}`,
      tags.length ? `标签：${tags.join('、')}` : '',
      dimensions,
    ].filter(Boolean).join('\n'),
    sourceUrl: hit.pageURL || '',
    keyword,
    tags: [...new Set([...(keyword ? keywordTokens(keyword) : []), ...tags])].slice(0, 8),
    type: '',
    width: Number(hit.imageWidth) || 0,
    height: Number(hit.imageHeight) || 0,
    copyright: `Pixabay / ${hit.user || ''}`.trim(),
    license: 'Pixabay Content License',
  };
}

/** 采集 Pixabay 图片：按搜索标签，或只按分类浏览 */
async function collectFromPixabay({
  value = '',
  category = '',
  limit = 30,
  order = 'popular',
  orientation = 'all',
  size = 'all',
  apiKey = '',
  lang = 'zh',
  safeSearch = true,
  userAgent = '',
  verify = true,
  excludeIds = [],
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) {
    throw new Error('Pixabay 需要 API Key：请到 https://pixabay.com/api/docs/ 免费注册获取，然后在「图片相册 → Pixabay」里填入并保存');
  }
  const cat = PIXABAY_CATEGORIES.includes(String(category)) ? String(category) : '';
  const keywords = splitKeywords(value);
  if (!keywords.length && !cat) throw new Error('请输入搜索标签，或选择一个分类');

  const minWidth = MIN_WIDTH_BY_SIZE[size] || 0;
  const candidateCap = verify ? Math.min(limit * 3, 90) : limit;
  const queries = keywords.length ? keywords : [''];
  const perQuery = Math.max(1, Math.ceil(candidateCap / queries.length));
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String));

  const items = [];
  const skipped = [];
  const seen = new Set();

  for (const keyword of queries) {
    let perPage = Math.max(3, Math.min(200, perQuery));
    for (let page = 1; page <= 5 && items.length < candidateCap; page += 1) {
      if (page * perPage > 500) break; // 官方接口最多返回 500 条
      let data = null;
      try {
        data = await fetchPixabayPage({
          apiKey: key, q: keyword, category: cat, order, orientation,
          minWidth, page, perPage, lang, safeSearch, userAgent,
        });
      } catch (err) {
        skipped.push({ url: `Pixabay：${keyword || cat || '分类浏览'}`, error: safeError(err) });
        break;
      }
      const hits = Array.isArray(data?.hits) ? data.hits : [];
      if (!hits.length) break;
      for (const hit of hits) {
        const id = String(hit?.id || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (excluded.has(id)) continue;
        const item = pixabayItem(hit, keyword);
        if (!/^https?:\/\//i.test(item.url)) {
          skipped.push({ url: String(hit.pageURL || id).slice(0, 120), error: '图片地址缺失' });
          continue;
        }
        if (minWidth && item.width && item.width < minWidth) {
          skipped.push({ url: item.url.slice(0, 120), error: `宽度 ${item.width}px 低于 ${minWidth}px` });
          continue;
        }
        items.push(item);
        if (items.length >= candidateCap) break;
      }
      if (hits.length < perPage) break;
    }
  }

  const final = verify
    ? await verifyItems(items, limit, { userAgent, skipped })
    : items.slice(0, limit);

  if (!final.length) {
    throw new Error(skipped.find((entry) => /Key|频繁|失败/.test(entry.error))?.error || '没有采集到可用图片');
  }
  return { items: final, skipped, engine: 'pixabay', total: items.length };
}

/** 天极图片站页面为 gb2312，需先按 GB18030 解码，否则中文标题全是乱码 */
function decodeYeskyHtml(buffer) {
  try {
    const iconv = require('iconv-lite');
    return iconv.decode(buffer, 'gb18030');
  } catch (_) {
    return new TextDecoder('gb18030').decode(buffer);
  }
}

async function fetchYeskyHtml(url, userAgent = '') {
  const response = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    redirect: 'follow',
  }, 30000);
  if (!response.ok) throw new Error(`天极图片页面请求失败: HTTP ${response.status}`);
  return decodeYeskyHtml(Buffer.from(await response.arrayBuffer()));
}

/** 列表页缩略图为 d-pic-image/<尺寸>/...，换成 pic-image 域名即原图；老式 image.yesky.com 已是原图 */
function yeskyOriginalUrl(thumb) {
  const value = String(thumb || '').trim();
  const match = value.match(/^https?:\/\/d-pic-image\.yesky\.com\/\d+x\d+\/(.+)$/i);
  return match ? `https://pic-image.yesky.com/${match[1]}` : value.replace(/^http:\/\//i, 'https://');
}

function parseYeskyItems(html, pageUrl, keyword = '') {
  const $ = cheerio.load(html);
  const items = [];
  const seen = new Set();
  $('a.picBox').each((_index, element) => {
    const link = resolveUrl($(element).attr('href'), pageUrl);
    const img = $(element).find('img').first();
    const thumb = resolveUrl(img.attr('src') || img.attr('data-src') || '', pageUrl);
    const url = yeskyOriginalUrl(thumb);
    if (!isHttpUrl(url) || !IMAGE_EXT.test(new URL(url).pathname)) return;
    if (SMALL_IMAGE_RE.test(url)) return;
    const key = url.replace(/^https?:\/\//i, '');
    if (seen.has(key)) return;
    seen.add(key);
    const title = cleanName($(element).attr('title') || img.attr('alt') || '').slice(0, 80)
      || `${keyword || '天极'} 图片 ${items.length + 1}`;
    const tags = [...new Set([
      ...keywordTokens(keyword),
      ...extractTags({ title, content: '' }).filter((tag) => tag.length <= 6 && !/图片|高清|赏析|壁纸|下载/.test(tag)),
    ])].slice(0, 8);
    items.push({
      url,
      name: cleanName(filenameFromUrl(url, items.length)),
      title,
      description: `天极图片站 · ${title}\n版权归原作者所有，转载请保留来源`,
      sourceUrl: link,
      keyword,
      tags,
      type: '',
      thumbUrl: thumb,
      copyright: '天极图片站 / 原作者',
      license: '版权归原作者所有，转载请保留来源',
    });
  });
  return items;
}

function yeskyPageUrl(mode, query, page) {
  if (mode === 'category') {
    const category = YESKY_CATEGORIES.find((item) => item.name === query);
    let path = category?.path || query;
    if (!/^\//.test(path)) path = `/${path}`;
    if (page > 1 && /\.shtml$/i.test(path)) path = path.replace(/\.shtml$/i, `_${page}.shtml`);
    return `${YESKY_BASE}${path}`;
  }
  if (mode === 'tag') return `${YESKY_BASE}/tags/${encodeURIComponent(query)}/`;
  return `${YESKY_BASE}/so/?keyword=${encodeURIComponent(query)}&page=${page}`;
}

/** 天极图片采集：按分类浏览、按标签浏览，或站内关键词搜索 */
async function collectFromYesky({
  value = '',
  category = '',
  yeskyMode = 'category',
  limit = 30,
  userAgent = '',
  verify = true,
  excludeIds = [],
} = {}) {
  // 兼容旧版前端：未传 yeskyMode 时，有关键词按站内搜索，无关键词按分类
  const requestedMode = String(yeskyMode || '').trim();
  const mode = YESKY_MODES.includes(requestedMode)
    ? requestedMode
    : (String(value || '').trim() ? 'search' : 'category');
  const queries = mode === 'category'
    ? [String(category || '').trim()]
    : splitKeywords(value);
  if (!queries.length || !queries[0]) {
    throw new Error(mode === 'category' ? '请选择一个天极图片分类' : '请输入标签或搜索关键词');
  }

  const candidateCap = verify ? Math.min(limit * 3, 90) : limit;
  const perQuery = Math.max(1, Math.ceil(candidateCap / queries.length));
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String));
  const items = [];
  const skipped = [];
  const seen = new Set();

  for (const query of queries) {
    let produced = 0;
    // 标签页无分页；分类页与搜索页最多抓 4 页
    const maxPages = mode === 'tag' ? 1 : 4;
    for (let page = 1; page <= maxPages && produced < perQuery && items.length < candidateCap; page += 1) {
      const pageUrl = yeskyPageUrl(mode, query, page);
      let html = '';
      try {
        html = await fetchYeskyHtml(pageUrl, userAgent);
      } catch (err) {
        skipped.push({ url: pageUrl, error: safeError(err) });
        break;
      }
      // 分类浏览时没有搜索词，用分类名（去掉「图片/图集」后缀）作标签种子
      const tagSeed = mode === 'category' ? String(query).replace(/(图片|图集|高清)$/, '') : query;
      const found = parseYeskyItems(html, pageUrl, tagSeed);
      if (!found.length) {
        if (page === 1) skipped.push({ url: pageUrl, error: mode === 'search' ? `没有找到「${query}」相关的图集` : '该页没有可采集的图片' });
        break;
      }
      for (const item of found) {
        const key = item.url.replace(/^https?:\/\//i, '');
        if (seen.has(key)) continue;
        seen.add(key);
        if (excluded.has(key)) continue;
        items.push(item);
        produced += 1;
        if (produced >= perQuery || items.length >= candidateCap) break;
      }
    }
  }

  const final = verify
    ? await verifyItems(items, limit, { userAgent, skipped })
    : items.slice(0, limit);
  if (!final.length) {
    throw new Error(skipped.find((entry) => /失败|没有找到/.test(entry.error))?.error || '没有采集到可用图片');
  }
  return {
    items: final,
    skipped,
    engine: 'yesky',
    mode,
    total: items.length,
  };
}

/** 依次尝试主引擎与备用引擎，任一引擎结果不足时自动互补，保证可用数量 */
async function collectFromImageSearch(options = {}) {
  const limit = options.limit;
  const primary = options.engine === 'bing' ? 'bing' : '360';
  const fallback = primary === 'bing' ? '360' : 'bing';
  const attempts = [
    { engine: primary, size: options.size },
    { engine: fallback, size: options.size },
  ];
  if (options.size && options.size !== 'all') attempts.push({ engine: primary, size: 'all' });

  const items = [];
  const seen = new Set();
  const skipped = [];
  const engines = [];
  const errors = [];
  let relaxedSize = false;

  for (const attempt of attempts) {
    if (items.length >= limit) break;
    let result = null;
    try {
      result = await collectFromTitleSearch({ ...options, engine: attempt.engine, size: attempt.size });
    } catch (err) {
      errors.push(`${attempt.engine}: ${safeError(err)}`);
      continue;
    }
    if (!engines.includes(attempt.engine)) engines.push(attempt.engine);
    if (attempt.size !== options.size) relaxedSize = true;
    skipped.push(...(result.skipped || []));
    for (const item of result.items) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      items.push(item);
      if (items.length >= limit) break;
    }
  }

  if (!items.length) {
    const detail = errors.length ? `（${errors[0]}）` : '';
    throw new Error(`没有搜索到可用图片${detail}`);
  }
  const note = relaxedSize ? '未找到满足尺寸的图片，已自动放宽尺寸筛选' : '';
  return { items: items.slice(0, limit), skipped, engines, relaxedSize, note };
}

/** 用已配置的搜索 API 找相关网页，再从网页中提取图片（需要搜索 API Key） */
async function collectFromWebSearch({
  value = '',
  limit = 30,
  excludeSites = [],
  userAgent = '',
  searchSettings = {},
  verify = true,
} = {}) {
  const { searchWeb } = require('./search');
  const keywords = splitKeywords(value);
  if (!keywords.length) throw new Error('请输入要搜索的图片标题或关键词');
  const candidateCap = verify ? Math.min(limit * 3, 90) : limit;
  const perKeyword = Math.max(1, Math.ceil(candidateCap / keywords.length));
  const candidates = [];
  const skipped = [];
  const seen = new Set();

  for (const keyword of keywords) {
    let results = [];
    try {
      results = await searchWeb({ keywords: [keyword], limit: 6, timeRange: 'all', excludeSites }, searchSettings);
    } catch (err) {
      skipped.push({ url: `搜索：${keyword}`, error: safeError(err) });
      continue;
    }
    for (const result of results.slice(0, 3)) {
      let page = null;
      try {
        page = await collectFromPage(result.url, perKeyword, userAgent);
      } catch (err) {
        skipped.push({ url: result.url, error: safeError(err) });
        continue;
      }
      for (const item of page.items) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        if (isBlockedHost(item.url, excludeSites)) continue;
        candidates.push({
          ...item,
          keyword,
          title: item.title || cleanSearchTitle(result.title, `${keyword} 图片`),
          tags: buildSearchTags(keyword, item.title || result.title),
        });
        if (candidates.length >= candidateCap) break;
      }
      if (candidates.length >= candidateCap) break;
    }
    if (candidates.length >= candidateCap) break;
  }

  const items = verify
    ? await verifyItems(candidates, limit, { userAgent, skipped })
    : candidates.slice(0, limit);

  if (!items.length) {
    const reason = skipped.length ? `；原因：${skipped[0].error}` : '';
    throw new Error(`没有搜索到可用图片${reason}`);
  }
  return { items, skipped };
}

async function collectImages({
  mode = 'urls',
  value = '',
  limit = 30,
  userAgent = '',
  order = 'date',
  catehow = '',
  catewhat = '',
  deviceId = '',
  excludeIds = [],
  provider = '360',
  size = 'all',
  safeSearch = true,
  excludeSites = [],
  searchSettings = {},
  verify = true,
  category = '',
  orientation = 'all',
  pixabayOrder = 'popular',
  pixabayApiKey = '',
  pixabayLang = 'zh',
  yeskyMode = 'category',
  yeskyCategory = '',
} = {}) {
  const max = Math.max(1, Math.min(Number(limit) || 30, 60));
  if (mode === 'page') return collectFromPage(value, max, userAgent);
  if (mode === 'timeline') {
    return collectFromTimeline({ limit: max, order, catehow, catewhat, deviceId, userAgent, excludeIds });
  }
  if (mode === 'pixabay') {
    return collectFromPixabay({
      value,
      category,
      limit: max,
      order: pixabayOrder,
      orientation,
      size,
      apiKey: pixabayApiKey,
      lang: pixabayLang,
      safeSearch,
      userAgent,
      verify,
      excludeIds,
    });
  }
  if (mode === 'yesky') {
    return collectFromYesky({
      value,
      category: yeskyCategory || category,
      yeskyMode,
      limit: max,
      userAgent,
      verify,
      excludeIds,
    });
  }
  if (mode === 'search') {
    const engine = SEARCH_ENGINES.includes(String(provider)) ? String(provider) : '360';
    if (engine === 'web') {
      return collectFromWebSearch({ value, limit: max, excludeSites, userAgent, searchSettings, verify });
    }
    return collectFromImageSearch({ value, limit: max, size, safeSearch, excludeSites, userAgent, verify, engine });
  }
  return collectFromUrls(value, max, userAgent);
}

function buildDescription(item = {}, options = {}) {
  const parts = [];
  if (options.description) parts.push(String(options.description).trim());
  if (item.description) parts.push(String(item.description).trim());
  const source = item.sourceUrl || options.sourceUrl;
  if (options.addSource !== false && source) {
    parts.push(`来源页面：${source}`);
    parts.push(`原始图片：${item.url}`);
  }
  return truncate(parts.join('\n\n').replace(/\n{3,}/g, '\n\n'), 2000);
}

async function publishPhotos(client, items = [], options = {}) {
  const results = [];
  for (const item of items) {
    const name = item.name || item.title || item.url;
    try {
      const tags = [...new Set([...(options.tags || []), ...(Array.isArray(item.tags) ? item.tags : [])])].slice(0, 10);
      const photo = await client.uploadPhotoFromUrl(item.url, {
        group: options.group || null,
        displayName: item.title || name,
        description: buildDescription(item, options),
        tags,
        userAgent: options.userAgent || '',
      });
      results.push({
        url: item.url,
        name,
        status: 'ok',
        photoName: photo?.metadata?.name || '',
        photoUrl: photo?.spec?.url || photo?.status?.permalink || '',
        warning: photo?._updateWarning || '',
      });
    } catch (err) {
      results.push({ url: item.url, name, status: 'failed', error: safeError(err) });
    }
  }
  return results;
}

module.exports = {
  collectImages,
  publishPhotos,
  buildDescription,
  decryptTimelineUrl,
  collectFromTimeline,
  collectFromTitleSearch,
  collectFromImageSearch,
  collectFromWebSearch,
  collectFromPixabay,
  collectFromYesky,
  PIXABAY_CATEGORIES,
  YESKY_CATEGORIES,
  YESKY_MODES,
  SEARCH_ENGINES,
};
