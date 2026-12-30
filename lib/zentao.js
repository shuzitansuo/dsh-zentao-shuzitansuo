// ZenTao 16.x HTML adapter (session login + PATH_INFO pages + form posts).
// No external deps; runs in the DSH Host (Node >= 18).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const viewPath = (module, param, id) =>
  `/index.php?m=${module}&f=view&${param}=${encodeURIComponent(String(id == null ? '' : id))}`;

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

/** Pull a JSON array/object out of the JS blob embedded in ZenTao's dtable attribute. */
function extractJsonValue(text, key, openChar, closeChar) {
  const marker = '"' + key + '":';
  const keyIndex = text.indexOf(marker);
  if (keyIndex < 0) return null;
  const start = text.indexOf(openChar, keyIndex + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch (error) {
          return null;
        }
      }
    }
  }
  return null;
}

/** ZenTao 22.x table pages embed their rows in zui-create-dtable as an HTML-escaped JS object. */
function parseDtable(html) {
  const match = String(html || '').match(/zui-create-dtable=(["'])([\s\S]*?)\1/i);
  if (!match) return { rows: [], userMap: {} };
  const decoded = decodeEntities(match[2]);
  const rows = extractJsonValue(decoded, 'data', '[', ']');
  const userMap = extractJsonValue(decoded, 'userMap', '{', '}');
  return {
    rows: Array.isArray(rows) ? rows : [],
    userMap: userMap && typeof userMap === 'object' ? userMap : {},
  };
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
const BUG_STATUS_TEXT = { active: '激活', confirmed: '激活', resolved: '已解决', closed: '已关闭', delay: '已延期' };
const BUG_RESOLUTION_TEXT = {
  fixed: '已解决',
  bydesign: '设计如此',
  duplicate: '重复BUG',
  external: '外部原因',
  notrepro: '无法重现',
  postponed: '延期处理',
  willnotfix: '不予解决',
};
const EXEC_STATUS_TEXT = { wait: '未开始', doing: '进行中', suspended: '已挂起', closed: '已关闭' };
const PROJECT_STATUS_TEXT = { wait: '未开始', doing: '进行中', suspended: '已挂起', closed: '已关闭', done: '已完成' };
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
    // 删除成功后记住任务 ID，防止并发中的旧请求/缓存把任务又带回来。
    this.deletedTaskIds = new Set();
    // 盘上缓存：重启后不必再把每个迭代的任务重拉一遍（慢服务器上 23 个迭代 ≈ 十几秒）。
    this.taskCacheFile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'zentao', 'task-cache.json');
    this.execCacheFile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'zentao', 'exec-cache.json');
    this.projectsCacheFile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'zentao', 'projects-cache.json');
    this.projectStatsCache = null;
    try {
      const parsedProjects = JSON.parse(readFileSync(this.projectsCacheFile, 'utf8'));
      if (
        parsedProjects &&
        parsedProjects.v === 10 &&
        Array.isArray(parsedProjects.value) &&
        parsedProjects.value.length &&
        parsedProjects.value.every(
          (project) =>
            project &&
            Object.prototype.hasOwnProperty.call(project, 'hasProduct') &&
            Object.prototype.hasOwnProperty.call(project, 'progress') &&
            Object.prototype.hasOwnProperty.call(project, 'storyCount') &&
            Object.prototype.hasOwnProperty.call(project, 'begin') &&
            Object.prototype.hasOwnProperty.call(project, 'end') &&
            Object.prototype.hasOwnProperty.call(project, 'delayed') &&
            Array.isArray(project.links),
        )
      ) {
        this.projectsCache = { at: Date.now(), value: parsedProjects.value };
      }
    } catch (error) {
      /* ignore */
    }
    this.#loadTaskCache();
    this.#loadExecCache();
    this.accountMapCache = null;
    this.memberAccessCache = null;
    this.memberAccessInflight = null;
    this.avatarCache = new Map();
    this.rolesCache = null;
    this.deptsCache = null;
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
    this.execRestInflight = null;
    this.execAllInflight = null;
    this.testtasksCache = null;
    this.testtasksInflight = null;
    this.rosterCache = null;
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
    this.deletedTaskIds.clear();
    this.moduleCache.clear();
    this.userAccountCache.clear();
    this.memberAccessCache = null;
    this.memberAccessInflight = null;
    this.avatarCache.clear();
    this.rolesCache = null;
    this.deptsCache = null;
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

  /** 上游是否整体不可用：返回错误文案（可用时返回空串）。 */
  async upstreamReason() {
    try {
      const res = await this.request('/api.php/v1/projects?limit=1');
      if (res.status >= 500) return '禅道服务不可用（HTTP ' + res.status + '）';
      return '';
    } catch (error) {
      return error && error.code === 'ZT_UNAVAILABLE' ? error.message : '';
    }
  }

  async request(path, init = {}) {
    const url = path.startsWith('http') ? path : this.baseUrl + path;
    // 新版禅道把所有 *.html 路由 302 到 index.php?m=…&f=…，只读 GET 必须跟随重定向，
    // 否则页面内容为空（列表/详情全靠抓 HTML）。写操作仍用 manual，便于识别「跳回登录页」。
    const method = String(init.method || 'GET').toUpperCase();
    const redirectMode = method === 'GET' ? 'follow' : 'manual';
    // 禅道跑在单机 PHP 上，偶发 502/连接重置；只读 GET 重试一次，写操作不重试（避免重复提交）。
    const idempotent = method === 'GET' || method === 'HEAD';
    const maxAttempts = idempotent ? 2 : 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(url, {
          redirect: redirectMode,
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
        // 网关/上游整体不可用（常见于 "no available server" 或 502/503），
        // 这类错误不能当成「空数据」：否则会把缓存和界面都刷成空的。
        if (res.status >= 500 && /no available server|bad gateway|service unavailable|<title>50[234]/i.test(text)) {
          throw new ZenTaoError('禅道服务不可用（HTTP ' + res.status + ' ' + (text.trim().slice(0, 40) || '服务异常') + '）', 'ZT_UNAVAILABLE');
        }
        // 5xx 且还有重试机会时退避重试（例如 PHP-FPM 瞬时打满）
        if (idempotent && res.status >= 500 && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        return { status: res.status, location: res.headers.get('location'), text, headers: res.headers };
      } catch (error) {
        lastError = error;
        if (!idempotent || attempt >= maxAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('请求禅道失败');
  }

  async login(force = false) {
    if (!force && this.loggedInAt && Date.now() - this.loggedInAt < 30 * 60 * 1000) return;
    if (this.loggingIn) return this.loggingIn;
    this.loggingIn = (async () => {
      this.cookies.clear();
      // 新版本禅道的登录页是 index.php?m=user&f=login（旧地址是 user-login.html），
      // 这里按「先拿页面 → 解析 verifyRand → 提交表单」的顺序兼容两种入口。
      const entry = await this.request('/index.php?m=user&f=login', {
        headers: { Accept: 'text/html,application/xhtml+xml' },
      }).catch(() => null);
      let html = (entry && entry.text) || '';
      if (!html) {
        const legacy = await this.request('/user-login.html').catch(() => null);
        html = (legacy && legacy.text) || '';
      }
      let rand = '';
      const randMatch =
        html.match(/name=["']verifyRand["'][^>]*value=["']([^"']*)["']/i) ||
        html.match(/id=["']verifyRand["'][^>]*value=["']([^"']*)["']/i);
      if (randMatch) rand = randMatch[1];
      if (!rand) {
        const rnd = await this.request('/user-refreshRandom.html', {
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        }).catch(() => null);
        const text = rnd ? String(rnd.text || '').trim() : '';
        if (/^\d+$/.test(text)) rand = text;
      }
      const actionMatch = html.match(/<form[^>]+action=["']([^"']+)["']/i);
      const action = actionMatch
        ? decodeEntities(actionMatch[1])
        : '/index.php?m=user&f=login';
      const fields = {
        account: this.account,
        password: this.password,
        passwordStrength: '1',
        referer: '/',
        keepLogin: '0',
        captcha: '',
      };
      // 新版禅道不再需要 verifyRand，空值反而可能被判失败，所以有值才带。
      if (rand) fields.verifyRand = rand;
      const body = new URLSearchParams(fields);
      const res = await this.request(action, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: this.baseUrl + '/',
          Origin: this.baseUrl,
          Accept: 'application/json, text/html;q=0.9',
        },
        body: body.toString(),
      });
      let ok = false;
      try {
        ok = JSON.parse(res.text).result === 'success';
      } catch {
        ok = false;
      }
      if (!ok) {
        // 部分版本直接 302 回首页，用「我的地盘」是否还会弹登录页来判断。
        const probe = await this.request('/index.php?m=my&f=index').catch(() => null);
        const text = probe ? String(probe.text || '') : '';
        ok = Boolean(text) && !/id=["']loginForm["']/i.test(text) && !/用户登录/.test(text);
      }
      if (!ok) {
        const raw = String(res.text || '');
        if (/尝试次数太多|解锁|10 ?分钟/.test(raw)) {
          throw new ZenTaoError('禅道账号被临时锁定（密码尝试次数过多），请 10 分钟后再试', 'ZT_LOCKED');
        }
        throw new ZenTaoError('禅道登录失败，请检查账号或密码', 'ZT_LOGIN');
      }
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

  async post(path, form, refererPath) {
    await this.login();
    const body = form instanceof URLSearchParams ? form : toForm(form);
    const referer = refererPath ? new URL(refererPath, this.baseUrl).toString() : this.baseUrl + '/';
    const send = () =>
      this.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: referer,
          Origin: this.baseUrl,
          Accept: 'application/json, text/javascript, */*; q=0.01',
        },
        body: body.toString(),
      });
    let res = await send();
    if (this.#isLoginRedirect(res) || /登录已超时|请重新登[录入]/.test(res.text.slice(0, 400))) {
      // 22.x 的会话超时会以 JSON 形式返回，需要再登一次重发
      await this.login(true);
      res = await send();
    }
    return res;
  }

  #isLoginRedirect(res) {
    if (/user-login|user-deny/.test(res.location || '')) return true;
    if (/self\.location='\/user-login/.test(res.text.slice(0, 200))) return true;
    // 跟随重定向之后没有 location，只能看落在登录页：页面里带登录表单/账号输入框。
    const head = res.text.slice(0, 6000);
    return /id=["']loginForm["']/.test(head) && /name=["']account["']/.test(head);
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

  /** 表单写操作前重新建立网页会话（REST 调用会让会话失效），再取页面。 */
  async #freshPage(path) {
    await this.login(true).catch(() => null);
    return this.#page(path);
  }

  async #page(path) {
    const res = await this.get(path);
    if (this.#isLoginRedirect(res)) throw new ZenTaoError('禅道会话已失效', 'ZT_AUTH');
    if (/user-deny/.test(res.text.slice(0, 300))) throw new ZenTaoError('没有权限访问该禅道页面', 'ZT_DENIED');
    return res.text;
  }

  /** Projects visible to the signed-in account. */
  async projects(force = false) {
    const cached = this.projectsCache;
    if (!force && cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value;
    const value = await this.#projectsUncached();
    this.projectsCache = { at: Date.now(), value };
    try {
      mkdirSync(join(this.projectsCacheFile, '..'), { recursive: true });
      writeFileSync(this.projectsCacheFile, JSON.stringify({ v: 10, at: Date.now(), value }));
    } catch (error) {
      /* ignore */
    }
    return value;
  }

  /** 项目状态变更后清掉项目缓存（内存 + 磁盘），否则树要等 10 分钟才刷新。 */
  #invalidateProjectsCache() {
    this.projectsCache = null;
    try {
      rmSync(this.projectsCacheFile, { force: true });
    } catch (error) {
      /* ignore */
    }
  }

  /** 迭代状态变更后清掉迭代缓存（内存 + 磁盘）。 */
  #invalidateExecCache() {
    this.execCache = null;
    this.execRestCache = null;
    try {
      rmSync(this.execCacheFile, { force: true });
    } catch (error) {
      /* ignore */
    }
  }

  async #projectsUncached() {
    // 禅道 22.7 起不再提供 project-browse-*.html 旧链接，优先走 REST；
    // 老版本没有 REST 权限时再回退到页面抓取。
    const viaRest = async () => {
      const now = new Date();
      const today =
        now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
      const out = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await this.#apiRequest('GET', 'projects?limit=100&page=' + page).catch(() => null);
        const rows = Array.isArray(data && data.projects) ? data.projects : [];
        for (const row of rows) {
          const id = Number(row && row.id);
          if (!id) continue;
          const projectEnd = typeof row.end === 'string' ? row.end.slice(0, 10) : '';
          const endDate = /^\d{4}-\d{2}-\d{2}$/.test(projectEnd) ? projectEnd : '';
          const delayed =
            row.delayed === true ||
            row.status === 'delayed' ||
            (row.status === 'doing' && !!endDate && endDate < today);
          out.push({
            id,
            name: decodeHtmlEntities(row.name || ''),
            status: row.status || '',
            statusText: PROJECT_STATUS_TEXT[row.status] || row.status || '',
            pm:
              (typeof row.PMName === 'string' && row.PMName) ||
              (row.PM && (row.PM.realname || row.PM.account)) ||
              (typeof row.PM === 'string' ? row.PM : '') ||
              (row.openedBy && (row.openedBy.realname || row.openedBy.account)) ||
              (typeof row.openedBy === 'string' ? row.openedBy : '') ||
              '',
            pmAccount:
              (typeof row.PM === 'string' ? row.PM : (row.PM && row.PM.account) || '') ||
              (row.openedBy && row.openedBy.account) ||
              (typeof row.openedBy === 'string' ? row.openedBy : '') ||
              '',
            teamMembers: Array.isArray(row.teamMembers)
              ? row.teamMembers
                  .map((item) => (typeof item === 'string' ? item : item && (item.account || item.value)) || '')
                  .filter(Boolean)
              : [],
            // ZenTao 用 hasProduct 区分产品型项目（1）和项目型项目（0）。
            hasProduct: Number(row.hasProduct) === 0 ? 0 : 1,
            progress: Number.isFinite(Number(row.progress)) ? Number(row.progress) : null,
            storyCount: Number.isFinite(Number(row.storyCount)) ? Number(row.storyCount) : null,
            begin: typeof row.begin === 'string' ? row.begin.slice(0, 10) : '',
            end: endDate,
            delayed,
            links: extractProjectLinks(row.desc),
            feishuUrl: extractFeishuUrl(row.desc),
            matrixUrl: extractMatrixUrl(row.desc),
          });
        }
        const total = Number(data && data.total) || 0;
        if (!rows.length || out.length >= total) break;
      }
      return out;
    };
    const rest = await viaRest().catch(() => []);
    if (rest.length) return rest;
    let html = '';
    try {
      html = await this.#page('/project-browse-0-all.html');
    } catch (error) {
      html = '';
    }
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
        pmAccount: '',
        teamMembers: [],
        // 旧版页面没有类型字段，默认按产品型项目展示。
        hasProduct: 1,
        progress: null,
        storyCount: null,
        begin: '',
        end: '',
        delayed: false,
        links: [],
        feishuUrl: '',
        matrixUrl: '',
      });
    }
    return out;
  }

  /**
   * BI 项目卡片上的「总进度 / 需求 / 任务 / Bug」概况。
   * 口径与禅道项目详情页一致：进度和需求数取项目接口，Bug 数取项目维度总数，
   * 任务数按该项目所有迭代的任务总数求和。
   */
  async projectStats(force = false) {
    const ttl = 10 * 60 * 1000;
    if (!force && this.projectStatsCache && Date.now() - this.projectStatsCache.at < ttl) {
      return this.projectStatsCache.value;
    }
    const projects = await this.projects(force);
    const executions = await this.allExecutions().catch(() => []);
    const taskCounts = new Map();
    const bugCounts = new Map();
    const jobs = [];
    for (const execution of executions) {
      if (execution && execution.id) {
        jobs.push({ kind: 'task', id: Number(execution.id), projectId: Number(execution.projectId) || 0 });
      }
    }
    for (const project of projects) {
      if (project && project.id) {
        jobs.push({ kind: 'bug', id: Number(project.id), projectId: Number(project.id) });
      }
    }
    let cursor = 0;
    const worker = async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor];
        cursor += 1;
        try {
          const path =
            job.kind === 'task'
              ? `executions/${job.id}/tasks?limit=1`
              : `projects/${job.id}/bugs?limit=1`;
          const data = await this.#apiRequest('GET', path);
          const total = Number(data && data.total);
          if (!Number.isFinite(total)) continue;
          const map = job.kind === 'task' ? taskCounts : bugCounts;
          const key = String(job.projectId);
          map.set(key, (map.get(key) || 0) + total);
        } catch (error) {
          /* 单个项目/迭代失败时保留 undefined，由界面显示占位 */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, Math.max(1, jobs.length)) }, () => worker()));
    const items = projects.map((project) => {
      const key = String(project.id);
      const progress = Number(project.progress);
      const storyCount = Number(project.storyCount);
      return {
        projectId: project.id,
        progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : null,
        storyCount: Number.isFinite(storyCount) ? storyCount : null,
        taskCount: taskCounts.has(key) ? taskCounts.get(key) : null,
        bugCount: bugCounts.has(key) ? bugCounts.get(key) : null,
      };
    });
    const value = { items, updatedAt: Date.now() };
    this.projectStatsCache = { at: Date.now(), value };
    return value;
  }

  /** 分页拉全部迭代（REST /executions 默认 20 条且忽略过滤参数）。 */
  async #fetchAllExecutions(force = false) {
    const cached = this.execRestCache;
    if (!force && cached && Date.now() - cached.at < 60 * 1000) return cached.value;
    // 同一波冷启动里多个接口会同时要全量迭代：合并成一次请求，避免 4 个页面/8 个 worker
    // 各自重复拉一遍 executions?limit=100。
    if (this.execRestInflight && !force) return this.execRestInflight;
    const pending = (async () => {
      const out = [];
      for (let page = 1; page <= 20; page += 1) {
        const data = await this.#apiRequest('GET', 'executions?limit=100&page=' + page).catch(() => null);
        const rows = Array.isArray(data && data.executions) ? data.executions : [];
        for (const row of rows) if (row && row.id) out.push(row);
        const total = Number(data && data.total) || 0;
        // 有的版本不返回 total，按「本页不足 limit」判断结束，避免空转 20 次
        if (!rows.length || rows.length < 100 || (total && out.length >= total)) break;
      }
      // 服务器临时不可用（503 / 超时）时这一轮会拿到空数组：绝不能把空结果盖到缓存上，
      // 否则「迭代列表加载不出来」会一直持续到进程重启。
      if (!out.length && cached && Array.isArray(cached.value) && cached.value.length) {
        return cached.value;
      }
      if (out.length) {
        this.execRestCache = { at: Date.now(), value: out };
        this.#saveExecCache(out);
      }
      return out;
    })().finally(() => {
      if (this.execRestInflight === pending) this.execRestInflight = null;
    });
    this.execRestInflight = pending;
    return this.execRestInflight;
  }

  /** Executions (iterations) of one project. */
  async executions(projectId, force = false) {
    const id = Number(projectId) || 0;
    const viaRest = async () => {
      const rows = await this.#fetchAllExecutions(force);
      return rows.filter((row) => Number(row && (row.project || row.projectId)) === id).map((row) => ({
        id: Number(row && row.id) || 0,
        name: decodeHtmlEntities(row.name || ''),
        status: row.status || '',
        statusText: EXEC_STATUS_TEXT[row.status] || row.status || '',
        projectId: Number(row && row.project) || id,
      })).filter((row) => row.id && row.name);
    };
    const rest = await viaRest().catch(() => []);
    // 22.x：project-execution-all 页面已下线，只用 REST（老版本 REST 失败时返回空）
    return rest;
  }

  /**
   * 全部迭代（含已关闭）。
   * REST `/executions` 默认只返回 20 条，老迭代会被静默丢掉（任务/需求统计因此少算），
   * 所以这里以「项目 → 该项目迭代页」为主，再用 REST 结果补齐兜底。
   */
  async allExecutions() {
    const cached = this.execCache;
    if (cached && Date.now() - cached.at < 60 * 1000) return cached.value;
    if (this.execAllInflight) return this.execAllInflight;
    this.execAllInflight = (async () => {
      // 全量迭代本来就在 #fetchAllExecutions 里一次拉齐（带 60 秒缓存），
      // 之前对 20 个项目逐个调 executions() 只是把同一份结果过滤 20 遍，
      // 冷启动还会并发触发多次重复请求，这里直接一次拿完再整理字段。
      const rows = await this.#fetchAllExecutions().catch(() => []);
      const value = rows
        .filter((row) => row && row.id && row.name)
        .map((row) => ({
          id: Number(row.id) || 0,
          name: decodeHtmlEntities(row.name || ''),
          code: row.code || '',
          status: row.status || '',
          statusText: EXEC_STATUS_TEXT[row.status] || row.status || '',
          begin: row.begin || '',
          end: row.end || '',
          deleted: row.deleted || '',
          projectId: Number(row.project || row.projectId) || 0,
          project: Number(row.project || row.projectId) || 0,
        }))
        .filter((row) => row.id && row.name);
      if (!value.length) return cached ? cached.value : [];
      this.execCache = { at: Date.now(), value };
      return value;
    })().finally(() => {
      this.execAllInflight = null;
    });
    return this.execAllInflight;
  }

  /**
   * 团队名册：进行中/未开始迭代的团队成员合集（用于「任务总览」把 0 任务的成员也显示出来）。
   * 迭代团队页一次 60ms 左右，按 4 并发抓，结果缓存 10 分钟。
   */
  async teamRoster(executions, force = false) {
    if (!force) {
      const cached = this.rosterCache;
      if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value;
    }
    const active = (executions || []).filter((item) => item && (item.status === 'doing' || item.status === 'wait'));
    const map = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < active.length) {
        const execution = active[cursor];
        cursor += 1;
        try {
          const rows = await this.executionMembers(execution.id);
          for (const user of rows || []) {
            const account = String(user && user.value ? user.value : '').trim();
            const label = String(user && user.label ? user.label : account).trim();
            if (!account || account === 'closed') continue;
            if (!map.has(account)) map.set(account, { account, label: label || account });
          }
        } catch (error) {
          /* 单个迭代失败不影响名册 */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, active.length)) }, () => worker()));
    // 把禅道里的全部系统用户并入名册，刚创建、还没有任何任务的同事也能显示卡片。
    try {
      const accounts = await this.#accountNames(force);
      for (const [account, label] of accounts.entries()) {
        if (!account || account === 'closed') continue;
        if (!map.has(account)) map.set(account, { account, label: label || account });
      }
    } catch (error) {
      /* 用户列表读取失败时保留迭代团队成员 */
    }
    const value = [...map.values()];
    this.rosterCache = { at: Date.now(), value };
    return value;
  }

  /**
   * Member board profile map: account -> { role, deptId }.
   * The REST users endpoint returns stale/empty dept values for some accounts;
   * the company organization page embeds the authoritative user table
   * (account, role, dept). Parse that first, falling back to per-user REST
   * only for accounts not covered by the page. Cache the result 10 minutes.
   */
  async teamRoles(force = false) {
    const now = Date.now();
    const hit = this.rolesCache;
    if (!force && hit && now - hit.at < 10 * 60 * 1000) return hit.value;
    const map = new Map();
    let pageProfiles = new Map();
    try {
      const html = await this.#page('/index.php?m=company&f=browse');
      pageProfiles = parseCompanyUserProfiles(html);
      for (const [account, profile] of pageProfiles) map.set(account, profile);
    } catch (error) {
      /* company 页面无权限时继续走单用户接口 */
    }
    let accounts = new Map();
    try {
      accounts = await this.#accountNames(force);
    } catch (error) {
      accounts = new Map();
    }
    const list = [...accounts.keys()].map((account) => String(account || '').trim().toLowerCase()).filter(Boolean);
    // 头像改为按需读取（见 userAvatar），这里只补查公司页面缺少角色的账号，
    // 避免打开成员看板时对所有成员逐个请求 users/{account}。
    const missing = list.filter((account) => {
      const profile = map.get(account);
      return !profile || !profile.role;
    });
    let cursor = 0;
    const worker = async () => {
      while (cursor < missing.length) {
        const account = missing[cursor];
        cursor += 1;
        try {
          const data = await this.#apiRequest('GET', `users/${encodeURIComponent(account)}`);
          const role = String((data && data.role) || '').trim();
          const deptId = Number(data && data.dept) || 0;
          const avatar = String((data && data.avatar) || '').trim();
          const existing = map.get(account) || null;
          if (existing) {
            map.set(account, {
              role: existing.role || role,
              deptId: pageProfiles.has(account) ? existing.deptId : (existing.deptId || deptId),
              avatar: existing.avatar || avatar,
            });
          } else if (role || deptId || avatar) {
            map.set(account, { role, deptId, avatar });
          }
        } catch (error) {
          /* 单个用户角色读取失败不影响其他成员 */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, missing.length)) }, () => worker()));
    if (map.size) this.rolesCache = { at: now, value: map };
    return map.size ? map : (hit ? hit.value : map);
  }

  /** 权限访问判断（成员看板/高风险聚合前置）：只读「我的档案」权限分组，5 分钟缓存。 */
  async memberAccess(force = false) {
    const now = Date.now();
    const hit = this.memberAccessCache;
    if (!force && hit && now - hit.at < 5 * 60 * 1000) return hit.value;
    const disk = this.taskCache.get('member-access');
    if (
      !force &&
      disk &&
      disk.value &&
      typeof disk.value.isTop === 'boolean' &&
      now - Number(disk.at || 0) < 5 * 60 * 1000
    ) {
      this.memberAccessCache = { at: Number(disk.at), value: disk.value };
      return disk.value;
    }
    if (this.memberAccessInflight) return this.memberAccessInflight;
    this.memberAccessInflight = (async () => {
      const permissionHtml = await this.#page('/index.php?m=my&f=profile').catch(() => '');
      const groups = parseProfilePermissions(permissionHtml);
      const value = { isTop: groups.includes('高层管理'), groups };
      this.memberAccessCache = { at: Date.now(), value };
      this.taskCache.set('member-access', { at: Date.now(), value });
      this.#saveTaskCache();
      return value;
    })().finally(() => {
      this.memberAccessInflight = null;
    });
    return this.memberAccessInflight;
  }

  /** 单成员头像按需读取（10 分钟缓存），供 member-avatar 代理使用。 */
  async userAvatar(account) {
    const key = String(account || '').trim().toLowerCase();
    if (!key) return '';
    const hit = this.avatarCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value;
    try {
      const data = await this.#apiRequest('GET', `users/${encodeURIComponent(key)}`);
      const avatar = String((data && data.avatar) || '').trim();
      this.avatarCache.set(key, { at: Date.now(), value: avatar });
      return avatar;
    } catch (error) {
      return '';
    }
  }

  /** ZenTao department map: department id -> department name. */
  async teamDepartments(force = false) {
    const now = Date.now();
    const hit = this.deptsCache;
    if (!force && hit && now - hit.at < 10 * 60 * 1000) return hit.value;
    try {
      const list = await this.#apiRequest('GET', 'departments');
      const map = new Map();
      (Array.isArray(list) ? list : []).forEach((dept) => {
        const id = Number(dept && dept.id) || 0;
        const name = String((dept && dept.name) || '').trim();
        if (id && name) map.set(id, name);
      });
      if (map.size) this.deptsCache = { at: now, value: map };
      return map.size ? map : (hit ? hit.value : map);
    } catch (error) {
      return hit ? hit.value : new Map();
    }
  }

  /** Stories linked to an execution. */
  /** Fill moduleName from the entity detail page, cached per item for 10 minutes. */
  #loadExecCache() {
    try {
      const parsed = JSON.parse(readFileSync(this.execCacheFile, 'utf8'));
      if (parsed && Array.isArray(parsed.value) && parsed.value.length) {
        this.execRestCache = { at: Date.now(), value: parsed.value };
      }
    } catch (error) {
      /* 没有缓存就跳过 */
    }
  }

  #saveExecCache(value) {
    try {
      mkdirSync(join(this.execCacheFile, '..'), { recursive: true });
      writeFileSync(this.execCacheFile, JSON.stringify({ at: Date.now(), value }));
    } catch (error) {
      /* 忽略写盘失败 */
    }
  }

  #loadTaskCache() {
    try {
      const raw = readFileSync(this.taskCacheFile, 'utf8');
      const parsed = JSON.parse(raw);
      // 旧版本快照可能包含已删除任务，直接丢弃，等新版本重新拉取。
      if (!parsed || parsed.version !== 3 || !parsed.entries) return;
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || !entry.at || (entry.value == null && entry.value !== 0)) continue;
        if (now - entry.at > 7 * 24 * 60 * 60 * 1000) continue;
        // 视为「刚取过」：重启后先用盘上数据秒开，随后后台刷新替换。
        this.taskCache.set(key, { at: Date.now(), value: entry.value });
      }
    } catch (error) {
      /* 没有缓存文件就跳过 */
    }
  }

  #saveTaskCache() {
    try {
      const out = {};
      for (const [key, entry] of this.taskCache.entries()) {
        const keep = key.startsWith('team-exec:') || key.startsWith('team-story-exec:')
          || key.startsWith('team-bug-exec:') || key === 'team-stories-all' || key === 'team-bugs-all';
        if (!keep) continue;
        out[key] = { at: entry.at, value: entry.value };
      }
      mkdirSync(join(this.taskCacheFile, '..'), { recursive: true });
      writeFileSync(this.taskCacheFile, JSON.stringify({ version: 3, entries: out }));
    } catch (error) {
      /* 写不进去不影响主流程 */
    }
  }

  async #enrichModules(kind, items) {
    const pending = (items || []).filter((item) => item && item.id && !item.moduleName);
    if (!pending.length) return;
    const cache = this.moduleCache;
    // 22.x 的详情页全部 302 到首页，逐个抓模块名只会白等（每条 ≈1 秒）。
    // 这里改成「只用已知缓存」，缺失的留空；列表先秒出，不再为了模块名阻塞。
    for (const item of pending) {
      const hit = cache.get(kind + ':' + item.id);
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) item.moduleName = hit.name;
    }
    return;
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
          const html = await this.#page(kind === 'bug' ? `${viewPath('bug', 'bugID', item.id)}` : `${viewPath('story', 'storyID', item.id)}`);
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
    const id = Number(executionId) || 0;
    const viaRest = async () => {
      const out = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await this.#apiRequest('GET', `executions/${id}/stories?limit=100&page=${page}`).catch(() => null);
        const rows = Array.isArray(data && data.stories) ? data.stories : [];
        for (const row of rows) {
          if (!row || !row.id) continue;
          if (row.deleted === true || row.deleted === '1') continue;
          out.push({
            id: Number(row.id),
            type: String(row.type || 'story') === 'requirement' ? 'requirement' : 'story',
            title: decodeHtmlEntities(row.title || row.name || ''),
            moduleId: 0,
            moduleName: '',
            priority: row.pri != null ? String(row.pri) : '',
            assignedTo: (row.assignedTo && (row.assignedTo.realname || row.assignedTo.account)) || '',
            assignedToAccount: typeof row.assignedTo === 'string' ? row.assignedTo : (row.assignedTo && row.assignedTo.account) || '',
            status: row.status || '',
            statusText: STORY_STATUS_TEXT[row.status] || row.status || '',
            stage: row.stage || '',
            stageText: STORY_STAGE_TEXT[row.stage] || row.stage || '',
            estimate: Number(row.estimate) || 0,
            closedDate: localDateKey(row.closedDate),
            openedDate: localDateKey(row.openedDate),
            url: `${viewPath('story', 'storyID', row.id)}`,
          });
        }
        const total = Number(data && data.total) || 0;
        if (!rows.length || out.length >= total) break;
      }
      return out;
    };
    const rest = await viaRest().catch(() => []);
    if (rest.length) return rest;
    // 22.x：需求挂在项目/产品维度，迭代里没绑需求时回退到项目需求
    const execution = (await this.allExecutions().catch(() => [])).find((item) => Number(item.id) === id);
    const projectId = Number(execution && (execution.project || execution.projectId)) || 0;
    if (projectId) {
      const projectStories = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await this.#apiRequest('GET', `projects/${projectId}/stories?limit=100&page=${page}`).catch(() => null);
        const rows = Array.isArray(data && data.stories) ? data.stories : [];
        for (const row of rows) {
          if (!row || !row.id) continue;
          if (row.deleted === true || row.deleted === '1') continue;
          projectStories.push({
            id: Number(row.id),
            type: String(row.type || 'story') === 'requirement' ? 'requirement' : 'story',
            title: decodeHtmlEntities(row.title || ''),
            moduleId: 0,
            moduleName: '',
            priority: row.pri != null ? String(row.pri) : '',
            assignedTo: (row.assignedTo && (row.assignedTo.realname || row.assignedTo.account)) || '',
            assignedToAccount: typeof row.assignedTo === 'string' ? row.assignedTo : (row.assignedTo && row.assignedTo.account) || '',
            status: row.status || '',
            statusText: STORY_STATUS_TEXT[row.status] || row.status || '',
            stage: row.stage || '',
            stageText: STORY_STAGE_TEXT[row.stage] || row.stage || '',
            estimate: Number(row.estimate) || 0,
            closedDate: localDateKey(row.closedDate),
            openedDate: localDateKey(row.openedDate),
            url: `${viewPath('story', 'storyID', row.id)}`,
          });
        }
        const total = Number(data && data.total) || 0;
        if (!rows.length || projectStories.length >= total) break;
      }
      if (projectStories.length) return projectStories;
    }
    let html = '';
    try {
      html = await this.#page(`/execution-story-${id}.html`);
    } catch (error) {
      return [];
    }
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
        stageText: stageCell ? stageCell.text.trim() : '',
        url: `${viewPath('story', 'storyID', row.id)}`,
      });
    }
    await this.#enrichModules('story', out);
    return out;
  }

  /** Bugs linked to an execution. */
  async bugs(executionId) {
    const id = Number(executionId) || 0;
    const viaRest = async () => {
      const out = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await this.#apiRequest('GET', `executions/${id}/bugs?limit=100&page=${page}`).catch(() => null);
        const rows = Array.isArray(data && data.bugs) ? data.bugs : [];
        for (const row of rows) {
          if (!row || !row.id) continue;
          if (row.deleted === true || row.deleted === '1') continue;
          out.push(this.#restBugRow(row, id));
        }
        const total = Number(data && data.total) || 0;
        if (!rows.length || out.length >= total) break;
      }
      return out;
    };
    const rest = await viaRest().catch(() => []);
    if (rest.length) {
      // 22.x 的列表接口会把过期的已关闭 BUG 返回成 status=delay，
      // 详情里的状态才是禅道页面显示的状态，需要回查校正。
      await this.#enrichBugStatuses(rest);
      return this.#withNames(rest);
    }
    try {
      return await this.#listBugs(`/execution-bug-${id}.html`);
    } catch (error) {
      return [];
    }
  }

  /** Bugs of a product (fallback list). */
  async productBugs(productId) {
    const id = Number(productId) || 0;
    const viaRest = async () => {
      const out = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await this.#apiRequest('GET', `products/${id}/bugs?limit=100&page=${page}`).catch(() => null);
        const rows = Array.isArray(data && data.bugs) ? data.bugs : [];
        for (const row of rows) {
          if (!row || !row.id) continue;
          if (row.deleted === true || row.deleted === '1') continue;
          out.push(this.#restBugRow(row, Number(row.execution) || 0));
        }
        const total = Number(data && data.total) || 0;
        if (!rows.length || out.length >= total) break;
      }
      return out;
    };
    const rest = await viaRest().catch(() => []);
    if (rest.length) return this.#withNames(rest);
    return this.#listBugs(`/bug-browse-${id}.html`).catch(() => []);
  }

  /** REST 的 BUG 行 → 插件内部结构（老页面抓取的字段名保持一致）。 */
  /** 账号 → 姓名 映射（22.x 的 BUG/需求列表只回账号，姓名要自己补）。 */
  async #accountNames(force = false) {
    const now = Date.now();
    const hit = this.accountMapCache;
    if (!force && hit && now - hit.at < 10 * 60 * 1000) return hit.map;
    const map = new Map();
    try {
      const data = await this.#apiRequest('GET', 'users?limit=200');
      const list = (data && data.users) || [];
      for (const item of list) {
        const account = String((item && item.account) || '').toLowerCase();
        const realname = String((item && item.realname) || '');
        if (account && realname) map.set(account, realname);
      }
    } catch (error) {
      /* 拿不到就保持原样 */
    }
    // 只在拿到数据时缓存；否则一次网络抖动会让姓名 10 分钟都退化成账号。
    if (map.size) {
      this.accountMapCache = { at: now, map };
      return map;
    }
    return hit ? hit.map : map;
  }

  /** 给列表行补姓名（assignedTo / resolvedBy / creator）。 */
  async #withNames(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return list;
    const map = await this.#accountNames();
    if (!map.size) return list;
    const nameOf = (account) => map.get(String(account || '').toLowerCase()) || '';
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const assigneeName = nameOf(row.assignedToAccount);
      if (assigneeName && (!row.assignedTo || row.assignedTo === row.assignedToAccount)) row.assignedTo = assigneeName;
      const resolverName = nameOf(row.resolvedByAccount);
      if (resolverName && (!row.resolvedBy || row.resolvedBy === row.resolvedByAccount)) row.resolvedBy = resolverName;
      const creatorName = nameOf(row.creatorAccount);
      if (creatorName && (!row.creator || row.creator === row.creatorAccount)) row.creator = creatorName;
      if (row.ownerAccount !== undefined) {
        const ownerName = nameOf(row.ownerAccount);
        row.ownerName = ownerName || row.ownerAccount || row.assignedTo || '未指派';
      }
    }
    return list;
  }

  #restBugRow(row, executionId) {
    const account = (row.assignedTo && (row.assignedTo.account || row.assignedTo)) || '';
    const resolver = row.resolvedBy || row.closedBy;
    // 禅道在 BUG 关闭后把指派账号写成 closed/system，此时真正的归属人是解决人。
    const deadAssignee = !account || account === 'closed' || account === 'system';
    const ownerAccount = deadAssignee
      ? (typeof resolver === 'string' ? resolver : (resolver && resolver.account) || '')
      : account;
    return {
      id: Number(row.id),
      type: 'bug',
      title: decodeHtmlEntities(row.title || ''),
      moduleId: 0,
      moduleName: '',
      priority: row.pri != null ? String(row.pri) : '',
      assignedTo: (row.assignedTo && (row.assignedTo.realname || row.assignedTo.account)) || (typeof row.assignedTo === 'string' ? row.assignedTo : ''),
      assignedToAccount: typeof account === 'string' ? account : (account && account.account) || '',
      status: row.status || '',
      statusText: BUG_STATUS_TEXT[row.status] || row.status || '',
      resolution: BUG_RESOLUTION_TEXT[row.resolution] || row.resolution || '',
      deadline: row.deadline || '',
      resolvedDate: localDateKey(row.resolvedDate),
      closedDate: localDateKey(row.closedDate),
      openedDate: localDateKey(row.openedDate),
      resolvedByAccount: (resolver && (resolver.account || resolver)) || '',
      // 概览卡片与筛选都按 owner 归属（关闭的 BUG 归解决人，不再全塞进 closed）
      ownerAccount: ownerAccount || '',
      ownerName: '',
      executionId: Number(executionId) || Number(row.execution) || 0,
      url: `${viewPath('bug', 'bugID', row.id)}`,
    };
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
        url: `${viewPath('bug', 'bugID', id)}`,
      });
    }
    await this.#enrichBugStatuses(out);
    await this.#enrichModules('bug', out);
    return out;
  }

  /** ZenTao REST API v1 with token auth (needed for writes). */
  /** 预热 API token：20 分钟过期，过期后第一次写操作要多花约 4 秒重新换 token。 */
  async ensureApiToken() {
    if (this.apiToken && Date.now() - this.apiTokenAt < 12 * 60 * 1000) return this.apiToken;
    return this.#apiToken(true).catch(() => '');
  }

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
    const list = this.filterDeletedTasks(Array.isArray(data.tasks) ? data.tasks : []);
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
      url: `/index.php?m=task&f=view&taskID=${task.id}`,
    }));
  }

  /** Test tasks (测试单) of one iteration. */
  async testTasks(executionId) {
    const id = Number(executionId) || 0;
    if (!id) return [];
    const info = await this.executionProductOptions(id);
    const productIds = (info.products || []).map((product) => Number(product.value)).filter(Boolean);
    if (!productIds.length) return [];
    const pages = await Promise.all(
      productIds.map((productId) =>
        this.#page(`/index.php?m=testtask&f=browse&productID=${productId}&executionID=${id}`).catch(() => ''),
      ),
    );
    const byId = new Map();
    for (const html of pages) {
      const { rows, userMap } = parseDtable(html);
      for (const item of rows) {
        if (!item || !item.id || item.deleted || Number(item.execution) !== id) continue;
        byId.set(Number(item.id), { item, userMap });
      }
    }
    return [...byId.values()]
      .sort((a, b) => Number(b.item.id) - Number(a.item.id))
      .map(({ item, userMap }) => {
        const ownerAccount = item.owner && typeof item.owner === 'object' ? item.owner.account || '' : String(item.owner || '');
        const owner = (item.owner && item.owner.realname) || userMap[ownerAccount] || ownerAccount || '';
        return {
          id: Number(item.id),
          type: 'testtask',
          title: decodeHtmlEntities(item.name || ''),
          status: item.rawStatus || '',
          statusText: item.status || TASK_STATUS_TEXT[item.rawStatus] || item.rawStatus || '',
          owner,
          ownerAccount,
          begin: item.begin || '',
          end: item.end || '',
          reportId: Number(item.testreport) || 0,
          url: `${viewPath('testtask', 'testtaskID', item.id)}`,
        };
      });
  }

  /** Test reports linked to the iteration's test tasks. */
  async testReports(executionId, fresh = false) {
    const id = Number(executionId) || 0;
    if (!id) return [];
    const cachedReports = this.taskCache.get('reports:' + id);
    if (!fresh && cachedReports && Date.now() - cachedReports.at < 60 * 1000) return cachedReports.value;
    const html = await this.#page(
      `/index.php?m=testreport&f=browse&objectID=${id}&objectType=execution&extra=0`,
    );
    const { rows, userMap } = parseDtable(html);
    const reports = rows
      .filter((row) => row && row.id && !row.deleted && Number(row.execution) === id)
      .sort((a, b) => Number(b.id) - Number(a.id))
      .map((row) => ({
        id: Number(row.id),
        type: 'report',
        title: decodeHtmlEntities(row.title || '') || '测试报告 #' + row.id,
        testtaskName: decodeHtmlEntities(row.taskName || '').trim(),
        date: String(row.createdDate || '').slice(0, 10),
        owner: userMap[row.createdBy] || row.createdBy || '',
        url: `${viewPath('testreport', 'reportID', row.id)}`,
      }));
    this.taskCache.set('reports:' + id, { at: Date.now(), value: reports });
    return reports;
  }

  /** One task detail (REST). */
  async taskDetail(taskId) {
    const data = await this.#apiRequest('GET', `tasks/${Number(taskId)}`);
    // 22.x 删除是软删除（deleted=true），对插件应当按「不存在」处理
    if (data && (data.deleted === true || data.deleted === '1')) {
      throw new ZenTaoError('任务已删除', 'ZT_NOT_FOUND');
    }
    return data;
  }

  /** Action links available on a task detail page. */
  async taskActions(taskId) {
    const id = Number(taskId);
    const html = await this.#freshPage(`${viewPath('task', 'taskID', id)}`);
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
    const html = await this.#freshPage(pagePath);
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
    try {
      await this.#apiRequest('PUT', `tasks/${id}`, { name: title });
      this.taskDetailCache.delete(String(id));
      return { ok: true, id, name: title };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#freshPage(pagePath);
    const form = parseFormFields(html);
    form.name = title;
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, 'task-edit-name');
    this.taskDetailCache.delete(String(id));
    return Object.assign({ ok: true, id, name: title }, parsed);
  }

  /** Assignable members for one task. */
  async taskAssignOptions(taskId, executionIdHint = 0) {
    let executionId = Number(executionIdHint) || 0;
    const cacheKey = String(executionId || 'none');
    const cached = this.assignCache.get(cacheKey);
    if (executionId && cached && Date.now() - cached.at < 120000) {
      return { users: cached.users, current: '' };
    }
    // 22.x 没有可用的 assignTo 页面：候选 = 全部用户 + （用户表为空时）该迭代任务里出现过的人
    const names = await this.#accountNames().catch(() => new Map());
    const users = new Map();
    for (const [account, realname] of names) {
      if (!account || account === 'closed' || account === 'system') continue;
      users.set(account, { value: account, label: realname || account });
    }
    // 用户表已能给出完整候选时直接返回，避免每次打开下拉都请求任务详情/迭代成员。
    if (users.size) {
      const list = [...users.values()];
      if (executionId) this.assignCache.set(cacheKey, { at: Date.now(), users: list });
      return { users: list, current: '' };
    }
    const task = await this.taskDetail(taskId);
    executionId = executionId || Number(task.execution) || 0;
    const fullKey = String(executionId || 'none');
    const cachedFull = this.assignCache.get(fullKey);
    if (cachedFull && Date.now() - cachedFull.at < 120000) {
      return { users: cachedFull.users, current: task.assignedTo?.account || '' };
    }
    const local = await this.taskTeam(executionId).catch(() => []);
    for (const user of local || []) {
      const account = String(user && user.value ? user.value : '').trim();
      if (!account || account === 'closed') continue;
      if (!users.has(account)) users.set(account, { value: account, label: String(user.label || account) });
    }
    const list = [...users.values()];
    if (list.length) this.assignCache.set(fullKey, { at: Date.now(), users: list });
    return { users: list, current: task.assignedTo?.account || '' };
  }

  /** 22.x：直接用 REST 改状态；成功返回结果，失败返回 null 交给旧页面流程。 */
  async #changeTaskStatusRest(id, statusKey, task) {
    const pad = (v) => String(v).padStart(2, '0');
    const now = new Date();
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const payload = { status: String(statusKey) };
    if (statusKey === 'done') {
      payload.status = 'done';
      payload.finishedDate = stamp;
      payload.consumed = Math.max(1, Number(task && task.consumed) || 0);
      payload.left = 0;
    } else if (statusKey === 'doing') {
      payload.status = 'doing';
      payload.realStarted = stamp.slice(0, 10);
      if (!(Number(task && task.consumed) > 0)) payload.consumed = 1;
      if (!(Number(task && task.left) > 0)) payload.left = Math.max(1, Number(task && task.estimate) || 1);
    } else if (statusKey === 'closed') {
      payload.status = 'closed';
    }
    let updated = null;
    try {
      updated = await this.#apiRequest('PUT', `tasks/${id}`, payload);
    } catch (error) {
      if (/HTTP (404|405)/.test(String(error && error.message))) return null;
      throw error;
    }
    // PUT 返回的就是更新后的任务对象，直接拿来判断状态，省掉一次回查。
    let after = updated && updated.status ? updated : null;
    if (!after) after = await this.taskDetail(id).catch(() => null);
    if (after && after.status && after.status !== statusKey && statusKey === 'done') {
      // 禅道没接受 done，交给旧页面流程兜底
      return null;
    }
    return {
      ok: true,
      status: statusKey,
      statusText: TASK_STATUS_TEXT[statusKey] || statusKey,
      action: 'rest',
      executionId: Number(after && after.execution) || 0,
      resolvedDate: localDateKey((after && (after.finishedDate || after.closedDate)) || stamp),
      consumed: payload.consumed,
      left: payload.left,
    };
  }

  /** Change a task status through the matching ZenTao action page. */
  async changeTaskStatus(taskId, statusKey) {
    const id = Number(taskId);
    // 只有「进行中/已完成」需要读任务补工时字段，其他状态 PUT 一个 status 就够。
    let task = statusKey === 'doing' || statusKey === 'done' ? await this.taskDetail(id) : null;
    const restResult = await this.#changeTaskStatusRest(id, statusKey, task).catch(() => null);
    if (restResult) {
      this.#patchTaskStatusCaches(id, statusKey, restResult);
      return restResult;
    }
    if (!task) task = await this.taskDetail(id).catch(() => ({ id }));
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
    const html = await this.#freshPage(pagePath);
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
      // 禅道 finish 表单里的「指派给」默认会改成表单默认人（常常是创建人）。
      // 完成任务只改状态，不动指派人：保持原来的指派人不变。
      const keepAssignee = task.assignedTo?.account || '';
      if ('assignedTo' in form && keepAssignee) form.assignedTo = keepAssignee;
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
    this.taskDetailCache.delete(String(id));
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
    this.taskCache.delete('bug-status:' + id);
    this.#invalidateTeamBugCaches();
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
    this.#invalidateExecCache();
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
      url: task.id ? `/index.php?m=task&f=view&taskID=${task.id}` : '',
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

  /** 删除任务后按任务 ID 找到它所在迭代，清掉对应的任务聚合缓存（否则 myTasks 会复用旧行）。 */
  #dropTaskCacheForTask(taskId) {
    const id = Number(taskId) || 0;
    if (!id) return;
    for (const [key, entry] of [...this.taskCache.entries()]) {
      const text = String(key);
      if (!text.startsWith('team-exec:')) continue;
      const rows = entry && Array.isArray(entry.value) ? entry.value : [];
      if (!rows.some((row) => Number(row && row.id) === id)) continue;
      const execId = Number(text.slice('team-exec:'.length)) || 0;
      if (execId) {
        this.taskCache.delete('team-exec:' + execId);
        this.taskCache.delete('team-iter-exec:' + execId);
      }
    }
  }

  /** 任务状态改完后，就地更新 teamTasks 缓存里的那一行，避免下次聚合并发重拉所有迭代。 */
  #patchTaskStatusCaches(taskId, statusKey, result) {
    const id = Number(taskId) || 0;
    if (!id) return;
    const statusText = (result && result.statusText) || TASK_STATUS_TEXT[statusKey] || statusKey || '';
    let changed = false;
    const patchRows = (rows) => {
      for (const row of rows) {
        if (!row || Number(row.id) !== id || String(row.type || '') !== 'task') continue;
        row.status = statusKey;
        row.statusText = statusText;
        row.done = statusKey === 'done' || statusKey === 'closed';
        if (result && result.resolvedDate) row.resolvedDate = result.resolvedDate;
        if (result && result.consumed !== undefined && result.consumed !== null) row.consumed = Number(result.consumed) || 0;
        if (result && result.left !== undefined && result.left !== null) row.left = Number(result.left) || 0;
        changed = true;
      }
    };
    for (const entry of this.taskCache.values()) {
      const value = entry && entry.value;
      if (Array.isArray(value)) patchRows(value);
      else if (value && Array.isArray(value.tasks)) patchRows(value.tasks);
    }
    if (changed) this.#saveTaskCache();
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
    // 禅道的硬规则：父任务已经有消耗工时（或已完成后又开工）时，不允许再挂子任务，
    // 编辑表单的「父任务」下拉也会把这些任务过滤掉。这种情况不报错，改成同迭代下的
    // 独立任务，标题写成「父任务 / 子任务」，并在描述里注明来源父任务。
    const consumed = Number(parent.consumed) || 0;
    const blockedStatus = ['done', 'closed', 'cancel'].includes(String(parent.status || ''));
    if (consumed > 0 || blockedStatus) {
      const standaloneBody = {
        name: String(parent.name || '').trim() + ' / ' + title,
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
        desc: '由子任务创建：父任务 #' + id + ' ' + String(parent.name || '') + '（父任务已有消耗或已完成，禅道不允许挂子任务，故作为同迭代独立任务创建）',
      };
      const solo = await this.#apiRequest('POST', `executions/${executionId}/tasks`, standaloneBody);
      const soloId = Number(solo && solo.id) || 0;
      if (!soloId) throw new ZenTaoError('禅道没有返回新任务 ID', 'ZT_API');
      this.#dropTaskCache(executionId);
      return {
        ok: true,
        id: soloId,
        name: standaloneBody.name,
        status: 'wait',
        statusText: TASK_STATUS_TEXT.wait,
        standalone: true,
        parentId: id,
        note: '父任务已有消耗或已完成，禅道不允许加子任务；已按「父任务 / 子任务」作为同迭代独立任务创建（#' + soloId + '）',
      };
    }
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

  /** 过滤已经在本进程删除的任务，避免旧请求/缓存把已删除任务带回来。 */
  filterDeletedTasks(tasks) {
    const list = Array.isArray(tasks) ? tasks : [];
    if (!this.deletedTaskIds.size) return list;
    return list.filter((task) => !this.deletedTaskIds.has(Number(task && task.id)));
  }

  /** 删除任务（禅道里是软删除，可在回收站恢复）。 */
  async deleteTask(taskId) {
    const id = Number(taskId);
    if (!id) throw new ZenTaoError('任务 ID 不能为空', 'ZT_INPUT');
    await this.#apiRequest('DELETE', `tasks/${id}`);
    this.deletedTaskIds.add(id);
    this.#dropTaskCacheForTask(id);
    this.#saveTaskCache();
    return { ok: true, id };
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

  /** Products available to an execution: its own, else its project's. */
  async executionProductOptions(executionId, projectId = 0) {
    const id = Number(executionId) || 0;
    let pid = Number(projectId) || 0;
    const products = new Map();
    const add = (product) => {
      const value = Number(product && product.id);
      if (!value || products.has(value)) return;
      products.set(value, { value, label: String((product && product.name) || ('产品 #' + value)) });
    };
    let detail = null;
    if (id) {
      try {
        detail = await this.#apiRequest('GET', `executions/${id}`);
        pid = Number(detail.project) || pid;
        for (const product of Array.isArray(detail.products) ? detail.products : []) add(product);
      } catch (error) {
        /* fall through to the project products */
      }
    }
    if (!products.size && pid) {
      try {
        const data = await this.#apiRequest('GET', `products?project=${pid}`);
        for (const product of Array.isArray(data && data.products) ? data.products : []) add(product);
      } catch (error) {
        /* leave the list empty when the API is unavailable */
      }
    }
    let projectName = '';
    if (pid) {
      try {
        const project = await this.#apiRequest('GET', `projects/${pid}`);
        projectName = String(project && project.name || '');
      } catch (error) {
        /* project name is only used for the default product */
      }
    }
    const list = [...products.values()];
    if (projectName) {
      list.sort((a, b) => Number(b.label === projectName) - Number(a.label === projectName));
    }
    return { projectId: pid, projectName, products: list };
  }

  /** Resolve the product behind an execution (list API often omits it). */
  async executionProduct(executionId, projectId = 0) {
    const info = await this.executionProductOptions(executionId, projectId);
    const product = info.products[0];
    return {
      productId: product ? Number(product.value) : 0,
      name: product ? product.label : '',
      projectId: info.projectId,
      products: info.products,
    };
  }

  /** Module options available to a story (from its edit form). */
  async storyModuleOptions(storyId) {
    // 22.x：需求编辑页已下线，用团队需求里出现过的模块反推候选
    const rows = await this.teamStories().then((data) => data.stories || []).catch(() => []);
    const map = new Map([['0', '无']]);
    for (const row of rows || []) {
      const id = String(row.moduleId || 0);
      const name = String(row.moduleName || '').trim();
      if (id !== '0' && name && !map.has(id)) map.set(id, name);
    }
    return { modules: [...map.entries()].map(([value, label]) => ({ value, label })) };
  }

  /** Move a story into another module (replays the edit form). */
  async setStoryModule(storyId, moduleId) {
    const value = Number(moduleId);
    if (!Number.isFinite(value) || value < 0) throw new ZenTaoError('模块不合法', 'ZT_INPUT');
    const pagePath = `/story-edit-${Number(storyId)}.html`;
    const html = await this.#freshPage(pagePath);
    const form = parseFormFields(html);
    form.module = String(value);
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改需求模块');
    return Object.assign({ ok: true, moduleId: value }, parsed);
  }

  /** Module options available to a task (from its edit form). */
  async taskModuleOptions(taskId) {
    const task = await this.taskDetail(taskId);
    // 22.x 无模块 REST、编辑页已下线：从该迭代任务里出现过的模块反推候选
    const rows = await this.tasks(task.execution).catch(() => []);
    const map = new Map([['0', '无']]);
    for (const row of rows || []) {
      const id = String(row.moduleId || 0);
      const name = String(row.moduleName || '').trim();
      if (id !== '0' && name && !map.has(id)) map.set(id, name);
    }
    return { modules: [...map.entries()].map(([value, label]) => ({ value, label })) };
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
    const id = Number(taskId);
    const value = Number(priority);
    if (![1, 2, 3].includes(value)) throw new ZenTaoError('优先级只能是 1/2/3', 'ZT_INPUT');
    // 22.x：老的 /task-edit-<id>.html 已 302 到首页，改走 REST（实测 PUT tasks/{id} {pri} 有效）
    try {
      await this.#apiRequest('PUT', `tasks/${id}`, { pri: value });
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
      // 老版本回退：回放任务编辑表单
      const pagePath = `/task-edit-${id}.html`;
      const html = await this.#freshPage(pagePath);
      const form = parseFormFields(html);
      form.pri = String(value);
      const res = await this.post(pagePath, form);
      const parsed = parseFormResponse(res, '修改任务优先级');
      if (parsed && parsed.ok === false) return parsed;
    }
    this.taskCache.delete('team-exec:' + id);
    this.taskDetailCache.delete(String(id));
    return { ok: true, id, priority: value };
  }

  /** Move a task into another module. */
  async setTaskModule(taskId, moduleId) {
    const value = Number(moduleId);
    if (!Number.isFinite(value) || value < 0) throw new ZenTaoError('模块不合法', 'ZT_INPUT');
    await this.#apiRequest('PUT', `tasks/${Number(taskId)}`, { module: value });
    return { ok: true, moduleId: value };
  }

  /** Iterations a task can be moved to (22.x: 所有未开始/进行中的迭代，不再只限当前项目). */
  async taskExecutionOptions(taskId) {
    const task = await this.taskDetail(taskId);
    // 与新建任务弹窗的「迭代」下拉保持一致：只列未开始和进行中的迭代，
    // 不限当前任务所在项目（跨项目移动时 setTaskExecution 会同步改 project）。
    const all = await this.iterationsForUser().catch(() => []);
    const options = (all || [])
      .filter((item) => item && ['wait', 'doing'].includes(String(item.status || '')))
      .map((item) => ({
        value: String(item.id),
        label: (item.projectName ? item.projectName + ' / ' : '') + (item.name || ('#' + item.id)),
        status: String(item.status || ''),
        statusText: String(item.statusText || (item.status === 'doing' ? '进行中' : '未开始')),
      }));
    return { options, current: String(task.execution || '') };
  }

  /** Move a task to another iteration（22.x：REST PUT，须同时改 project，否则项目不会跟着变）。 */
  async setTaskExecution(taskId, executionId) {
    const id = Number(taskId);
    const target = Number(executionId);
    if (!Number.isFinite(target) || target <= 0) throw new ZenTaoError('迭代不合法', 'ZT_INPUT');
    const all = await this.allExecutions().catch(() => []);
    const hit = (all || []).find((item) => Number(item.id) === target);
    const projectId = Number(hit && (hit.projectId || hit.project)) || 0;
    const payload = { execution: target };
    if (projectId) payload.project = projectId;
    try {
      await this.#apiRequest('PUT', `tasks/${id}`, payload);
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
      const pagePath = `/task-edit-${id}.html`;
      const html = await this.#freshPage(pagePath);
      const form = parseFormFields(html);
      form.execution = String(target);
      const res = await this.post(pagePath, form);
      const parsed = parseFormResponse(res, '修改任务所属迭代');
      return Object.assign({ ok: true, executionId: target }, parsed);
    }
    this.taskDetailCache.delete(String(id));
    return { ok: true, id, executionId: target, projectId: projectId || undefined };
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
      priority: Number(task.priority) || 3,
      estimate: Number(task.estimate) || 0,
      consumed: Number(task.consumed) || 0,
      left: Number(task.left) || 0,
      url: `/index.php?m=task&f=view&taskID=${task.id}`,
    };
  }

  /** Update planned dates + estimate through the task edit form. */
  async setTaskSchedule(taskId, input) {
    const id = Number(taskId);
    const payload = {};
    const startDateR = String(input?.estStarted || '').trim();
    const deadlineR = String(input?.deadline || '').trim();
    if (startDateR) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDateR)) throw new ZenTaoError('开始日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
      payload.estStarted = startDateR;
    }
    if (deadlineR) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadlineR)) throw new ZenTaoError('截止日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
      payload.deadline = deadlineR;
    }
    if (input && input.estimate !== undefined) {
      const estimate = Number(input.estimate);
      if (!Number.isFinite(estimate) || estimate < 0) throw new ZenTaoError('预计工时不能小于 0', 'ZT_INPUT');
      payload.estimate = Math.round(estimate * 100) / 100;
    }
    if (!Object.keys(payload).length) return { ok: true };
    // 22.x：直接走 REST 更新；老版本若失败再回放编辑表单
    try {
      await this.#apiRequest('PUT', `tasks/${id}`, payload);
      return { ok: true, id };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#freshPage(pagePath);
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
    try {
      await this.#apiRequest('PUT', `tasks/${id}`, { desc: String(description || '') });
      this.taskDetailCache.delete(String(id));
      return { ok: true, id };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const pagePath = `/task-edit-${id}.html`;
    const html = await this.#freshPage(pagePath);
    const form = parseFormFields(html);
    form.desc = String(description || '');
    const res = await this.post(pagePath, form);
    const parsed = parseFormResponse(res, '修改任务详情');
    this.taskDetailCache.delete(String(id));
    return Object.assign({ ok: true }, parsed);
  }

  /** Update a task deadline (YYYY-MM-DD). */
  async setTaskDeadline(taskId, deadline) {
    const id = Number(taskId);
    const value = String(deadline || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ZenTaoError('截止日期格式应为 YYYY-MM-DD', 'ZT_INPUT');
    const task = await this.taskDetail(id);
    const payload = { deadline: value };
    // 禅道要求截止日期不能早于预计开始。日历里把任务往前拖时，
    // 原预计开始日期（常常等于原截止日期）也要跟着提前，否则 PUT 会 400。
    const estStarted = String((task && task.estStarted) || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(estStarted) && estStarted > value) {
      payload.estStarted = value;
    }
    await this.#apiRequest('PUT', `tasks/${id}`, payload);
    this.taskDetailCache.delete(String(id));
    this.#dropTaskCacheForTask(id);
    this.#saveTaskCache();
    return { ok: true, deadline: value, estStarted: payload.estStarted || undefined };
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
    // 迭代列表（含起止日期）决定本周涉及哪些项目；项目维度的 BUG/需求各拉一次即可。
    const executions = await this.allExecutions().catch(() => []);
    const weekExecutions = executions.filter(
      (item) => item.begin && item.end && item.begin <= weekEnd && item.end >= weekStart,
    );
    const projectIds = [...new Set(weekExecutions.map((item) => Number(item.project || item.projectId)).filter(Boolean))];
    const [taskRows, bugLists, storyLists] = await Promise.all([
      // 任务：只拉本周迭代，优先复用团队视图的 team-exec: 缓存。
      Promise.all(
        weekExecutions.map(async (execution) => {
          const cached = this.taskCache.get('team-exec:' + execution.id);
          if (cached && Date.now() - cached.at < 3 * 60 * 1000) {
            return cached.value.map((row) => ({
              id: row.id,
              title: row.title,
              assignedTo: row.assignedTo,
              assignedToAccount: row.assignedToAccount,
              status: row.status,
              statusText: row.statusText,
              deadline: row.deadline,
              url: row.url,
            }));
          }
          const data = await this.#apiRequest('GET', `executions/${execution.id}/tasks`).catch(() => null);
          return (Array.isArray(data && data.tasks) ? data.tasks : [])
            .filter((task) => !(Number(task.parent) > 0) && !(task.deleted === true || task.deleted === '1'))
            .map((task) => ({
              id: Number(task.id),
              title: task.name || '',
              assignedTo: task.assignedTo?.realname || task.assignedToRealName || '',
              assignedToAccount: task.assignedTo?.account || '',
              status: task.status || '',
              statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
              deadline: task.deadline || '',
              url: `/index.php?m=task&f=view&taskID=${task.id}`,
            }));
        }),
      ).then((groups) => groups.flat()),
      Promise.all(projectIds.map((id) => this.#apiRequest('GET', `projects/${id}/bugs`).catch(() => ({ bugs: [] })))),
      Promise.all(projectIds.map((id) => this.#apiRequest('GET', `projects/${id}/stories`).catch(() => ({ stories: [] })))),
    ]);
    const bugs = [];
    const seenBug = new Set();
    for (const data of bugLists) {
      for (const item of (data && data.bugs) || []) {
        if (!item || !item.id || seenBug.has(Number(item.id))) continue;
        if (item.deleted === true || item.deleted === '1') continue;
        seenBug.add(Number(item.id));
        bugs.push(item);
      }
    }
    const stories = [];
    const seenStory = new Set();
    for (const data of storyLists) {
      for (const item of (data && data.stories) || []) {
        if (!item || !item.id || seenStory.has(Number(item.id))) continue;
        if (item.deleted === true || item.deleted === '1') continue;
        seenStory.add(Number(item.id));
        stories.push(item);
      }
    }
    const storyList = stories
      .filter((item) => isMine(item) && item.status !== 'closed')
      .map((item) => ({
        id: Number(item.id),
        type: 'story',
        title: strip(item.title),
        deadline: '',
        status: item.status || '',
        statusText: STORY_STATUS_TEXT[item.status] || item.status || '',
        url: `${viewPath('story', 'storyID', item.id)}`,
      }));
    const bugList = bugs
      .filter((item) => isMine(item) && item.status !== 'closed' && inWeek(item.deadline || ''))
      .map((item) => ({
        id: item.id,
        type: 'bug',
        title: strip(item.title),
        deadline: item.deadline || '',
        status: item.status,
        statusText: item.statusText || '',
        url: `${viewPath('bug', 'bugID', item.id)}`,
      }))
      .sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
    const taskList = taskRows
      .filter(
        (item) =>
          String(item.assignedToAccount || '').toLowerCase() === me &&
          !['done', 'closed', 'cancel'].includes(item.status) &&
          inWeek(item.deadline || ''),
      )
      .map((item) => ({
        id: item.id,
        type: 'task',
        title: strip(item.title),
        deadline: item.deadline || '',
        status: item.status,
        statusText: item.statusText || TASK_STATUS_TEXT[item.status] || item.status || '',
        url: item.url || `/index.php?m=task&f=view&taskID=${item.id}`,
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
  async teamTasks(force = false) {
    const [projectsData, executionsData] = await Promise.all([
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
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
          let fromCache = false;
          const cacheTtl = ['closed', 'suspended'].includes(String(execution.status || '')) ? 12 * 60 * 60 * 1000 : 3 * 60 * 1000;
          if (!force && cached && Date.now() - cached.at < cacheTtl) {
            rows = cached.value;
            fromCache = true;
          } else {
            // limit=1000：一次取完，避免默认 20 条/页的分页往返（慢服务器上每次往返 1–5 秒）
            const data = await this.#apiRequest('GET', `executions/${execution.id}/tasks?limit=1000`);
            // 子任务（parent > 0）不计入团队统计
            const list = (Array.isArray(data.tasks) ? data.tasks : []).filter((task) => !(Number(task.parent) > 0) && !(task.deleted === true || task.deleted === '1'));
            rows = list.map((task) => ({
              id: task.id,
              type: 'task',
              title: task.name || '',
              assignedTo: task.assignedTo?.realname || task.assignedToRealName || '',
              assignedToAccount: task.assignedTo?.account || '',
              creator: task.openedBy?.realname || (typeof task.openedBy === 'string' ? task.openedBy : '') || '',
              creatorAccount: task.openedBy?.account || (typeof task.openedBy === 'string' ? task.openedBy : '') || '',
              resolver: task.finishedBy?.realname || task.finishedBy?.account || task.closedBy?.realname || task.closedBy?.account || '',
              resolverAccount: task.finishedBy?.account || task.closedBy?.account || '',
              resolvedDate: localDateKey(task.finishedDate || task.closedDate),
              openedDate: localDateKey(task.openedDate),
              status: task.status || '',
              statusText: TASK_STATUS_TEXT[task.status] || task.status || '',
              priority: task.pri != null && Number(task.pri) > 0 ? String(task.pri) : '',
              deadline: task.deadline || '',
              estimate: Number(task.estimate) || 0,
              consumed: Number(task.consumed) || 0,
              done: task.status === 'done' || task.status === 'closed',
              executionId: Number(execution.id),
              executionName: execution.name || '',
              projectId: Number(execution.project || execution.projectId) || 0,
              projectName: projectNames.get(Number(execution.project || execution.projectId)) || '',
              executionLabel: (projectNames.get(Number(execution.project || execution.projectId)) || '') + (execution.name ? ' / ' + execution.name : ''),
              url: `/index.php?m=task&f=view&taskID=${task.id}`,
            }));
          }
          rows = this.filterDeletedTasks(rows);
          this.taskCache.set(cacheKey, { at: fromCache ? cached.at : Date.now(), value: rows });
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
    await Promise.all(Array.from({ length: Math.min(10, Math.max(1, executions.length)) }, () => worker()));
    // 团队名册：任务里出现的人 + 各进行中迭代的团队成员（含 0 任务的成员），10 分钟内复用
    const roster = await this.teamRoster(executions, force).catch(() => []);
    for (const person of roster) {
      const key = person.account || person.label;
      if (key && !members.has(key)) members.set(key, { account: person.account || '', label: person.label || key });
    }
    this.#saveTaskCache();
    return {
      tasks: this.filterDeletedTasks(tasks),
      members: [...members.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN')),
      updatedAt: Date.now(),
    };
  }

  /** All visible R&D stories across iterations, aggregated by story id. */
  async teamStories() {
    const validStories = (value) =>
      Boolean(value) &&
      Array.isArray(value.stories) &&
      value.stories.every((row) => row && Object.prototype.hasOwnProperty.call(row, 'priority'));
    const cached = this.storiesCache;
    if (cached && Date.now() - cached.at < 60000 && validStories(cached.value)) return cached.value;
    // 盘上缓存：重启后先秒出上次结果，再在后台重算。
    const persisted = this.taskCache.get('team-stories-all');
    if (persisted && persisted.value && validStories(persisted.value)) {
      this.storiesCache = { at: Date.now(), value: persisted.value };
      return persisted.value;
    }
    if (persisted && persisted.value) {
      this.taskCache.delete('team-stories-all');
      for (const key of [...this.taskCache.keys()]) {
        if (String(key).startsWith('team-story-exec:')) this.taskCache.delete(key);
      }
      this.#saveTaskCache();
    }
    const value = await this.#buildTeamStories();
    this.storiesCache = { at: Date.now(), value };
    this.taskCache.set('team-stories-all', { at: Date.now(), value });
    this.#saveTaskCache();
    return value;
  }

  /** 强制重算 BUG 列表（刷新按钮用）。force 时连同各迭代缓存一起丢弃。 */
  async refreshTeamBugs(force = false) {
    this.taskCache.delete('team-bugs-all');
    if (force) {
      for (const key of [...this.taskCache.keys()]) {
        if (String(key).startsWith('team-bug-exec:')) this.taskCache.delete(key);
      }
    }
    return this.teamBugs();
  }

  /** BUG 被修改后清掉团队 BUG 缓存，下次刷新会重新拉对应迭代。 */
  #invalidateTeamBugCaches(executionId = 0) {
    this.taskCache.delete('team-bugs-all');
    const id = Number(executionId) || 0;
    if (id) {
      this.taskCache.delete('team-bug-exec:' + id);
    } else {
      for (const key of [...this.taskCache.keys()]) {
        if (String(key).startsWith('team-bug-exec:')) this.taskCache.delete(key);
      }
    }
    this.#saveTaskCache();
  }

  /** 强制重算（刷新按钮用），忽略内存与盘上缓存。 */
  async refreshTeamStories() {
    this.storiesCache = null;
    this.taskCache.delete('team-stories-all');
    for (const key of [...this.taskCache.keys()]) {
      if (String(key).startsWith('team-story-exec:')) this.taskCache.delete(key);
    }
    const value = await this.#buildTeamStories();
    this.storiesCache = { at: Date.now(), value };
    this.taskCache.set('team-stories-all', { at: Date.now(), value });
    this.#saveTaskCache();
    return value;
  }

  async #buildTeamStories() {
    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const [projectsData, executionsData] = await Promise.all([
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = Array.isArray(executionsData.executions) ? executionsData.executions : [];
    const rows = [];
    const storyProjectMap = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < executions.length) {
        const execution = executions[cursor];
        cursor += 1;
        const cacheKey = 'team-story-exec:' + execution.id;
        try {
          const cached = this.taskCache.get(cacheKey);
          let list;
          if (
            cached &&
            Date.now() - cached.at < 3 * 60 * 1000 &&
            Array.isArray(cached.value) &&
            cached.value.every((row) => row && Object.prototype.hasOwnProperty.call(row, 'priority'))
          ) {
            list = cached.value;
          } else {
            const projectId0 = Number(execution.project || execution.projectId) || 0;
            const cachedProject = projectId0 ? storyProjectMap.get(projectId0) : null;
            // 22.x 需求挂在项目维度：同一项目的多个迭代只取一次。
            const viaStories = cachedProject && Date.now() - cachedProject.at < 3 * 60 * 1000
              ? cachedProject.value
              : await this.stories(execution.id).catch(() => []);
            if (projectId0 && !(cachedProject && Date.now() - cachedProject.at < 3 * 60 * 1000)) {
              storyProjectMap.set(projectId0, { at: Date.now(), value: viaStories });
            }
            const projectId = projectId0;
            const projectName = projectNames.get(projectId) || '';
            const executionName = execution.name || '';
            const executionLabel = (projectName ? projectName + ' / ' : '') + executionName;
            list = (Array.isArray(viaStories) ? viaStories : [])
              .filter((item) => item && item.id)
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
                  priority: item.priority != null ? String(item.priority) : item.pri != null ? String(item.pri) : '',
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
                  projectName,
                  url: `${viewPath('story', 'storyID', item.id)}`,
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
    // 盘上缓存：同上，重启后秒出。
    const persistedBugs = this.taskCache.get('team-bugs-all');
    if (persistedBugs && persistedBugs.value && persistedBugs.value.schema >= 3) return persistedBugs.value;
    const [projectsData, executionsData] = await Promise.all([
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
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
          const cacheValid = cached && Array.isArray(cached.value)
            && cached.value.every((row) => row && row.type === 'bug'
              && Object.prototype.hasOwnProperty.call(row, 'resolution')
              && row.status && row.status !== 'delay');
          if (cacheValid && Date.now() - cached.at < 3 * 60 * 1000) {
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
                type: 'bug',
                title: decodeHtmlEntities(item.title || ''),
                moduleId: Number(item.module) || 0,
                moduleName: '',
                priority: item.pri != null ? String(item.pri) : '',
                status: item.status || '',
                statusText: BUG_STATUS_TEXT[item.status] || item.status || '',
                resolution: BUG_RESOLUTION_TEXT[item.resolution] || item.resolution || '',
                assignedToAccount: assigneeAccount,
                // 有的 BUG 只给了账号（assignedTo 是字符串），先占位，最后统一回填姓名。
                assignedTo: assigneeName || (typeof item.assignedTo === 'string' ? item.assignedTo : ''),
                resolvedByAccount: resolverAccount,
                resolvedBy: resolverName,
                resolvedDate: localDateKey(item.resolvedDate),
                closedDate: localDateKey(item.closedDate),
                openedDate: localDateKey(item.openedDate),
                deadline: String(item.deadline || '').slice(0, 10),
                executionId: Number(execution.id),
                executionLabel,
                projectId,
                url: `${viewPath('bug', 'bugID', item.id)}`,
                };
              });
            await this.#enrichBugStatuses(list);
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
    // 22.x 的用户表最权威（`users?limit=200`，10 分钟缓存）；任务缓存只是兜底，
    // 先填一遍可以省掉「为了补姓名而拉全部迭代任务」那 5 秒。
    for (const [account, realname] of await this.#accountNames().catch(() => new Map())) {
      if (account && realname && !nameByAccount.has(account)) nameByAccount.set(account, realname);
    }
    const needsName = (account) => {
      const key = String(account || '').toLowerCase();
      if (!key || key === 'closed' || key === 'system') return false;
      // 已经是中文姓名（或含非账号字符）就不用再查
      if (!/^[a-z0-9_.-]+$/.test(key)) return false;
      return !nameByAccount.has(key);
    };
    const unresolvedCount = () =>
      rows.reduce((sum, row) => sum + (needsName(row.resolvedByAccount) ? 1 : 0) + (needsName(row.assignedToAccount) ? 1 : 0), 0);
    const hasTaskCache = () => [...this.taskCache.keys()].some((key) => String(key).startsWith('team-exec:'));
    // 任务缓存里已经有姓名就顺手用（几乎不花时间）；否则只有当缺失数量明显偏多
    // （说明用户表没覆盖这批账号）才去拉全部迭代任务，避免个别离职账号拖慢整页。
    if (unresolvedCount() > 0 && (hasTaskCache() || unresolvedCount() > 2)) {
      if (!hasTaskCache()) await this.teamTasks().catch(() => null);
      harvestTaskNames();
    }
    for (const row of rows) {
      if (!row.resolvedBy && row.resolvedByAccount) {
        row.resolvedBy = nameByAccount.get(String(row.resolvedByAccount).toLowerCase()) || row.resolvedByAccount;
      }
      if ((!row.assignedTo || row.assignedTo === row.assignedToAccount) && row.assignedToAccount) {
        row.assignedTo = nameByAccount.get(String(row.assignedToAccount).toLowerCase()) || row.assignedToAccount;
      }
      const assigneeKey = String(row.assignedToAccount || '').toLowerCase();
      if (assigneeKey === 'closed' || assigneeKey === 'system') {
        // 关掉的 BUG 在禅道里指派人会变成 closed/system，用解决人兜底更贴近事实。
        row.assignedTo = row.resolvedBy || '—';
      } else if (row.assignedTo === row.assignedToAccount && row.assignedTo) {
        // 账号没对上姓名时，别在列表里显示一串英文账号
        row.assignedTo = row.assignedToAccount;
      }
    }
    const value = { schema: 3, bugs: rows, updatedAt: Date.now() };
    this.taskCache.set('team-bugs-all', { at: Date.now(), value });
    this.#saveTaskCache();
    return value;
  }

  /**
   * Numbers + chart data for the 高层管理 dashboard hero.
   * Only the current user's role decides whether the heavy aggregation runs.
   */
  async teamBrief() {
    // 权限分组只在「我的档案」页面里展示，REST user 接口只有职位/管理员标记，
    // 不能把职位或 admin 当成高层管理；这里严格按权限分组是否包含「高层管理」判断。
    const access = await this.memberAccess().catch(() => ({ isTop: false }));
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
    const isTop = access.isTop === true;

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
      // 普通成员也能看到小助理和今日任务排行榜；其余团队级图表仍不对普通成员开放。
      const doneLeaderboard = buildDoneLeaderboard({
        tasks: taskData.tasks || [],
        members: taskData.members || [],
      });
      return { isTop: false, role, me, personal, today: personal.today, doneLeaderboard, updatedAt: Date.now() };
    }

    const [executionsData, projectsData] = await Promise.all([
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
    ]);
    const brief = buildTeamBrief({
      role,
      me,
      stories: storyData.stories,
      tasks: taskData.tasks,
      bugs: bugData.bugs,
      executions: executionsData.executions,
      projects: projectsData.projects,
      members: taskData.members || [],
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

  /** 首页趋势图：任意区间内每天关闭的研发需求 / BUG / 完成任务数量。 */
  async closedByDay(from, to) {
    const [storyData, taskData, bugData] = await Promise.all([
      this.teamStories().catch(() => ({ stories: [] })),
      this.teamTasks().catch(() => ({ tasks: [] })),
      this.teamBugs().catch(() => ({ bugs: [] })),
    ]);
    return buildClosedRange({
      stories: storyData.stories || [],
      tasks: taskData.tasks || [],
      bugs: bugData.bugs || [],
      from,
      to,
    });
  }

  /** All visible sprints with aggregate item counts. */
  async teamIterations(options = {}) {
    const withCounts = options.counts !== false;
    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const testtasksPromise = (() => {
      const hit = this.testtasksCache;
      if (hit && Date.now() - hit.at < 60 * 1000) return Promise.resolve(hit.value);
      if (this.testtasksInflight) return this.testtasksInflight;
      this.testtasksInflight = this.#apiRequest('GET', 'testtasks')
        .then((data) => {
          const value = Array.isArray(data && data.testtasks) ? data.testtasks : [];
          if (value.length) this.testtasksCache = { at: Date.now(), value };
          return value;
        })
        .catch(() => [])
        .finally(() => {
          this.testtasksInflight = null;
        });
      return this.testtasksInflight;
    })();
    const [projectsData, executionsData, allTesttasks] = await Promise.all([
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
      this.allExecutions().then((executions) => ({ executions })).catch(() => ({ executions: [] })),
      testtasksPromise,
    ]);
    const projectNames = new Map();
    for (const project of Array.isArray(projectsData.projects) ? projectsData.projects : []) {
      projectNames.set(Number(project.id), project.name || '');
    }
    const executions = (Array.isArray(executionsData.executions) ? executionsData.executions : []).filter((item) => item && !item.deleted);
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
        // null 表示「还没算」：快速模式下前端显示「—」，避免 0 造成的误读
        storyCount: withCounts ? 0 : null,
        bugCount: withCounts ? 0 : null,
        taskCount: withCounts ? 0 : null,
        buildCount: withCounts ? 0 : null,
        testtaskCount: linkedTesttasks.length,
        testreportCount: reportIds.size,
      };
    });
    const kinds = ['stories', 'bugs', 'tasks', 'builds'];
    const jobs = [];
    // 团队任务/需求/BUG 三个聚合接口已经按迭代缓存了明细行，计数直接复用，
    // 不用为了「迭代列表上的数字」再拉一遍同样的数据（冷启动可省 3×N 个请求）。
    const countFromCache = (key, executionId) => {
      const hit = this.taskCache.get(key + executionId);
      if (!hit || Date.now() - hit.at >= 3 * 60 * 1000) return null;
      if (!Array.isArray(hit.value)) return null;
      return hit.value.length;
    };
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
      const taskCount = countFromCache('team-exec:', execution.id);
      const bugCount = countFromCache('team-bug-exec:', execution.id);
      const storyCount = countFromCache('team-story-exec:', execution.id);
      const derived = {};
      if (taskCount != null) derived.taskCount = taskCount;
      if (bugCount != null) derived.bugCount = bugCount;
      if (storyCount != null) derived.storyCount = storyCount;
      Object.assign(rows[index], derived);
      if (!withCounts) {
        // 快速模式：只回填缓存里已有的计数，其余留 null 让前端显示「—」
        const cachedCounts = this.taskCache.get('team-iter-exec:' + execution.id);
        if (cachedCounts && Date.now() - cachedCounts.at < 30 * 60 * 1000) {
          Object.assign(rows[index], cachedCounts.value);
        }
        Object.assign(rows[index], derived);
        return;
      }
      for (const kind of kinds) {
        if (kind === 'tasks' && taskCount != null) continue;
        if (kind === 'bugs' && bugCount != null) continue;
        if (kind === 'stories' && storyCount != null) continue;
        jobs.push({ index, id: execution.id, kind });
      }
    });
    if (jobs.length) {
      const fetched = new Map();
      let cursor = 0;
      const worker = async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor];
          cursor += 1;
          const data = await this.#apiRequest('GET', `executions/${job.id}/${job.kind}?limit=1`).catch(() => null);
          const bucket = fetched.get(job.index) || {};
          bucket[job.kind] = data;
          fetched.set(job.index, bucket);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));
      for (const [index, bucket] of fetched) {
        // 只覆盖真正拉到的种类：其它种类可能来自共享缓存（见上面的 countFromCache），
        // 不能被 countOf(undefined) 重置成 0。
        const counts = {};
        if (bucket.stories !== undefined) counts.storyCount = countOf(bucket.stories, 'stories');
        if (bucket.bugs !== undefined) counts.bugCount = countOf(bucket.bugs, 'bugs');
        if (bucket.tasks !== undefined) counts.taskCount = countOf(bucket.tasks, 'tasks');
        if (bucket.builds !== undefined) counts.buildCount = countOf(bucket.builds, 'builds');
        Object.assign(rows[index], counts);
        this.taskCache.set('team-iter-exec:' + rows[index].id, { at: Date.now(), value: counts });
      }
    }
    return { iterations: rows, updatedAt: Date.now() };
  }

  /** All unfinished tasks assigned to me (calendar source). */
  async myTasks(force = false) {
    // 同一次刷新里多个入口（日历刷新、快速添加待办、任务增删改）会同时触发
    // myTasks(true)，没有 single-flight 就会重复清缓存 + 重复拉全量。
    if (force) {
      if (this.myTasksForceInflight) return this.myTasksForceInflight;
      this.myTasksForceInflight = this.#myTasksInternal(true).finally(() => {
        this.myTasksForceInflight = null;
      });
      return this.myTasksForceInflight;
    }
    return this.#myTasksInternal(false);
  }

  async #myTasksInternal(force) {
    if (force) {
      // 手动刷新要拿到最新数据：迭代列表必须重取，但「每个迭代的任务」若几分钟内
      // 刚拉过就直接复用——强制刷新从 45 个请求降回 3 个左右。
      this.execRestCache = null;
      this.execCache = null;
      const REUSE_MS = 3 * 60 * 1000;
      for (const key of [...this.taskCache.keys()]) {
        const name = String(key);
        if (name.startsWith('team-exec:')) {
          const hit = this.taskCache.get(key);
          if (!hit || Date.now() - hit.at > REUSE_MS) this.taskCache.delete(name);
        }
        if (name.startsWith('team-iter-exec:')) this.taskCache.delete(name);
      }
    }
    const me = String(this.account || '').toLowerCase();
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 365);
    const cutoff = localDateKey(cutoffDate);
    const keep = (item) => {
      const account = String(
        (item.assignedToAccount || (item.assignedTo && item.assignedTo.account) || (typeof item.assignedTo === 'string' ? item.assignedTo : '')),
      ).toLowerCase();
      if (account !== me || item.status === 'cancel') return false;
      if (['done', 'closed'].includes(item.status)) return Boolean(item.deadline) && item.deadline >= cutoff;
      return true;
    };
    // 禅道 22.7 的 GET /tasks 返回空体（不再支持全局任务列表），
    // 改成从各迭代的 REST 任务里汇总「指派给我」的部分；老版本仍可走全局接口。
    let list = [];
    try {
      const { tasks } = await this.teamTasks();
      list = tasks
        .filter(keep)
        .map((task) => ({
          id: task.id,
          type: 'task',
          title: task.title || '',
          deadline: task.deadline || '',
          estStarted: task.estStarted || '',
          assignedTo: task.assignedTo || '',
          assignedToAccount: task.assignedToAccount || '',
          executionName: task.executionName || '',
          estimate: Number(task.estimate) || 0,
          // parent 为 -1 表示该任务已经挂了子任务（禅道把父任务的预计工时改成子任务合计）
          parent: Number(task.parent) || 0,
          assignedDate: task.assignedDate || '',
          status: task.status || '',
          statusText: task.statusText || '',
          done: Boolean(task.done) || task.status === 'done' || task.status === 'closed',
          execution: Number(task.executionId) || 0,
          project: Number(task.projectId) || 0,
          url: `/index.php?m=task&f=view&taskID=${task.id}`,
        }));
    } catch (error) {
      list = [];
    }
    if (!list.length) {
      const data = await this.#apiRequest('GET', 'tasks').catch(() => ({ tasks: [] }));
      const rows = Array.isArray(data && data.tasks) ? data.tasks : [];
      list = rows
        .filter((item) => {
          const account = String(item?.assignedTo?.account || '').toLowerCase();
          if (account !== me || item.status === 'cancel') return false;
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
          parent: Number(item.parent) || 0,
          assignedDate: item.assignedDate || '',
          status: item.status || '',
          statusText: TASK_STATUS_TEXT[item.status] || item.status || '',
          done: item.status === 'done' || item.status === 'closed',
          execution: item.execution || 0,
          project: item.project || 0,
          url: `/index.php?m=task&f=view&taskID=${item.id}`,
        }));
    }
    return this.filterDeletedTasks(list).sort((a, b) => (a.deadline || '9999-99-99').localeCompare(b.deadline || '9999-99-99'));
  }

  /** Iterations visible to the signed-in account (calendar task creation). */
  async iterationsForUser() {
    const [projectsData, executionsData] = await Promise.all([
      this.projects().then((projects) => ({ projects: projects || [] })).catch(() => ({ projects: [] })),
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
        projectId: Number(item.project || item.projectId) || 0,
        projectName: names.get(Number(item.project || item.projectId)) || '',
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
    const deadline = String(input.deadline || today);
    let estStarted = String(input.estStarted || today);
    // 禅道要求截止日期不能早于预计开始；选过去的日期新建任务时，
    // 默认的“今天”开始日期会把截止日期顶到后面导致 HTTP 400。
    if (estStarted > deadline) estStarted = deadline;
    const body = {
      project: projectId,
      name,
      type: 'devel',
      pri: Math.min(3, Math.max(1, Number(input.priority) || 3)),
      assignedTo: String(input.assignedTo || ''),
      deadline,
      estStarted,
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
      this.#dropTaskCache(executionId);
      this.#saveTaskCache();
      return { ok: true, id, name: (res && res.name) || name, url: `/index.php?m=task&f=view&taskID=${id}` };
    } catch (error) {
      // 部分禅道账号的 REST 任务创建被拒绝（HTTP 403 Access not allowed），
      // 但其网页创建表单有权限；回放表单创建，避免直接失败。
      if (!/HTTP 403/.test(String(error && error.message))) throw error;
      const result = await this.#createTaskViaForm(input, executionId, body, name);
      this.#dropTaskCache(executionId);
      this.#saveTaskCache();
      return result;
    }
  }

  async #createTaskViaForm(input, executionId, body, name) {
    const pagePath = `/task-create-${executionId}.html`;
    const html = await this.#freshPage(pagePath);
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
    return { ok: true, id, name, url: id ? `/index.php?m=task&f=view&taskID=${id}` : '' };
  }

  /** Detail text blocks of a story: description, acceptance criteria. */
  async storyDetail(storyId) {
    const id = Number(storyId);
    // 22.x：projectstory-view-<id>.html 已 302，改走 REST
    try {
      const raw = await this.#apiRequest('GET', `stories/${id}`);
      const story = (raw && raw.story) || raw || {};
      const strip = (value) => stripHtml(String(value || '')).trim();
      const status = String(story.status || '');
      return {
        id,
        title: String(story.title || ''),
        status,
        statusText: STORY_STATUS_TEXT[status] || status,
        stage: String(story.stage || ''),
        stageText: STORY_STAGE_TEXT[story.stage] || String(story.stage || ''),
        assignedTo: story.assignedTo && (story.assignedTo.realname || story.assignedTo.account) || '',
        pri: story.pri,
        estimate: story.estimate,
        blocks: [],
        description: strip(story.spec),
        acceptance: strip(story.verify),
        url: `${viewPath('story', 'storyID', id)}`,
      };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const html = await this.#page(`${viewPath('story', 'storyID', id)}`);
    const title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/\s*-\s*[^-]*-\s*禅道\s*$/, '').trim();
    const blocks = [];
    const detailRe = /<div class=["']detail-title["']>([\s\S]*?)<\/div>\s*<div class=["']detail-content[^"']*["']>([\s\S]*?)<\/div>\s*<\/div>/gi;
    let m;
    while ((m = detailRe.exec(html))) blocks.push({ title: stripHtml(m[1]).trim(), text: stripHtml(m[2]).trim() });
    const stageMatch = html.match(/<th>所处阶段<\/th>\s*<td>\s*([\s\S]*?)\s*<\/td>/);
    const statusMatch = html.match(/status-story status-([a-z]+)/);
    const contentBlocks = blocks.filter((b) => !/历史记录|附件|评论/.test(b.title));
    return {
      id,
      title: title.replace(/^STORY\s*#\d+\s*/, '').trim(),
      status: statusMatch ? statusMatch[1] : '',
      stage: stageMatch ? stripHtml(stageMatch[1]).trim() : '',
      blocks: contentBlocks,
      description: contentBlocks.map((b) => (b.title ? b.title + '\n' : '') + b.text).join('\n\n'),
      url: `${viewPath('story', 'storyID', id)}`,
    };
  }

  async #enrichBugStatuses(rows) {
    const pending = rows.filter((row) => !row.status || row.status === 'delay');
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
        } else if (row.status === 'delay') {
          // Detail failed: list status=delay is ZenTao's "过期BUG" overlay, not a real status.
          const fallback = row.closedDate ? 'closed' : row.resolution ? 'resolved' : 'active';
          row.status = fallback;
          row.statusText = BUG_STATUS_TEXT[fallback] || fallback;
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
      current = String((data && data.status) || (data && data.bug && data.bug.status) || '');
    } catch (error) {
      current = '';
    }
    // 按当前状态给出可执行的动作（22.x 里激活后的状态可能是 confirmed）
    const normalized = current === 'confirmed' ? 'active' : current;
    let keys;
    if (normalized === 'closed') keys = ['active'];
    else if (normalized === 'resolved') keys = ['closed', 'active'];
    else if (normalized === 'active') keys = ['resolved', 'closed'];
    else keys = ['resolved', 'closed', 'active'];
    const options = keys.map((key) => ({ key, label: BUG_STATUS_TEXT[key] || key }));
    return { current, options };
  }

  /** Change the actual BUG status through ZenTao's workflow action pages. */
  async setBugStatus(bugId, statusKey, executionId = 0) {
    const id = Number(bugId);
    const key = String(statusKey || '');
    if (key === 'resolved') {
      const result = await this.resolveBug(id, 'fixed', '', executionId);
      if (result && result.ok) this.taskCache.delete('bug-status:' + id);
      return result;
    }
    if (key !== 'closed' && key !== 'active') return { ok: false, error: '目标状态不存在' };
    const action = key === 'closed' ? 'close' : 'activate';
    // 22.x：旧 /bug-<action>-<id>.html 已下线，改走 index.php 的确认表单。
    // 表单由前端 JS 渲染，直接整包回传会带上 files/formSchema 等字段导致会话校验失败，
    // 所以这里只挑必需的几个字段（uid + 业务字段）提交。
    // 先取需要的信息（REST 会切换会话），再重新登录拿一张干净的网页会话，
    // 最后才去取表单页的 uid —— uid 与当前会话绑定，顺序错了会被判「登录已超时」。
    let build = '';
    let assignee = '';
    if (action === 'activate') {
      try {
        const data = await this.#apiRequest('GET', `bugs/${id}`);
        const bug = (data && data.bug) || data || {};
        const raw = bug.openedBuild;
        const first = Array.isArray(raw) ? raw[0] : raw;
        build = typeof first === 'string' ? first : (first && (first.id || first.title)) || '';
        const owner = bug.assignedTo;
        assignee = (owner && (owner.account || owner)) || '';
      } catch (error) {
        /* 用默认值 */
      }
    }
    await this.login(true);
    const pagePath = `/index.php?m=bug&f=${action}&bugID=${id}`;
    const html = await this.#freshPage(pagePath);
    const uid = (html.match(/name="uid"[^>]*value="([^"]*)"/) || [])[1] || '';
    const form = { uid, comment: '' };
    if (action === 'activate') {
      form.openedBuild = build || 'trunk';
      form.assignedTo = assignee || this.account;
    } else {
      form.resolution = 'fixed';
    }
    const res = await this.post(pagePath, form, pagePath);
    const parsed = parseFormResponse(res, `bug-${action}`);
    const result = parsed && parsed.ok === false ? parsed : Object.assign({ ok: true, status: key }, parsed);
    if (result && result.ok) {
      this.taskCache.delete('bug-status:' + id);
      this.#invalidateTeamBugCaches(executionId);
    }
    return result;
  }

  async bugDetail(bugId) {
    const id = Number(bugId);
    // 22.x：bug-view-<id>.html 已 302，改走 REST（返回完整字段）
    try {
      const raw = await this.#apiRequest('GET', `bugs/${id}`);
      const bug = (raw && raw.bug) || raw || {};
      const strip = (value) => stripHtml(String(value || '')).trim();
      const status = String(bug.status || '');
      return {
        id,
        title: String(bug.title || ''),
        status,
        statusText: BUG_STATUS_TEXT[status] || status,
        resolution: String(bug.resolution || ''),
        resolutionText: strip(bug.resolution),
        assignedTo: bug.assignedTo && (bug.assignedTo.realname || bug.assignedTo.account) || '',
        assignedToAccount: bug.assignedTo && bug.assignedTo.account || '',
        severity: bug.severity,
        pri: bug.pri,
        steps: strip(bug.steps),
        blocks: [],
        description: strip(bug.steps),
        url: `${viewPath('bug', 'bugID', id)}`,
      };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const html = await this.#page(`${viewPath('bug', 'bugID', id)}`);
    const title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/\s*-\s*[^-]*-\s*禅道\s*$/, '').trim();
    const blocks = [];
    const detailRe = /<div class=["']detail-title["']>([\s\S]*?)<\/div>\s*<div class=["']detail-content[^"']*["']>([\s\S]*?)<\/div>\s*<\/div>/gi;
    let m;
    while ((m = detailRe.exec(html))) blocks.push({ title: stripHtml(m[1]).trim(), text: stripHtml(m[2]).trim() });
    const resMatch = html.match(/<th>方案<\/th>\s*<td>([\s\S]*?)<\/td>/);
    const contentBlocks = blocks.filter((b) => !/历史记录|附件|评论/.test(b.title));
    return {
      id,
      title: title.replace(/^BUG\s*#\d+\s*/, '').trim(),
      blocks: contentBlocks,
      resolution: resMatch ? stripHtml(resMatch[1]).trim() : '',
      description: contentBlocks.map((b) => (b.title ? b.title + '\n' : '') + b.text).join('\n\n'),
      url: `${viewPath('bug', 'bugID', id)}`,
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

  /** Members of an iteration's team（22.x：团队页已下线，直接由该迭代任务反推）。 */
  async executionMembers(executionId) {
    const html = '';
    const users = [];
    for (const row of []) {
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
    if (users.length) return [...new Map(users.map((user) => [user.value, user])).values()];
    // 22.x 的团队页已下线：优先复用 teamTasks 已经取回的该迭代任务，避免再发一轮请求；
    // 缓存缺失时才回源（每个迭代一次）。
    const restored = new Map();
    const warm = this.taskCache.get('team-exec:' + executionId);
    let data = null;
    if (warm && Date.now() - warm.at < 30 * 60 * 1000) {
      data = { tasks: (warm.value || []).map((row) => ({ assignedTo: { account: row.assignedToAccount, realname: row.assignedTo } })) };
    } else {
      data = await this.#apiRequest('GET', `executions/${Number(executionId)}/tasks?limit=1000`).catch(() => null);
    }
    for (const task of (Array.isArray(data && data.tasks) ? data.tasks : [])) {
      const owner = task.assignedTo;
      if (!owner) continue;
      const account = typeof owner === 'object' ? String(owner.account || '') : String(owner);
      const label = typeof owner === 'object' ? String(owner.realname || owner.account || '') : String(owner);
      if (!account || account === 'closed') continue;
      restored.set(account, { value: account, label: label || account });
    }
    return [...restored.values()];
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
    form.set('branch', '0');
    form.set('grade', '1');
    form.set('parent', '0');
    form.set('category', 'feature');
    form.set('pri', String(input.priority || 3));
    form.set('estimate', '');
    // ZenTao's separate rich-text fields: spec = 需求描述, verify = 验收标准.
    // Do not merge these, otherwise the acceptance content only appears inside
    // the description section on the story detail page.
    form.set('spec', input.description || '');
    form.set('verify', input.acceptance || '');
    form.set('status', 'active');
    form.set('type', 'story');
    form.set('keywords', '');
    form.set('needNotReview', '1');
    // 22.7 的 buildStoryForCreate() 会对 reviewer 直接 array_filter，
    // 缺少 reviewer[] 参数时会传入 null 导致 PHP Fatal error；这里显式传空数组。
    form.set('reviewer[]', '');
    form.set('mailto[]', '');
    form.set('contactList', '');
    form.set('fileList', '[]');
    if (input.assignedTo) form.set('assignedTo', input.assignedTo);
    // 22.x：旧的 story-create-*.html 已下线，改走 index.php 表单；用页面默认值补齐其它必填项
    const executionId = Number(input.executionId) || 0;
    // 22.7 的 story->create() 用 objectID 接收项目/迭代 ID；旧参数 executionID 会被当成 extra，
    // 导致需求建出来但没有关联到迭代。
    const objectQuery = executionId ? `&objectID=${executionId}` : '&objectID=0';
    const query = `productID=${input.productId}&branch=0&moduleID=${input.moduleId || 0}&storyID=0${objectQuery}&objectType=&extra=&type=story`;
    const pagePath = `/index.php?m=story&f=create&${query}`;
    const html = await this.#freshPage(pagePath);
    const base = parseFormFields(html);
    for (const [key, value] of form.entries()) base[key] = value;
    if (!base.uid) base.uid = randomUid();
    base.product = String(input.productId);
    // controller 支持 POST execution（项目/迭代 ID）；显式传入保证新建后关联到所选迭代。
    if (executionId) base.execution = String(executionId);
    if (!base.category) base.category = 'feature';
    const res = await this.post(pagePath, base, pagePath);
    if (/Fatal error|Uncaught TypeError/i.test(String(res && res.text))) {
      throw new ZenTaoError('当前禅道版本不支持通过接口新建需求，请到禅道页面手动新建', 'ZT_UNSUPPORTED');
    }
    return parseFormResponse(res, 'story-create');
  }

  /** Create a bug; executionId + projectId bind it to the iteration. */
  async createBug(input) {
    // 22.x：旧的 bug-create-*.html 已下线，REST POST /bugs 可用（实测返回完整对象）
    const payload = {
      product: Number(input.productId),
      title: String(input.title || ''),
      severity: Number(input.severity || 3),
      pri: Number(input.priority || 3),
      type: input.type || 'codeerror',
      steps: String(input.steps || ''),
      openedBuild: String(input.openedBuild || 'trunk'),
      assignedTo: input.assignedTo || '',
      project: Number(input.projectId || 0),
      execution: Number(input.executionId || 0),
      os: input.os || '',
      browser: input.browser || '',
    };
    const data = await this.#apiRequest('POST', 'bugs', payload);
    const row = (data && (data.bug || data)) || {};
    const id = Number(row.id) || 0;
    if (id) {
      for (const key of [...this.taskCache.keys()]) {
        if (String(key).startsWith('team-bug-exec:') || String(key) === 'team-bugs') this.taskCache.delete(key);
      }
    }
    return { ok: true, id, title: row.title || payload.title, url: id ? `${viewPath('bug', 'bugID', id)}` : '' };
  }

  /** 删除 BUG（22.x：REST DELETE，软删）。 */
  async deleteBug(bugId) {
    const id = Number(bugId);
    if (!id) throw new ZenTaoError('BUG ID 不能为空', 'ZT_INPUT');
    await this.#apiRequest('DELETE', `bugs/${id}`);
    for (const key of [...this.taskCache.keys()]) {
      if (String(key).startsWith('team-bug-exec:') || String(key) === 'team-bugs') this.taskCache.delete(key);
    }
    return { ok: true, id };
  }

  /** 删除迭代（22.x：REST DELETE）。 */
  async deleteExecution(executionId) {
    const id = Number(executionId);
    if (!id) throw new ZenTaoError('迭代 ID 不能为空', 'ZT_INPUT');
    await this.#apiRequest('DELETE', `executions/${id}`);
    this.execRestCache = null;
    this.execCache = null;
    return { ok: true, id };
  }

  /** 删除需求（22.x：REST DELETE，软删）。 */
  async deleteStory(storyId) {
    const id = Number(storyId);
    if (!id) throw new ZenTaoError('需求 ID 不能为空', 'ZT_INPUT');
    await this.#apiRequest('DELETE', `stories/${id}`);
    for (const key of [...this.taskCache.keys()]) {
      if (String(key).startsWith('team-story-exec:') || String(key) === 'team-stories') this.taskCache.delete(key);
    }
    return { ok: true, id };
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
    const html = await this.#freshPage(`/bug-edit-${bugId}.html`);
    return selectOptions(html, 'module')
      .filter((option) => option.value !== '')
      .map((option) => ({ value: String(option.value), label: option.label || '/' }));
  }

  /** Change a BUG's module（22.x：REST PUT 优先，旧 bug-edit 表单仅作兜底）。 */
  async changeBugModule(bugId, moduleId) {
    try {
      await this.#apiRequest('PUT', `bugs/${Number(bugId)}`, { module: Number(moduleId) || 0 });
      this.moduleCache.delete(`bug:${bugId}`);
      return { ok: true, id: Number(bugId), moduleId: Number(moduleId) || 0 };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const html = await this.#freshPage(`/bug-edit-${bugId}.html`);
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
  async assignOptions(type, id, executionId = 0) {
    const kind = type === 'bug' ? 'bug' : 'story';
    const path = kind === 'bug' ? `/bug-assignTo-${id}.html` : `/story-assignTo-${id}.html`;
    let status = '';
    const users = new Map();
    const addUser = (value, label) => {
      const account = String(value || '').trim();
      if (!account || account === 'closed' || account === 'system' || users.has(account)) return;
      const name = String(label || account).replace(/^[A-Za-z]{1,3}:/, '').trim() || account;
      users.set(account, { value: account, label: name });
    };
    // 22.x 的 assignTo 页面只剩空壳。用户表（10 分钟缓存）已包含全部可指派
    // 账号，直接走它；不要再每次点开都先等一次无效的旧页面请求。
    const names = await this.#accountNames().catch(() => new Map());
    for (const [account, realname] of names) addUser(account, realname || account);
    if (users.size) return { users: [...users.values()], status };
    // 用户表不可用时再退回旧页面 / 迭代成员，兼容老版本或接口受限的账号。
    try {
      const html = await this.#page(path);
      status = (html.match(/<input[^>]*name=['"]status['"][^>]*value=['"]([^'"]*)['"]/i) || [])[1] || '';
      for (const option of selectOptions(html, 'assignedTo')) addUser(option.value, option.label || option.value);
      if (users.size) return { users: [...users.values()], status };
    } catch (error) {
      /* 22.x 的 assignTo 页面已不可用，继续走成员兜底 */
    }
    const execId = Number(executionId) || 0;
    if (execId) {
      const team = await this.taskTeam(execId).catch(() => []);
      for (const user of team || []) addUser(user && user.value, user && user.label);
    }
    return { users: [...users.values()], status };
  }

  /** All ZenTao users available for assignment (cached account -> name map). */
  async assignableUsers() {
    const names = await this.#accountNames().catch(() => new Map());
    return [...names].map(([account, realname]) => ({
      value: account,
      label: realname || account,
    }));
  }

  /** Re-assign one story/bug; ZenTao posts to the same assignTo endpoint. */
  async assignItem(type, id, assignedTo) {
    const kind = type === 'bug' ? 'bug' : 'story';
    const target = String(assignedTo || '');
    if (kind === 'story') {
      // ZenTao 22.7 的 PUT /stories/{id} 会返回成功但忽略 assignedTo；
      // 真正生效的是 REST v1 的 POST /stories/{id}/assign。
      try {
        const data = await this.#apiRequest('POST', `stories/${Number(id)}/assign`, {
          assignedTo: target,
          comment: '',
        });
        const assigned = data && data.assignedTo && (data.assignedTo.account || data.assignedTo);
        if (assigned !== undefined && String(assigned) !== target) {
          throw new ZenTaoError('禅道未确认需求指派结果', 'ZT_API');
        }
        this.clearAssignCache();
        return { ok: true, type: kind, id: Number(id), assignedTo: target };
      } catch (error) {
        if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
      }
    }
    try {
      await this.#apiRequest('PUT', `${kind === 'bug' ? 'bugs' : 'stories'}/${Number(id)}`, { assignedTo: target });
      this.clearAssignCache();
      return { ok: true, type: kind, id: Number(id), assignedTo: target };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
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
    const html = await this.#freshPage(`${viewPath('execution', 'executionID', id)}`);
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
    // REST 查询要放在取表单页之前：调用 REST 会让网页会话失效
    let productId = Number(input && input.productId) || 0;
    if (!productId) {
      // 项目本身没有 product 字段：取该项目已有迭代的 products[0]（22.x 的 REST 里有）
      const data = await this.#apiRequest('GET', 'executions?limit=100').catch(() => null);
      const rows = Array.isArray(data && data.executions) ? data.executions : [];
      const own = rows.filter((row) => Number(row && row.project) === projectId);
      // 列表接口不带 products，取一条已有迭代的详情才有
      for (const row of own) {
        const detail = await this.#apiRequest('GET', `executions/${Number(row.id)}`).catch(() => null);
        const list = Array.isArray(detail && detail.products) ? detail.products : [];
        const first = Number(list[0] && list[0].id) || 0;
        if (first) { productId = first; break; }
      }
    }
    // 22.x：execution-create-<projectId>.html 已下线，改走 index.php 表单
    const pagePath = `/index.php?m=execution&f=create&projectID=${projectId}`;
    const pageHtml = await this.#freshPage(pagePath);
    const base = parseFormFields(pageHtml);
    for (const [key, value] of form.entries()) base[key] = value;
    if (!base.uid) base.uid = randomUid();
    const payload = new URLSearchParams();
    for (const [key, value] of Object.entries(base)) {
      if (key === 'products[]') continue;
      payload.set(key, String(value));
    }
    if (productId) payload.set('products[]', String(productId));
    const res = await this.post(pagePath, payload, pagePath);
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
      url: id ? `${viewPath('execution', 'executionID', id)}` : `/index.php?m=project&f=execution&projectID=${encodeURIComponent(String(projectId))}`,
    };
  }

  /** Change a story stage through the batch endpoint. */
  async changeStoryStage(storyIds, stage) {
    const ids = (Array.isArray(storyIds) ? storyIds : [storyIds]).map((id) => Number(id)).filter(Boolean);
    const value = String(stage || '');
    // 22.x：REST PUT stories/{id} 支持直接改阶段，逐个提交
    let restOk = 0;
    for (const id of ids) {
      try {
        // 22.7 的 PUT /stories/{id} 是覆盖式更新：只传 stage 会把 assignedTo 清空。
        // 改阶段前先读当前需求，把指派人（以及其它会被置空的字段）原样带上。
        let current = {};
        try {
          const raw = await this.#apiRequest('GET', `stories/${id}`);
          current = (raw && raw.story) || raw || {};
        } catch (error) {
          /* 读不到详情时仍然尝试改阶段 */
        }
        const assigned = current.assignedTo && (current.assignedTo.account || current.assignedTo);
        const assignedAccount = typeof assigned === 'string' ? assigned : '';
        await this.#apiRequest('PUT', `stories/${id}`, { stage: value });
        // REST PUT 改阶段会把 assignedTo 清空，而且 PUT 本身不接收 assignedTo；
        // 用真实的指派接口把原指派人恢复回来。
        if (assignedAccount && assignedAccount !== 'closed') {
          await this.assignItem('story', id, assignedAccount);
        }
        restOk += 1;
      } catch (error) {
        restOk = -1;
        break;
      }
    }
    if (restOk === ids.length && ids.length) {
      return { ok: true, id: ids.length === 1 ? ids[0] : null, updated: ids.length, message: '操作成功' };
    }
    const form = new URLSearchParams();
    for (const id of ids) form.append('storyIdList[]', String(id));
    const res = await this.post(`/story-batchChangeStage-${value}.html`, form);
    return parseFormResponse(res, 'story-batchChangeStage');
  }

  /** Actual story-status transitions offered to the signed-in user. */
  async storyStatusOptions(storyId) {
    const id = Number(storyId);
    // 22.x：先看 REST 里的当前状态，再据此给出可执行的动作
    let status = '';
    try {
      const data = await this.#apiRequest('GET', `stories/${id}`);
      status = String((data && data.status) || (data && data.story && data.story.status) || '');
    } catch (error) {
      /* 落到页面探测 */
    }
    if (!status) {
      // 老版本：从详情页里找关闭/激活入口
      try {
        const html = await this.#page(`${viewPath('story', 'storyID', id)}`);
        const options = [];
        if (/\/story-close-\d+\.html/i.test(html)) options.push({ key: 'closed', label: '关闭需求' });
        if (/\/story-activate-\d+\.html/i.test(html)) options.push({ key: 'active', label: '激活需求' });
        if (options.length) return options;
      } catch (error) {
        /* 继续用默认规则 */
      }
      return [
        { key: 'closed', label: '关闭需求' },
        { key: 'active', label: '激活需求' },
      ];
    }
    if (status === 'closed') return [{ key: 'active', label: '激活需求' }];
    return [{ key: 'closed', label: '关闭需求' }];
  }

  /** Change the actual story status, relying on ZenTao's own permission checks. */
  async changeStoryStatus(storyId, status) {
    const id = Number(storyId);
    const payload = status === 'closed' ? { status: 'closed', closedReason: 'done' } : status === 'active' ? { status: 'active' } : null;
    if (payload) {
      try {
        await this.#apiRequest('PUT', `stories/${id}`, payload);
        return { ok: true, id, status };
      } catch (error) {
        if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
      }
    }
    // 22.x：走 index.php 的关闭/激活确认表单
    const route = status === 'closed' ? 'close' : status === 'active' ? 'activate' : '';
    if (route) {
      const pagePath = `/index.php?m=story&f=${route}&storyID=${id}`;
      try {
        const html = await this.#freshPage(pagePath);
        if (route === 'close' ? /name="closedReason"/.test(html) : /name="uid"/.test(html)) {
          const fields = parseFormFields(html);
          if (route === 'close') {
            if (!fields.closedReason) fields.closedReason = 'done';
            if (!fields.status) fields.status = 'closed';
          }
          fields.comment = fields.comment || '';
          const res = await this.post(pagePath, fields);
          const parsed = parseFormResponse(res, `story-${route}`);
          if (parsed && parsed.ok !== false) return parsed;
        }
      } catch (error) {
        /* 落到老版本表单流程 */
      }
    }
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
  async resolveBug(bugId, resolution, comment = '', executionId = 0) {
    try {
      await this.#apiRequest('PUT', `bugs/${Number(bugId)}`, { status: 'resolved', resolution: resolution || 'fixed', resolvedBuild: 'trunk' });
      this.taskCache.delete('bug-status:' + Number(bugId));
      this.#invalidateTeamBugCaches(executionId);
      return { ok: true, id: Number(bugId), status: 'resolved' };
    } catch (error) {
      if (!/HTTP (404|405)/.test(String(error && error.message))) throw error;
    }
    const form = new URLSearchParams();
    form.set('resolution', resolution);
    form.set('status', 'resolved');
    form.set('comment', comment);
    form.set('resolvedBuild', 'trunk');
    const res = await this.post(`/bug-resolve-${bugId}.html`, form);
    const result = parseFormResponse(res, 'bug-resolve');
    if (result && result.ok) {
      this.taskCache.delete('bug-status:' + Number(bugId));
      this.#invalidateTeamBugCaches(executionId);
    }
    return result;
  }

  /** Project status action: close|suspend|activate|start. */
  async changeProjectStatus(projectId, action) {
    const id = Number(projectId);
    const route = action === 'close' ? 'close' : action === 'suspend' ? 'suspend' : action === 'activate' ? 'activate' : action === 'start' ? 'start' : '';
    if (route && id) {
      // 22.x：旧的 /project-<action>-<id>.html 已下线，改走 index.php 的确认表单
      const pagePath = `/index.php?m=project&f=${route}&projectID=${id}`;
      try {
        const html = await this.#freshPage(pagePath);
        if (/<form[^>]*f=${route}/i.test(html) || /name="uid"/.test(html)) {
          const fields = parseFormFields(html);
          if (route === 'close' && !fields.realEnd) fields.realEnd = new Date().toISOString().slice(0, 10);
          fields.comment = '';
          const res = await this.post(pagePath, fields);
          const parsed = parseFormResponse(res, `project-${action}`);
          if (parsed && parsed.ok !== false) {
            this.#invalidateProjectsCache();
            return parsed;
          }
        }
      } catch (error) {
        /* 落到老版本表单流程 */
      }
    }
    const form = new URLSearchParams();
    form.set('comment', '');
    form.set('status', projectStatusValue(action));
    const res = await this.post(`/project-${action}-${id}.html`, form);
    const parsed = parseFormResponse(res, `project-${action}`);
    if (parsed && parsed.ok !== false) this.#invalidateProjectsCache();
    return parsed;
  }

  /** Execution status action: close|suspend|activate|start. */
  async changeExecutionStatus(executionId, action) {
    const id = Number(executionId);
    const route = action === 'close' ? 'close' : action === 'suspend' ? 'suspend' : action === 'start' || action === 'activate' ? 'start' : '';
    if (route && id) {
      const pagePath = `/index.php?m=execution&f=${route}&executionID=${id}`;
      try {
        const html = await this.#freshPage(pagePath);
        if (/name="uid"/.test(html)) {
          const fields = parseFormFields(html);
          if (route === 'close' && !fields.realEnd) fields.realEnd = new Date().toISOString().slice(0, 10);
          fields.comment = '';
          const res = await this.post(pagePath, fields);
          const parsed = parseFormResponse(res, `execution-${action}`);
          if (parsed && parsed.ok !== false) {
            this.#invalidateExecCache();
            return parsed;
          }
        }
      } catch (error) {
        /* 回退旧版本表单 */
      }
    }
    const form = new URLSearchParams();
    form.set('comment', '');
    form.set('status', projectStatusValue(action));
    const res = await this.post(`/execution-${action}-${executionId}.html`, form);
    const parsed = parseFormResponse(res, `execution-${action}`);
    if (parsed && parsed.ok !== false) this.#invalidateExecCache();
    return parsed;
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
      const changed = json.changes && Array.isArray(json.changes.objectList) ? json.changes.objectList[0] : null;
      const responseId = json.id || (json.idList && json.idList[0]) || changed;
      return {
        ok: true,
        id: responseId ? Number(responseId) : null,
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

// 项目「项目描述」里可能直接粘贴或通过富文本链接放入飞书文档地址。
function normalizeProjectUrl(raw) {
  const url = decodeHtmlEntities(String(raw == null ? '' : raw))
    .trim()
    .replace(/[)\]}>.,;!?，。；：、）】]+$/g, '');
  if (!/^https?:\/\//i.test(url)) return '';
  try {
    new URL(url);
    return url;
  } catch (error) {
    return '';
  }
}

function cleanProjectLinkLabel(value) {
  return decodeHtmlEntities(String(value == null ? '' : value))
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/[^\s"'<>]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s•·\-–—|]+/, '')
    .replace(/[\s：:,，。；;、|/\-–—]+$/, '')
    .trim();
}

/**
 * Extract every http(s) link from a project description, using the text
 * immediately before each link as its display label.
 */
export function extractProjectLinks(description) {
  const html = decodeHtmlEntities(description);
  if (!html) return [];
  const links = [];
  let buffer = '';
  const flush = () => {
    buffer = '';
  };
  const add = (url, labelText) => {
    const href = normalizeProjectUrl(url);
    if (!href) return;
    const label = cleanProjectLinkLabel(labelText) || '文档地址';
    links.push({ label, url: href });
  };
  const tokenRe =
    /<a\b([^>]*)>([\s\S]*?)<\/a>|<\/?(?:p|div|li|tr|ul|ol|td|th|table|h[1-6]|br)\b[^>]*>|<[^>]+>|[^<]+/gi;
  let match;
  while ((match = tokenRe.exec(html))) {
    const token = match[0];
    if (match[2] !== undefined) {
      const attrs = match[1] || '';
      const inner = match[2] || '';
      const innerText = decodeHtmlEntities(inner.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      let href = hrefMatch ? hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '' : '';
      if (!href) {
        const innerUrl = innerText.match(/https?:\/\/[^\s"'<>]+/i);
        href = innerUrl ? innerUrl[0] : '';
      }
      const label = cleanProjectLinkLabel(innerText) || cleanProjectLinkLabel(buffer);
      add(href, label);
      flush();
      continue;
    }
    if (/^<\/?(?:p|div|li|tr|ul|ol|td|th|table|h[1-6]|br)\b/i.test(token)) {
      flush();
      continue;
    }
    if (/^<[^>]+>$/.test(token)) continue;
    const text = decodeHtmlEntities(token);
    const urlRe = /https?:\/\/[^\s"'<>]+/gi;
    let last = 0;
    let urlMatch;
    while ((urlMatch = urlRe.exec(text))) {
      buffer += text.slice(last, urlMatch.index);
      const href = normalizeProjectUrl(urlMatch[0]);
      if (href) {
        add(href, buffer);
        flush();
      }
      last = urlMatch.index + urlMatch[0].length;
    }
    buffer += text.slice(last);
  }
  return links;
}

function extractFeishuUrl(description) {
  const text = decodeHtmlEntities(description);
  if (!text) return '';
  const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const raw of urls) {
    const url = raw.replace(/[)\]}>.,;!?，。；）]+$/g, '');
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (
        host === 'feishu.cn' ||
        host.endsWith('.feishu.cn') ||
        host === 'larksuite.com' ||
        host.endsWith('.larksuite.com') ||
        host === 'larkoffice.com' ||
        host.endsWith('.larkoffice.com')
      ) {
        return url;
      }
    } catch (error) {
      /* 忽略描述里的非 URL 文本 */
    }
  }
  return '';
}

// 项目描述里的「功能矩阵」文本后面通常紧跟一个文档链接。
function extractMatrixUrl(description) {
  const text = decodeHtmlEntities(description);
  const marker = text.indexOf('功能矩阵');
  if (marker < 0) return '';
  const match = text.slice(marker + 4).match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return '';
  return match[0].replace(/[)\]}>.,;!?，。；）]+$/g, '');
}

// 「我的档案」页面显示当前账号的权限分组，例如「职位：项目经理 / 权限：项目经理 高层管理」。
// REST user 接口的 role 是职位，不是权限分组；这里从页面里提取「权限」单元格。
export function parseProfilePermissions(html) {
  const text = String(html || '');
  if (!text) return [];
  const patterns = [
    /<span[^>]*>\s*权限\s*<\/span>\s*<\/div>\s*<div[^>]*>([\s\S]*?)<\/div>/i,
    /<th[^>]*>\s*权限\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const value = stripHtml(match[1]).trim();
    if (value) return value.split(/\s+/).filter(Boolean);
  }
  return [];
}

// 禅道「组织视图」页面把用户表（account/realname/role/dept）嵌在
// zui-create-dtable 属性里；单用户 REST 的 dept 对部分账号是过期值，优先用页面数据。
function parseCompanyUserProfiles(html) {
  const text = String(html || '');
  const attr = text.match(/zui-create-dtable=(?:"([\s\S]*?)"|'([\s\S]*?)')/);
  if (!attr) return new Map();
  const decoded = decodeHtmlEntities(attr[1] || attr[2] || '');
  const dataIndex = decoded.lastIndexOf('"data":[');
  if (dataIndex < 0) return new Map();
  const start = decoded.indexOf('[', dataIndex);
  if (start < 0) return new Map();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < decoded.length; i += 1) {
    const ch = decoded[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return new Map();
  let rows;
  try {
    rows = JSON.parse(decoded.slice(start, end + 1));
  } catch (error) {
    return new Map();
  }
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    const account = String((row && row.account) || '').trim().toLowerCase();
    if (!account) continue;
    map.set(account, {
      role: String((row && row.role) || '').trim(),
      deptId: Number(row && row.dept) || 0,
    });
  }
  return map;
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
 * 首页折线图数据：区间内每天关闭的研发需求 / BUG / 完成任务数量。
 * 关闭口径与团队统计保持一致：需求看 closedDate（已关闭），BUG 看 resolvedDate，任务看 done + resolvedDate。
 */
export function buildClosedRange({ stories = [], tasks = [], bugs = [], from, to, maxDays = 92 } = {}) {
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
  const countByDay = (rows, match) => days.map(({ date }) => rows.filter((item) => match(item, date)).length);
  const storyValues = countByDay(devStories, (item, date) => item.status === 'closed' && item.closedDate === date);
  const bugValues = countByDay(bugs, (item, date) => item.resolvedDate === date);
  const taskValues = countByDay(tasks, (item, date) => item.status === 'done' && item.resolvedDate === date);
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

/**
 * 团队投入时间：每人一条，按迭代汇总「已消耗工时」（consumed）。
 * 规则：只算有工时（consumed > 0）的任务，且以任务的指派人为准。
 */
export function buildWorkload({ tasks = [] } = {}) {
  const members = new Map();
  for (const task of tasks) {
    const hours = Number(task.consumed) || 0;
    if (hours <= 0) continue;
    const rawAccount = String(task.assignedToAccount || '').toLowerCase();
    // closed / system 是禅道内置账号，不算人
    const account = rawAccount === 'closed' || rawAccount === 'system' ? '' : rawAccount;
    const name = account ? String(task.assignedTo || '').trim() || account : '未指派';
    const key = account || 'name:' + name;
    if (!members.has(key)) members.set(key, { account, name, total: 0, items: new Map() });
    const member = members.get(key);
    member.total += hours;
    // 按「项目」统计：优先 task.projectId/projectName，缺失时从「项目 / 迭代」标签里截项目名
    const executionLabel = String(task.executionName || task.executionLabel || '').trim();
    const labelProject = executionLabel.includes(' / ') ? executionLabel.split(' / ')[0].trim() : '';
    const projectName = String(task.projectName || '').trim() || labelProject || '未关联项目';
    const projectId = Number(task.projectId || task.project) || 0;
    const projectKey = String(projectId || projectName || 'unknown');
    if (!member.items.has(projectKey)) {
      member.items.set(projectKey, {
        projectId,
        name: projectName,
        hours: 0,
        tasks: 0,
      });
    }
    const item = member.items.get(projectKey);
    item.hours += hours;
    item.tasks += 1;
  }
  const rows = [...members.values()]
    .map((member) => ({
      account: member.account,
      name: member.name,
      total: Math.round(member.total * 100) / 100,
      items: [...member.items.values()]
        .map((item) => Object.assign({}, item, { hours: Math.round(item.hours * 100) / 100 }))
        .sort((a, b) => b.hours - a.hours),
    }))
    .filter((member) => member.items.length)
    .sort((a, b) => b.total - a.total);
  const totalHours = Math.round(rows.reduce((sum, member) => sum + member.total, 0) * 100) / 100;
  return { members: rows, totalHours };
}

/**
 * 今日完成任务排行榜：已完成按指派人、已关闭按解决人统计。
 * 供团队概况和普通成员的仪表盘共用。
 */
export function buildDoneLeaderboard({ tasks = [], members = [], todayKey = '', nameOfAccount = null } = {}) {
  const names = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    const account = String((member && member.account) || '').trim().toLowerCase();
    const name = String((member && (member.label || member.name)) || '').trim();
    if (account && name) names.set(account, name);
  }
  for (const item of Array.isArray(tasks) ? tasks : []) {
    const assignedAccount = String((item && item.assignedToAccount) || '').trim().toLowerCase();
    const assignedName = String((item && item.assignedTo) || '').trim();
    if (assignedAccount && assignedName) names.set(assignedAccount, assignedName);
    const resolverAccount = String((item && item.resolverAccount) || '').trim().toLowerCase();
    const resolverName = String((item && item.resolver) || '').trim();
    if (resolverAccount && resolverName) names.set(resolverAccount, resolverName);
  }
  const nameOf =
    typeof nameOfAccount === 'function'
      ? nameOfAccount
      : (account) => (names.get(String(account || '').toLowerCase()) || account || '未指派').trim();
  const day = todayKey || (() => {
    const now = new Date();
    return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  })();

  const doneByAccount = new Map();
  for (const item of tasks) {
    if (item.status !== 'done' || item.resolvedDate !== day) continue;
    const account = String(item.assignedToAccount || '').toLowerCase();
    if (account === 'closed' || account === 'system') continue;
    const name = String(item.assignedTo || '').trim() || nameOf(item.assignedToAccount);
    const key = account || 'name:' + (name || '未指派');
    const hit = doneByAccount.get(key) || { account, name: name || '未指派', count: 0 };
    hit.count += 1;
    doneByAccount.set(key, hit);
  }
  const closedByAccount = new Map();
  for (const item of tasks) {
    if (item.status !== 'closed' || item.resolvedDate !== day) continue;
    const account = String(item.resolverAccount || '').toLowerCase();
    if (account === 'closed' || account === 'system') continue;
    const name = String(item.resolver || '').trim() || nameOf(item.resolverAccount);
    const key = account || 'name:' + (name || '未指派');
    const hit = closedByAccount.get(key) || { account, name: name || '未指派', count: 0 };
    hit.count += 1;
    closedByAccount.set(key, hit);
  }
  const leaderboard = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    const rawAccount = String((member && member.account) || '').trim();
    const account = rawAccount.toLowerCase();
    const name = String((member && (member.label || member.name)) || rawAccount).trim();
    if (!rawAccount || !name || account === 'closed' || account === 'system') continue;
    leaderboard.set(account, { account, name, done: 0, closed: 0, count: 0 });
  }
  for (const [key, hit] of doneByAccount) {
    const row = leaderboard.get(key) || { account: hit.account, name: hit.name, done: 0, closed: 0, count: 0 };
    row.done = hit.count;
    leaderboard.set(key, row);
  }
  for (const [key, hit] of closedByAccount) {
    const row = leaderboard.get(key) || { account: hit.account, name: hit.name, done: 0, closed: 0, count: 0 };
    row.closed = hit.count;
    leaderboard.set(key, row);
  }
  for (const row of leaderboard.values()) row.count = row.done + row.closed;
  return [...leaderboard.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'),
  );
}

export function buildTeamBrief({ role, me, stories, tasks, bugs, executions: executionsIn, projects, members: membersIn }) {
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

const doneRanking = buildDoneLeaderboard({ tasks, members: membersIn, todayKey, nameOfAccount });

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
  workload: buildWorkload({ tasks }),
  burnDown,
  doneLeaderboard: doneRanking,
  // 团队当前还没完成的量（今天待完成）
  // 「今天团队」当天的完成量（关闭需求 / 关闭 BUG / 完成任务）
  todayDone: {
    from: todayKey,
    to: todayKey,
    storiesClosed: countClosedStories(todayKey, todayKey),
    bugsClosed: countClosedBugs(todayKey, todayKey),
    tasksDone: countDoneTasks(todayKey, todayKey),
    created: countCreated(todayKey, todayKey),
  },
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
