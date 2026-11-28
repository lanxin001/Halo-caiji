// 本地内容智能识别：标题清洗、标签提取、正文清洗。
// 不依赖 AI / 分词库，用 meta + 分类链接 + 中文 n-gram 频率的轻量方案。

const STOP_WORDS = new Set([
  '一个', '一种', '一些', '以及', '可以', '这个', '那个', '我们', '你们', '他们', '自己', '什么', '怎么', '如果',
  '因为', '所以', '但是', '然后', '还有', '就是', '不是', '没有', '已经', '还是', '进行', '通过', '使用', '需要',
  '可能', '能够', '应该', '这样', '那样', '这里', '那里', '现在', '已经', '之后', '之前', '时候', '问题', '方法',
  '以下', '以上', '关于', '对于', '根据', '包括', '其中', '同时', '或者', '并且', '以及', '等等', '以及',
  '版本', '说明', '部分', '内容', '文件', '地址', '链接', '截图', '安装', '运行', '打开', '关闭', '支持',
  '下载', '上传', '更新', '最新', '免费', '完全', '相关', '介绍', '详细', '提供', '选择', '设置', '功能',
  '产品', '用户', '系统', '服务', '操作', '步骤', '教程', '资源', '网站', '平台', '设备', '软件', '程序',
  'windows', 'linux', 'macos', 'android', 'ios', 'the', 'and', 'for', 'with', 'this', 'that', 'from', 'you', 'are',
]);

// 常见技术词，优先作为标签（命中即保留）
const TECH_TERMS = [
  'Windows 11', 'Windows 10', 'Windows 7', 'Windows', 'Office', 'Microsoft', 'Chrome', 'Edge', 'Firefox',
  'DirectX', '.NET', 'VC++', 'VB', 'Flash Player', 'WinRAR', '.NET Framework', 'Docker', 'Nginx', 'MySQL',
  'Redis', 'Node.js', 'Python', 'Java', 'Git', 'GitHub', 'Linux', 'Ubuntu', 'CentOS', 'Cloudflare', 'Nginx',
  'ChatGPT', 'AI', 'GPT', 'SEO', 'API', 'RSS', 'Markdown', 'HTML', 'CSS', 'JavaScript', 'React', 'Vue',
  'Halo', 'WordPress', 'Typecho', '宝塔', '群晖', '威联通', '路由器', 'NAS', '虚拟机', '云服务器',
];

const SITE_SUFFIX_RE = /(?:[-–—|｜]\s*)(?:[^|\-–—]{1,20})$/;

function cleanTitle(raw = '') {
  let title = String(raw)
    .replace(/&nbsp;/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 去掉类似 "标题 - 站点名" / "标题 | 博客" 的站点后缀（仅在后缀较短时处理）
  if (title.length > 16 && SITE_SUFFIX_RE.test(title)) {
    const trimmed = title.replace(SITE_SUFFIX_RE, '').trim();
    if (trimmed.length >= 8) title = trimmed;
  }
  return title.slice(0, 160);
}

function decodeEntities(text = '') {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function looksLikeMetaLine(line = '') {
  const s = String(line).trim();
  if (!s) return true;
  // 纯图片行不算噪音
  if (/^!\[[^\]]*\]\([^)]+\)$/.test(s)) return false;
  // 日期 + 作者 + 分类 的元信息行，例如：2026-10-17 [辰羿](...) [系统](...)
  if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/.test(s)) return true;
  if (/^(作者|来源|发布时间|发表于|分类|标签)[：:]\s*/.test(s)) return true;
  if (/^https?:\/\/\S+$/.test(s)) return true;
  return false;
}

function titleCore(title = '') {
  return String(title || '')
    .replace(/[【\[].*?[】\]]/g, '')   // 去掉【系统】这类前缀
    .replace(/[\s\S]*?[（(]\d{4}[.-\d]*[)）]/g, '') // 去掉 (2026.10) 这类版本日期
    .replace(/[^0-9a-z\u4e00-\u9fa5]/gi, '')
    .toLowerCase();
}

