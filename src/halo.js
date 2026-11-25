const { fetchWithTimeout, markdownToHtml, slugify, safeError } = require('./utils');

const CONSOLE = '/apis/api.console.halo.run/v1alpha1';

function isValidationError(err) {
  return /400|422|required|unknown field|unrecognized field|invalid/i.test(safeError(err));
}

class HaloClient {
  constructor(settings = {}) {
    this.baseUrl = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
    this.token = String(settings.token || '').trim();
  }

  configured() {
    return Boolean(this.baseUrl && this.token);
  }

  async request(apiPath, options = {}, timeout = 25000) {
    if (!this.configured()) throw new Error('请先在「配置」页面填写 Halo 站点地址和 API Token');
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
      ...(options.headers || {}),
    };
    const body = options.body;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      options = { ...options, body: JSON.stringify(body) };
    }
    const url = `${this.baseUrl}${apiPath}`;
    const response = await fetchWithTimeout(url, { ...options, headers }, timeout);
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = { raw: text.slice(0, 1000) };
    }
    if (!response.ok) {
      const message = data?.message || data?.reason || data?.raw || text.slice(0, 300);
      const error = new Error(`Halo API ${response.status}: ${message}`);
      error.status = response.status;
      error.payload = data;
      throw error;
    }
    return data;
  }

  async testConnection() {
    const data = await this.request(`${CONSOLE}/posts?size=1&page=0`);
    return {
      ok: true,
      total: data?.total ?? null,
      message: '连接成功，Token 有效',
    };
  }

  async listTaxonomy() {
    const [tagsResult, categoriesResult] = await Promise.allSettled([
      this.request(`${CONSOLE}/tags?size=200&page=0`),
      this.request(`${CONSOLE}/categories?size=200&page=0`),
    ]);
    return {
      tags: tagsResult.status === 'fulfilled' ? tagsResult.value?.items || [] : [],
      categories: categoriesResult.status === 'fulfilled' ? categoriesResult.value?.items || [] : [],
    };
  }

  async resolveNames(inputs = [], kind = 'tags') {
    const existing = kind === 'tags' ? (await this.listTaxonomy()).tags : (await this.listTaxonomy()).categories;
    const lookup = new Map();
    for (const item of existing) {
      const values = [item?.metadata?.name, item?.spec?.displayName, item?.spec?.slug, item?.spec?.name]
        .filter(Boolean)
        .map((v) => String(v).toLowerCase());
      for (const value of values) {
        if (!lookup.has(value)) lookup.set(value, item?.metadata?.name);
      }
    }
    const resolved = [];
    for (const raw of inputs) {
      const value = String(raw || '').trim();
      if (!value) continue;
      const found = lookup.get(value.toLowerCase());
      if (found) {
        resolved.push(found);
        continue;
      }
      const name = slugify(value);
      const endpoint = kind === 'tags' ? 'tags' : 'categories';
      const body = {
        apiVersion: 'content.halo.run/v1alpha1',
        kind: kind === 'tags' ? 'Tag' : 'Category',
        metadata: { name },
        spec: kind === 'tags'
          ? { displayName: value, slug: name }
          : { displayName: value, slug: name, priority: 0 },
      };
      try {
        await this.request(`${CONSOLE}/${endpoint}`, { method: 'POST', body });
        resolved.push(name);
      } catch (err) {
        // 老版本或权限不足时退化为按名称关联，让 Halo 自行处理。
        resolved.push(value);
      }
    }
    return [...new Set(resolved)];
  }

  buildPayload(draft, published, legacy = false) {
    const summary = String(draft.summary || '').trim();
    const tags = Array.isArray(draft.tags) ? draft.tags : [];
    const categories = Array.isArray(draft.categories) ? draft.categories : [];
    const spec = {
      title: draft.title || '未命名文章',
      slug: draft.slug || slugify(draft.title || 'post'),
      cover: draft.cover || '',
      deleted: false,
      pinned: Boolean(draft.pinned),
      allowComment: true,
      visible: 'PUBLIC',
      priority: 0,
      categories,
      tags,
      htmlMetas: [],
      template: '',
    };
    if (legacy) {
      spec.published = published;
      spec.excerpt = summary;
    } else {
      spec.publish = published;
      spec.excerpt = { autoGenerate: !summary, raw: summary };
    }
    if (draft.publishTime && published) spec.publishTime = new Date(draft.publishTime).toISOString();
    return {
      post: {
        apiVersion: 'content.halo.run/v1alpha1',
        kind: 'Post',
        metadata: { name: draft.haloName || '' },
        spec,
      },
      content: {
        raw: draft.content || '',
        content: markdownToHtml(draft.content || ''),
        rawType: 'MARKDOWN',
      },
    };
  }

  async createOrUpdatePost(draft, published = false) {
    if (!this.configured()) throw new Error('请先在「配置」页面填写 Halo 站点地址和 API Token');
    const tags = await this.resolveNames(draft.tags || [], 'tags');
    const categories = await this.resolveNames(draft.categories || [], 'categories');
    const enriched = { ...draft, tags, categories };
    const name = draft.haloName;
    const method = name ? 'PUT' : 'POST';
    const apiPath = name ? `${CONSOLE}/posts/${encodeURIComponent(name)}` : `${CONSOLE}/posts`;

    const send = async (legacy) => {
      const payload = this.buildPayload(enriched, published, legacy);
      return this.request(apiPath, { method, body: payload });
    };

    try {
      return await send(false);
    } catch (err) {
      if (isValidationError(err)) {
        try {
          return await send(true);
        } catch (legacyErr) {
          throw new Error(`新版字段失败且兼容模式也失败：${safeError(err)} / ${safeError(legacyErr)}`);
        }
      }
      throw err;
    }
  }

  async getDefaultPolicy() {
    try {
      const data = await this.request(`${CONSOLE}/storage-policies?size=1&page=0`, {}, 10000);
      const name = data?.items?.[0]?.metadata?.name;
      if (name) return name;
    } catch (_) {
      // 使用默认策略名兜底。
    }
    return 'default';
  }

  attachmentUrl(attachment) {
    return attachment?.status?.permalink
      || attachment?.status?.url
      || attachment?.spec?.url
      || '';
  }

  async uploadImageFromUrl(imageUrl, userAgent = '') {
    if (!this.configured()) throw new Error('Halo 未配置，无法转存图片');
    try {
      const created = await this.request(`${CONSOLE}/attachments/-/upload-from-url`, {
        method: 'POST',
        body: { url: imageUrl, policyName: await this.getDefaultPolicy() },
      }, 30000);
      const url = this.attachmentUrl(created);
      if (url) return { ok: true, url, source: 'upload-from-url' };
    } catch (_) {
      // 回退到本地下载后上传。
    }

    const headers = { 'User-Agent': userAgent || 'Mozilla/5.0' };
    if (/mp\.weixin\.qq\.com|qq\.com/i.test(imageUrl)) headers.Referer = 'https://mp.weixin.qq.com/';
    const response = await fetchWithTimeout(imageUrl, { headers }, 30000);
    if (!response.ok) throw new Error(`图片下载失败: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 12 * 1024 * 1024) throw new Error('图片超过 12MB，跳过转存');
    const contentType = response.headers.get('content-type') || 'image/png';
    const extension = (contentType.split('/')[1] || 'png').split(';')[0].replace('jpeg', 'jpg');
    const filename = `采集图片-${Date.now().toString(36)}.${extension}`;
    const policyName = await this.getDefaultPolicy();
    const makeForm = (withPolicy) => {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: contentType }), filename);
      if (withPolicy) {
        form.append('policyName', policyName);
        form.append('groupName', '');
      }
      return form;
    };

    const attempts = [
      { path: `${CONSOLE}/attachments/upload`, form: makeForm(true) },
      { path: '/apis/console.api.storage.halo.run/v1alpha1/attachments/-/upload', form: makeForm(false) },
    ];
    let lastError = null;
    for (const attempt of attempts) {
      try {
        const created = await this.request(attempt.path, {
          method: 'POST',
          body: attempt.form,
          headers: {},
        }, 30000);
        const url = this.attachmentUrl(created);
        if (url) return { ok: true, url, source: 'upload' };
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(`图片上传失败: ${safeError(lastError)}`);
  }
}

module.exports = { HaloClient };
