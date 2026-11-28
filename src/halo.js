const { fetchWithTimeout, markdownToHtml, slugify, safeError, detectImageExt, detectOfficeFileType, MIME_BY_EXT } = require('./utils');

const CONSOLE = '/apis/api.console.halo.run/v1alpha1';
const CORE = '/apis/content.halo.run/v1alpha1';
const PHOTO_CONSOLE = '/apis/console.api.photo.halo.run/v1alpha1';
const PHOTO_PUBLIC = '/apis/api.photo.halo.run/v1alpha1';
const PHOTO_CORE = '/apis/core.halo.run/v1alpha1/photos';
const PHOTO_PERMISSION_HINT = '当前 API Token 没有「图库管理」插件权限，无法发布到相册。请在 Halo 控制台 → 个人设置 → API 密钥，为该 Token 授予图库管理（photo）相关权限后重试。';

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
    // 分类/标签核心接口在 content.halo.run 下，Console 路径部分 Token 无权限（403）。
    const tagPaths = [`${CONSOLE}/tags?size=200&page=0`, '/apis/content.halo.run/v1alpha1/tags?size=200&page=0'];
    const categoryPaths = [`${CONSOLE}/categories?size=200&page=0`, '/apis/content.halo.run/v1alpha1/categories?size=200&page=0'];
    const firstOk = async (paths) => {
      for (const path of paths) {
        try {
          return (await this.request(path))?.items || [];
        } catch (_) {
          // 尝试下一个路径
        }
      }
      return [];
    };
    const [tags, categories] = await Promise.all([firstOk(tagPaths), firstOk(categoryPaths)]);
    return { tags, categories };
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

  async uploadImageFromUrl(imageUrl, userAgent = '', options = {}) {
    if (!this.configured()) throw new Error('Halo 未配置，无法转存图片');
    const PERMISSION_HINT = '当前 API Token 没有附件/存储模块权限，无法转存图片。请在 Halo 控制台 → 个人设置 → API 密钥，为该 Token 授予附件读写（或管理员）权限后重试。';
    // 服务端 upload-from-url 不带浏览器 Referer，防盗链站点（如 wordmianfei）会 403，直接走本地下载。
    if (!options.referer) {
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
    }

    const headers = { 'User-Agent': userAgent || 'Mozilla/5.0' };
    if (options.referer) headers.Referer = options.referer;
    else if (/mp\.weixin\.qq\.com|qq\.com/i.test(imageUrl)) headers.Referer = 'https://mp.weixin.qq.com/';
    const response = await fetchWithTimeout(imageUrl, { headers }, 30000);
    if (!response.ok) throw new Error(`图片下载失败: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 12 * 1024 * 1024) throw new Error('图片超过 12MB，跳过转存');
    const headerType = response.headers.get('content-type') || 'image/png';
    const detected = detectImageExt(buffer);
    const extension = detected ? detected.slice(1) : (headerType.split('/')[1] || 'png').split(';')[0].replace('jpeg', 'jpg');
    const contentType = detected ? MIME_BY_EXT[detected] || headerType : headerType;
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

  /**
   * 从任意 URL 下载文件（含防盗链站点）并上传到 Halo 附件库。
   * 用于 docx/zip 等非图片附件；返回 { ok, url, name, source }。
   */
  async uploadAttachmentFromUrl(fileUrl, options = {}) {
    if (!this.configured()) throw new Error('Halo 未配置，无法上传附件');
    const PERMISSION_HINT = '当前 API Token 没有附件/存储模块权限，无法上传附件。请在 Halo 控制台 → 个人设置 → API 密钥，为该 Token 授予附件读写（或管理员）权限后重试。';
    const headers = {
      'User-Agent': options.userAgent || 'Mozilla/5.0',
      Accept: '*/*',
    };
    if (options.referer) headers.Referer = options.referer;
    const response = await fetchWithTimeout(fileUrl, { headers, redirect: 'follow' }, 60000);
    if (!response.ok) throw new Error(`附件下载失败: HTTP ${response.status}`);

    let buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) throw new Error('附件内容为空');
    if (buffer.length > 50 * 1024 * 1024) throw new Error('附件超过 50MB，已跳过');

    // 优先使用 content-disposition 中的 UTF-8 文件名（天极/wordmianfei 站点都已验证）
    const disposition = response.headers.get('content-disposition') || '';
    let filename = '';
    const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match) {
      try { filename = decodeURIComponent(utf8Match[1]); } catch (_) { filename = utf8Match[1]; }
    }
    if (!filename) {
      const plain = disposition.match(/filename\s*=\s*"([^"]+)"/i) || disposition.match(/filename\s*=\s*([^;]+)/i);
      filename = plain ? plain[1].trim() : '';
    }
    filename = String(options.filename || filename || `附件-${Date.now().toString(36)}`)
      .replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    if (!/\.[a-z0-9]+$/i.test(filename)) {
      const ext = String(options.extension || '').replace(/^\./, '');
      if (ext) filename += `.${ext}`;
    }

    const headerType = (response.headers.get('content-type') || '').split(';')[0].trim();
    let contentType = options.contentType || (/\.docx?$/i.test(filename)
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : (headerType || 'application/octet-stream'));

    // 以文件头为准修正扩展名与 MIME：部分站点把老版 OLE2 .doc 误标为 .docx，
    // Halo/Tika 会因「文件类型与扩展名不匹配」返回 415。
    const detected = detectOfficeFileType(buffer);
    if (detected) {
      const base = filename.replace(/\.[a-z0-9]+$/i, '') || `附件-${Date.now().toString(36)}`;
      filename = `${base}.${detected.ext}`;
      contentType = detected.mime;
    }

    // 尝试 upload-from-url（Halo 服务端拉取）；防盗链站点会失败，随后回退到本地下载直传。
    if (!options.referer) {
      try {
        const created = await this.request(`${CONSOLE}/attachments/-/upload-from-url`, {
          method: 'POST',
          body: { url: fileUrl, policyName: await this.getDefaultPolicy() },
        }, 30000);
        const url = this.attachmentUrl(created);
        if (url) return { ok: true, url, name: created?.metadata?.name || '', source: 'upload-from-url' };
      } catch (err) {
        if (err?.status === 403) throw new Error(PERMISSION_HINT);
        // 继续走本地直传
      }
    }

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
        }, 60000);
        const url = this.attachmentUrl(created);
        if (url) return { ok: true, url, name: created?.metadata?.name || '', source: 'upload' };
      } catch (err) {
        if (err?.status === 403) throw new Error(PERMISSION_HINT);
        lastError = err;
      }
    }
    throw new Error(`附件上传失败: ${safeError(lastError)}`);
  }

  // 相册分组：先试 Console API（带 Token），失败后退到匿名公共 API。
  async listPhotoGroups() {
    const paths = [`${PHOTO_CONSOLE}/photogroups`, `${PHOTO_PUBLIC}/photogroups`];
    let lastError = null;
    for (const path of paths) {
      try {
        const data = await this.request(path, {}, 15000);
        return Array.isArray(data) ? data : data?.items || [];
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('读取相册分组失败');
  }

  // 下载图片并以 multipart 上传到 plugin-photos，再补全标题/描述/标签。
  async uploadPhotoFromUrl(imageUrl, options = {}) {
    if (!this.configured()) throw new Error('Halo 未配置，无法发布到相册');
    const headers = { 'User-Agent': options.userAgent || 'Mozilla/5.0', Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' };
    if (/mp\.weixin\.qq\.com|qq\.com/i.test(imageUrl)) headers.Referer = 'https://mp.weixin.qq.com/';
    const response = await fetchWithTimeout(imageUrl, { headers, redirect: 'follow' }, 40000);
    if (!response.ok) throw new Error(`图片下载失败: HTTP ${response.status}`);
    const headerType = response.headers.get('content-type') || '';
    const buffer = Buffer.from(await response.arrayBuffer());
    const detected = detectImageExt(buffer);
    if (!detected && !/^image\//i.test(headerType)) throw new Error('下载的内容不是图片');
    if (buffer.length > 50 * 1024 * 1024) throw new Error('图片超过 50MB，已跳过');
    const extension = detected ? detected.slice(1) : (headerType.split('/')[1] || 'png').split(';')[0].replace('jpeg', 'jpg');
    const contentType = detected ? MIME_BY_EXT[detected] || headerType : (headerType || 'image/png');
    const filename = `${String(options.displayName || '相册图片').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'photo'}.${extension}`;

    const groupCandidates = [];
    if (options.group && typeof options.group === 'object') {
      if (options.group.displayName) groupCandidates.push(String(options.group.displayName));
      if (options.group.name && !groupCandidates.includes(String(options.group.name))) groupCandidates.push(String(options.group.name));
    } else if (options.group) {
      groupCandidates.push(String(options.group));
    }
    if (!groupCandidates.length) groupCandidates.push('');

    let created = null;
    let lastError = null;
    for (const group of groupCandidates) {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: contentType }), filename);
      if (group) form.append('group', group);
      try {
        created = await this.request(`${PHOTO_CONSOLE}/photos/upload`, {
          method: 'POST',
          body: form,
          headers: {},
        }, 60000);
        break;
      } catch (err) {
        if (err?.status === 403) throw new Error(PHOTO_PERMISSION_HINT);
        lastError = err;
      }
    }
    if (!created) throw new Error(`相册上传失败: ${safeError(lastError)}`);

    let photo = created;
    const name = created?.metadata?.name;
    if (name) {
      try {
        const current = await this.request(`${PHOTO_CORE}/${encodeURIComponent(name)}`, {}, 20000);
        const updated = {
          ...current,
          spec: {
            ...(current?.spec || {}),
            displayName: options.displayName || current?.spec?.displayName || filename,
            description: options.description || current?.spec?.description || '',
            tags: Array.isArray(options.tags) && options.tags.length ? options.tags : current?.spec?.tags || [],
            groupName: groupCandidates.find(Boolean) || current?.spec?.groupName || '',
          },
        };
        photo = await this.request(`${PHOTO_CORE}/${encodeURIComponent(name)}`, {
          method: 'PUT',
          body: updated,
        }, 20000);
      } catch (err) {
        // 元数据更新失败不影响已上传的图片。
        photo = { ...photo, _updateWarning: safeError(err) };
      }
    }
    return photo;
  }
}

module.exports = { HaloClient };