function cleanContent(content = '', title = '') {
  if (!content) return '';
  const lines = String(content).split('\n');
  const cleaned = [];
  let seenTitle = false;
  const titleCoreValue = titleCore(title);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const plain = line.replace(/[#*>`\[\]]/g, '').trim();
    const plainKey = titleCore(plain);

    // 去掉正文开头与标题重复的 H1/H2（用核心词包含判断，容忍【系统】前缀和标点差异）
    const isHeading = /^#{1,2}\s/.test(line);
    if (!seenTitle && isHeading && titleCoreValue && plainKey && (
      plainKey === titleCoreValue ||
      plainKey.includes(titleCoreValue) ||
      titleCoreValue.includes(plainKey)
    )) {
      seenTitle = true;
      continue;
    }
    // 去掉元信息行
    if (looksLikeMetaLine(line)) continue;
    // 去掉分隔线噪音
    if (/^\s*([-*_]\s*){3,}\s*$/.test(line)) continue;

    cleaned.push(line);
  }

  return cleaned.join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function addTag(map, raw) {
  let tag = decodeEntities(String(raw || '')).trim().replace(/^#/, '');
  // 去掉“标签：PE”这类前缀，避免把表单标签文字当成标签
  tag = tag.replace(/^(标签|分类|作者|来源|发布时间)[：:]\s*/, '').trim();
  if (!tag || tag.length < 2 || tag.length > 20) return;
  if (STOP_WORDS.has(tag.toLowerCase())) return;
  if (/^\d+$/.test(tag)) return;
  const key = tag.toLowerCase();
  if (!map.has(key)) map.set(key, { value: tag, score: 0 });
  map.get(key).score += 1;
}

// 虚词字符：中文 n-gram 中一旦包含这些字，基本是切分噪音，不作为标签。
const FILLER_CHARS = new Set([...'的了是在和与之其为以于而及或也很都就不还']);

function extractChineseKeywords(text = '') {
  // 提取 2-4 字的中文词组，统计频率；过滤停用词、虚词片段。
  const chunks = String(text).match(/[\u4e00-\u9fa5]{2,}/g) || [];
  const counter = new Map();
  for (const chunk of chunks) {
    for (let size = 2; size <= 4; size += 1) {
      for (let i = 0; i + size <= chunk.length; i += 1) {
        const word = chunk.slice(i, i + size);
        if (STOP_WORDS.has(word)) continue;
        if ([...word].some((c) => FILLER_CHARS.has(c) || STOP_WORDS.has(c))) continue;
        counter.set(word, (counter.get(word) || 0) + 1);
      }
    }
  }
  // 去掉被更长高频词包含的短词（如 "产品" 被 "微软产品" 包含）
  const entries = [...counter.entries()].filter(([, count]) => count >= 3);
  const filtered = entries.filter(([word, count]) => {
    return !entries.some(([other, otherCount]) =>
      other !== word && other.includes(word) && (otherCount > count || other.length > word.length)
    );
  });
  return filtered
    .sort((a, b) => {
      if (b[0].length !== a[0].length) return b[0].length - a[0].length;
      return b[1] - a[1];
    })
    .slice(0, 12)
    .map(([word]) => word);
}

function extractTags({ metaKeywords = '', htmlTags = [], ldKeywords = '', title = '', content = '', author = '' } = {}) {
  const map = new Map();
  const titleText = String(title || '');

  // 1) 显式关键词：meta keywords / article:tag / JSON-LD keywords
  String(metaKeywords || '')
    .split(/[,，、;；|]/)
    .forEach((tag) => addTag(map, tag));
  String(ldKeywords || '')
    .split(/[,，、;；|]/)
    .forEach((tag) => addTag(map, tag));
  for (const tag of htmlTags || []) {
    addTag(map, tag);
  }

  // 标题中的明确词组（如 USBOS、U盘启动盘、制作工具）优先作为标签
  for (const phrase of titleText.match(/[A-Za-z][A-Za-z0-9+.#-]{1,}|[A-Za-z0-9]*[\u4e00-\u9fa5]{2,8}/g) || []) {
    addTag(map, phrase);
  }

  // 2) 技术词库命中（标题权重更高）
  // 去掉 URL（否则 .html 链接会被误判为 HTML 技术词）
  const bodyText = String(content || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\([^)]*\)/g, ' ');
  for (const term of TECH_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = /^[a-z0-9.+#]+$/i.test(term)
      ? new RegExp(`\\b${escaped}\\b`, 'ig')
      : new RegExp(escaped, 'ig');
    const titleHits = (titleText.match(re) || []).length;
    const bodyHits = (bodyText.match(re) || []).length;
    // 标题命中即可作为标签；正文需出现足够多次才认定为核心主题，避免 "AI/API/HTML" 这类误判。
    if (titleHits) addTag(map, term);
    if (bodyHits >= 3) addTag(map, term);
    if (map.has(term.toLowerCase())) map.get(term.toLowerCase()).score += bodyHits;
  }

  // 3) 中文高频词兜底
  if (map.size < 3) {
    for (const word of extractChineseKeywords(bodyText)) addTag(map, word);
  }

  const tags = [...map.values()]
    .sort((a, b) => b.score - a.score || b.value.length - a.value.length)
    .map((item) => item.value);

  // 去重（忽略大小写），限制数量，避免包含关系（如 "Windows" 和 "Windows 11" 都保留其实也 OK）
  const seen = new Set();
  const authorKey = String(author || '').trim().toLowerCase();
  return tags.filter((tag) => {
    const key = tag.toLowerCase();
    if (authorKey && key === authorKey) return false; // 站点的作者名不作为文章标签
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}

function analyzeArticle(article = {}, html = '') {
  const result = { ...article };

  // 标题清洗
  result.title = cleanTitle(result.title);

  // 正文清洗（用清洗后的标题）
  result.content = cleanContent(result.content, result.title);

  // 标签识别
  let metaKeywords = '';
  let ldKeywords = '';
  const htmlTags = [];
  if (html) {
    try {
      const cheerio = require('cheerio');
      const $ = cheerio.load(html);
      metaKeywords = $('meta[name="keywords"]').attr('content') || '';
      htmlTags.push(...$('meta[property="article:tag"]').map((_i, el) => $(el).attr('content')).get());
      $('a[rel="tag"], .tag a, .tags a, .post-tags a, .entry-tags a').each((_i, el) => {
        const text = $(el).text().trim();
        if (text) htmlTags.push(text);
      });
      $('script[type="application/ld+json"]').each((_i, el) => {
        try {
          const data = JSON.parse($(el).html() || '{}');
          const items = Array.isArray(data) ? data : [data];
          for (const item of items) {
            if (item?.keywords) ldKeywords += ` ${item.keywords}`;
          }
        } catch (_) { /* 忽略无效 JSON-LD */ }
      });
    } catch (_) {
      // cheerio 不可用时退化为仅用正文关键词
    }
  }
  const detected = extractTags({
    metaKeywords,
    htmlTags,
    ldKeywords,
    title: result.title,
    content: result.content,
    author: result.author,
  });
  // 保留采集源已有的标签（如检索任务默认标签），并把识别结果追加进去
  const existing = Array.isArray(article.tags) ? article.tags : [];
  result.tags = [...new Set([...existing, ...detected])].slice(0, 10);
  result.detectedTags = detected;

  return result;
}

module.exports = { analyzeArticle, cleanTitle, cleanContent, extractTags };
