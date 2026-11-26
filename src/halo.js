const { fetchWithTimeout, markdownToHtml, slugify, safeError } = require('./utils');

const CONSOLE = '/apis/api.console.halo.run/v1alpha1';
const CORE = '/apis/content.halo.run/v1alpha1';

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
      let message = data?.message || data?.reason || data?.raw || text.slice(0, 300);
      // Halo 的 403 响应体经常为空，补上可读说明，避免只显示 "403: "。
      if (response.status === 403 && !String(message).trim()) {
        message = '无权限访问该接口（Token 未授权对应模块，例如附件/存储）';
      }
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
        // 新建文章必须带 generateName，传空 name 会让 Halo 500；
        // 只有更新已有文章时才用明确的 metadata.name。
        metadata: draft.haloName
          ? { name: draft.haloName }
          : { generateName: 'post-' },
        spec,
      },
      content: {
        raw: draft.content || '',
        content: markdownToHtml(draft.content || ''),
        rawType: 'MARKDOWN',
      },
    };
  }

  // 读取文章最新对象（core API），用它拿到真实的 metadata.version。
  // 创建接口返回的 version 往往不是最终值，直接拿去 PUT 会 409。
  async getPost(name) {
    try {
      return await this.request(`${CORE}/posts/${encodeURIComponent(name)}`, {}, 15000);
    } catch (_) {
      return null;
    }
  }

  async publishPost(name) {
    return this.request(`${CONSOLE}/posts/${encodeURIComponent(name)}/publish`, { method: 'PUT' }, 30000);
  }

  async unpublishPost(name) {
    return this.request(`${CONSOLE}/posts/${encodeURIComponent(name)}/unpublish`, { method: 'PUT' }, 30000);
  }

  async createOrUpdatePost(draft, published = false) {
    if (!this.configured()) throw new Error('请先在「配置」页面填写 Halo 站点地址和 API Token');
    const tags = await this.resolveNames(draft.tags || [], 'tags');
    const categories = await this.resolveNames(draft.categories || [], 'categories');
    const enriched = { ...draft, tags, categories };
    const name = draft.haloName;

    // 新建：必须带 metadata.generateName，空 name 会触发 Halo 500。
    // 先建成草稿，发布状态用专用 /publish 接口处理。
    if (!name) {
      const payload = this.buildPayload(enriched, false, false);
      const created = await this.request(`${CONSOLE}/posts`, { method: 'POST', body: payload });
      const createdName = created?.metadata?.name;
      if (published && createdName) {
        try {
          await this.publishPost(createdName);
        } catch (err) {
          throw new Error(`文章已创建（${createdName}），但发布失败：${safeError(err)}`);
        }
      }
      return created;
    }

    // 更新：先读最新版本，用真实 version 合并 spec，避免 409。
    const current = await this.getPost(name);
    if (!current) throw new Error(`Halo 中找不到文章 ${name}，请重新采集或同步`);
    const spec = this.buildPayload(enriched, false, false).post.spec;
    const post = {
      apiVersion: current.apiVersion || 'content.halo.run/v1alpha1',
      kind: current.kind || 'Post',
      metadata: { ...current.metadata, name },
      spec: { ...current.spec, ...spec },
    };
    delete post.status;
    const updated = await this.request(`${CONSOLE}/posts/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: { post, content: this.buildPayload(enriched, false, false).content },
    });

    // 发布/取消发布用专用接口，不依赖 spec.publish 字段。
    if (published) {
      await this.publishPost(name);
    } else if (current.spec?.publish) {
      try {
        await this.unpublishPost(name);
      } catch (_) {
        // 取消发布失败不影响保存，保留原状态。
      }
    }
    return updated;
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
    const PERMISSION_HINT = '当前 API Token 没有附件/存储模块权限，无法转存图片。请在 Halo 控制台 → 个人设置 → API 密钥，为该 Token 授予附件读写（或管理员）权限后重试。';
    try {
      const created = await this.request(`${CONSOLE}/attachments/-/upload-from-url`, {
        method: 'POST',
        body: { url: imageUrl, policyName: await this.getDefaultPolicy() },
      }, 30000);
      const url = this.attachmentUrl(created);
      if (url) return { ok: true, url, source: 'upload-from-url' };
    } catch (err) {
      // 权限不足时不再走后续尝试，直接给出可操作的提示。
      if (err?.status === 403) throw new Error(PERMISSION_HINT);
      // 其他错误回退到本地下载后再上传。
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
        if (err?.status === 403) throw new Error(PERMISSION_HINT);
        lastError = err;
      }
    }
    throw new Error(`图片上传失败: ${safeError(lastError)}`);
  }
}

module.exports = { HaloClient };
