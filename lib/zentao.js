// ZenTao 16.x HTML adapter (session login + PATH_INFO pages + form posts).
// No external deps; runs in the DSH Host (Node >= 18).

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

export function decodeEntities(input) {
  if (!input) return '';
  return input
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m);
}

export function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cellClass(attrs) {
  const m = attrs.match(/class=['"]([^'"]*)['"]/);
  return m ? m[1].trim() : '';
}

export function parseRows(html) {
  const rows = [];
  const trRe = /<tr([^>]*)>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const attrs = m[1];
    const body = m[2];
    const idMatch = attrs.match(/data-id=['"](\d+)['"]/);
    const cells = [];
    const tdRe = /<td([^>]*)>([\s\S]*?)<\/td>/gi;
    let c;
    while ((c = tdRe.exec(body))) {
      cells.push({ cls: cellClass(c[1]), html: c[2], text: stripHtml(c[2]) });
    }
    if (!idMatch && !cells.length) continue;
    rows.push({ id: idMatch ? Number(idMatch[1]) : null, cells });
  }
  return rows;
}

function byClass(row, prefix) {
  return row.cells.find((cell) => cell.cls.split(/\s+/).some((c) => c === prefix || c.startsWith(prefix + ' ')))
    || row.cells.find((cell) => cell.cls.split(/\s+/).some((c) => c === prefix))
    || row.cells.find((cell) => cell.cls.includes(prefix));
}

function listIdFromCell(cell) {
  const m = cell && cell.html.match(/name='(?:projectIdList|storyIdList|bugIdList|taskIdList)\[\]'\s+value='(\d+)'/);
  if (m) return Number(m[1]);
  const n = cell && cell.text.match(/\d+/);
  return n ? Number(n[0]) : null;
}

function two(n) {
  return String(n).padStart(2, '0');
}

function isoDate(date) {
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate());
}

function todayIso() {
  return isoDate(new Date());
}

function addDaysIso(iso, days) {
  const date = new Date(iso + 'T00:00:00');
  date.setDate(date.getDate() + Number(days || 0));
  return isoDate(date);
}

/** Weekdays between two ISO dates, inclusive (ZenTao's "可用工作日"). */
function workingDays(begin, end) {
  const start = new Date(begin + 'T00:00:00');
  const stop = new Date(end + 'T00:00:00');
  let count = 0;
  for (let d = new Date(start); d <= stop; d.setDate(d.getDate() + 1)) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return Math.max(1, count);
}

/** Short stable hash used to keep codes from names with a non-ASCII prefix apart. */
function shortHash(value) {
  let hash = 2166136261;
  for (const char of String(value || '')) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 5);
}

/** ZenTao requires a code; derive an ASCII-safe one from the name.
 *
 * A Chinese prefix is removed by the ASCII slug, so names such as
 * e.g. "demo-android-v0.0.1" and "v0.0.1" both become "v0.0.1". Append a short hash when the
 * original name had non-ASCII characters to keep the code unique without
 * changing the visible iteration name. */
function codeForName(name) {
  const raw = String(name || '');
  const slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const base = slug || 'exec-' + todayIso().replace(/-/g, '');
  const suffix = /[^\x00-\x7F]/.test(raw) ? '-' + shortHash(raw) : '';
  return (base + suffix).slice(0, 40);
}

/** ZenTao task status labels. */
const TASK_STATUS_TEXT = {
  wait: '未开始',
  doing: '进行中',
  done: '已完成',
  pause: '已暂停',
  cancel: '已取消',
  closed: '已关闭',
};
const BUG_STATUS_TEXT = { active: '激活', resolved: '已解决', closed: '已关闭' };
const EXEC_STATUS_TEXT = { wait: '未开始', doing: '进行中', suspended: '已挂起', closed: '已关闭' };
const STORY_STATUS_TEXT = {
  draft: '草稿',
  reviewing: '评审中',
  active: '已激活',
  changed: '已变更',
  closed: '已关闭',
};
const STORY_STAGE_TEXT = {
  wait: '未开始',
  planning: '计划中',
  planned: '已计划',
  projected: '已立项',
  designing: '设计中',
  designed: '已设计',
  developing: '研发中',
  developed: '研发完毕',
  testing: '测试中',
  tested: '测试完毕',
  verified: '已验证',
  released: '已发布',
  closed: '已关闭',
};



/** Form fields of a ZenTao HTML form page, keyed by input name. */
function parseFormFields(html) {
  const fields = {};
  for (const match of String(html || '').matchAll(/<input([^>]*)>/gi)) {
    const name = attrValue(match[1], 'name');
    if (!name || /^(submit|reset|button)$/i.test(attrValue(match[1], 'type'))) continue;
    const type = attrValue(match[1], 'type').toLowerCase();
    if (type === 'file' || type === 'checkbox' || type === 'radio') continue;
    fields[name] = attrValue(match[1], 'value');
  }
  for (const match of String(html || '').matchAll(/<textarea[^>]*name=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/textarea>/gi)) {
    fields[match[1]] = decodeEntities(stripHtml(match[2])).trim();
  }
  for (const match of String(html || '').matchAll(/<select[^>]*name=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/select>/gi)) {
    const selected = [...match[2].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)].find((option) => /selected/i.test(option[1])) || [...match[2].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)][0];
    if (selected) fields[match[1]] = attrValue(selected[1], 'value');
  }
  return fields;
}

/** Options of one <select name=...> on a ZenTao form page. */
function selectOptions(html, name) {
  const re = new RegExp(`<select[^>]*name=['"]${name}['"][^>]*>([\\s\\S]*?)<\\/select>`, 'i');
  const m = html.match(re);
  if (!m) return [];
  return [...m[1].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)].map((option) => ({
    value: (option[1].match(/value=['"]([^'"]*)['"]/) || [])[1] || '',
    label: stripHtml(option[2]).trim(),
  }));
}

