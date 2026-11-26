const { fetchWithTimeout, parseJsonLoose, truncate, safeError } = require('./utils');

const MODE_INSTRUCTIONS = {
  all: '',
  rewrite: '你是中文博客编辑。请改写润色下面的文章，保持事实与原意，换一种表达，去除广告和无关段落，保留 Markdown 结构。输出严格 JSON：{"title":"标题","content":"改写后的 Markdown 正文","summary":"120字以内摘要","tags":["标签1","标签2"]}。只输出 JSON。',
  summary: '请为下面的文章生成 120 字以内的中文摘要和 3-6 个标签。输出严格 JSON：{"summary":"摘要","tags":["标签1","标签2"]}。只输出 JSON。',
  tags: '请为下面的文章生成 3-6 个简短中文标签。输出严格 JSON：{"tags":["标签1","标签2"]}。只输出 JSON。',
};

function localFallback(article) {
  const plain = String(article.content || '').replace(/[#*`>\-!\[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    summary: truncate(plain, 120),
    tags: (article.tags || []).slice(0, 6),
  };
}

async function callChatCompletion(settings, systemPrompt, userContent) {
  const baseUrl = String(settings.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const url = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const response = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.apiKey || ''}`,
    },
    body: JSON.stringify({
      model: settings.model || 'gpt-4o-mini',
      temperature: 0.7,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent.slice(0, 24000) },
      ],
    }),
  }, 90000);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error(`AI 接口返回非 JSON 内容: ${text.slice(0, 200)}`);
  }
  if (!response.ok) throw new Error(`AI 接口 ${response.status}: ${data?.error?.message || text.slice(0, 200)}`);
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('AI 接口未返回内容');
  return content;
}

async function processArticle(article, mode = 'all', settings = {}, overridePrompt = '') {
  if (!settings.enabled || !settings.apiKey) {
    return { article, skipped: true, reason: 'AI 未启用或未配置 API Key' };
  }
  const systemPrompt = String(overridePrompt || '').trim()
    || (mode === 'all'
      ? (settings.prompt || MODE_INSTRUCTIONS.rewrite)
      : MODE_INSTRUCTIONS[mode] || MODE_INSTRUCTIONS.rewrite);
  const userContent = [
    `原标题：${article.title || ''}`,
    `原摘要：${article.summary || ''}`,
    `正文：\n${article.content || ''}`,
  ].join('\n\n');

  const raw = await callChatCompletion(settings, systemPrompt, userContent);
  const parsed = parseJsonLoose(raw);
  const result = { ...article };
  if (parsed && typeof parsed === 'object') {
    if (parsed.title && ['all', 'rewrite'].includes(mode)) result.title = String(parsed.title).trim();
    if (parsed.content && ['all', 'rewrite'].includes(mode)) result.content = String(parsed.content).trim();
    if (parsed.summary && ['all', 'rewrite', 'summary'].includes(mode)) result.summary = truncate(parsed.summary, 220);
    if (Array.isArray(parsed.tags) && ['all', 'rewrite', 'summary', 'tags'].includes(mode)) {
      result.tags = parsed.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 8);
    }
    if (parsed.categories && ['all', 'rewrite'].includes(mode) && Array.isArray(parsed.categories)) {
      result.categories = parsed.categories.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 4);
    }
    return { article: result, skipped: false, raw };
  }
  if (['all', 'rewrite'].includes(mode)) {
    result.content = raw.trim();
  }
  const fallback = localFallback(result);
  if (!result.summary) result.summary = fallback.summary;
  return { article: result, skipped: false, warning: 'AI 输出不是 JSON，已按纯文本处理', raw };
}

async function testConnection(settings = {}) {
  const raw = await callChatCompletion(settings, '你是一个连通性测试助手。', '请只回复 OK 两个字母。');
  return { ok: true, reply: String(raw).slice(0, 100), error: null };
}

module.exports = { processArticle, testConnection };