function attrValue(attrs, name) {
  const match = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*['"]([^'"]*)['"]`, 'i'));
  return match ? decodeEntities(match[1]) : '';
}

/**
 * Replays the current BUG edit form when changing one small field. ZenTao's
 * edit endpoint accepts a normal full form post, rather than a module-only
 * endpoint; retaining its existing values prevents an unrelated BUG field
 * from being blanked by the update.
 */
function editFormValues(html) {
  const form = new URLSearchParams();
  const append = (name, value) => {
    if (name) form.append(name, decodeEntities(String(value || '')));
  };
  for (const match of String(html || '').matchAll(/<input([^>]*)>/gi)) {
    const attrs = match[1];
    const name = attrValue(attrs, 'name');
    const type = (attrValue(attrs, 'type') || 'text').toLowerCase();
    if (!name || ['button', 'submit', 'reset', 'image', 'file'].includes(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && !/\bchecked\b/i.test(attrs)) continue;
    append(name, attrValue(attrs, 'value'));
  }
  for (const match of String(html || '').matchAll(/<textarea([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    append(attrValue(match[1], 'name'), match[2]);
  }
  for (const match of String(html || '').matchAll(/<select([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const name = attrValue(match[1], 'name');
    if (!name) continue;
    const options = [...match[2].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)];
    const selected = options.filter((option) => /\bselected\b/i.test(option[1]));
    for (const option of selected.length ? selected : options.slice(0, 1)) append(name, attrValue(option[1], 'value'));
  }
  return form;
}

const STATUS_MAP = {
  '未开始': 'wait',
  '进行中': 'doing',
  '已挂起': 'suspended',
  '已关闭': 'closed',
  '已延期': 'delayed',
  '激活': 'active',
  '已解决': 'resolved',
  '已变更': 'changed',
  '待开发': 'wait',
  '研发中': 'developing',
  '研发完毕': 'developed',
  '测试中': 'testing',
  '测试完毕': 'tested',
  '已验收': 'verified',
  '已发布': 'released',
  '未确认': 'unconfirmed',
  '已确认': 'confirmed',
};

export function statusKey(text) {
  const t = String(text || '').trim();
  return STATUS_MAP[t] || t;
}

export class ZenTaoError extends Error {
  constructor(message, code = 'ZT_ERROR') {
    super(message);
    this.name = 'ZenTaoError';
    this.code = code;
  }
}

/** Parse the 所属模块 value from a story/bug detail page. */
export function parseOwnerModule(html) {
  const match = String(html || '').match(/<th[^>]*>\s*所属模块\s*<\/th>\s*<td([^>]*)>([\s\S]*?)<\/td>/);
  if (!match) return '';
  const titleMatch = match[1].match(/title=['"]([^'"]*)['"]/);
  // Prefer the first link (the module name); the td may also contain action
  // buttons or separator divs after it.
  const linkMatch = match[2].match(/<a[^>]*>([\s\S]*?)<\/a>/);
  const text = (linkMatch ? linkMatch[1] : match[2])
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const value = (titleMatch && titleMatch[1].trim().length > text.length ? titleMatch[1].trim() : text) || '';
  if (!value || value === '/') return '';
  return value.replace(/^\/+/, '').trim();
}

export class ZenTaoClient {
  constructor(options) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.account = options.account || '';
    this.password = options.password || '';
    this.timeoutMs = options.timeoutMs || 20000;
    this.cookies = new Map();
    this.loggingIn = null;
    this.loggedInAt = 0;
    // item id -> { name, at } for the 所属模块 enrichment cache
    this.moduleCache = new Map();
    // REST API token (writes need it; reads fall back to the session cookie)
    this.apiToken = '';
    this.apiTokenAt = 0;
    this.taskCache = new Map();
    // ZenTao's execution-team page links to numeric user ids, while creation
    // forms expect account strings. Cache the id -> account resolution.
    this.userAccountCache = new Map();
    // 任务详情面板用到的读缓存：同一页面短时间重复请求只打一次禅道
    this.pageCache = new Map();
    this.pageInflight = new Map();
    this.assignCache = new Map();
    this.taskDetailCache = new Map();
    // 需求聚合结果（团队概况、需求视图共用，60 秒内不重复算）
    this.storiesCache = null;
    this.execCache = null;
  }

  get origin() {
    return this.baseUrl;
  }

  /** Apply new credentials from the settings dialog without a restart. */
  applyCredentials({ baseUrl, account, password } = {}) {
    if (baseUrl) this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    if (account) this.account = String(account);
    if (password) this.password = String(password);
    this.cookies.clear();
    this.apiToken = '';
    this.apiTokenAt = 0;
    this.loggedInAt = 0;
    this.loggingIn = null;
    this.taskCache.clear();
    this.moduleCache.clear();
    this.userAccountCache.clear();
  }

  #cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  #storeCookies(res) {
    const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const pair = line.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) this.cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
  }

  async request(path, init = {}) {
    const url = path.startsWith('http') ? path : this.baseUrl + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: controller.signal,
        ...init,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/json,*/*',
          ...(init.headers || {}),
          cookie: this.#cookieHeader(),
        },
      });
      this.#storeCookies(res);
      const text = await res.text();
      return { status: res.status, location: res.headers.get('location'), text, headers: res.headers };
    } finally {
      clearTimeout(timer);
    }
  }

  async login(force = false) {
    if (!force && this.loggedInAt && Date.now() - this.loggedInAt < 30 * 60 * 1000) return;
    if (this.loggingIn) return this.loggingIn;
    this.loggingIn = (async () => {
      this.cookies.clear();
      await this.request('/user-login.html');
      const rnd = await this.request('/user-refreshRandom.html', {
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const rand = rnd.text.trim();
      const body = new URLSearchParams({
        account: this.account,
        password: this.password,
        passwordStrength: '1',
        referer: '/',
        verifyRand: rand,
        keepLogin: '0',
        captcha: '',
      });
      const res = await this.request('/user-login.html', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: this.baseUrl + '/user-login.html',
          Origin: this.baseUrl,
          Accept: 'application/json',
        },
        body: body.toString(),
      });
      let ok = false;
      try {
        ok = JSON.parse(res.text).result === 'success';
      } catch {
        ok = false;
      }
      if (!ok) throw new ZenTaoError('禅道登录失败，请检查账号或密码', 'ZT_LOGIN');
      this.loggedInAt = Date.now();
      return true;
    })();
    try {
      return await this.loggingIn;
    } finally {
      this.loggingIn = null;
    }
  }

  async get(path) {
    await this.login();
    let res = await this.request(path);
    if (this.#isLoginRedirect(res)) {
      await this.login(true);
      res = await this.request(path);
    }
    if (res.status >= 400) throw new ZenTaoError(`禅道请求失败 HTTP ${res.status}`, 'ZT_HTTP');
    return res;
  }

  async post(path, form) {
    await this.login();
    const body = form instanceof URLSearchParams ? form : toForm(form);
    const send = () =>
      this.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: this.baseUrl + '/',
          Origin: this.baseUrl,
          Accept: 'application/json, text/javascript, */*; q=0.01',
        },
        body: body.toString(),
      });
    let res = await send();
    if (this.#isLoginRedirect(res)) {
      await this.login(true);
      res = await send();
    }
    return res;
  }

  #isLoginRedirect(res) {
    return /user-login|user-deny/.test(res.location || '') || /self\.location='\/user-login/.test(res.text.slice(0, 200));
  }

  /**
   * Read-only page fetch with in-flight de-duplication and a short TTL.
   * Never use for pages that are immediately POSTed back (forms must be fresh).
   */
  async #cachedPage(path, ttl = 15000) {
    const key = String(path);
    const hit = this.pageCache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.html;
    const inflight = this.pageInflight.get(key);
    if (inflight) return inflight;
    const pending = this.#page(key)
      .then((html) => {
        this.pageCache.set(key, { at: Date.now(), html });
        return html;
      })
      .finally(() => this.pageInflight.delete(key));
    this.pageInflight.set(key, pending);
    return pending;
  }

  /** 清空需求聚合缓存（需求关闭/新建后调用）。 */
  clearStoriesCache() {
    this.storiesCache = null;
    for (const key of [...this.taskCache.keys()]) {
      if (String(key).startsWith('team-story-exec:')) this.taskCache.delete(key);
    }
  }

  /** 清空指派候选缓存（改过指派/迭代后调用）。 */
  clearAssignCache() {
    this.assignCache.clear();
    this.taskDetailCache.clear();
  }

  async #page(path) {
    const res = await this.get(path);
    if (this.#isLoginRedirect(res)) throw new ZenTaoError('禅道会话已失效', 'ZT_AUTH');
    if (/user-deny/.test(res.text.slice(0, 300))) throw new ZenTaoError('没有权限访问该禅道页面', 'ZT_DENIED');
    return res.text;
  }

  /** Projects visible to the signed-in account. */
  async projects() {
    const html = await this.#page('/project-browse-0-all.html');
    const out = [];
    for (const row of parseRows(html)) {
      const idCell = byClass(row, 'c-id');
      const id = row.id || listIdFromCell(idCell);
      if (!id) continue;
      const nameCell = byClass(row, 'c-name');
      if (!nameCell || !/project-index/.test(nameCell.html)) continue;
      const name = stripHtml((nameCell.html.match(/<a[^>]*>([\s\S]*?)<\/a>/) || [])[1] || nameCell.text)
        .replace(/^Scrum\s+/, '')
        .replace(/^瀑布\s+/, '')
        .replace(/^看板\s+/, '')
        .trim();
      const statusCell = byClass(row, 'c-status');
      out.push({
        id,
        name,
        status: statusKey(statusCell ? statusCell.text : ''),
        statusText: statusCell ? statusCell.text : '',
        pm: byClass(row, 'c-PM') ? byClass(row, 'c-PM').text : '',
      });
    }
    return dedupeById(out);
  }

  /** Executions (iterations) of one project. */
  async executions(projectId) {
    const html = await this.#page(`/project-execution-all-${projectId}.html`);
    const out = [];
    for (const row of parseRows(html)) {
      if (!row.id) continue;
      const nameCell = byClass(row, 'c-name');
      if (!nameCell) continue;
      const statusCell = byClass(row, 'c-status');
      out.push({
        id: row.id,
        name: stripHtml((nameCell.html.match(/<a[^>]*>([\s\S]*?)<\/a>/) || [])[1] || nameCell.text).trim(),
        status: statusKey(statusCell ? statusCell.text : ''),
        statusText: statusCell ? statusCell.text : '',
        projectId: Number(projectId),
      });
    }
    return out.filter((e) => e.name);
  }

  /**
   * 全部迭代（含已关闭）。
   * REST `/executions` 默认只返回 20 条，老迭代会被静默丢掉（任务/需求统计因此少算），
   * 所以这里以「项目 → 该项目迭代页」为主，再用 REST 结果补齐兜底。
   */
  async allExecutions() {
    const cached = this.execCache;
    if (cached && Date.now() - cached.at < 60 * 1000) return cached.value;
    const map = new Map();
    const projects = await this.projects().catch(() => []);
    let cursor = 0;
    const worker = async () => {
      while (cursor < projects.length) {
        const project = projects[cursor];
        cursor += 1;
        try {
          const rows = await this.executions(project.id);
          for (const row of rows || []) {
            if (!row || !row.id) continue;
            map.set(Number(row.id), Object.assign({}, row, { projectId: Number(project.id) || row.projectId || 0 }));
          }
        } catch (error) {
          /* 单个项目失败不影响其它项目 */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, projects.length)) }, () => worker()));
    const rest = await this.#apiRequest('GET', 'executions').catch(() => ({ executions: [] }));
    for (const row of Array.isArray(rest.executions) ? rest.executions : []) {
      const id = Number(row && row.id);
      if (!id || map.has(id)) continue;
      map.set(id, {
        id,
        name: row.name || '',
        status: row.status || '',
        statusText: EXEC_STATUS_TEXT[row.status] || row.status || '',
        projectId: Number(row.project) || 0,
      });
    }
    const value = [...map.values()].filter((row) => row && row.name);
    this.execCache = { at: Date.now(), value };
    return value;
  }

  /** Stories linked to an execution. */
  /** Fill moduleName from the entity detail page, cached per item for 10 minutes. */
  async #enrichModules(kind, items) {
    const pending = (items || []).filter((item) => item && item.id && !item.moduleName);
    if (!pending.length) return;
    const cache = this.moduleCache;
    const worker = async (queue, indexRef) => {
      while (indexRef.index < queue.length) {
        const item = queue[indexRef.index];
        indexRef.index += 1;
        const key = kind + ':' + item.id;
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
          item.moduleName = hit.name;
          continue;
        }
        try {
          const html = await this.#page(kind === 'bug' ? `/bug-view-${item.id}.html` : `/story-view-${item.id}.html`);
          const name = parseOwnerModule(html);
          cache.set(key, { name, at: Date.now() });
          item.moduleName = name;
        } catch (error) {
          /* leave the module blank when the detail page is unavailable */
        }
      }
    };
    const indexRef = { index: 0 };
    await Promise.all(Array.from({ length: Math.min(6, pending.length) }, () => worker(pending, indexRef)));
  }

  async stories(executionId) {
    const html = await this.#page(`/execution-story-${executionId}.html`);
    const out = [];
    for (const row of parseRows(html)) {
      if (!row.id) continue;
      const cells = row.cells;
      const titleCell = byClass(row, 'c-title') || byClass(row, 'c-name') || cells[3];
      if (!titleCell || !stripHtml(titleCell.html)) continue;
      const priCell = byClass(row, 'c-pri') || cells[2];
      const statusCell = byClass(row, 'c-status') || cells[8];
      const stageCell = byClass(row, 'c-stage') || cells[9];
      const assignedCell = byClass(row, 'c-assignedTo') || cells[6] || cells[5];
      out.push({
        id: row.id,
        type: 'story',
        title: stripHtml(titleCell.html).trim(),
        moduleId: 0,
        moduleName: '',
        priority: priCell ? priCell.text.trim() : '',
        assignedTo: assignedCell ? assignedCell.text.trim() : '',
        status: statusKey(statusCell ? statusCell.text : ''),
        statusText: statusCell ? statusCell.text.trim() : '',
        stage: stageCell ? stageCell.text.trim() : '',
        url: `/projectstory-view-${row.id}.html`,
      });
    }
    await this.#enrichModules('story', out);
    return out;
  }

  /** Bugs linked to an execution. */
  async bugs(executionId) {
    return this.#listBugs(`/execution-bug-${executionId}.html`);
  }

  /** Bugs of a product (fallback list). */
  async productBugs(productId) {
    return this.#listBugs(`/bug-browse-${productId}.html`);
  }

  async #listBugs(path) {
    const html = await this.#page(path);
    const out = [];
    for (const row of parseRows(html)) {
      const cells = row.cells;
      let id = row.id;
      if (!id) {
        for (const cell of cells) {
          id = listIdFromCell(cell);
          if (id) break;
        }
      }
      if (!id) continue;
      const titleCell = byClass(row, 'c-title') || cells[3];
      if (!titleCell || !/bug-view/.test(titleCell.html)) continue;
      const statusCell = byClass(row, 'c-status');
      const resolutionCell = byClass(row, 'c-resolution') || cells[8];
      const moduleCell = byClass(row, 'c-module');
      const resolution = resolutionCell ? resolutionCell.text.trim() : '';
      out.push({
        id,
        type: 'bug',
        title: stripHtml(titleCell.html).trim(),
        moduleId: 0,
        moduleName: moduleCell ? moduleCell.text.trim() : '',
        priority: (byClass(row, 'c-pri') || cells[2] || { text: '' }).text.trim(),
        assignedTo: (byClass(row, 'c-assignedTo') || cells[6] || { text: '' }).text.trim(),
        status: statusKey(statusCell ? statusCell.text : ''),
        statusText: statusCell ? statusCell.text.trim() : '',
        resolution,
        url: `/bug-view-${id}.html`,
      });
    }
    await this.#enrichBugStatuses(out);
    await this.#enrichModules('bug', out);
    return out;
  }

  /** ZenTao REST API v1 with token auth (needed for writes). */
  async #apiToken(force = false) {
    if (!force && this.apiToken && Date.now() - this.apiTokenAt < 20 * 60 * 1000) return this.apiToken;
    const res = await this.request('/api.php/v1/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: this.account, password: this.password }),
    });
    if (res.status >= 400) throw new ZenTaoError(`获取禅道 API token 失败 HTTP ${res.status}`, 'ZT_API');
    let data = {};
    try {
      data = JSON.parse(res.text);
    } catch (error) {
      data = {};
    }
    if (!data.token) throw new ZenTaoError('禅道没有返回 API token', 'ZT_API');
    this.apiToken = data.token;
    this.apiTokenAt = Date.now();
    return this.apiToken;
  }

  async #apiRequest(method, path, body, retry = true) {
    const token = await this.#apiToken(false);
    const res = await this.request('/api.php/v1/' + String(path).replace(/^\/+/, ''), {
      method,
      headers: Object.assign({ 'content-type': 'application/json', Token: token }, body === undefined ? {} : {}),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && retry) {
      this.apiToken = '';
      this.apiTokenAt = 0;
      return this.#apiRequest(method, path, body, false);
    }
    if (res.status >= 400) {
      throw new ZenTaoError(`禅道接口请求失败 HTTP ${res.status}: ${res.text.slice(0, 200)}`, 'ZT_API');
    }
    try {
      return JSON.parse(res.text);
    } catch (error) {
      return res.text;
    }
  }

  /** Tasks of one iteration (REST v1). */
  async tasks(executionId) {
    const id = Number(executionId) || 0;
    if (!id) return [];
    const data = await this.#apiRequest('GET', `executions/${id}/tasks`);
    const list = Array.isArray(data.tasks) ? data.tasks : [];
    // 任务接口只返回 module id；从任务编辑页的模块下拉里取一次 id→名称映射
    const moduleNames = new Map();
    const sample = list.find((task) => Number(task.module) > 0);
    if (sample) {
      try {
        const cacheKey = 'modules:' + id;
        const cached = this.taskCache.get(cacheKey);
        if (cached && Date.now() - cached.at < 5 * 60 * 1000) {
          for (const [key, value] of cached.value) moduleNames.set(key, value);
        } else {
          const html = await this.#page(`/task-edit-${sample.id}.html`);
          for (const option of selectOptions(html, 'module')) {
            const moduleId = Number(option.value);
            if (moduleId > 0) moduleNames.set(moduleId, String(option.label || '').replace(/^\/+/, '').trim());
          }
          this.taskCache.set(cacheKey, { at: Date.now(), value: moduleNames });
        }
      } catch (error) {
        /* module names are optional */
      }
    }
    return list.map((task) => ({
      id: task.id,
      type: 'task',
      title: task.name || '',
      moduleName: moduleNames.get(Number(task.module)) || '',
      priority: task.pri || '',
      status: task.status || '',
      statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
      done: task.status === 'done' || task.status === 'closed',
      assignedTo: task.assignedTo?.realname || task.assignedToRealName || '',
      assignedToAccount: task.assignedTo?.account || '',
      deadline: task.deadline || '',
      estimate: task.estimate || 0,
      consumed: task.consumed || 0,
      left: task.left || 0,
      execution: task.execution || id,
      url: `/task-view-${task.id}.html`,
    }));
  }

  /** Test tasks (测试单) of one iteration. */
  async testTasks(executionId) {
    const id = Number(executionId) || 0;
    if (!id) return [];
    const data = await this.#apiRequest('GET', 'testtasks');
    const list = (Array.isArray(data.testtasks) ? data.testtasks : []).filter((item) => Number(item.execution) === id);
    return list.map((item) => ({
      id: item.id,
      type: 'testtask',
      title: decodeHtmlEntities(item.name || ''),
      status: item.status || '',
      statusText: TASK_STATUS_TEXT[item.status] || item.status || '',
      owner: item.owner?.realname || '',
      ownerAccount: item.owner?.account || '',
      begin: item.begin || '',
      end: item.end || '',
      reportId: Number(item.testreport) || 0,
      url: `/testtask-view-${item.id}.html`,
    }));
  }

  /** Test reports linked to the iteration's test tasks. */
  async testReports(executionId) {
    const id = Number(executionId) || 0;
    if (!id) return [];
    const cachedReports = this.taskCache.get('reports:' + id);
    if (cachedReports && Date.now() - cachedReports.at < 5 * 60 * 1000) return cachedReports.value;
    const tasks = await this.testTasks(id);
    const ids = [...new Set(tasks.map((task) => task.reportId).filter(Boolean))];
    const reports = await Promise.all(
      ids.map(async (reportId) => {
        let title = '';
        let date = '';
        try {
          const html = await this.#page(`/testreport-view-${reportId}.html`);
          title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '')
            .replace(/\s*-\s*禅道\s*$/, '')
            .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
            .replace(/^TESTTASK#\d+\s*/i, '')
            .replace(/\s*测试报告\s*$/, '')
            .trim();
          date = (html.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
        } catch (error) {
          title = '';
        }
        const linked = tasks.filter((task) => task.reportId === reportId).map((task) => task.title).join('、');
        return {
          id: reportId,
          type: 'report',
          title: title || '测试报告 #' + reportId,
          testtaskName: linked,
          date,
          url: `/testreport-view-${reportId}.html`,
        };
      }),
    );
    this.taskCache.set('reports:' + id, { at: Date.now(), value: reports });
    return reports;
  }

  /** One task detail (REST). */
  async taskDetail(taskId) {
    return await this.#apiRequest('GET', `tasks/${Number(taskId)}`);
  }

  /** Action links available on a task detail page. */
  async taskActions(taskId) {
    const id = Number(taskId);
    const html = await this.#page(`/task-view-${id}.html`);
    const found = [...html.matchAll(new RegExp(`task-(start|finish|close|cancel|pause|restart|activate)-${id}\\.html`, 'gi'))].map(
      (match) => match[1].toLowerCase(),
    );
    return [...new Set(found)];
  }

  /** Allowed target statuses for a task, derived from its available actions. */
  async taskStatusOptions(taskId) {
    const task = await this.taskDetail(taskId);
    // Show the same six statuses as ZenTao's own task form. Workflow actions are
    // tried first; unavailable transitions fall back to the edit form.
    const all = ['wait', 'doing', 'done', 'pause', 'cancel', 'closed'];
    return {
      current: task.status,
      currentText: TASK_STATUS_TEXT[task.status] || task.status,
      options: all.map((key) => ({ key, label: TASK_STATUS_TEXT[key] || key })),
    };
  }

  /** Set a task status directly through the edit form (used when workflow
   * actions are unavailable for the requested transition). */
  async setTaskStatusDirect(taskId, statusKey) {
    const pagePath = `/task-edit-${Number(taskId)}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.status = String(statusKey);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, 'task-edit-status');
    return Object.assign({ ok: true, status: statusKey }, parsed);
  }

  /** Rename a task by replaying its edit form (REST PUT 对部分账号会 403)。 */
  async renameTask(taskId, name) {
    const id = Number(taskId);
    const title = String(name || '').trim();
    if (!id) throw new ZenTaoError('任务 ID 不能为空', 'ZT_INPUT');
    if (!title) throw new ZenTaoError('任务名称不能为空', 'ZT_INPUT');
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.name = title;
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, 'task-edit-name');
    this.taskDetailCache.delete(String(id));
    return Object.assign({ ok: true, id, name: title }, parsed);
  }

  /** Assignable members for one task. */
  async taskAssignOptions(taskId) {
    const task = await this.taskDetail(taskId);
    const executionId = Number(task.execution) || 0;
    const cacheKey = String(executionId || 'none');
    const cached = this.assignCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 120000) {
      return { users: cached.users, current: task.assignedTo?.account || '' };
    }
    let html = '';
    if (executionId) html = await this.#cachedPage(`/task-assignTo-${executionId}-${Number(taskId)}.html?onlybody=yes`).catch(() => '');
    if (!html) html = await this.#cachedPage(`/task-assignTo-${Number(taskId)}.html`).catch(() => '');
    const users = selectOptions(html, 'assignedTo')
      .map((option) => ({
        value: option.value,
        label: String(option.label || option.value).replace(/^[A-Za-z]{1,3}:/, '').trim(),
      }))
      .filter((option) => option.value);
    if (users.length) this.assignCache.set(cacheKey, { at: Date.now(), users });
    return { users, current: task.assignedTo?.account || '' };
  }

  /** Change a task status through the matching ZenTao action page. */
  async changeTaskStatus(taskId, statusKey) {
    const id = Number(taskId);
    const task = await this.taskDetail(id);
    const actions = await this.taskActions(id).catch(() => []);
    const has = (action) => actions.includes(action);
    const candidates =
      statusKey === 'doing'
        ? ['start', 'restart', 'activate']
        : statusKey === 'done'
          ? ['finish']
          : statusKey === 'pause'
            ? ['pause']
            : statusKey === 'cancel'
              ? ['cancel']
              : statusKey === 'closed'
                ? ['close']
                : [];
    const action = candidates.find((name) => has(name));
    if (!action) {
      // 选择器展示全部状态；没有对应工作流动作时直接回放编辑表单。
      return await this.setTaskStatusDirect(id, statusKey);
    }
    const pagePath = `/task-${action}-${id}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    const today = new Date().toISOString().slice(0, 10);
    if (action === 'start' || action === 'restart' || action === 'activate') {
      form.realStarted = form.realStarted && form.realStarted !== '0000-00-00' ? form.realStarted : today;
      // 禅道 start 表单校验「总计消耗」不能为空/0
      form.consumed = String(Math.max(1, Number(task.consumed) || 0));
      // 预计剩余必须 > 0，否则禅道会认为任务已做完直接完成
      form.left = String(Math.max(1, Number(task.left) || Number(task.estimate) || 0));
      if ('currentConsumed' in form) form.currentConsumed = form.consumed;
    }
    if (action === 'finish') {
      // 禅道 finish 表单校验「本次消耗」不能为 0，至少要填 1 小时
      const spent = Math.max(1, (Number(task.consumed) || 0) + (Number(task.left) || 0));
      form.consumed = String(spent);
      if ('currentConsumed' in form) form.currentConsumed = String(spent);
      form.left = '0';
      // 未开始的任务直接完成时，禅道要求填写实际开始日期
      if ('realStarted' in form && (!form.realStarted || form.realStarted.startsWith('0000'))) {
        form.realStarted = today;
      }
      // 完成日期：禅道 finish 表单要求 finishedDate（YYYY-MM-DD HH:mm:ss）
      const finishedAt = new Date();
      const finishedDate =
        finishedAt.getFullYear() +
        '-' +
        String(finishedAt.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(finishedAt.getDate()).padStart(2, '0') +
        ' ' +
        String(finishedAt.getHours()).padStart(2, '0') +
        ':' +
        String(finishedAt.getMinutes()).padStart(2, '0') +
        ':' +
        String(finishedAt.getSeconds()).padStart(2, '0');
      if ('finishedDate' in form) form.finishedDate = finishedDate;
    }
    form.comment = '';
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务状态');
    return Object.assign({ status: statusKey, action }, parsed);
  }

  /** Re-assign a task. */
  async assignTask(taskId, account) {
    const id = Number(taskId);
    const value = String(account || '').trim();
    if (!value) throw new ZenTaoError('指派账号不能为空', 'ZT_INPUT');
    await this.#apiRequest('PUT', `tasks/${id}`, { assignedTo: value });
    return { ok: true, assignedTo: value };
  }

  /** 修改迭代状态：未开始 / 进行中 / 已挂起 / 已关闭。 */
  /** 修改 BUG 优先级（禅道 REST 里字段名是 pri，取值 1-4）。 */
  async updateBugPriority(bugId, priority) {
    const id = Number(bugId);
    const value = Number(priority);
    if (!id) throw new ZenTaoError('BUG ID 不能为空', 'ZT_INPUT');
    if (![1, 2, 3, 4].includes(value)) throw new ZenTaoError('优先级只能是 1-4：' + priority, 'ZT_INPUT');
    await this.#apiRequest('PUT', `bugs/${id}`, { pri: value });
    for (const key of [...this.taskCache.keys()]) {
      const text = String(key);
      if (text === 'bug-status:' + id || text === 'team-bug-exec:' + id) this.taskCache.delete(key);
    }
    return { ok: true, id, priority: value };
  }

  async updateExecutionStatus(executionId, status) {
    const id = Number(executionId);
    const value = String(status || '').trim();
    if (!id) throw new ZenTaoError('迭代 ID 不能为空', 'ZT_INPUT');
    if (!Object.prototype.hasOwnProperty.call(EXEC_STATUS_TEXT, value)) {
      throw new ZenTaoError('不支持的迭代状态：' + value, 'ZT_INPUT');
    }
    await this.#apiRequest('PUT', `executions/${id}`, { status: value });
    for (const key of [...this.taskCache.keys()]) {
      const text = String(key);
      if (text === 'team-iter-exec:' + id || text === 'team-exec:' + id) this.taskCache.delete(key);
    }
    return { ok: true, id, status: value, statusText: EXEC_STATUS_TEXT[value] };
  }

  // ── 子任务：父任务的 children；新建走 executions/{id}/tasks，再用 PUT 挂 parent ──────────
  static #subtaskRow(task) {
    return {
      id: Number(task.id) || 0,
      name: String(task.name || ''),
      status: String(task.status || ''),
      statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
      // children 里的 assignedTo 可能是账号字符串，也可能是对象，两种都要兼容。
      assignedTo:
        (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo.realname : '') ||
        task.assignedToRealName ||
        '',
      assignedToAccount:
        (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo.account : task.assignedTo) || '',
      estimate: Number(task.estimate) || 0,
      deadline: String(task.deadline || ''),
      estStarted: String(task.estStarted || ''),
      url: task.id ? `/task-view-${task.id}.html` : '',
    };
  }

  #dropTaskCache(executionId) {
    const id = Number(executionId) || 0;
    if (!id) return;
    for (const key of [...this.taskCache.keys()]) {
      const text = String(key);
      if (text === 'team-exec:' + id || text === 'team-iter-exec:' + id) this.taskCache.delete(key);
    }
  }

  /** 子任务列表（父任务详情里的 children）。 */
  async taskSubtasks(taskId) {
    const id = Number(taskId);
    if (!id) throw new ZenTaoError('任务 ID 不能为空', 'ZT_INPUT');
    const detail = await this.#apiRequest('GET', `tasks/${id}`);
    const children = Array.isArray(detail.children) ? detail.children : [];
    return {
      ok: true,
      tasks: children
        .filter((item) => String(item.deleted || '0') === '0')
        .map((item) => ZenTaoClient.#subtaskRow(item)),
    };
  }

  /** 新建子任务：继承父任务的迭代/指派人/起止日期，建完再挂到 parent 上。 */
  async addSubtask({ taskId, name, estimate } = {}) {
    const id = Number(taskId);
    const title = String(name || '').trim();
    if (!id) throw new ZenTaoError('任务 ID 不能为空', 'ZT_INPUT');
    if (!title) throw new ZenTaoError('子任务名称不能为空', 'ZT_INPUT');
    const parent = await this.#apiRequest('GET', `tasks/${id}`);
    const executionId = Number(parent.execution) || 0;
    if (!executionId) throw new ZenTaoError('父任务没有所属迭代，无法创建子任务', 'ZT_INPUT');
    const today = new Date().toISOString().slice(0, 10);
    const body = {
      name: title,
      type: 'devel',
      pri: Number(parent.pri) || 3,
      assignedTo: parent.assignedTo?.account || '',
      deadline: String(parent.deadline || today).slice(0, 10),
      estStarted: String(parent.estStarted || today).slice(0, 10),
      estimate: Math.max(0, Number(estimate) || 0),
      left: 0,
      module: 0,
      story: 0,
      project: 0,
      desc: '',
    };
    const created = await this.#apiRequest('POST', `executions/${executionId}/tasks`, body);
    const newId = Number(created && created.id) || 0;
    if (!newId) throw new ZenTaoError('禅道没有返回新任务 ID', 'ZT_API');
    const attached = await this.#apiRequest('PUT', `tasks/${newId}`, { parent: id });
    // 禅道有时返回 200 但内部 result=fail（例如父任务已有消耗），这里显式核对
    const failText = (() => {
      const raw = attached && typeof attached.data === 'string' ? attached.data : '';
      if (!raw) return '';
      try {
        const parsed = JSON.parse(raw);
        return parsed && parsed.result === 'fail' ? String(parsed.message || '') : '';
      } catch (error) {
        return '';
      }
    })();
    const child = await this.#apiRequest('GET', `tasks/${newId}`).catch(() => null);
    if (failText || !child || Number(child.parent) !== id) {
      await this.#apiRequest('DELETE', `tasks/${newId}`).catch(() => null);
      throw new ZenTaoError(
        failText || '禅道没有把这个任务挂成子任务（父任务可能已有消耗工时）',
        'ZT_API',
      );
    }
    this.#dropTaskCache(executionId);
    return { ok: true, id: newId, name: title, status: 'wait', statusText: TASK_STATUS_TEXT.wait };
  }

  /** 修改子任务名称（也可传 status）。 */
  async updateSubtask({ id, name, status } = {}) {
    const subtaskId = Number(id);
    if (!subtaskId) throw new ZenTaoError('子任务 ID 不能为空', 'ZT_INPUT');
    const title = String(name || '').trim();
    if (!title) throw new ZenTaoError('子任务名称不能为空', 'ZT_INPUT');
    const body = { name: title };
    if (status) body.status = String(status);
    await this.#apiRequest('PUT', `tasks/${subtaskId}`, body);
    return { ok: true, id: subtaskId, name: title };
  }

  /** 勾选/取消勾选子任务完成状态（完成需带 finishedDate + consumed，否则禅道会忽略 done）。 */
  async setSubtaskDone({ id, done, estimate } = {}) {
    const subtaskId = Number(id);
    if (!subtaskId) throw new ZenTaoError('子任务 ID 不能为空', 'ZT_INPUT');
    if (done) {
      const now = new Date();
      const pad = (value) => String(value).padStart(2, '0');
      const finishedDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      await this.#apiRequest('PUT', `tasks/${subtaskId}`, {
        status: 'done',
        finishedDate,
        consumed: Math.max(1, Number(estimate) || 1),
        left: 0,
      });
    } else {
      await this.#apiRequest('PUT', `tasks/${subtaskId}`, { status: 'wait' });
    }
    return { ok: true, id: subtaskId, done: !!done, statusText: done ? TASK_STATUS_TEXT.done : TASK_STATUS_TEXT.wait };
  }

  /** 删除子任务（禅道 DELETE tasks/{id}）。 */
  async deleteSubtask({ id } = {}) {
    const subtaskId = Number(id);
    if (!subtaskId) throw new ZenTaoError('子任务 ID 不能为空', 'ZT_INPUT');
    await this.#apiRequest('DELETE', `tasks/${subtaskId}`);
    return { ok: true, id: subtaskId };
  }

  /** 修改迭代的开始/结束日期（禅道 PUT executions/{id}，字段 begin/end，格式 YYYY-MM-DD）。 */
  async updateExecutionDates(executionId, beginDate, endDate) {
    const id = Number(executionId);
    const begin = String(beginDate || '').trim();
    const end = String(endDate || '').trim();
    const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (!id) throw new ZenTaoError('迭代 ID 不能为空', 'ZT_INPUT');
    if (!isDate(begin) || !isDate(end)) throw new ZenTaoError('日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
    if (end < begin) throw new ZenTaoError('结束日期不能早于开始日期', 'ZT_INPUT');
    await this.#apiRequest('PUT', `executions/${id}`, { begin, end });
    for (const key of [...this.taskCache.keys()]) {
      const text = String(key);
      if (text === 'team-iter-exec:' + id || text === 'team-exec:' + id) this.taskCache.delete(key);
    }
    return { ok: true, id, begin, end };
  }

  /** Resolve the product behind an execution (list API often omits it). */
  async executionProduct(executionId) {
    const detail = await this.#apiRequest('GET', `executions/${Number(executionId)}`);
    const productId = Number(detail.product) || Number(Array.isArray(detail.products) && detail.products[0] && detail.products[0].id) || 0;
    const name = (Array.isArray(detail.products) && detail.products[0] && detail.products[0].name) || '';
    return { productId, name };
  }

  /** Module options available to a story (from its edit form). */
  async storyModuleOptions(storyId) {
    const html = await this.#page(`/story-edit-${Number(storyId)}.html`);
    const modules = selectOptions(html, 'module').map((option) => ({
      value: String(option.value),
      label: String(option.label || '').replace(/^\/+/, '').trim() || '无',
    }));
    return { modules };
  }

  /** Move a story into another module (replays the edit form). */
  async setStoryModule(storyId, moduleId) {
    const value = Number(moduleId);
    if (!Number.isFinite(value) || value < 0) throw new ZenTaoError('模块不合法', 'ZT_INPUT');
    const pagePath = `/story-edit-${Number(storyId)}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.module = String(value);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改需求模块');
    return Object.assign({ ok: true, moduleId: value }, parsed);
  }

  /** Module options available to a task (from its edit form). */
  async taskModuleOptions(taskId) {
    const html = await this.#page(`/task-edit-${Number(taskId)}.html`);
    const modules = selectOptions(html, 'module').map((option) => ({
      value: String(option.value),
      label: String(option.label || '').replace(/^\/+/, '').trim() || '无',
    }));
    return { modules };
  }

  /** Upload an image through ZenTao's KindEditor endpoint and return its url. */
  async uploadEditorImage(buffer, mimeType, filename) {
    const pageHtml = await this.#page('/story-create-1-0-0-0.html');
    const kuid = (pageHtml.match(/kuid\s*=\s*'([^']+)'/) || [])[1];
    if (!kuid) throw new ZenTaoError('无法获取禅道图片上传凭证', 'ZT_UPLOAD');
    const form = new FormData();
    form.append('imgFile', new Blob([buffer], { type: mimeType || 'image/png' }), filename || 'image.png');
    const res = await this.request(`/file-ajaxUpload-${kuid}.html?onlybody=yes`, {
      method: 'POST',
      body: form,
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Referer: this.baseUrl + '/story-create-1-0-0-0.html',
      },
    });
    let data = null;
    try {
      data = JSON.parse(res.text || '{}');
    } catch (error) {
      data = null;
    }
    if (!data || data.error || !data.url) {
      throw new ZenTaoError((data && data.message) || '图片上传失败', 'ZT_UPLOAD');
    }
    return { ok: true, url: String(data.url) };
  }

  /** Update a task priority (1 P1 .. 3 P3). */
  async setTaskPriority(taskId, priority) {
    const value = Number(priority);
    if (![1, 2, 3].includes(value)) throw new ZenTaoError('优先级只能是 1/2/3', 'ZT_INPUT');
    // REST 更新会忽略 pri，这里回放任务编辑表单来改优先级
    const pagePath = `/task-edit-${Number(taskId)}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.pri = String(value);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务优先级');
    return Object.assign({ ok: true, priority: value }, parsed);
  }

  /** Move a task into another module. */
  async setTaskModule(taskId, moduleId) {
    const value = Number(moduleId);
    if (!Number.isFinite(value) || value < 0) throw new ZenTaoError('模块不合法', 'ZT_INPUT');
    await this.#apiRequest('PUT', `tasks/${Number(taskId)}`, { module: value });
    return { ok: true, moduleId: value };
  }

  /** Iterations a task can be moved to (from its edit form). */
  async taskExecutionOptions(taskId) {
    const html = await this.#cachedPage(`/task-edit-${Number(taskId)}.html`);
    const options = selectOptions(html, 'execution').map((option) => ({
      value: String(option.value),
      label: String(option.label || option.value).trim(),
    }));
    const task = await this.taskDetail(taskId);
    return { options, current: String(task.execution || '') };
  }

  /** Move a task to another iteration by replaying its edit form. */
  async setTaskExecution(taskId, executionId) {
    const id = Number(taskId);
    const target = Number(executionId);
    if (!Number.isFinite(target) || target <= 0) throw new ZenTaoError('迭代不合法', 'ZT_INPUT');
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.execution = String(target);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务所属迭代');
    return Object.assign({ ok: true, executionId: target }, parsed);
  }

  /** Calendar-friendly task detail (dates, estimate, description). */
  async taskDetailForCalendar(taskId) {
    const cacheKey = String(Number(taskId) || taskId);
    const hit = this.taskDetailCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 15000) return hit.value;
    const value = await this.#buildTaskDetailForCalendar(taskId);
    this.taskDetailCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  async #buildTaskDetailForCalendar(taskId) {
    const task = await this.taskDetail(taskId);
    const desc = String(task.desc || '');
    return {
      id: Number(task.id) || Number(taskId),
      title: task.name || '',
      status: task.status || '',
      statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
      desc,
      descText: stripHtml(desc).trim(),
      assignedTo: task.assignedTo?.account || '',
      assignedToRealName: task.assignedToRealName || task.assignedTo?.realname || '',
      execution: Number(task.execution) || 0,
      executionName: task.executionName || '',
      project: Number(task.project) || 0,
      estStarted: task.estStarted || '',
      deadline: task.deadline || '',
      estimate: Number(task.estimate) || 0,
      consumed: Number(task.consumed) || 0,
      left: Number(task.left) || 0,
      url: `/task-view-${task.id}.html`,
    };
  }

  /** Update planned dates + estimate through the task edit form. */
  async setTaskSchedule(taskId, input) {
    const id = Number(taskId);
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    const startDate = String(input?.estStarted || '').trim();
    const deadline = String(input?.deadline || '').trim();
    if (startDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new ZenTaoError('开始日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
      form.estStarted = startDate;
    }
    if (deadline) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) throw new ZenTaoError('截止日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
      form.deadline = deadline;
    }
    if (input && input.estimate !== undefined) {
      const estimate = Number(input.estimate);
      if (!Number.isFinite(estimate) || estimate < 0) throw new ZenTaoError('预计工时不能小于 0', 'ZT_INPUT');
      form.estimate = String(Math.round(estimate * 100) / 100);
    }
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务时间');
    return Object.assign({ ok: true }, parsed);
  }

  /** Update a task description through the task edit form. */
  async setTaskDescription(taskId, description) {
    const id = Number(taskId);
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.desc = String(description || '');
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务详情');
    return Object.assign({ ok: true }, parsed);
  }

  /** Update a task deadline (YYYY-MM-DD). */
  async setTaskDeadline(taskId, deadline) {
    const id = Number(taskId);
    const value = String(deadline || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ZenTaoError('截止日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
    await this.#apiRequest('PUT', `tasks/${id}`, { deadline: value });
    return { ok: true, deadline: value };
  }

  /** Current week's pending work for the signed-in account (dashboard). */
  async dashboard() {
    const me = String(this.account || '').toLowerCase();
    const now = new Date();
    const monday = new Date(now);
    const day = (now.getDay() + 6) % 7;
    monday.setDate(now.getDate() - day);
    const weekStart = [monday.getFullYear(), String(monday.getMonth() + 1).padStart(2, '0'), String(monday.getDate()).padStart(2, '0')].join('-');
    const weekEndDate = new Date(monday);
    weekEndDate.setDate(monday.getDate() + 6);
    const weekEnd = [weekEndDate.getFullYear(), String(weekEndDate.getMonth() + 1).padStart(2, '0'), String(weekEndDate.getDate()).padStart(2, '0')].join('-');
    // assignedTo is an object on bugs/tasks and a plain account string on
    // execution stories.
    const assigneeOf = (item) =>
      typeof item?.assignedTo === 'string' ? item.assignedTo : item?.assignedTo?.account;
    const isMine = (item) => String(assigneeOf(item) || '').toLowerCase() === me;
    const inWeek = (deadline) => Boolean(deadline) && deadline <= weekEnd;
    const strip = (text) => decodeEntities(stripHtml(String(text || ''))).replace(/<[^>]+>/g, '').trim();
    const projects = await this.#apiRequest('GET', 'projects');
    const projectList = Array.isArray(projects.projects) ? projects.projects : [];
    // 需求按迭代日期筛选：先找与本周有交集的迭代，再取这些迭代里的未关闭需求
    const [taskData, executionsData, ...bugResults] = await Promise.all([
      this.#apiRequest('GET', 'tasks').catch(() => ({ tasks: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
      ...projectList.map((project) =>
        this.#apiRequest('GET', `projects/${project.id}/bugs`).catch(() => ({ bugs: [] })),
      ),
    ]);
    const executions = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    const weekExecutions = executions.filter(
      (item) => item.begin && item.end && item.begin <= weekEnd && item.end >= weekStart,
    );
    const executionStoryResults = await Promise.all(
      weekExecutions.map((execution) =>
        this.#apiRequest('GET', `executions/${execution.id}/stories`).catch(() => ({ stories: [] })),
      ),
    );
    const stories = new Map();
    for (const data of executionStoryResults) {
      for (const item of data.stories || []) stories.set(item.id, item);
    }
    const bugs = new Map();
    for (const data of bugResults) {
      for (const item of data.bugs || []) bugs.set(item.id, item);
    }
    // 需求：本周有交集的迭代内、指派给我的未关闭需求
    const storyList = [...stories.values()]
      .filter((item) => isMine(item) && item.status !== 'closed')
      .map((item) => ({
        id: item.id,
        type: 'story',
        title: strip(item.title),
        deadline: item.deadline || '',
        status: item.status,
        statusText: item.statusText || '',
        url: `/story-view-${item.id}.html`,
      }))
      .sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
    const bugList = [...bugs.values()]
      .filter((item) => isMine(item) && item.status !== 'closed' && inWeek(item.deadline || ''))
      .map((item) => ({
        id: item.id,
        type: 'bug',
        title: strip(item.title),
        deadline: item.deadline || '',
        status: item.status,
        statusText: item.statusText || '',
        url: `/bug-view-${item.id}.html`,
      }))
      .sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
    const taskList = (Array.isArray(taskData.tasks) ? taskData.tasks : [])
      .filter(
        (item) =>
          String(item?.assignedTo?.account || '').toLowerCase() === me &&
          !['done', 'closed', 'cancel'].includes(item.status) &&
          inWeek(item.deadline || ''),
      )
      .map((item) => ({
        id: item.id,
        type: 'task',
        title: strip(item.name),
        deadline: item.deadline || '',
        status: item.status,
        statusText: TASK_STATUS_TEXT[item.status] || item.status || '',
        url: `/task-view-${item.id}.html`,
      }))
      .sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
    return {
      weekStart,
      weekEnd,
      account: this.account,
      totals: { story: storyList.length, bug: bugList.length, task: taskList.length },
      lists: { story: storyList, bug: bugList, task: taskList },
    };
  }

  /** All tasks across visible iterations, including completed/closed ones. */
  async teamTasks() {
    const [projectsData, executionsData] = await Promise.all([
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    const tasks = [];
    const members = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < executions.length) {
        const execution = executions[cursor];
        cursor += 1;
        const cacheKey = 'team-exec:' + execution.id;
        try {
          const cached = this.taskCache.get(cacheKey);
          let rows;
          if (cached && Date.now() - cached.at < 3 * 60 * 1000) {
            rows = cached.value;
          } else {
            const data = await this.#apiRequest('GET', `executions/${execution.id}/tasks`);
            // 子任务（parent > 0）不计入团队统计
            const list = (Array.isArray(data.tasks) ? data.tasks : []).filter((task) => !(Number(task.parent) > 0));
            rows = list.map((task) => ({
              id: task.id,
              type: 'task',
              title: task.name || '',
              assignedTo: task.assignedTo?.realname || task.assignedToRealName || '',
              assignedToAccount: task.assignedTo?.account || '',
              resolver: task.finishedBy?.realname || task.finishedBy?.account || task.closedBy?.realname || task.closedBy?.account || '',
              resolverAccount: task.finishedBy?.account || task.closedBy?.account || '',
              resolvedDate: localDateKey(task.finishedDate || task.closedDate),
              openedDate: localDateKey(task.openedDate),
              status: task.status || '',
              statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
              deadline: task.deadline || '',
              done: task.status === 'done' || task.status === 'closed',
              executionId: Number(execution.id),
              executionName: execution.name || '',
              projectId: Number(execution.project) || 0,
              projectName: projectNames.get(Number(execution.project)) || '',
              url: `/task-view-${task.id}.html`,
            }));
            this.taskCache.set(cacheKey, { at: Date.now(), value: rows });
          }
          for (const row of rows) {
            tasks.push(row);
            if (row.assignedToAccount || row.assignedTo) {
              const key = row.assignedToAccount || row.assignedTo;
              if (!members.has(key)) {
                members.set(key, { account: row.assignedToAccount || '', label: row.assignedTo || key });
              }
            }
          }
        } catch (error) {
          /* keep other iterations */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, executions.length)) }, () => worker()));
    return {
      tasks,
      members: [...members.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN')),
      updatedAt: Date.now(),
    };
  }

  /** All visible R&D stories across iterations, aggregated by story id. */
  async teamStories() {
    const cached = this.storiesCache;
    if (cached && Date.now() - cached.at < 60000) return cached.value;
    const value = await this.#buildTeamStories();
    this.storiesCache = { at: Date.now(), value };
    return value;
  }

  async #buildTeamStories() {
    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const [projectsData, executionsData] = await Promise.all([
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    const rows = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < executions.length) {
        const execution = executions[cursor];
        cursor += 1;
        const cacheKey = 'team-story-exec:' + execution.id;
        try {
          const cached = this.taskCache.get(cacheKey);
          let list;
          if (cached && Date.now() - cached.at < 3 * 60 * 1000) {
            list = cached.value;
          } else {
            const data = await this.#apiRequest('GET', `executions/${execution.id}/stories`);
            const projectId = Number(execution.project || execution.projectId) || 0;
            const projectName = projectNames.get(projectId) || '';
            const executionName = execution.name || '';
            const executionLabel = (projectName ? projectName + ' / ' : '') + executionName;
            list = (Array.isArray(data.stories) ? data.stories : [])
              .filter((item) => item && !item.deleted)
              .map((item) => {
                const closed = item.status === 'closed';
                const person = closed
                  ? item.closedBy || item.assignedTo || item.openedBy
                  : item.assignedTo || item.closedBy || item.openedBy;
                const assignedTo = typeof person === 'string'
                  ? person
                  : person?.realname || person?.account || '未指派';
                const assignedToAccount = typeof person === 'string' ? person : person?.account || '';
                return {
                  id: Number(item.id),
                  title: decodeHtmlEntities(item.title || ''),
                  type: item.type || 'story',
                  status: item.status || '',
                  statusText: STORY_STATUS_TEXT[item.status] || item.status || '',
                  closedDate: localDateKey(item.closedDate),
                  openedDate: localDateKey(item.openedDate),
                  stage: item.stage || '',
                  stageText: STORY_STAGE_TEXT[item.stage] || item.stage || '',
                  assignedTo,
                  assignedToAccount,
                  // 未关闭需求的真实指派人：没有指派时不回落到开单人
                  assigneeName: typeof item.assignedTo === 'object' && item.assignedTo ? item.assignedTo.realname || '' : '',
                  assigneeAccount: typeof item.assignedTo === 'string' ? item.assignedTo : item.assignedTo?.account || '',
                  executionId: Number(execution.id),
                  executionLabel,
                  executionEnd: String(execution.end || ''),
                  executionStatus: String(execution.status || ''),
                  executionDelayed: !!execution.end && String(execution.end) < todayKey && execution.status !== 'closed',
                  projectId,
                  url: `/projectstory-view-${item.id}.html`,
                };
              });
            this.taskCache.set(cacheKey, { at: Date.now(), value: list });
          }
          rows.push(...list);
        } catch (error) {
          /* keep other iterations */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, executions.length)) }, () => worker()));
    const stories = new Map();
    const members = new Map();
    const iterations = new Map();
    for (const row of rows) {
      if (!row.id) continue;
      let entry = stories.get(row.id);
      if (!entry) {
        entry = Object.assign({}, row, { iterations: [] });
        stories.set(row.id, entry);
      }
      if (!entry.iterations.some((item) => item.id === row.executionId)) {
        entry.iterations.push({
          id: row.executionId,
          label: row.executionLabel,
          deadline: row.executionEnd || '',
          status: row.executionStatus || '',
          delayed: !!row.executionDelayed,
        });
      }
      if (row.executionId) {
        iterations.set(row.executionId, {
          id: row.executionId,
          label: row.executionLabel,
          deadline: row.executionEnd || '',
          status: row.executionStatus || '',
          delayed: !!row.executionDelayed,
        });
      }
      const memberKey = row.assignedToAccount || row.assignedTo;
      if (!members.has(memberKey)) members.set(memberKey, { account: row.assignedToAccount || '', label: row.assignedTo });
    }
    for (const entry of stories.values()) {
      entry.iterations.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
    }
    return {
      stories: [...stories.values()],
      members: [...members.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN')),
      iterations: [...iterations.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN')),
      updatedAt: Date.now(),
    };
  }

  /** All visible BUGs across iterations, for the management brief. */
  async teamBugs() {
    const [projectsData, executionsData] = await Promise.all([
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    const rows = [];
    // 禅道 REST 的 resolvedBy 只给账号，用 BUG 里 assignedTo 的 realname 建对照表回填姓名。
    const nameByAccount = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < executions.length) {
        const execution = executions[cursor];
        cursor += 1;
        const cacheKey = 'team-bug-exec:' + execution.id;
        try {
          const cached = this.taskCache.get(cacheKey);
          let list;
          if (cached && Date.now() - cached.at < 3 * 60 * 1000) {
            list = cached.value;
          } else {
            const data = await this.#apiRequest('GET', `executions/${execution.id}/bugs`);
            const projectId = Number(execution.project || execution.projectId) || 0;
            const projectName = projectNames.get(projectId) || '';
            const executionName = execution.name || '';
            const executionLabel = (projectName ? projectName + ' / ' : '') + executionName;
            list = (Array.isArray(data.bugs) ? data.bugs : [])
              .filter((item) => item && !item.deleted)
              .map((item) => {
                const assigneeAccount = String(typeof item.assignedTo === 'string' ? item.assignedTo : item.assignedTo?.account || '');
                const assigneeName = typeof item.assignedTo === 'object' && item.assignedTo ? item.assignedTo.realname || '' : '';
                if (assigneeAccount && assigneeName) nameByAccount.set(assigneeAccount.toLowerCase(), assigneeName);
                const resolverAccount = String(typeof item.resolvedBy === 'string' ? item.resolvedBy : item.resolvedBy?.account || '');
                const resolverName = typeof item.resolvedBy === 'object' && item.resolvedBy ? item.resolvedBy.realname || '' : '';
                return {
                id: Number(item.id),
                title: decodeHtmlEntities(item.title || ''),
                status: item.status || '',
                statusText: BUG_STATUS_TEXT[item.status] || item.status || '',
                assignedToAccount: assigneeAccount,
                assignedTo: assigneeName,
                resolvedByAccount: resolverAccount,
                resolvedBy: resolverName,
                resolvedDate: localDateKey(item.resolvedDate),
                closedDate: localDateKey(item.closedDate),
                openedDate: localDateKey(item.openedDate),
                deadline: String(item.deadline || '').slice(0, 10),
                executionId: Number(execution.id),
                executionLabel,
                projectId,
                url: `/bug-view-${item.id}.html`,
                };
              });
            this.taskCache.set(cacheKey, { at: Date.now(), value: list });
          }
          rows.push(...list);
        } catch (error) {
          /* keep other iterations */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, executions.length)) }, () => worker()));
    const harvestTaskNames = () => {
      for (const [key, entry] of this.taskCache) {
        if (String(key).indexOf('team-exec:') !== 0 || !entry || !Array.isArray(entry.value)) continue;
        for (const task of entry.value) {
          // 账号与姓名必须成对取，别把「完成人姓名」配到「指派人账号」上。
          const resolverAccount = String(task.resolverAccount || '').toLowerCase();
          const resolverName = task.resolver || '';
          if (resolverAccount && resolverName) nameByAccount.set(resolverAccount, resolverName);
          const assigneeAccount = String(task.assignedToAccount || '').toLowerCase();
          const assigneeName = task.assignedTo || '';
          if (assigneeAccount && assigneeName) nameByAccount.set(assigneeAccount, assigneeName);
        }
      }
    };
    harvestTaskNames();
    const unresolved = () => rows.some((row) => row.resolvedByAccount && !nameByAccount.has(String(row.resolvedByAccount).toLowerCase()));
    if (unresolved()) {
      // 任务里带着完成人的姓名，借它补全 BUG 的解决人（有缓存时几乎不花时间）。
      await this.teamTasks().catch(() => null);
      harvestTaskNames();
    }
    for (const row of rows) {
      if (!row.resolvedBy && row.resolvedByAccount) {
        row.resolvedBy = nameByAccount.get(String(row.resolvedByAccount).toLowerCase()) || row.resolvedByAccount;
      }
    }
    return { bugs: rows, updatedAt: Date.now() };
  }

  /**
   * Numbers + chart data for the 高层管理 dashboard hero.
   * Only the current user's role decides whether the heavy aggregation runs.
   */
  async teamBrief() {
    const profileData = await this.#apiRequest('GET', 'user').catch(() => null);
    const profile = profileData && (profileData.profile || profileData.user) ? profileData.profile || profileData.user : null;
    const roleRaw = profile ? profile.role : '';
    const role =
      typeof roleRaw === 'string'
        ? { code: roleRaw, name: roleRaw }
        : { code: (roleRaw && roleRaw.code) || '', name: (roleRaw && roleRaw.name) || '' };
    const me = {
      account: String((profile && profile.account) || this.account || ''),
      realname: String((profile && profile.realname) || this.account || ''),
    };
    // 禅道 REST 只返回用户「职位」(role)，权限分组（如高层管理分组）读不到；
    // 管理员账号本身就是高层视角，所以 role=top / 名称含高层 / admin 都算。
    const isTop = role.code === 'top' || /高层/.test(role.name || '') || Boolean(profile && profile.admin === true);

    const [storyData, taskData, bugData] = await Promise.all([
      this.teamStories().catch(() => ({ stories: [] })),
      this.teamTasks().catch(() => ({ tasks: [] })),
      this.teamBugs().catch(() => ({ bugs: [] })),
    ]);
    const personal = buildPersonalStats({
      me,
      stories: storyData.stories,
      tasks: taskData.tasks,
      bugs: bugData.bugs,
    });
    if (!isTop) {
      // 普通成员也能看到小助理，但内容只有他个人的数字，不拉项目/迭代这些团队级数据。
      return { isTop: false, role, me, personal, today: personal.today, updatedAt: Date.now() };
    }

    const [executionsData, projectsData] = await Promise.all([
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
    ]);
    const brief = buildTeamBrief({
      role,
      me,
      stories: storyData.stories,
      tasks: taskData.tasks,
      bugs: bugData.bugs,
      executions: executionsData.executions,
      projects: projectsData.projects,
    });
    return Object.assign(brief, { personal });
  }

  /** 燃尽图：任意区间内每天结束时仍未关闭的研发需求 / BUG / 任务。 */
  async burnDown(from, to) {
    const [storyData, taskData, bugData] = await Promise.all([
      this.teamStories().catch(() => ({ stories: [] })),
      this.teamTasks().catch(() => ({ tasks: [] })),
      this.teamBugs().catch(() => ({ bugs: [] })),
    ]);
    return buildBurnRange({
      stories: storyData.stories || [],
      tasks: taskData.tasks || [],
      bugs: bugData.bugs || [],
      from,
      to,
    });
  }

  /** All visible sprints with aggregate item counts. */
  async teamIterations() {
    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const [projectsData, executionsData, testtasksData] = await Promise.all([
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
      this.#apiRequest('GET', 'testtasks').catch(() => ({ testtasks: [] })),
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = (Array.isArray(executionsData.executions) ? executionsData.executions : []).filter((item) => item && !item.deleted);
    const allTesttasks = Array.isArray(testtasksData.testtasks) ? testtasksData.testtasks : [];
    const countOf = (data, key) => {
      if (!data || typeof data !== 'object') return 0;
      const list = Array.isArray(data[key]) ? data[key] : [];
      const total = Number(data.total);
      return Number.isFinite(total) && total > 0 ? total : list.length;
    };
    // 每个迭代要 4 个计数接口（stories/bugs/tasks/builds）。老实现按迭代并发：
    // 8 个 worker 各自 Promise.all 这 4 个请求，同时在途可达 32 个，禅道 PHP 端
    // 排队后单请求延迟膨胀到 3–4s（20 个迭代冷加载实测 4.2–4.5s）。
    // 改成「请求级平面队列」：在途请求恒为 8 个，同一批 80 个请求约 1.4–1.5s，
    // 单请求 p95 从 3.1s 回落到 ~200ms。
    const CONCURRENCY = 8;
    const rows = executions.map((execution) => {
      const status = String(execution.status || '');
      const projectId = Number(execution.project || execution.projectId) || 0;
      const end = String(execution.end || '');
      // 测试单/测试报告计数来自已经拿到的 testtasks 列表，不需要额外请求。
      const linkedTesttasks = allTesttasks.filter((item) => Number(item.execution) === Number(execution.id));
      const reportIds = new Set(linkedTesttasks.map((item) => Number(item.testreport) || 0).filter(Boolean));
      return {
        id: Number(execution.id),
        name: execution.name || '',
        code: execution.code || '',
        status,
        statusText: EXEC_STATUS_TEXT[status] || status,
        begin: String(execution.begin || ''),
        end,
        projectId,
        projectName: projectNames.get(projectId) || '',
        delayed: !!end && end < todayKey && status !== 'closed',
        storyCount: 0,
        bugCount: 0,
        taskCount: 0,
        buildCount: 0,
        testtaskCount: linkedTesttasks.length,
        testreportCount: reportIds.size,
      };
    });
    const kinds = ['stories', 'bugs', 'tasks', 'builds'];
    const jobs = [];
    executions.forEach((execution, index) => {
      const status = String(execution.status || '');
      const cached = this.taskCache.get('team-iter-exec:' + execution.id);
      // 已关闭的迭代基本不再变动，计数缓存放长到 12 小时：30 分钟后的后台刷新
      // 只需重新拉进行中/挂起的迭代，请求数从 4×N 降到 4×（未关闭数）。
      const cacheTtl = status === 'closed' ? 12 * 60 * 60 * 1000 : 3 * 60 * 1000;
      if (cached && Date.now() - cached.at < cacheTtl) {
        Object.assign(rows[index], cached.value);
        return;
      }
      for (const kind of kinds) jobs.push({ index, id: execution.id, kind });
    });
    if (jobs.length) {
      const fetched = new Map();
      let cursor = 0;
      const worker = async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor];
          cursor += 1;
          const data = await this.#apiRequest('GET', `executions/${job.id}/${job.kind}`).catch(() => null);
          const bucket = fetched.get(job.index) || {};
          bucket[job.kind] = data;
          fetched.set(job.index, bucket);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));
      for (const [index, bucket] of fetched) {
        const counts = {
          storyCount: countOf(bucket.stories, 'stories'),
          bugCount: countOf(bucket.bugs, 'bugs'),
          taskCount: countOf(bucket.tasks, 'tasks'),
          buildCount: countOf(bucket.builds, 'builds'),
        };
        Object.assign(rows[index], counts);
        this.taskCache.set('team-iter-exec:' + rows[index].id, { at: Date.now(), value: counts });
      }
    }
    return { iterations: rows, updatedAt: Date.now() };
  }

  /** All unfinished tasks assigned to me (calendar source). */
  async myTasks() {
    const me = String(this.account || '').toLowerCase();
    const data = await this.#apiRequest('GET', 'tasks');
    const list = Array.isArray(data.tasks) ? data.tasks : [];
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 365);
    const cutoff = cutoffDate.toISOString().slice(0, 10);
    return list
      .filter((item) => {
        const account = String(item?.assignedTo?.account || '').toLowerCase();
        if (account !== me || item.status === 'cancel') return false;
        // Keep recently completed tasks so the calendar can show them grayed out.
        if (['done', 'closed'].includes(item.status)) return Boolean(item.deadline) && item.deadline >= cutoff;
        return true;
      })
      .map((item) => ({
        id: item.id,
        type: 'task',
        title: decodeHtmlEntities(item.name || ''),
        deadline: item.deadline || '',
        estStarted: item.estStarted || '',
        assignedTo:
          typeof item.assignedTo === 'string'
            ? item.assignedTo
            : (item.assignedTo && (item.assignedTo.realName || item.assignedTo.account)) || '',
        assignedToAccount:
          typeof item.assignedTo === 'string' ? item.assignedTo : (item.assignedTo && item.assignedTo.account) || '',
        executionName: item.executionName || '',
        estimate: Number(item.estimate) || 0,
        // parent 为 -1 表示该任务已经挂了子任务（禅道把父任务的预计工时改成子任务合计）
        parent: Number(item.parent) || 0,
        assignedDate: item.assignedDate || '',
        status: item.status || '',
        statusText: TASK_STATUS_TEXT[item.status] || item.status || '',
        done: item.status === 'done' || item.status === 'closed',
        execution: item.execution || 0,
        project: item.project || 0,
        url: `/task-view-${item.id}.html`,
      }))
      .sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
  }

  /** Iterations visible to the signed-in account (calendar task creation). */
  async iterationsForUser() {
    const [projectsData, executionsData] = await Promise.all([
      this.#apiRequest('GET', 'projects').catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
    ]);
    const names = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) names.set(project.id, project.name);
    const list = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    return list
      .filter((item) => ['wait', 'doing'].includes(item.status))
      .map((item) => ({
        id: item.id,
        name: decodeHtmlEntities(item.name || ''),
        projectId: item.project || 0,
        projectName: names.get(item.project) || '',
        productId: item.product || 0,
        status: item.status || '',
        statusText: item.status === 'doing' ? '进行中' : item.status === 'suspended' ? '已挂起' : item.status === 'wait' ? '未开始' : item.status || '',
        begin: item.begin || '',
        end: item.end || '',
      }))
      .sort((a, b) => {
        // 进行中 first, then 未开始; stable by project/name inside a group.
        if (a.status !== b.status) return a.status === 'doing' ? -1 : 1;
        return a.projectName.localeCompare(b.projectName, 'zh-Hans-CN') || a.id - b.id;
      });
  }

  /** Members of an iteration's team (assignee options). */
  async taskTeam(executionId) {
    const id = Number(executionId);
    if (!id) return [];
    const members = await this.executionMembers(id).catch(() => []);
    if (Array.isArray(members) && members.length) return members;
    // 有些迭代的「团队」页是空的（成员没维护），退化成从该迭代已有任务里收集指派人
    const restored = new Map();
    try {
      const data = await this.#apiRequest('GET', `executions/${id}/tasks`);
      for (const task of (Array.isArray(data && data.tasks) ? data.tasks : [])) {
        const owner = task.assignedTo;
        if (!owner) continue;
        const account = typeof owner === 'object' ? String(owner.account || '') : String(owner);
        const label = typeof owner === 'object' ? String(owner.realname || owner.account || '') : String(owner);
        if (!account || account === 'closed') continue;
        restored.set(account, { value: account, label: label || account });
      }
    } catch (error) {
      /* 忽略，继续兜底 */
    }
    if (restored.size) return [...restored.values()];
    // 最后兜底：至少把自己放进去，不至于完全选不了人
    if (this.account) {
      let label = this.account;
      try {
        const res = await this.get('/api.php/v1/users/' + encodeURIComponent(this.account));
        const user = JSON.parse(res.text);
        label = String(user.realname || user.account || this.account);
      } catch (error) {
        /* 名字拿不到就用账号 */
      }
      return [{ value: this.account, label }];
    }
    return [];
  }

  /** Create a task inside an iteration (REST v1). */
  async createTask(input) {
    const executionId = Number(input.executionId) || 0;
    const projectId = Number(input.projectId) || 0;
    const name = String(input.title || '').trim();
    if (!name) throw new ZenTaoError('任务标题不能为空', 'ZT_INPUT');
    if (!executionId) throw new ZenTaoError('请选择迭代', 'ZT_INPUT');
    const today = new Date().toISOString().slice(0, 10);
    const body = {
      project: projectId,
      name,
      type: 'devel',
      pri: Math.min(3, Math.max(1, Number(input.priority) || 3)),
      assignedTo: String(input.assignedTo || ''),
      deadline: String(input.deadline || today),
      estStarted: String(input.estStarted || today),
      estimate: Math.max(0, Number(input.estimate) || 0),
      left: 0,
      desc: String(input.description || ''),
      module: 0,
      story: Number(input.storyId) || 0,
    };
    // ZenTao v1 creates tasks under an execution: POST /executions/{id}/tasks
    try {
      const res = await this.#apiRequest('POST', `executions/${executionId}/tasks`, body);
      const id = Number(res && res.id) || 0;
      if (!id) throw new ZenTaoError('禅道没有返回新任务 ID', 'ZT_API');
      return { ok: true, id, name: (res && res.name) || name, url: `/task-view-${id}.html` };
    } catch (error) {
      // 部分禅道账号的 REST 任务创建被拒绝（HTTP 403 Access not allowed），
      // 但其网页创建表单有权限；回放表单创建，避免直接失败。
      if (!/HTTP 403/.test(String(error && error.message))) throw error;
      return await this.#createTaskViaForm(input, executionId, body, name);
    }
  }

  async #createTaskViaForm(input, executionId, body, name) {
    const pagePath = `/task-create-${executionId}.html`;
    const html = await this.#page(pagePath);
    const form = parseFormFields(html);
    form.execution = String(executionId);
    form.name = name;
    form.pri = String(body.pri);
    form.assignedTo = String(body.assignedTo || '');
    if ('assignedTo[]' in form) form['assignedTo[]'] = String(body.assignedTo || '');
    form.deadline = body.deadline;
    form.estStarted = body.estStarted;
    form.estimate = String(body.estimate || 0);
    form.desc = body.desc || '';
    form.module = String(body.module || 0);
    form.story = String(body.story || 0);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, 'task-create');
    if (parsed && parsed.ok === false) throw new ZenTaoError(parsed.message || parsed.error || '创建任务失败', 'ZT_API');
    const id = Number(parsed && parsed.id) || 0;
    return { ok: true, id, name, url: id ? `/task-view-${id}.html` : '' };
  }

  /** Detail text blocks of a story: description, acceptance criteria. */
  async storyDetail(storyId) {
    const html = await this.#page(`/projectstory-view-${storyId}.html`);
    const title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/\s*-\s*[^-]*-\s*禅道\s*$/, '').trim();
    const blocks = [];
    const detailRe = /<div class=["']detail-title["']>([\s\S]*?)<\/div>\s*<div class=["']detail-content[^"']*["']>([\s\S]*?)<\/div>\s*<\/div>/gi;
    let m;
    while ((m = detailRe.exec(html))) {
      blocks.push({ title: stripHtml(m[1]).trim(), text: stripHtml(m[2]).trim() });
    }
    const stageMatch = html.match(/<th>所处阶段<\/th>\s*<td>\s*([\s\S]*?)\s*<\/td>/);
    const statusMatch = html.match(/status-story status-([a-z]+)/);
    const contentBlocks = blocks.filter((b) => !/历史记录|附件|评论/.test(b.title));
    return {
      id: Number(storyId),
      title: title.replace(/^STORY\s*#\d+\s*/, '').trim(),
      status: statusMatch ? statusMatch[1] : '',
      stage: stageMatch ? stripHtml(stageMatch[1]).trim() : '',
      blocks: contentBlocks,
      description: contentBlocks.map((b) => (b.title ? b.title + '\n' : '') + b.text).join('\n\n'),
      url: `/projectstory-view-${storyId}.html`,
    };
  }

  async #enrichBugStatuses(rows) {
    const pending = rows.filter((row) => !row.status);
    if (!pending.length) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const row = pending[cursor];
        cursor += 1;
        const cacheKey = 'bug-status:' + row.id;
        const cached = this.taskCache.get(cacheKey);
        let status = cached && Date.now() - cached.at < 5 * 60 * 1000 ? cached.value : '';
        if (!status) {
          try {
            const data = await this.#apiRequest('GET', `bugs/${row.id}`);
            status = String((data && data.status) || '');
            this.taskCache.set(cacheKey, { at: Date.now(), value: status });
          } catch (error) {
            status = '';
          }
        }
        if (status) {
          row.status = status;
          row.statusText = BUG_STATUS_TEXT[status] || status;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, pending.length) }, () => worker()));
  }

  /** Actual BUG status (active/resolved/closed) from the REST detail endpoint. */
  async bugStatusOptions(bugId) {
    let current = '';
    try {
      const data = await this.#apiRequest('GET', `bugs/${Number(bugId)}`);
      current = String(data && data.status || '');
    } catch (error) {
      current = '';
    }
    const options = ['active', 'resolved', 'closed'].map((key) => ({ key, label: BUG_STATUS_TEXT[key] || key }));
    return { current, options };
  }

  /** Change the actual BUG status through ZenTao's workflow action pages. */
  async setBugStatus(bugId, statusKey) {
    const id = Number(bugId);
    const key = String(statusKey || '');
    let result;
    if (key === 'resolved') {
      result = await this.resolveBug(id, 'fixed');
    } else if (key === 'closed' || key === 'active') {
      const action = key === 'closed' ? 'close' : 'activate';
      const pagePath = `/bug-${action}-${id}.html`;
      const html = await this.#page(pagePath);
      const form = parseFormFields(html);
      form.status = key;
      if (!('comment' in form)) form.comment = '';
      const res = await this.post(pagePath, form);
      const parsed = parseFormResponse(res, `bug-${action}`);
      result = parsed && parsed.ok === false ? parsed : Object.assign({ ok: true, status: key }, parsed);
    } else {
      return { ok: false, error: '目标状态不存在' };
    }
    // The list enriches actual BUG status from the REST detail endpoint, so a
    // successful transition must drop that cached value immediately.
    if (result && result.ok) this.taskCache.delete('bug-status:' + id);
    return result;
  }

  async bugDetail(bugId) {
    const html = await this.#page(`/bug-view-${bugId}.html`);
    const title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/\s*-\s*[^-]*-\s*禅道\s*$/, '').trim();
    const blocks = [];
    const detailRe = /<div class=["']detail-title["']>([\s\S]*?)<\/div>\s*<div class=["']detail-content[^"']*["']>([\s\S]*?)<\/div>\s*<\/div>/gi;
    let m;
    while ((m = detailRe.exec(html))) {
      blocks.push({ title: stripHtml(m[1]).trim(), text: stripHtml(m[2]).trim() });
    }
    const resMatch = html.match(/<th>方案<\/th>\s*<td>([\s\S]*?)<\/td>/);
    const contentBlocks = blocks.filter((b) => !/历史记录|附件|评论/.test(b.title));
    return {
      id: Number(bugId),
      title: title.replace(/^BUG\s*#\d+\s*/, '').trim(),
      blocks: contentBlocks,
      resolution: resMatch ? stripHtml(resMatch[1]).trim() : '',
      description: contentBlocks.map((b) => (b.title ? b.title + '\n' : '') + b.text).join('\n\n'),
      url: `/bug-view-${bugId}.html`,
    };
  }

  /** Options rendered inside a create form (product/module/user selects). */
  async formOptions(path) {
    const html = await this.#page(path);
    const select = (name) => {
      const re = new RegExp(`<select[^>]*name=['"]${name}['"][^>]*>([\\s\\S]*?)<\\/select>`, 'i');
      const m = html.match(re);
      if (!m) return [];
      return [...m[1].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)].map((o) => ({
        value: (o[1].match(/value=['"]([^'"]*)['"]/) || [])[1] || '',
        label: stripHtml(o[2]).trim(),
        selected: /selected/i.test(o[1]),
      }));
    };
    return {
      product: select('product'),
      module: select('module'),
      assignedTo: select('assignedTo'),
      pri: select('pri'),
      severity: select('severity'),
      openedBuild: select('openedBuild'),
    };
  }

  /** Members explicitly assigned to an iteration's team. */
  async executionMembers(executionId) {
    const html = await this.#page(`/execution-team-${Number(executionId)}.html`);
    const users = [];
    for (const row of parseRows(html)) {
      const cell = row.cells[0];
      if (!cell) continue;
      // ZenTao's team page links the member column to /user-view-{account}.html.
      const match = cell.html.match(/user-view-([^/'"?]+)\.html/i);
      let value = match ? decodeEntities(match[1]).trim() : '';
      if (!value || value === 'closed') continue;
      if (/^\d+$/.test(value)) {
        const userId = value;
        if (!this.userAccountCache.has(userId)) {
          try {
            const res = await this.get('/api.php/v1/users/' + encodeURIComponent(userId));
            const user = JSON.parse(res.text);
            this.userAccountCache.set(userId, String(user.account || ''));
          } catch (error) {
            this.userAccountCache.set(userId, '');
          }
        }
        value = this.userAccountCache.get(userId) || value;
      }
      users.push({ value, label: cell.text.trim() || value });
    }
    return [...new Map(users.map((user) => [user.value, user])).values()];
  }

  /** Create a story; executionId links it to that iteration. */
  async createStory(input) {
    const form = new URLSearchParams();
    form.set('uid', randomUid());
    form.set('product', String(input.productId));
    form.set('module', String(input.moduleId || 0));
    form.set('plan', '0');
    form.set('source', input.source || '');
    form.set('sourceNote', '');
    form.set('title', input.title || '');
    form.set('color', '');
    form.set('category', 'feature');
    form.set('pri', String(input.priority || 3));
    form.set('estimate', '');
    // ZenTao's separate rich-text fields: spec = 需求描述, verify = 验收标准.
    // Do not merge these, otherwise the acceptance content only appears inside
    // the description section on the story detail page.
    form.set('spec', input.description || '');
    form.set('verify', input.acceptance || '');
    form.set('status', 'draft');
    form.set('type', 'story');
    form.set('keywords', '');
    form.set('needNotReview', '1');
    if (input.assignedTo) form.set('assignedTo', input.assignedTo);
    const res = await this.post(`/story-create-${input.productId}-0-0-0-${input.executionId || input.projectId}.html`, form);
    return parseFormResponse(res, `story-create`);
  }

  /** Create a bug; executionId + projectId bind it to the iteration. */
  async createBug(input) {
    const form = new URLSearchParams();
    form.set('uid', randomUid());
    form.set('product', String(input.productId));
    form.set('module', String(input.moduleId || 0));
    form.set('project', String(input.projectId || 0));
    form.set('execution', String(input.executionId || 0));
    form.set('openedBuild', input.openedBuild || 'trunk');
    form.set('assignedTo', input.assignedTo || '');
    form.set('type', input.type || 'codeerror');
    form.set('os', input.os || '');
    form.set('browser', input.browser || '');
    form.set('title', input.title || '');
    form.set('color', '');
    form.set('severity', String(input.severity || 3));
    form.set('pri', String(input.priority || 3));
    form.set('steps', input.steps || '');
    form.set('story', '0');
    form.set('task', '0');
    form.set('oldTaskID', '0');
    form.set('status', 'active');
    form.set('keywords', '');
    form.set('case', '0');
    form.set('caseVersion', '0');
    form.set('result', '0');
    form.set('testtask', '0');
    const query = input.executionId ? `executionID=${input.executionId}` : `projectID=${input.projectId}`;
    const res = await this.post(`/bug-create-${input.productId}-0-${query}.html`, form);
    return parseFormResponse(res, 'bug-create');
  }

  /** Create one test case under a story. */
  async createTestcase(input) {
    const form = new URLSearchParams();
    form.set('product', String(input.productId));
    form.set('module', String(input.moduleId || 0));
    form.set('story', String(input.storyId || 0));
    form.set('title', input.title || '');
    form.set('color', '');
    form.set('pri', String(input.priority || 3));
    form.set('type', input.type || 'feature');
    form.set('precondition', input.precondition || '');
    const steps = input.steps && input.steps.length ? input.steps : [{ step: '', expect: '' }];
    for (const item of steps) {
      form.append('steps[]', item.step || '');
      form.append('expects[]', item.expect || '');
      form.append('stepType[]', 'item');
    }
    const res = await this.post(`/testcase-create-${input.productId}-0-0--0-${input.storyId || 0}.html`, form);
    return parseFormResponse(res, 'testcase-create');
  }

  /** Modules offered by the BUG edit page. An absent select means no edit access. */
  async bugModuleOptions(bugId) {
    const html = await this.#page(`/bug-edit-${bugId}.html`);
    return selectOptions(html, 'module')
      .filter((option) => option.value !== '')
      .map((option) => ({ value: String(option.value), label: option.label || '/' }));
  }

  /** Change a BUG's module, preserving all other values from its edit form. */
  async changeBugModule(bugId, moduleId) {
    const html = await this.#page(`/bug-edit-${bugId}.html`);
    const allowed = selectOptions(html, 'module').some((option) => String(option.value) === String(moduleId));
    if (!allowed) return { ok: false, error: '当前账号没有修改该 BUG 模块的权限，或模块不存在' };
    const form = editFormValues(html);
    form.delete('module');
    form.set('module', String(moduleId));
    form.set('comment', '');
    const res = await this.post(`/bug-edit-${bugId}.html`, form);
    const result = parseFormResponse(res, 'bug-edit');
    // The list enriches its module name from the BUG detail page and keeps it
    // in memory. Drop the old value immediately so the post-save refresh does
    // not misleadingly render the previous module for up to ten minutes.
    if (result.ok) this.moduleCache.delete(`bug:${bugId}`);
    return result;
  }

  /** Assignee picker for one story/bug (reads the assignTo form). */
  async assignOptions(type, id) {
    const path = type === 'bug' ? `/bug-assignTo-${id}.html` : `/story-assignTo-${id}.html`;
    const html = await this.#page(path);
    const status = (html.match(/<input[^>]*name=['"]status['"][^>]*value=['"]([^'"]*)['"]/i) || [])[1] || '';
    const users = selectOptions(html, 'assignedTo')
      .map((option) => ({
        value: option.value,
        label: String(option.label || option.value).replace(/^[A-Za-z]:/, '').trim(),
      }))
      .filter((option) => option.value);
    return { users, status };
  }

  /** Re-assign one story/bug; ZenTao posts to the same assignTo endpoint. */
  async assignItem(type, id, assignedTo) {
    const kind = type === 'bug' ? 'bug' : 'story';
    const info = await this.assignOptions(kind, id);
    const form = new URLSearchParams();
    form.set('assignedTo', String(assignedTo || ''));
    if (info.status) form.set('status', info.status);
    form.set('comment', '');
    const res = await this.post(`/${kind}-assignTo-${id}.html`, form);
    const parsed = parseFormResponse(res, kind + '-assign');
    return { ...parsed, type: kind, id: Number(id), assignedTo: String(assignedTo || '') };
  }

  /** Status actions ZenTao offers for one execution (permission/state aware). */
  async executionActions(id) {
    const html = await this.#page(`/execution-view-${id}.html`);
    const actions = new Set();
    for (const match of html.matchAll(/execution-([a-zA-Z]+)-\d+\.html/g)) {
      actions.add(match[1]);
    }
    return [...actions];
  }

  /** Create an execution (iteration) under a project. */
  async createExecution(input) {
    const projectId = Number(input && input.projectId) || 0;
    if (!projectId) throw new ZenTaoError('缺少项目，无法创建迭代', 'ZT_BAD_INPUT');
    const name = String((input && input.name) || '').trim();
    if (!name) throw new ZenTaoError('迭代名称不能为空', 'ZT_BAD_INPUT');
    const begin = (input && input.begin) || todayIso();
    const end = (input && input.end) || addDaysIso(begin, 14);
    const form = new URLSearchParams();
    form.set('uid', randomUid());
    form.set('project', String(projectId));
    form.set('name', name);
    form.set('code', (input && input.code) || codeForName(name));
    form.set('begin', begin);
    form.set('end', end);
    form.set('days', String((input && input.days) || workingDays(begin, end)));
    form.set('lifetime', (input && input.lifetime) || 'short');
    const status = ['wait', 'doing'].includes(input && input.status) ? input.status : 'wait';
    form.set('status', status);
    const res = await this.post(`/execution-create-${projectId}.html`, form);
    const parsed = parseFormResponse(res, 'execution-create');
    if (!parsed.ok) return parsed;
    let id = parsed.id || null;
    if (!id && parsed.locate) {
      const m = parsed.locate.match(/execution-(?:view|task)-(\d+)/) || parsed.locate.match(/executionID=(\d+)/);
      if (m) id = Number(m[1]);
    }
    if (!id) {
      const list = await this.executions(projectId).catch(() => []);
      const match = list
        .filter((execution) => execution.name === name)
        .sort((a, b) => (b.id || 0) - (a.id || 0))[0];
      if (match) id = match.id;
    }
    if (status === 'doing' && id) {
      // 有些禅道模板忽略创建表单里的 status，需要再执行一次启动。
      await this.changeExecutionStatus(id, 'start').catch(() => {});
    }
    return {
      ok: true,
      id,
      name,
      projectId,
      begin,
      end,
      days: form.get('days'),
      lifetime: form.get('lifetime'),
      message: parsed.message || '创建成功',
      url: id ? `/execution-view-${id}.html` : `/project-execution-all-${projectId}.html`,
    };
  }

  /** Change a story stage through the batch endpoint. */
  async changeStoryStage(storyIds, stage) {
    const form = new URLSearchParams();
    for (const id of storyIds) form.append('storyIdList[]', String(id));
    const res = await this.post(`/story-batchChangeStage-${stage}.html`, form);
    return parseFormResponse(res, 'story-batchChangeStage');
  }

  /** Actual story-status transitions offered to the signed-in user. */
  async storyStatusOptions(storyId) {
    const html = await this.#page(`/projectstory-view-${storyId}.html`);
    const options = [];
    if (/\/story-close-\d+\.html/i.test(html)) options.push({ key: 'closed', label: '关闭需求' });
    if (/\/story-activate-\d+\.html/i.test(html)) options.push({ key: 'active', label: '激活需求' });
    return options;
  }

  /** Change the actual story status, relying on ZenTao's own permission checks. */
  async changeStoryStatus(storyId, status) {
    const id = Number(storyId);
    if (status === 'closed') {
      const form = new URLSearchParams();
      form.set('closedReason', 'done');
      form.set('duplicateStory', '');
      form.set('childStories', '');
      form.set('status', 'closed');
      form.set('comment', '');
      const res = await this.post(`/story-close-${id}.html`, form);
      return parseFormResponse(res, 'story-close');
    }
    if (status === 'active') {
      const form = new URLSearchParams();
      form.set('status', 'active');
      form.set('comment', '');
      const res = await this.post(`/story-activate-${id}.html`, form);
      return parseFormResponse(res, 'story-activate');
    }
    return { ok: false, error: '当前不支持该需求状态流转' };
  }

  /** Resolve a bug (方案 = resolution). */
  async resolveBug(bugId, resolution, comment = '') {
    const form = new URLSearchParams();
    form.set('resolution', resolution);
    form.set('status', 'resolved');
    form.set('comment', comment);
    form.set('resolvedBuild', 'trunk');
    const res = await this.post(`/bug-resolve-${bugId}.html`, form);
    const result = parseFormResponse(res, 'bug-resolve');
    if (result && result.ok) this.taskCache.delete('bug-status:' + Number(bugId));
    return result;
  }

  /** Project status action: close|suspend|activate|start. */
  async changeProjectStatus(projectId, action) {
    const form = new URLSearchParams();
    form.set('comment', '');
    form.set('status', projectStatusValue(action));
    const res = await this.post(`/project-${action}-${projectId}.html`, form);
    return parseFormResponse(res, `project-${action}`);
  }

  /** Execution status action: close|suspend|activate|start. */
  async changeExecutionStatus(executionId, action) {
    const form = new URLSearchParams();
    form.set('comment', '');
    form.set('status', projectStatusValue(action));
    const res = await this.post(`/execution-${action}-${executionId}.html`, form);
    return parseFormResponse(res, `execution-${action}`);
  }
}

function projectStatusValue(action) {
  switch (action) {
    case 'close': return 'closed';
    case 'suspend': return 'suspended';
    case 'activate': return 'doing';
    case 'start': return 'doing';
    default: return action;
  }
}

function toForm(obj) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    form.set(k, String(v));
  }
  return form;
}

function randomUid() {
  return Math.random().toString(36).slice(2, 10);
}

function dedupeById(list) {
  const seen = new Set();
  return list.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

export function parseFormResponse(res, label) {
  const text = res.text || '';
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (json && typeof json === 'object') {
    if (json.result === 'success') {
      return {
        ok: true,
        id: json.id || json.idList ? Number(json.id || (json.idList && json.idList[0])) : null,
        idList: json.idList || undefined,
        message: typeof json.message === 'string' ? json.message : '',
        locate: json.locate || '',
      };
    }
    if (json.result === 'fail') {
      return { ok: false, message: normalizeMessage(json.message), error: normalizeMessage(json.message) };
    }
  }
  const looksLikeNavScript = text.length < 600 && !/失败|错误|error|denied|nopriv/i.test(text) && /(?:location|reload)\s*[.(=]/i.test(text);
  const success =
    (/保存成功|成功|success/i.test(text) && !/失败|error/i.test(text.slice(0, 200))) ||
    /(?:parent\.|top\.|self\.)?location(?:\.href)?\s*=/.test(text) ||
    /js::locate|window\.location/.test(text) ||
    looksLikeNavScript;
  const idm =
    text.match(/storyID=(\d+)/) ||
    text.match(/bugID=(\d+)/) ||
    text.match(/caseID=(\d+)/) ||
    text.match(/executionID=(\d+)/);
  if (success) return { ok: true, id: idm ? Number(idm[1]) : null, message: '操作成功', locate: '' };
  return { ok: false, message: `禅道返回异常（${label}）`, error: text.slice(0, 300) };
}

function normalizeMessage(message) {
  if (!message) return '操作失败';
  if (typeof message === 'string') return stripHtml(message);
  try {
    return stripHtml(JSON.stringify(message));
  } catch {
    return '操作失败';
  }
}

// 禅道部分接口返回的是转义过的 HTML 片段（如 &quot;、&#039;），列表里要还原成正常字符
function decodeHtmlEntities(value) {
  const text = String(value == null ? '' : value);
  if (!text || text.indexOf('&') < 0) return text;
  return text
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#0*32;/g, ' ')
    .replace(/&amp;/gi, '&');
}

function localDateKey(value) {
  if (!value) return '';
  // ZenTao 返回的是带时区的 ISO 串（如 2026-11-11T08:46:37Z），按本地时区取日期，
  // 否则晚间（本地 0 点后）的数据会算到前一天。
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

// 展示口径：
// - 每月最后一个工作日 → 看本月
// - 每月第一个工作日 → 看上月
// - 其余：周一 → 上周，周日 → 本周，工作日 → 昨天
// 「工作日」只按周一~周五判断，不含法定节假日。
export function briefMode(today = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const key = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const isWorkday = (date) => date.getDay() !== 0 && date.getDay() !== 6;
  const firstWorkday = new Date(today.getFullYear(), today.getMonth(), 1);
  while (!isWorkday(firstWorkday)) firstWorkday.setDate(firstWorkday.getDate() + 1);
  const lastWorkday = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  while (!isWorkday(lastWorkday)) lastWorkday.setDate(lastWorkday.getDate() - 1);
  const todayKey = key(today);
  const firstWorkdayKey = key(firstWorkday);
  const lastWorkdayKey = key(lastWorkday);
  let mode;
  if (todayKey === lastWorkdayKey) mode = 'month';
  else if (todayKey === firstWorkdayKey) mode = 'last-month';
  else if (today.getDay() === 1) mode = 'week-last';
  else if (today.getDay() === 0) mode = 'week-this';
  else mode = 'day';
  return { mode, firstWorkday: firstWorkdayKey, lastWorkday: lastWorkdayKey };
}

// 研发需求 = ZenTao story type "story"; 业务需求(requirement) 不计入
const isDevStory = (item) => (item.type || 'story') === 'story';

const BURN_WEEK_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/**
 * 燃尽图数据：区间内每天结束时「仍未关闭」的研发需求 / BUG / 任务数量。
 * 关闭口径：需求看 closedDate，BUG 看 closedDate 或 resolvedDate，任务看 resolvedDate。
 */
export function buildBurnRange({ stories = [], tasks = [], bugs = [], from, to, maxDays = 92 } = {}) {
  const fromKey = String(from || todayIso());
  let toKey = String(to || fromKey);
  if (toKey < fromKey) toKey = fromKey;
  const days = [];
  for (let cursor = fromKey; cursor <= toKey && days.length < maxDays; cursor = addDaysIso(cursor, 1)) {
    const weekday = new Date(cursor + 'T00:00:00').getDay();
    days.push({ date: cursor, label: BURN_WEEK_LABELS[(weekday + 6) % 7] || cursor.slice(5) });
  }
  if (days.length > 14) for (const day of days) day.label = day.date.slice(5);
  const devStories = stories.filter(isDevStory);
  const remainAt = (rows, closedOf) =>
    days.map(({ date }) =>
      rows.filter((item) => {
        const opened = item.openedDate || '';
        const closed = closedOf(item) || '';
        if (opened && opened > date) return false;
        if (closed && closed <= date) return false;
        return true;
      }).length,
    );
  const storyValues = remainAt(devStories, (item) => item.closedDate || '');
  const bugValues = remainAt(bugs, (item) => item.resolvedDate || '');
  const taskValues = remainAt(tasks, (item) => item.resolvedDate || '');
  const lastIndex = Math.max(0, days.length - 1);
  return {
    from: fromKey,
    to: toKey,
    days: days.map((day, index) => ({
      date: day.date,
      label: day.label,
      stories: storyValues[index],
      bugs: bugValues[index],
      tasks: taskValues[index],
    })),
    start: { stories: storyValues[0], bugs: bugValues[0], tasks: taskValues[0] },
    end: { stories: storyValues[lastIndex], bugs: bugValues[lastIndex], tasks: taskValues[lastIndex] },
  };
}

/**
 * 个人视角的仪表盘数字：昨天完成/关闭了什么、今天还有多少待办。
 * 与团队统计共用同一批聚合数据，只是按「指派人 = 自己」再过滤一遍。
 */
export function buildPersonalStats({ me = {}, stories = [], tasks = [], bugs = [], today = new Date() } = {}) {
  const dayKey = (date) =>
    [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const todayKey = dayKey(today);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const yesterdayKey = dayKey(yesterday);
  const account = String(me.account || '').toLowerCase();
  const mine = (item) => account && String(item.assignedToAccount || '').toLowerCase() === account;
  const isOpenTask = (item) => item.status === 'wait' || item.status === 'doing';
  const myOpen = tasks.filter((item) => mine(item) && isOpenTask(item));
  const dueToday = myOpen.filter((item) => item.deadline === todayKey);
  const overdue = myOpen.filter((item) => item.deadline && item.deadline < todayKey);
  return {
    account,
    realname: String(me.realname || me.account || ''),
    today: todayKey,
    yesterday: yesterdayKey,
    solvedYesterday: tasks.filter((item) => mine(item) && item.status === 'done' && item.resolvedDate === yesterdayKey).length,
    closedStoriesYesterday: stories.filter((item) => mine(item) && isDevStory(item) && item.closedDate === yesterdayKey).length,
    closedBugsYesterday: bugs.filter((item) => mine(item) && item.resolvedDate === yesterdayKey).length,
    solvedToday: tasks.filter((item) => mine(item) && item.status === 'done' && item.resolvedDate === todayKey).length,
    pending: myOpen.length,
    dueToday: dueToday.length,
    overdue: overdue.length,
    // 未解决且未关闭：已解决(resolved)也算处理完了，只是还没关闭
    openBugs: bugs.filter((item) => mine(item) && item.status !== 'closed' && item.status !== 'resolved').length,
    openStories: stories.filter((item) => mine(item) && isDevStory(item) && item.status !== 'closed').length,
  };
}

export function buildTeamBrief({ role, me, stories, tasks, bugs, executions: executionsIn, projects }) {
  const executions = (Array.isArray(executionsIn) ? executionsIn : []).filter((item) => item && !item.deleted);
  const projectNames = new Map();
  for (const project of Array.isArray(projects) ? projects : []) projectNames.set(Number(project.id), project.name || '');

const dayKey = (date) =>
  [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
const today = new Date();
const todayKey = dayKey(today);
const yesterday = new Date(today);
yesterday.setDate(today.getDate() - 1);
const yesterdayKey = dayKey(yesterday);
const mondayOffset = (today.getDay() + 6) % 7;
const thisMonday = new Date(today);
thisMonday.setDate(today.getDate() - mondayOffset);
const lastMonday = new Date(thisMonday);
lastMonday.setDate(thisMonday.getDate() - 7);
const lastSunday = new Date(thisMonday);
lastSunday.setDate(thisMonday.getDate() - 1);
const weekFrom = dayKey(lastMonday);
const weekTo = dayKey(lastSunday);
const thisWeekFrom = dayKey(thisMonday);
const thisWeekTo = todayKey;
const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
const monthFrom = dayKey(monthStart);
const lastMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
const lastMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0);
const lastMonthFrom = dayKey(lastMonthStart);
const lastMonthTo = dayKey(lastMonthEnd);
const { mode, firstWorkday: firstWorkdayKey, lastWorkday: lastWorkdayKey } = briefMode(today);

const openStories = stories.filter((item) => isDevStory(item) && item.status !== 'closed');
const openBugs = bugs.filter((item) => item.status !== 'closed');
const openTasks = tasks.filter((item) => item.status === 'wait' || item.status === 'doing');
const delayedTasks = tasks.filter(
  (item) =>
    !item.done &&
    (item.status === 'wait' || item.status === 'doing' || item.status === 'pause') &&
    item.deadline &&
    item.deadline < todayKey,
);
const iterationsDoing = executions.filter(
  (item) => item.status === 'doing' && !/其他|运营/.test(String(item.name || '')),
);
const iterationsDelayed = executions.filter(
  (item) => item.status !== 'closed' && item.end && String(item.end).slice(0, 10) < todayKey,
);

const accountName = new Map();
for (const item of tasks) {
  if (item.assignedToAccount && item.assignedTo) accountName.set(item.assignedToAccount, item.assignedTo);
}
for (const item of stories) {
  if (item.assignedToAccount && item.assignedTo) accountName.set(item.assignedToAccount, item.assignedTo);
}
const nameOfAccount = (account) => (accountName.get(account) || account || '未指派').trim();

const inRange = (value, from, to) => Boolean(value) && value >= from && value <= to;
const countClosedStories = (from, to) =>
  stories.filter((item) => isDevStory(item) && item.status === 'closed' && inRange(item.closedDate, from, to)).length;
// BUG 的「解决」一律看禅道的「由谁解决」时间（resolvedDate），不掺关闭时间。
const countClosedBugs = (from, to) =>
  bugs.filter((item) => inRange(item.resolvedDate, from, to)).length;
// 「完成任务」= 禅道里状态为已完成(done)的任务；已关闭(closed)不算。
const countDoneTasks = (from, to) =>
  tasks.filter((item) => item.status === 'done' && inRange(item.resolvedDate, from, to)).length;
// 「新增」按创建时间统计（研发需求不含业务需求）。
const countCreated = (from, to) => ({
  stories: stories.filter((item) => isDevStory(item) && inRange(item.openedDate, from, to)).length,
  bugs: bugs.filter((item) => inRange(item.openedDate, from, to)).length,
  tasks: tasks.filter((item) => inRange(item.openedDate, from, to)).length,
});

const delayedOwners = [...delayedTasks
  .reduce((map, item) => {
    const key = String(item.assignedToAccount || '').toLowerCase();
    const name = nameOfAccount(item.assignedToAccount) || item.assignedTo || '未指派';
    const slot = key || 'name:' + name;
    const hit = map.get(slot) || { name, account: key, count: 0 };
    hit.count += 1;
    map.set(slot, hit);
    return map;
  }, new Map())
  .values()]
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));

const mine = String(me.account || '').toLowerCase();
const myTasks = tasks.filter((item) => String(item.assignedToAccount || '').toLowerCase() === mine);
const mySolvedYesterday = myTasks.filter((item) => item.status === 'done' && item.resolvedDate === yesterdayKey);
const mySolvedToday = myTasks.filter((item) => item.status === 'done' && item.resolvedDate === todayKey);
// 「还没完成的 BUG / 需求」= 指派给自己且未关闭。
const myOpenBugs = bugs.filter((item) => String(item.assignedToAccount || '').toLowerCase() === mine && item.status !== 'closed' && item.status !== 'resolved');
const myOpenStories = stories.filter((item) => isDevStory(item) && String(item.assignedToAccount || '').toLowerCase() === mine && item.status !== 'closed');
// 与任务视图的口径保持一致：待办 = 未开始/进行中；今天待办 = 截止日期就是今天；
// 延期 = 未开始/进行中且截止日期早于今天（已暂停不算）。
const myPending = myTasks.filter((item) => item.status === 'wait' || item.status === 'doing');
const myPendingToday = myPending.filter((item) => item.deadline === todayKey);
const myOverdue = myPending.filter((item) => item.deadline && item.deadline < todayKey);
// 昨天每个成员完成了多少任务：指派人 = 成员，解决时间 = 昨天，状态已完成。
const dayMembers = [...tasks
  .filter((item) => item.status === 'done' && item.resolvedDate === yesterdayKey)
  .reduce((map, item) => {
    const account = String(item.assignedToAccount || '').toLowerCase();
    const name = nameOfAccount(item.assignedToAccount) || item.assignedTo || '未指派';
    const slot = account || 'name:' + name;
    const hit = map.get(slot) || { name, account, count: 0 };
    hit.count += 1;
    map.set(slot, hit);
    return map;
  }, new Map())
  .values()]
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  .slice(0, 8);

const iterationBars = iterationsDoing
  .map((execution) => {
    const id = Number(execution.id);
    return {
      id,
      name: String(execution.name || ''),
      projectName: projectNames.get(Number(execution.project || execution.projectId)) || '',
      delayed: Boolean(execution.end && String(execution.end).slice(0, 10) < todayKey),
      stories: openStories.filter((item) => (item.iterations || []).some((entry) => Number(entry.id) === id)).length,
      bugs: openBugs.filter((item) => Number(item.executionId) === id).length,
      tasks: openTasks.filter((item) => Number(item.executionId) === id).length,
    };
  })
  .sort((a, b) => b.stories + b.bugs + b.tasks - (a.stories + a.bugs + a.tasks));

const memberMap = new Map();
const bump = (name, key, account) => {
  let label = String(name || '').trim();
  let acc = String(account || '').trim().toLowerCase();
  if (!label || label.toLowerCase() === 'closed' || label.toLowerCase() === 'system') {
    label = '未指派';
    acc = '';
  }
  const slot = acc || 'name:' + label;
  if (!memberMap.has(slot)) memberMap.set(slot, { name: label, account: acc, stories: 0, bugs: 0, tasks: 0 });
  memberMap.get(slot)[key] += 1;
};
for (const item of openStories) bump(item.assigneeName || nameOfAccount(item.assigneeAccount), 'stories', item.assigneeAccount);
for (const item of openBugs) bump(item.assignedTo || nameOfAccount(item.assignedToAccount), 'bugs', item.assignedToAccount);
for (const item of openTasks) bump(item.assignedTo || item.assignedToAccount, 'tasks', item.assignedToAccount);
const memberBars = [...memberMap.values()]
  .sort((a, b) => b.tasks + b.stories + b.bugs - (a.tasks + a.stories + a.bugs) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  .slice(0, 10);

// 上周燃尽：每天结束时还剩多少未关闭的研发需求 / BUG / 任务。
const burnDown = buildBurnRange({ stories, tasks, bugs, from: weekFrom, to: weekTo });

return {
  isTop: true,
  role,
  me,
  today: todayKey,
  weekday: today.getDay(),
  week: {
    from: weekFrom,
    to: weekTo,
    iterationsDoing: iterationsDoing.length,
    iterationsDelayed: iterationsDelayed.length,
    delayedIterationNames: iterationsDelayed.map((item) => String(item.name || '')).slice(0, 5),
    storiesClosed: countClosedStories(weekFrom, weekTo),
    bugsClosed: countClosedBugs(weekFrom, weekTo),
    tasksDone: countDoneTasks(weekFrom, weekTo),
    created: countCreated(weekFrom, weekTo),
    tasksDelayed: delayedTasks.length,
    delayedOwners: delayedOwners.slice(0, 6),
  },
  day: {
    from: yesterdayKey,
    to: yesterdayKey,
    storiesClosed: countClosedStories(yesterdayKey, yesterdayKey),
    bugsClosed: countClosedBugs(yesterdayKey, yesterdayKey),
    tasksDone: countDoneTasks(yesterdayKey, yesterdayKey),
    created: countCreated(yesterdayKey, yesterdayKey),
    me: {
      solved: mySolvedYesterday.length,
      solvedTitles: mySolvedYesterday.slice(0, 3).map((item) => item.title || ''),
      pending: myPending.length,
      pendingToday: myPendingToday.length,
      overdue: myOverdue.length,
      solvedToday: mySolvedToday.length,
      openBugs: myOpenBugs.length,
      openStories: myOpenStories.length,
    },
    members: dayMembers,
  },
  thisWeek: {
    from: thisWeekFrom,
    to: thisWeekTo,
    storiesClosed: countClosedStories(thisWeekFrom, thisWeekTo),
    bugsClosed: countClosedBugs(thisWeekFrom, thisWeekTo),
    tasksDone: countDoneTasks(thisWeekFrom, thisWeekTo),
    created: countCreated(thisWeekFrom, thisWeekTo),
  },
  thisMonth: {
    from: monthFrom,
    to: todayKey,
    label: monthFrom.slice(0, 7),
    storiesClosed: countClosedStories(monthFrom, todayKey),
    bugsClosed: countClosedBugs(monthFrom, todayKey),
    tasksDone: countDoneTasks(monthFrom, todayKey),
    created: countCreated(monthFrom, todayKey),
  },
  lastMonth: {
    from: lastMonthFrom,
    to: lastMonthTo,
    label: lastMonthFrom.slice(0, 7),
    storiesClosed: countClosedStories(lastMonthFrom, lastMonthTo),
    bugsClosed: countClosedBugs(lastMonthFrom, lastMonthTo),
    tasksDone: countDoneTasks(lastMonthFrom, lastMonthTo),
    created: countCreated(lastMonthFrom, lastMonthTo),
  },
  iterationBars,
  memberBars,
  burnDown,
  // 团队当前还没完成的量（今天待完成）
  teamToday: {
    openStories: stories.filter((item) => isDevStory(item) && item.status !== 'closed').length,
    openBugs: bugs.filter((item) => item.status !== 'closed' && item.status !== 'resolved').length,
    openTasks: tasks.filter((item) => item.status === 'wait' || item.status === 'doing').length,
  },
  // 展示口径：每月最后一个工作日=本月，第一个工作日=上月，周一=上周，周日=本周，其余=昨天 + 今天待办。
  mode,
  firstWorkday: firstWorkdayKey,
  lastWorkday: lastWorkdayKey,
  // 老客户端只看这个字段：周一算周报。
  weekly: today.getDay() === 1,
  updatedAt: Date.now(),
};
}
