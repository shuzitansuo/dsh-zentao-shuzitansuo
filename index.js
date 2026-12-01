// Host half of the ZenTao AI workbench.
// Serves same-origin JSON/SSE endpoints for the browser panel and owns all
// ZenTao HTTP traffic plus DeepSeek model calls.

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ZenTaoClient } from './lib/zentao.js';
import { createChatEngine } from './lib/chat.js';
import { createZenTaoTools } from './lib/tools.js';
import { createAssignmentWatcher } from './lib/assignments.js';
import { createUsageStore } from './lib/usage.js';
import { createZenTaoApi } from './lib/zentao-api.js';
import { parseDocument } from './lib/doc.js';
import { checkForUpdate, applyUpdate, applyUpdateBuffer } from './lib/update.js';
import { createDeepSeekLlm } from './lib/deepseek.js';
import { loadSettings, saveSettings, loadProjectEmojis, saveProjectEmojis } from './lib/settings.js';
import { buildTeamTasksXlsx } from './lib/xlsx.js';

export const name = 'dsh-zentao';
/** Tools service is optional for the custom-chat mode but required for native mode. */
export const inject = ['tools'];

const ROUTE_PREFIX = '/zentao/api';
// Static resources (assistant portraits) live outside the JSON prefix so they can
// be fetched without the x-zentao-client gate.
const ASSET_PREFIX = '/zentao/asset';
const ASSET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets');
const ASSET_TYPES = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
// Dashboard statistics fan out across projects/iterations; keep them warm.
const DASHBOARD_TTL = 5 * 60 * 1000;
// 团队概况要跑 stories/tasks/bugs 三份聚合，比迭代统计更重，同样先回旧值再刷新。
const BRIEF_STALE_MS = 30 * 60 * 1000;
const BRIEF_FRESH_MS = 5 * 60 * 1000;

const STATUS_OPTIONS = {
  project: [
    { key: 'doing', label: '进行中' },
    { key: 'suspended', label: '已挂起' },
    { key: 'closed', label: '已关闭' },
  ],
  execution: [
    { key: 'doing', label: '进行中' },
    { key: 'suspended', label: '已挂起' },
    { key: 'closed', label: '已关闭' },
  ],
  story: [
    { key: 'wait', label: '未开始' },
    { key: 'planning', label: '计划中' },
    { key: 'planned', label: '已计划' },
    { key: 'projected', label: '已立项' },
    { key: 'designing', label: '设计中' },
    { key: 'designed', label: '已设计' },
    { key: 'developing', label: '研发中' },
    { key: 'developed', label: '研发完毕' },
    { key: 'testing', label: '测试中' },
    { key: 'tested', label: '测试完毕' },
    { key: 'verified', label: '已验证' },
    { key: 'released', label: '已发布' },
    { key: 'closed', label: '已关闭' },
  ],
  bug: [
    { key: 'fixed', label: '已解决' },
    { key: 'bydesign', label: '设计如此' },
    { key: 'duplicate', label: '重复BUG' },
    { key: 'external', label: '外部原因' },
    { key: 'notrepro', label: '无法重现' },
    { key: 'postponed', label: '延期处理' },
    { key: 'willnotfix', label: '不予解决' },
  ],
};

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function filterTeamTasks(data, query = {}) {
  const tasks = Array.isArray(data && data.tasks) ? data.tasks : [];
  const tab = query.tab === 'closed' ? 'closed' : 'open';
  const isClosedTab = tab === 'closed';
  const pageSize = Math.min(500, Math.max(1, Number(query.pageSize) || 20));
  const page = Math.max(1, Number(query.page) || 1);
  const member = String(query.member || '');
  const execution = String(query.execution || '');
  const status = String(query.status || '');
  const start = String(query.start || '');
  const end = String(query.end || '');
  const q = String(query.q || '').trim().toLowerCase();
  const sortKey = String(query.sort || (isClosedTab ? 'resolvedDate' : 'deadline'));
  const dir = Number(query.dir) === -1 ? -1 : 1;
  // 「已完成」筛选用解决时间，其余未关闭筛选用截止时间。
  const useResolvedDate = isClosedTab || status === '__done__';
  const dateOf = (item) => (useResolvedDate ? item.resolvedDate : item.deadline) || '';
  const accountOf = (item) => (isClosedTab ? item.resolverAccount : item.assignedToAccount) || '';
  const nameOf = (item) => (isClosedTab ? item.resolver : item.assignedTo) || '';
  const today = localDateKey();
  const isOpenTask = (item) => item.status === 'wait' || item.status === 'doing';
  const overdueOf = (item) =>
    isOpenTask(item) &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || '')) &&
    item.deadline < today;
  const todayOf = (item) => isOpenTask(item) && item.deadline === today;

  const scoped = tasks.filter((item) => {
    if (isClosedTab ? item.status !== 'closed' : item.status === 'closed') return false;
    if (execution && String(item.executionId || '') !== execution) return false;
    if (member === '__unknown__') {
      if (accountOf(item)) return false;
    } else if (member && accountOf(item) !== member) return false;
    return true;
  });
  const base = scoped.filter((item) => {
    if (start && (!dateOf(item) || dateOf(item) < start)) return false;
    if (end && (!dateOf(item) || dateOf(item) > end)) return false;
    return true;
  });

  const cardsMap = new Map();
  const ensureCard = (item) => {
    const key = accountOf(item) || '__unknown__';
    if (!cardsMap.has(key)) {
      cardsMap.set(key, { key, label: nameOf(item) || '未记录', todo: 0, overdue: 0, today: 0, todayDone: 0, finished: 0, count: 0 });
    }
    return cardsMap.get(key);
  };
  for (const item of base) {
    const entry = ensureCard(item);
    if (isClosedTab) entry.count += 1;
    else if (isOpenTask(item)) entry.todo += 1;
    else if (item.status === 'done') entry.finished += 1;
  }
  if (!isClosedTab) {
    // 延期/今天 是全局提醒，不受下方截止时间区间影响。
    for (const item of scoped) {
      const entry = ensureCard(item);
      if (overdueOf(item)) entry.overdue += 1;
      if (todayOf(item)) entry.today += 1;
      if (item.status === 'done' && item.resolvedDate === today) entry.todayDone += 1;
    }
  }
  const cardTotal = (entry) => (isClosedTab ? entry.count : entry.todo + entry.overdue + entry.today + entry.todayDone + entry.finished);
  const cards = [...cardsMap.values()]
    .filter(cardTotal)
    .sort((a, b) => cardTotal(b) - cardTotal(a) || a.label.localeCompare(b.label, 'zh-Hans-CN'));

  let list = base;
  if (!isClosedTab && status) {
    if (status === '__todo__') list = list.filter(isOpenTask);
    else if (status === '__done__') list = list.filter((item) => item.status === 'done');
    else if (status === '__overdue__') list = list.filter(overdueOf);
    else if (status === '__today__') list = list.filter(todayOf);
    // 今天要做的：截止日期在今天或更早（不含截止日期在未来的）
    else if (status === '__due__') list = list.filter((item) => isOpenTask(item) && item.deadline && item.deadline <= today);
    else if (status === '__todayDone__') list = list.filter((item) => item.status === 'done' && item.resolvedDate === today);
    else list = list.filter((item) => item.status === status);
  }
  if (q) list = list.filter((item) => String(item.title || '').toLowerCase().indexOf(q) >= 0);

  const sortValue = (item) => {
    if (sortKey === 'id') return Number(item.id) || 0;
    if (sortKey === 'title') return item.title || '';
    if (sortKey === 'assignee') return item.assignedTo || '';
    if (sortKey === 'resolver') return item.resolver || '';
    if (sortKey === 'status') return item.statusText || item.status || '';
    if (sortKey === 'deadline') return item.deadline || '';
    if (sortKey === 'resolvedDate') return item.resolvedDate || '';
    if (sortKey === 'overdue') return overdueOf(item) ? 1 : 0;
    if (sortKey === 'taskOrder') {
      // 延期(越长越前) → 未开始 → 进行中 → 已完成 → 已暂停 → 已取消 → 其它
      const rank = (item) => {
        if (overdueOf(item)) return 0;
        if (item.status === 'wait') return 1;
        if (item.status === 'doing') return 2;
        if (item.status === 'done') return 3;
        if (item.status === 'pause') return 4;
        if (item.status === 'cancel') return 5;
        return 6;
      };
      const toDate = (text) => {
        const [y, m, d] = String(text).split('-').map((part) => Number(part));
        return new Date(y, (m || 1) - 1, d || 1);
      };
      const days = overdueOf(item) ? Math.max(0, Math.round((toDate(today) - toDate(item.deadline)) / 86400000)) : 0;
      const rankText = String(rank(item)).padStart(1, '0');
      const dayText = String(998 - Math.min(998, days)).padStart(3, '0');
      const idText = String(Number(item.id) || 0).padStart(10, '0');
      return rankText + dayText + idText;
    }
    if (sortKey === 'overdueDays') {
      if (!overdueOf(item)) return -1;
      const toDate = (text) => {
        const [y, m, d] = String(text).split('-').map((part) => Number(part));
        return new Date(y, (m || 1) - 1, d || 1);
      };
      return Math.max(0, Math.round((toDate(today) - toDate(item.deadline)) / 86400000));
    }
    if (sortKey === 'execution') return (item.projectName || '') + ' / ' + (item.executionName || '');
    return item.title || '';
  };
  list = list.slice().sort((a, b) => {
    const av = sortValue(a);
    const bv = sortValue(b);
    const aEmpty = av === '' || av === null || av === undefined;
    const bEmpty = bv === '' || bv === null || bv === undefined;
    if (aEmpty && bEmpty) return 0;
    if (aEmpty) return 1;
    if (bEmpty) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av).localeCompare(String(bv), 'zh-Hans-CN') * dir;
  });

  const total = list.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const rows = list.slice((safePage - 1) * pageSize, safePage * pageSize);
  const executionMap = new Map();
  for (const item of tasks) {
    const id = String(item.executionId || '');
    if (!id || (isClosedTab ? item.status !== 'closed' : item.status === 'closed')) continue;
    if (!executionMap.has(id)) {
      executionMap.set(id, {
        id,
        label: [item.projectName, item.executionName].filter(Boolean).join(' / ') || item.executionName || id,
      });
    }
  }
  const executions = [...executionMap.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
  const openCount = tasks.filter((item) => item.status !== 'closed').length;
  const closedCount = tasks.filter((item) => item.status === 'closed').length;
  return {
    tab,
    page: safePage,
    pageSize,
    pageCount,
    total,
    rows,
    cards,
    executions,
    members: Array.isArray(data && data.members) ? data.members : [],
    tabCounts: { open: openCount, closed: closedCount },
    updatedAt: data && data.updatedAt,
  };
}

export function apply(ctx, config = {}) {
  // User-editable overrides live in ~/.dsh/zentao/workbench-settings.json so
  // the settings dialog can change credentials/model without a restart.
  const defaults = {
    baseUrl: config.baseUrl || 'http://127.0.0.1:8080',
    account: config.account || '',
    password: config.password || '',
    deepseekApiKey: config.deepseekApiKey || process.env.DEEPSEEK_API_KEY || '',
    deepseekBaseUrl: config.deepseekBaseUrl || 'https://api.deepseek.com',
    deepseekModel: config.deepseekModel || 'deepseek-chat',
  };
  const settings = loadSettings(defaults);
  const client = new ZenTaoClient({
    baseUrl: settings.baseUrl,
    account: settings.account,
    password: settings.password,
  });
  // Default visibility of closed projects/iterations; the panel also has a
  // per-browser toggle, and the client only falls back to this default.
  const showClosed = config.showClosed !== false;
  // 'native' = chat in DeepSeek's own conversation window, ZenTao driven by tools;
  // 'custom' = the plugin's own three-pane chat panel (the previous behaviour).
  const chatMode = config.chatMode === 'custom' ? 'custom' : 'native';
  // Self-update manifest URL (see lib/update.js for the JSON shape).
  const updateUrl = String(config.updateUrl || '').trim();
  // Optional: talk to api.deepseek.com directly instead of DSH's model service.
  // Configure deepseekApiKey in cordis.patch.yml (never commit the key).
  const buildDirectLlm = () =>
    settings.deepseekApiKey
      ? createDeepSeekLlm({
          apiKey: settings.deepseekApiKey,
          baseUrl: settings.deepseekBaseUrl,
          model: settings.deepseekModel,
        })
      : null;
  let directLlm = buildDirectLlm();
  const deepseekModel = () => settings.deepseekModel || 'deepseek-chat';

  // Background "assigned to me" watcher. Read-only polling of the three
  // ZenTao "my" pages; disable with `assignmentWatch: false`.
  // Local iteration usage ranking: keeps the chat target picker's everyday
  // iterations at the top. Purely local; ZenTao is not modified.
  const zentaoApi = createZenTaoApi(client);

  const usageStore = createUsageStore({
    stateDir: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'zentao'),
  });

  // 新指派提醒：cordis 里 assignmentWatch: false 视为彻底禁用；
  // 否则由插件设置（settings.assignmentWatch = '1'/'0'）在运行期开关。
  const watchAllowed = config.assignmentWatch !== false;
  const watchEnabled = () => watchAllowed && String(settings.assignmentWatch ?? '1') !== '0';
  const assignmentWatcher = watchAllowed
    ? createAssignmentWatcher({
        client,
        baseUrl: settings.baseUrl,
        intervalMs: Number(config.assignmentIntervalMs) || 60000,
        stateDir: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'zentao'),
      })
    : null;
  if (assignmentWatcher) {
    if (watchEnabled()) assignmentWatcher.start();
    ctx.effect(() => () => assignmentWatcher.stop());
  }

  const cache = new Map();
  let dashboardRefreshing = false;
  const cached = async (key, ttl, load) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await load();
    cache.set(key, { at: Date.now(), value });
    return value;
  };
  const invalidate = (prefix) => {
    for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
  };
  const invalidateTeamTasks = () => {
    invalidate('team-tasks');
    for (const key of [...client.taskCache.keys()]) if (String(key).startsWith('team-exec:')) client.taskCache.delete(key);
  };

  // 迭代统计要 4 个计数接口 × N 个迭代，是插件里最重的一次聚合。
  // 缓存改成 stale-while-revalidate：有缓存就直接回旧值（毫秒级），超过
  // freshness 窗口再后台刷新；只有缓存超过 6 小时（或压根没有）才阻塞重算。
  const ITERATIONS_STALE_MS = 6 * 60 * 60 * 1000;
  const ITERATIONS_FRESH_MS = 5 * 60 * 1000;
  let iterationsRefreshing = null;
  const refreshTeamIterations = () => {
    if (iterationsRefreshing) return iterationsRefreshing;
    iterationsRefreshing = Promise.resolve()
      .then(() => client.teamIterations())
      .then((data) => {
        cache.set('team-iterations', { at: Date.now(), value: data });
        return data;
      })
      .catch(() => null)
      .then((value) => {
        iterationsRefreshing = null;
        return value;
      });
    return iterationsRefreshing;
  };
  const dropIterationCounts = () => {
    for (const key of [...client.taskCache.keys()]) {
      if (String(key).startsWith('team-iter-exec:')) client.taskCache.delete(key);
    }
  };

  const briefCacheKey = () => 'team-brief:' + String(client && client.account ? client.account : '').toLowerCase();
  let briefRefreshing = null;
  const refreshTeamBrief = () => {
    if (briefRefreshing) return briefRefreshing;
    briefRefreshing = Promise.resolve()
      .then(() => client.teamBrief())
      .then((data) => {
        cache.set(briefCacheKey(), { at: Date.now(), value: data });
        return data;
      })
      .catch(() => null)
      .then((value) => {
        briefRefreshing = null;
        return value;
      });
    return briefRefreshing;
  };
  const dropBriefCounts = () => {
    for (const key of [...client.taskCache.keys()]) {
      const name = String(key);
      if (name.startsWith('team-bug-exec:') || name.startsWith('team-story-exec:') || name.startsWith('team-exec:')) {
        client.taskCache.delete(key);
      }
    }
  };

  // 需求列表也做 stale-while-revalidate：命中就先秒回，过期了后台再刷
  const STORIES_STALE_MS = 6 * 60 * 60 * 1000;
  const STORIES_FRESH_MS = 3 * 60 * 1000;
  let storiesRefreshing = null;
  const refreshTeamStories = () => {
    if (storiesRefreshing) return storiesRefreshing;
    storiesRefreshing = client
      .teamStories()
      .then((data) => {
        cache.set('team-stories', { at: Date.now(), value: data });
        return data;
      })
      .catch(() => null)
      .finally(() => {
        storiesRefreshing = null;
      });
    return storiesRefreshing;
  };
  const dropStoryCounts = () => {
    for (const key of [...client.taskCache.keys()]) {
      if (String(key).startsWith('team-story-exec:')) client.taskCache.delete(key);
    }
  };
  // 任务列表同样走 stale-while-revalidate
  const TASKS_STALE_MS = 6 * 60 * 60 * 1000;
  const TASKS_FRESH_MS = 3 * 60 * 1000;
  let tasksRefreshing = null;
  const dropTaskCounts = () => {
    for (const key of [...client.taskCache.keys()]) {
      const text = String(key);
      if (text.startsWith('team-exec:') || text.startsWith('team-task:')) client.taskCache.delete(key);
    }
  };
  const refreshTeamTasks = () => {
    if (tasksRefreshing) return tasksRefreshing;
    tasksRefreshing = client
      .teamTasks()
      .then((data) => {
        cache.set('team-tasks', { at: Date.now(), value: data });
        return data;
      })
      .catch(() => null)
      .finally(() => {
        tasksRefreshing = null;
      });
    return tasksRefreshing;
  };

  // Warm the dashboard cache in the background so opening the app doesn't wait
  // for the full aggregation on every start (read-only, ~20 GET requests).
  // 迭代/需求/任务统计排在其后预热，避免几轮聚合并发压垮禅道。
  setTimeout(() => {
    const warmBrief = () => {
      if (cache.has(briefCacheKey())) return;
      refreshTeamBrief();
    };
    const warmIterations = () => {
      if (!cache.has('team-iterations')) refreshTeamIterations();
      // 非高层管理的账号会在这里快速返回 isTop:false，不会压禅道。
      warmBrief();
      if (!cache.has('team-stories')) refreshTeamStories();
      if (!cache.has('team-tasks')) refreshTeamTasks();
    };
    if (cache.has('dashboard')) {
      warmIterations();
      return;
    }
    client
      .dashboard()
      .then((data) => cache.set('dashboard', { at: Date.now(), value: data }))
      .catch(() => {})
      .then(warmIterations);
  }, 1500).unref?.();


  const engine = createChatEngine({
    get llm() {
      return directLlm || ctx.get('llm');
    },
    get selection() {
      if (directLlm) return { provider: 'deepseek-direct', model: deepseekModel() };
      const owner = ctx.get('agentDefaultModel');
      return owner && typeof owner.currentSelection === 'function' ? owner.currentSelection() : undefined;
    },
    zentao: client,
    statusOptions: STATUS_OPTIONS,
    usageRecord: (target) => usageStore.record(target),
    usageRank: () => usageStore.rank(),
    zentaoApi,
    createItem: (body) => createItem(client, body),
    createExecution: async (body) => {
      const result = await client.createExecution(body);
      if (result.ok) {
        // The new iteration must show up in the tree on the next refresh.
        invalidate('tree');
        invalidate('exec:');
        invalidate('items:');
      }
      return result;
    },
    changeStatus: (body) => changeStatus(client, body, STATUS_OPTIONS),
    createTask: async (body) => {
      const result = await client.createTask(body);
      invalidate('items:');
      invalidate('dashboard');
      invalidate('my-tasks');
      return result;
    },
  });

  // Expose the registered ZenTao capabilities to the native agent.
  const toolsService = ctx.get('tools');
  if (toolsService && typeof toolsService.register === 'function' && typeof client.projects === 'function') {
    try {
      const definitions = createZenTaoTools({
        client,
        statusOptions: STATUS_OPTIONS,
        changeStatus: (body) => changeStatus(client, body, STATUS_OPTIONS),
        createItem: (body) => createItem(client, body),
        invalidate,
      });
      for (const definition of definitions) toolsService.register(definition);
    } catch (error) {
      // Tools must never stop the panel from loading.
      console.warn('[zentao] tool registration failed:', error && error.message ? error.message : error);
    }
  }

  const readBody = (req, maxBytes = 2 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error('payload too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  const json = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  };

  const fail = (res, error) => {
    const status = error && error.code === 'ZT_DENIED' ? 403 : 500;
    json(res, status, { ok: false, error: error?.message || String(error) });
  };

  async function meta(executionId, projectId, kind) {
    const productForm = `/story-create-0-0-0-0-${executionId || 0}.html`;
    const options = await client.formOptions(productForm);
    let assigned = options.assignedTo;
    if (!assigned || assigned.length === 0) {
      try {
        const bugOptions = await client.formOptions(`/bug-create-0-0-executionID=${executionId || 0}.html`);
        assigned = bugOptions.assignedTo || [];
      } catch (error) {
        assigned = [];
      }
    }
    // The create form can omit iteration members. Merge the explicit execution
    // team so new, empty iterations still offer the people working on them.
    if (executionId) {
      try {
        const members = await client.executionMembers(executionId);
        const all = new Map();
        for (const user of [...(assigned || []), ...members]) {
          if (user && user.value && user.value !== 'closed' && !all.has(String(user.value))) all.set(String(user.value), user);
        }
        assigned = [...all.values()];
      } catch (error) {
        /* keep create-form options when the team page is unavailable */
      }
    }
    const productId = Number((options.product.find((o) => o.selected) || options.product[0] || {}).value || 0);
    const priorities = [1, 2, 3, 4].map((n) => ({ value: String(n), label: 'P' + n }));
    const users = assigned
      .map((u) => ({ value: u.value, label: String(u.label || u.value).replace(/^[A-Za-z]:/, '') }))
      .filter((u) => u.value && u.value !== 'closed');
    return {
      executionId: Number(executionId) || 0,
      projectId: Number(projectId) || 0,
      kind,
      productId,
      products: options.product.map((p) => ({ value: Number(p.value), label: p.label })),
      modules: options.module
        .map((m) => ({ value: Number(m.value), label: m.label }))
        .filter((m) => m.value > 0),
      users,
      priorities,
    };
  }

  async function handle(req, res, url) {
    const path = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '').replace(/\/+$/, '');
    const method = req.method || 'GET';

    if (method === 'GET' && path === 'boot-url') {
      const connection = ctx.get('connection');
      let origin = 'http://127.0.0.1:1167';
      try {
        origin = ctx.get('webServer').getOrigin();
      } catch (error) {
        /* keep default */
      }
      const authenticated =
        connection && typeof connection.authenticatedUrl === 'function' ? connection.authenticatedUrl(origin) : origin;
      return json(res, 200, { ok: true, url: authenticated, origin });
    }

    if (method === 'GET' && path === 'config') {
      // Expose the signed-in identity so the list can highlight "my" items.
      // 账号优先取「插件设置」里的 account（cordis.patch.yml 里通常留空，真实账号存在
      // workbench-settings.json），再退回 cordis 配置。
      const signedIn = String(settings.account || config.account || '');
      let me = { account: signedIn, realname: signedIn };
      try {
        me = await cached('me:' + signedIn, 10 * 60 * 1000, async () => {
          try {
            const res = await client.get('/api.php/v1/users/' + encodeURIComponent(signedIn));
            const user = JSON.parse(res.text);
            return {
              account: String(user.account || signedIn),
              realname: String(user.realname || user.account || signedIn),
            };
          } catch (error) {
            return { account: signedIn, realname: signedIn };
          }
        });
      } catch (error) {
        /* keep the account fallback */
      }
      return json(res, 200, { ok: true, chatMode, account: me.account, realname: me.realname, assignmentWatch: watchEnabled() });
    }

    if (method === 'GET' && path === 'assignments') {
      if (!assignmentWatcher) return json(res, 200, { ok: true, disabled: true, unread: 0, events: [], updatedAt: 0 });
      return json(res, 200, Object.assign({ ok: true }, assignmentWatcher.getSnapshot()));
    }

    if (method === 'POST' && path === 'assignments/delete') {
      if (!assignmentWatcher) return json(res, 200, { ok: true, unread: 0, events: [], updatedAt: 0 });
      const body = JSON.parse((await readBody(req)) || '{}');
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const snapshot = await assignmentWatcher.deleteEvents(ids);
      return json(res, 200, Object.assign({ ok: true }, snapshot));
    }

    if (method === 'POST' && path === 'assignments/read') {
      if (!assignmentWatcher) return json(res, 200, { ok: true, unread: 0, events: [], updatedAt: 0 });
      const body = JSON.parse((await readBody(req)) || '{}');
      const ids = body.all === true ? null : Array.isArray(body.ids) ? body.ids : [];
      const snapshot = await assignmentWatcher.markRead(ids);
      return json(res, 200, Object.assign({ ok: true }, snapshot));
    }

    if (method === 'POST' && path === 'assignments/check') {
      if (!assignmentWatcher) return json(res, 200, { ok: true, unread: 0, events: [], updatedAt: 0 });
      await assignmentWatcher.poll().catch(() => {});
      return json(res, 200, Object.assign({ ok: true }, assignmentWatcher.getSnapshot()));
    }

    if (method === 'GET' && path === 'tree') {
      const fresh = url.searchParams.get('fresh') === '1';
      const projects = fresh
        ? await client.projects()
        : await cached('tree', 20000, () => client.projects());
      if (fresh) cache.set('tree', { at: Date.now(), value: projects });
      return json(res, 200, { ok: true, projects, baseUrl: client.baseUrl, config: { showClosed } });
    }

    if (method === 'GET' && path === 'executions') {
      const projectId = Number(url.searchParams.get('projectId') || 0);
      if (!projectId) return json(res, 400, { ok: false, error: 'projectId required' });
      const fresh = url.searchParams.get('fresh') === '1';
      const executions = fresh
        ? await client.executions(projectId)
        : await cached(`exec:${projectId}`, 20000, () => client.executions(projectId));
      if (fresh) cache.set(`exec:${projectId}`, { at: Date.now(), value: executions });
      return json(res, 200, { ok: true, executions });
    }

    if (method === 'GET' && path === 'items') {
      const rawType = url.searchParams.get('type') || 'story';
      const type = ['story', 'bug', 'task', 'testtask', 'report'].includes(rawType) ? rawType : 'story';
      const executionId = Number(url.searchParams.get('executionId') || 0);
      if (!executionId) return json(res, 400, { ok: false, error: 'executionId required' });
      const fresh = url.searchParams.get('fresh') === '1';
      const loaders = {
        story: () => client.stories(executionId),
        bug: () => client.bugs(executionId),
        task: () => client.tasks(executionId),
        testtask: () => client.testTasks(executionId),
        report: () => client.testReports(executionId),
      };
      const load = loaders[type];
      const ttl = type === 'report' ? 5 * 60 * 1000 : type === 'story' || type === 'bug' ? 15000 : 20000;
      const items = fresh ? await load() : await cached(`items:${type}:${executionId}`, ttl, load);
      if (fresh) cache.set(`items:${type}:${executionId}`, { at: Date.now(), value: items });
      return json(res, 200, { ok: true, items, type });
    }

    if (method === 'GET' && path === 'team-bugs') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        const data = fresh
          ? await client.teamBugs()
          : await cached('team-bugs', 3 * 60 * 1000, () => client.teamBugs());
        if (fresh) cache.set('team-bugs', { at: Date.now(), value: data });
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'burn') {
      const from = String(url.searchParams.get('from') || '').slice(0, 10);
      const to = String(url.searchParams.get('to') || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return json(res, 200, { ok: false, error: '日期区间不合法' });
      }
      const fresh = url.searchParams.get('fresh') === '1';
      const key = `burn:${from}:${to}`;
      try {
        const data = fresh ? await client.burnDown(from, to) : await cached(key, 5 * 60 * 1000, () => client.burnDown(from, to));
        if (fresh) cache.set(key, { at: Date.now(), value: data });
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'dashboard') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        // 仪表盘统计要并发读多个项目/迭代，耗时较长：优先返回已有快照，
        // 过期后在后台刷新（stale-while-revalidate），避免每次打开都等统计。
        if (!fresh) {
          const hit = cache.get('dashboard');
          if (hit) {
            if (Date.now() - hit.at > DASHBOARD_TTL && !dashboardRefreshing) {
              dashboardRefreshing = true;
              client
                .dashboard()
                .then((value) => cache.set('dashboard', { at: Date.now(), value }))
                .catch(() => {})
                .finally(() => {
                  dashboardRefreshing = false;
                });
            }
            return json(res, 200, { ok: true, dashboard: hit.value, cached: true });
          }
        }
        const data = await client.dashboard();
        cache.set('dashboard', { at: Date.now(), value: data });
        return json(res, 200, { ok: true, dashboard: data });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'team-tasks') {
      const fresh = url.searchParams.get('fresh') === '1';
      const query = Object.fromEntries(url.searchParams.entries());
      try {
        if (fresh) {
          if (tasksRefreshing) await tasksRefreshing;
          dropTaskCounts();
          const data = await refreshTeamTasks();
          if (!data) throw new Error('任务列表读取失败，请稍后重试');
          return json(res, 200, Object.assign({ ok: true }, filterTeamTasks(data, query)));
        }
        const hit = cache.get('team-tasks');
        if (hit && Date.now() - hit.at < TASKS_STALE_MS) {
          if (Date.now() - hit.at > TASKS_FRESH_MS) refreshTeamTasks();
          return json(
            res,
            200,
            Object.assign({ ok: true, cached: true }, filterTeamTasks(hit.value, query)),
          );
        }
        const data = await (tasksRefreshing || refreshTeamTasks());
        if (!data) throw new Error('任务列表读取失败，请稍后重试');
        return json(res, 200, Object.assign({ ok: true }, filterTeamTasks(data, query)));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'team-stories') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        if (fresh) {
          if (storiesRefreshing) await storiesRefreshing;
          dropStoryCounts();
          if (typeof client.clearStoriesCache === 'function') client.clearStoriesCache();
          const data = await refreshTeamStories();
          if (!data) throw new Error('研发需求读取失败，请稍后重试');
          return json(res, 200, Object.assign({ ok: true }, data));
        }
        const hit = cache.get('team-stories');
        if (hit && Date.now() - hit.at < STORIES_STALE_MS) {
          if (Date.now() - hit.at > STORIES_FRESH_MS) refreshTeamStories();
          return json(res, 200, Object.assign({ ok: true, cached: true }, hit.value));
        }
        const data = await (storiesRefreshing || refreshTeamStories());
        if (!data) throw new Error('研发需求读取失败，请稍后重试');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'team-iterations') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        if (fresh) {
          // 强制刷新前先等在途的预热/后台刷新收尾，避免两轮聚合并发压禅道。
          if (iterationsRefreshing) await iterationsRefreshing;
          dropIterationCounts();
          const data = await client.teamIterations();
          cache.set('team-iterations', { at: Date.now(), value: data });
          return json(res, 200, Object.assign({ ok: true }, data));
        }
        const hit = cache.get('team-iterations');
        if (hit && Date.now() - hit.at < ITERATIONS_STALE_MS) {
          // 先回旧值（毫秒级返回），超过 freshness 窗口再后台刷新。
          if (Date.now() - hit.at > ITERATIONS_FRESH_MS) refreshTeamIterations();
          return json(res, 200, Object.assign({ ok: true, cached: true }, hit.value));
        }
        // 冷启动时若预热正在进行，直接搭上这趟在途请求，不再另起一轮聚合。
        const data = await (iterationsRefreshing || refreshTeamIterations());
        if (!data) throw new Error('迭代统计读取失败，请稍后重试');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'team-brief') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        if (fresh) {
          if (briefRefreshing) await briefRefreshing;
          dropBriefCounts();
          const data = await refreshTeamBrief();
          if (!data) throw new Error('团队概况读取失败，请稍后重试');
          return json(res, 200, Object.assign({ ok: true }, data));
        }
        const hit = cache.get(briefCacheKey());
        if (hit && Date.now() - hit.at < BRIEF_STALE_MS) {
          if (Date.now() - hit.at > BRIEF_FRESH_MS) refreshTeamBrief();
          return json(res, 200, Object.assign({ ok: true, cached: true }, hit.value));
        }
        const data = await (briefRefreshing || refreshTeamBrief());
        if (!data) throw new Error('团队概况读取失败，请稍后重试');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'team-tasks/export') {
      try {
        const body = JSON.parse((await readBody(req, 20 * 1024 * 1024)) || '{}');
        const data = await cached('team-tasks', 3 * 60 * 1000, () => client.teamTasks());
        const view = filterTeamTasks(data, Object.assign({}, body, { page: 1, pageSize: 100000 }));
        const closed = view.tab === 'closed';
        const headers = closed
          ? ['任务ID', '任务名称', '解决人', '解决时间', '任务状态', '所属迭代']
          : ['ID', '任务名称', '指派人', '状态', '截止时间', '解决时间', '是否延期', '所属迭代'];
        const fields = closed
          ? ['id', 'title', 'resolver', 'resolvedDate', 'status', 'execution']
          : ['id', 'title', 'assignee', 'status', 'deadline', 'resolvedDate', 'overdue', 'execution'];
        const rows = view.rows.map((item) => ({
          id: item.id,
          title: item.title,
          assignee: item.assignedTo || '',
          resolver: item.resolver || '',
          status: item.statusText || item.status || '',
          deadline: item.deadline || '',
          resolvedDate: item.resolvedDate || '',
          overdue: !closed
            ? (item.status === 'wait' || item.status === 'doing') &&
              /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || '')) &&
              item.deadline < localDateKey()
            : false,
          execution: (item.projectName ? item.projectName + ' / ' : '') + (item.executionName || ''),
        }));
        const buffer = buildTeamTasksXlsx(rows, headers, fields);
        const name = (closed ? 'team-closed-tasks-' : 'team-tasks-') + localDateKey() + '.xlsx';
        res.writeHead(200, {
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'content-disposition': 'attachment; filename="' + name + '"',
          'content-length': buffer.length,
          'cache-control': 'no-store',
        });
        res.end(buffer);
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'team-tasks/batch') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (error) {
        return json(res, 400, { ok: false, error: '请求格式错误' });
      }
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((id) => Number(id)).filter((id) => id > 0))];
      if (!ids.length) return json(res, 400, { ok: false, error: '请先选择任务' });
      const update = {};
      if (body.executionId !== undefined) {
        const executionId = Number(body.executionId);
        if (!(executionId > 0)) return json(res, 400, { ok: false, error: '迭代不合法' });
        update.executionId = executionId;
      }
      if (body.statusKey !== undefined) update.statusKey = String(body.statusKey || '');
      if (body.assignedTo !== undefined) update.assignedTo = String(body.assignedTo || '');
      if (body.deadline !== undefined) {
        const deadline = String(body.deadline || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return json(res, 400, { ok: false, error: '截止日期格式应为 YYYY-MM-DD' });
        update.deadline = deadline;
      }
      if (!Object.keys(update).length) return json(res, 400, { ok: false, error: '没有要修改的字段' });
      const failed = [];
      let updated = 0;
      let cursor = 0;
      const worker = async () => {
        while (cursor < ids.length) {
          const id = ids[cursor];
          cursor += 1;
          try {
            if (update.executionId) await client.setTaskExecution(id, update.executionId);
            if (update.statusKey) await client.changeTaskStatus(id, update.statusKey);
            if (update.assignedTo) await client.assignTask(id, update.assignedTo);
            if (update.deadline) await client.setTaskDeadline(id, update.deadline);
            updated += 1;
          } catch (error) {
            failed.push({ id, error: error?.message || String(error) });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, () => worker()));
      invalidate('items:');
      invalidate('dashboard');
      invalidate('my-tasks');
      invalidateTeamTasks();
      return json(res, 200, { ok: true, updated, failed });
    }

    if (method === 'GET' && path === 'my-tasks') {
      try {
        const fresh = url.searchParams.get('fresh') === '1';
        const tasks = fresh ? await client.myTasks() : await cached('my-tasks', 60000, () => client.myTasks());
        if (fresh) cache.set('my-tasks', { at: Date.now(), value: tasks });
        return json(res, 200, { ok: true, tasks });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'iterations') {
      try {
        const iterations = await cached('iterations', 5 * 60 * 1000, () => client.iterationsForUser());
        return json(res, 200, { ok: true, iterations });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'iteration-users') {
      const executionId = Number(url.searchParams.get('executionId') || 0);
      if (!executionId) return json(res, 400, { ok: false, error: 'executionId required' });
      try {
        const users = await cached(`team:${executionId}`, 5 * 60 * 1000, () => client.taskTeam(executionId));
        return json(res, 200, { ok: true, users });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-create') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.createTask(body);
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidate('items:');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'update/import') {
      try {
        const body = JSON.parse((await readBody(req, 40 * 1024 * 1024)) || '{}');
        const data = String(body.data || '');
        if (!data) return json(res, 200, { ok: false, error: '更新包内容为空' });
        const result = await applyUpdateBuffer(Buffer.from(data, 'base64'));
        return json(res, 200, { ok: true, version: result.version, files: result.files, restartRequired: true });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'project-emojis') {
      return json(res, 200, { ok: true, emojis: loadProjectEmojis() });
    }

    if (method === 'POST' && path === 'project-emojis') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const emojis = saveProjectEmojis(body.emojis || {});
        return json(res, 200, { ok: true, emojis });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'settings') {
      return json(res, 200, {
        ok: true,
        settings: {
          baseUrl: settings.baseUrl,
          account: settings.account,
          hasPassword: Boolean(settings.password),
          deepseekBaseUrl: settings.deepseekBaseUrl,
          deepseekModel: settings.deepseekModel,
          hasDeepseekKey: Boolean(settings.deepseekApiKey),
          assignmentWatch: watchEnabled(),
        },
      });
    }

    if (method === 'POST' && path === 'settings') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        if (body.baseUrl) settings.baseUrl = String(body.baseUrl).replace(/\/+$/, '');
        if (body.account) settings.account = String(body.account);
        if (body.password) settings.password = String(body.password);
        if (body.deepseekApiKey) settings.deepseekApiKey = String(body.deepseekApiKey);
        if (body.clearDeepseekKey === true) settings.deepseekApiKey = '';
        if (body.deepseekBaseUrl) settings.deepseekBaseUrl = String(body.deepseekBaseUrl).replace(/\/+$/, '');
        if (body.deepseekModel) settings.deepseekModel = String(body.deepseekModel);
        if (typeof body.assignmentWatch === 'boolean') settings.assignmentWatch = body.assignmentWatch ? '1' : '0';
        saveSettings(Object.assign({}, settings));
        client.applyCredentials({
          baseUrl: settings.baseUrl,
          account: settings.account,
          password: settings.password,
        });
        directLlm = buildDirectLlm();
        cache.clear();
        if (assignmentWatcher) {
          if (watchEnabled()) assignmentWatcher.start();
          else assignmentWatcher.stop();
        }
        if (assignmentWatcher && typeof assignmentWatcher.setBaseUrl === 'function') {
          assignmentWatcher.setBaseUrl(settings.baseUrl);
        }
        return json(res, 200, {
          ok: true,
          settings: {
            baseUrl: settings.baseUrl,
            account: settings.account,
            hasPassword: Boolean(settings.password),
            deepseekBaseUrl: settings.deepseekBaseUrl,
            deepseekModel: settings.deepseekModel,
            hasDeepseekKey: Boolean(settings.deepseekApiKey),
            assignmentWatch: watchEnabled(),
          },
        });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'models') {
      const base = String(settings.deepseekBaseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
      if (!settings.deepseekApiKey) {
        return json(res, 200, { ok: true, models: [], current: settings.deepseekModel });
      }
      try {
        const res2 = await fetch(base + '/models', {
          headers: { authorization: 'Bearer ' + settings.deepseekApiKey },
        });
        const data = await res2.json().catch(() => ({}));
        const ids = Array.isArray(data.data) ? data.data.map((item) => String(item.id || '')).filter(Boolean) : [];
        const models = [...new Set(ids.concat(settings.deepseekModel ? [settings.deepseekModel] : []))];
        return json(res, 200, { ok: true, models, current: settings.deepseekModel });
      } catch (error) {
        return json(res, 200, {
          ok: true,
          models: settings.deepseekModel ? [settings.deepseekModel] : [],
          current: settings.deepseekModel,
          warning: error?.message || String(error),
        });
      }
    }

    if (method === 'GET' && path === 'update/check') {
      try {
        const info = await checkForUpdate({ updateUrl });
        return json(res, 200, { ok: true, update: info });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'update/apply') {
      try {
        const info = await checkForUpdate({ updateUrl });
        if (!info.hasUpdate) {
          return json(res, 200, { ok: true, upToDate: true, version: info.current });
        }
        const result = await applyUpdate({ downloadUrl: info.downloadUrl, sha256: info.sha256 });
        return json(res, 200, { ok: true, version: result.version, files: result.files, restartRequired: true });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'story-module-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.storyModuleOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'story-module') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setStoryModule(Number(body.id), Number(body.moduleId));
        invalidate('items:');
        invalidate('dashboard');
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-module-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.taskModuleOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-execution-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.taskExecutionOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-execution') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskExecution(Number(body.id), Number(body.executionId));
        client.clearAssignCache();
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-priority') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskPriority(Number(body.id), Number(body.priority));
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-module') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskModule(Number(body.id), Number(body.moduleId));
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-status-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.taskStatusOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-assign-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.taskAssignOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-status') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.changeTaskStatus(Number(body.id), String(body.statusKey || ''));
        invalidate('items:');
        invalidate('dashboard');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-rename') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.renameTask(Number(body.id), String(body.name || ''));
        invalidate('items:');
        invalidate('dashboard');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-assignee') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.assignTask(Number(body.id), String(body.assignedTo || ''));
        client.clearAssignCache();
        invalidate('items:');
        invalidate('dashboard');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-deadline') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskDeadline(Number(body.id), String(body.deadline || ''));
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-detail') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const task = await client.taskDetailForCalendar(id);
        return json(res, 200, { ok: true, task });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'task-subtasks') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.taskSubtasks(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'subtask-create') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const taskId = Number(body.taskId || 0);
      const name = String(body.name || '').trim();
      if (!taskId || !name) return json(res, 400, { ok: false, error: 'taskId and name required' });
      try {
        const data = await client.addSubtask({ taskId, name, estimate: body.estimate });
        invalidate('team-tasks');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'subtask-update') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id || 0);
      const name = String(body.name || '').trim();
      if (!id || !name) return json(res, 400, { ok: false, error: 'id and name required' });
      try {
        const data = await client.updateSubtask({ id, name, status: body.status });
        invalidate('team-tasks');
        invalidate('team-brief');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'subtask-done') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.setSubtaskDone({ id, done: body.done === true, estimate: body.estimate });
        invalidate('team-tasks');
        invalidate('team-brief');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'subtask-delete') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.deleteSubtask({ id });
        invalidate('team-tasks');
        invalidate('team-brief');
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-schedule') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskSchedule(Number(body.id), {
          estStarted: body.estStarted,
          deadline: body.deadline,
          estimate: body.estimate,
        });
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-desc') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setTaskDescription(Number(body.id), String(body.description || ''));
        invalidate('items:');
        invalidate('dashboard');
        invalidate('my-tasks');
        invalidateTeamTasks();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'detail') {
      const type = url.searchParams.get('type') === 'bug' ? 'bug' : 'story';
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      const detail = await cached(`detail:${type}:${id}`, 30000, () =>
        type === 'bug' ? client.bugDetail(id) : client.storyDetail(id),
      );
      return json(res, 200, { ok: true, detail, type });
    }

    if (method === 'GET' && path === 'meta') {
      const executionId = Number(url.searchParams.get('executionId') || 0);
      const projectId = Number(url.searchParams.get('projectId') || 0);
      const kind = url.searchParams.get('kind') === 'bug' ? 'bug' : 'story';
      const data = await meta(executionId, projectId, kind);
      return json(res, 200, { ok: true, meta: data, statusOptions: STATUS_OPTIONS });
    }

    if (method === 'GET' && path === 'bug-status-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.bugStatusOptions(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'bug-status') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.setBugStatus(Number(body.id), String(body.statusKey || ''));
        invalidate('items:');
        invalidate('tree');
        invalidate('exec:');
        return json(res, 200, Object.assign({ ok: true }, result));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'status-options') {
      return json(res, 200, { ok: true, options: STATUS_OPTIONS });
    }

    if (method === 'GET' && path === 'story-status-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required', options: [] });
      const options = await client.storyStatusOptions(id);
      return json(res, 200, { ok: true, options });
    }

    if (method === 'GET' && path === 'assign-options') {
      const type = url.searchParams.get('type') === 'bug' ? 'bug' : 'story';
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      const data = await cached(`assign:${type}:${id}`, 30000, () => client.assignOptions(type, id));
      return json(res, 200, {
        ok: true,
        type,
        id,
        status: data.status,
        users: (data.users || []).filter((user) => user.value && user.value !== 'closed'),
      });
    }

    if (method === 'GET' && path === 'bug-module-options') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required', modules: [] });
      const modules = await client.bugModuleOptions(id);
      return json(res, 200, { ok: true, id, modules });
    }

    if (method === 'POST' && path === 'assignee') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const type = body.type === 'bug' ? 'bug' : 'story';
      const id = Number(body.id || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      const result = await client.assignItem(type, id, body.assignedTo);
      if (result.ok) {
        invalidate('items:');
        invalidate(`assign:${type}:${id}`);
        invalidate('tree');
        if (type === 'story') {
          invalidate('team-stories');
          if (typeof client.clearStoriesCache === 'function') client.clearStoriesCache();
          for (const cacheKey of [...client.taskCache.keys()]) {
            if (String(cacheKey).startsWith('team-story-exec:')) client.taskCache.delete(cacheKey);
          }
        }
      }
      return json(res, 200, result);
    }

    if (method === 'POST' && path === 'bug-module') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id || 0);
      const moduleId = Number(body.moduleId);
      if (!id || !Number.isInteger(moduleId) || moduleId < 0) {
        return json(res, 400, { ok: false, error: 'id and moduleId required' });
      }
      const result = await client.changeBugModule(id, moduleId);
      if (result.ok) {
        invalidate('items:');
        invalidate('tree');
      }
      return json(res, 200, result);
    }

    if (method === 'GET' && path === 'models') {
      const llm = ctx.get('llm');
      if (!llm || typeof llm.listProviders !== 'function') {
        return json(res, 200, { ok: false, error: '模型服务不可用' });
      }
      try {
        const groups = [];
        for (const provider of llm.listProviders()) {
          let models = [];
          try {
            models = await llm.listModels(provider.id);
          } catch (error) {
            models = [];
          }
          if (!models.length) continue;
          groups.push({
            provider: provider.id,
            label: provider.name || provider.id,
            models: models.map((model) => ({ id: model.id, name: model.name, description: model.description || '' })),
          });
        }
        const current = ctx.get('agentDefaultModel')?.currentSelection?.() || null;
        const currentName = current
          ? (() => {
              for (const group of groups) {
                const hit = group.models.find((model) => model.id === current.model && group.provider === current.provider);
                if (hit) return hit.name;
              }
              return current.model;
            })()
          : '';
        return json(res, 200, { ok: true, current, currentName, groups });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'model') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const service = ctx.get('agentDefaultModel');
      if (!service || typeof service.saveSelection !== 'function') {
        return json(res, 200, { ok: false, error: '当前部署不支持切换默认模型' });
      }
      try {
        const current = service.currentSelection ? service.currentSelection() : {};
        await service.saveSelection({
          provider: String(body.provider || ''),
          model: String(body.model || ''),
          ...current && current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {},
        });
        return json(res, 200, { ok: true });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'doc/parse') {
      try {
        const body = JSON.parse((await readBody(req, 12 * 1024 * 1024)) || '{}');
        const parsed = parseDocument(body.name, body.base64);
        return json(res, 200, {
          ok: true,
          name: String(body.name || ''),
          format: parsed.format,
          count: parsed.items.length,
          items: parsed.items,
        });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'transcribe') {
      const body = JSON.parse((await readBody(req, 20 * 1024 * 1024)) || '{}');
      const service = ctx.get('speechToText');
      if (!service || typeof service.transcribe !== 'function') {
        return json(res, 200, { ok: false, error: '语音识别服务未启用（需要安装 SenseVoice 语音包）' });
      }
      try {
        const providers = service.listProviders ? service.listProviders() : [];
        if (!providers.length) return json(res, 200, { ok: false, error: '没有可用的语音识别提供方' });
        const bytes = Buffer.from(String(body.audioBase64 || ''), 'base64');
        if (!bytes.length) return json(res, 200, { ok: false, error: '音频为空' });
        const resolved = service.resolve({ audio: bytes });
        const result = await service.transcribe(resolved, AbortSignal.timeout(120000));
        return json(res, 200, { ok: true, text: String((result && result.text) || '') });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'execution-product') {
      const id = Number(url.searchParams.get('id') || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.executionProduct(id);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'story-image') {
      try {
        const body = JSON.parse((await readBody(req, 20 * 1024 * 1024)) || '{}');
        const bytes = Buffer.from(String(body.data || ''), 'base64');
        if (!bytes.length) return json(res, 200, { ok: false, error: '图片内容为空' });
        const result = await client.uploadEditorImage(bytes, body.mimeType, body.name);
        return json(res, 200, result);
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'create') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const result = await createItem(client, body);
      invalidate('items:');
      invalidate('tree');
      return json(res, 200, result);
    }

    if (method === 'POST' && path === 'execution-create') {
      const body = JSON.parse((await readBody(req)) || '{}');
      try {
        const result = await client.createExecution(body);
        invalidate('tree');
        invalidate('exec:');
        invalidate('items:');
        return json(res, 200, result);
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'bug-priority') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id);
      const priority = Number(body.priority);
      if (!id || ![1, 2, 3, 4].includes(priority)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":false,"error":"参数不完整"}');
        return;
      }
      try {
        const result = await client.updateBugPriority(id, priority);
        invalidate('team-bugs');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
        invalidate('items:');
        return json(res, 200, result);
      } catch (error) {
        return json(res, 200, { ok: false, error: (error && error.message) || String(error) });
      }
    }

    if (method === 'POST' && path === 'execution-status') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id);
      const status = String(body.status || '').trim();
      if (!id || !status) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":false,"error":"参数不完整"}');
        return;
      }
      try {
        const result = await client.updateExecutionStatus(id, status);
        invalidate('exec:');
        invalidate('items:');
        invalidate('team-iterations');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
        return json(res, 200, result);
      } catch (error) {
        return json(res, 200, { ok: false, error: (error && error.message) || String(error) });
      }
    }

    if (method === 'POST' && path === 'execution-dates') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id);
      const begin = String(body.begin || '').trim();
      const end = String(body.end || '').trim();
      if (!id || !begin || !end) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":false,"error":"参数不完整"}');
        return;
      }
      try {
        const result = await client.updateExecutionDates(id, begin, end);
        invalidate('exec:');
        invalidate('items:');
        invalidate('team-iterations');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
        return json(res, 200, result);
      } catch (error) {
        return json(res, 200, { ok: false, error: (error && error.message) || String(error) });
      }
    }

    if (method === 'POST' && path === 'status') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const result = await changeStatus(client, body, STATUS_OPTIONS);
      invalidate('items:');
      invalidate('tree');
      invalidate('exec:');
      if (body.targetType === 'story' || body.targetType === 'storyStatus') {
        invalidate('team-stories');
        if (typeof client.clearStoriesCache === 'function') client.clearStoriesCache();
      }
      return json(res, 200, { ...result, targetType: body.targetType, id: Number(body.id || 0), key: body.statusKey });
    }

    if (method === 'POST' && path === 'chat') {
      const body = JSON.parse((await readBody(req, 20 * 1024 * 1024)) || '{}');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const emit = (event) => {
        res.write('data: ' + JSON.stringify(event) + '\n\n');
      };
      const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
      try {
        await engine.handle(body, emit);
      } catch (error) {
        emit({ type: 'error', message: error?.message || String(error) });
      } finally {
        clearInterval(keepAlive);
        res.end();
      }
      return;
    }

    return json(res, 404, { ok: false, error: 'unknown endpoint' });
  }

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => {
      return scope.webServer.register({
        kind: 'prefix',
        path: ASSET_PREFIX,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const rel = decodeURIComponent(url.pathname.slice(ASSET_PREFIX.length)).replace(/^\/+/, '');
            if (!rel || rel.includes('..') || rel.includes('\0')) {
              res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
              res.end('not found');
              return;
            }
            const file = path.resolve(ASSET_DIR, rel);
            if (file !== ASSET_DIR && !file.startsWith(ASSET_DIR + path.sep)) {
              res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
              res.end('forbidden');
              return;
            }
            const data = await fs.readFile(file);
            // 用 mtime + 大小做 ETag：换图后浏览器会立刻拿到新图（304 复用旧图只在没变时）
            const stat = await fs.stat(file);
            const etag = 'W/"' + Math.round(stat.mtimeMs).toString(16) + '-' + data.length + '"';
            if (req.headers['if-none-match'] === etag) {
              res.writeHead(304, { etag, 'cache-control': 'no-cache' });
              res.end();
              return;
            }
            res.writeHead(200, {
              'content-type': ASSET_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
              'content-length': data.length,
              etag,
              'cache-control': 'no-cache',
            });
            res.end(data);
          } catch {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('not found');
          }
        },
      });
    });
  });

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => {
      return scope.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          if (req.headers['x-zentao-client'] !== '1') {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end('{"ok":false,"error":"forbidden"}');
            return;
          }
          let url;
          try {
            url = new URL(req.url || '/', 'http://127.0.0.1');
          } catch {
            res.writeHead(400);
            res.end();
            return;
          }
          try {
            await handle(req, res, url);
          } catch (error) {
            if (!res.headersSent) fail(res, error);
            else res.end();
          }
        },
      });
    });
  });
}
async function createItem(client, body) {
  const kind = body.kind;
  if (kind === 'story') {
    const result = await client.createStory({
      productId: Number(body.productId),
      projectId: Number(body.projectId || 0),
      executionId: Number(body.executionId || 0),
      title: body.title,
      description: body.description || '',
      acceptance: body.acceptance || '',
      priority: Number(body.priority || 3),
      moduleId: Number(body.moduleId || 0),
      assignedTo: body.assignedTo || '',
    });
    const id = result.id || (await findLatestId(() => client.stories(Number(body.executionId) || 0), body.title));
    return { ...result, id, kind, name: body.title, url: id ? `/projectstory-view-${id}.html` : '' };
  }
  if (kind === 'bug') {
    const result = await client.createBug({
      productId: Number(body.productId),
      projectId: Number(body.projectId || 0),
      executionId: Number(body.executionId || 0),
      title: body.title,
      steps: body.steps || body.description || '',
      priority: Number(body.priority || 3),
      severity: Number(body.severity || 3),
      moduleId: Number(body.moduleId || 0),
      assignedTo: body.assignedTo || '',
      openedBuild: body.openedBuild || 'trunk',
    });
    const id = result.id || (await findLatestId(() => client.bugs(Number(body.executionId) || 0), body.title));
    return { ...result, id, kind, name: body.title, url: id ? `/bug-view-${id}.html` : '' };
  }
  if (kind === 'testcase') {
    const created = [];
    for (const item of body.cases || []) {
      const result = await client.createTestcase({
        productId: Number(body.productId),
        storyId: Number(body.storyId || 0),
        moduleId: Number(body.moduleId || 0),
        title: item.title,
        precondition: item.precondition || '',
        steps: item.steps || [],
        priority: Number(item.priority || 3),
        type: item.type || 'feature',
      });
      if (!result.ok) return { ok: false, error: result.message, created, kind };
      created.push({ title: item.title, ok: true, message: result.message });
    }
    return { ok: created.length > 0, kind, created, message: `已创建 ${created.length} 条用例` };
  }
  return { ok: false, error: 'unknown kind' };
}

async function changeStatus(client, body, statusOptions) {
  const targetType = body.targetType;
  const id = Number(body.id);
  const key = body.statusKey;
  const options =
    targetType === 'storyStatus'
      ? [
          { key: 'closed', label: '关闭需求' },
          { key: 'active', label: '激活需求' },
        ]
      : statusOptions[targetType] || [];
  const option = options.find((o) => o.key === key);
  if (!option) return { ok: false, error: '目标状态不存在', options };

  if (targetType === 'story') {
    const result = await client.changeStoryStage([id], key);
    return { ...result, targetType, id, label: option.label };
  }
  if (targetType === 'storyStatus') {
    const result = await client.changeStoryStatus(id, key);
    return { ...result, targetType, id, label: option.label };
  }
  if (targetType === 'bug') {
    const result = await client.resolveBug(id, key);
    return { ...result, targetType, id, label: option.label };
  }
  if (targetType === 'project' || targetType === 'execution') {
    const current = String(body.current || '');
    const action =
      key === 'closed'
        ? 'close'
        : key === 'suspended'
          ? 'suspend'
          : /未开始|wait/i.test(current)
            ? 'start'
            : 'activate';
    const result =
      targetType === 'project'
        ? await client.changeProjectStatus(id, action)
        : await client.changeExecutionStatus(id, action);
    return { ...result, targetType, id, label: option.label };
  }
  return { ok: false, error: '不支持的对象类型' };
}

async function findLatestId(listFn, title) {
  try {
    const list = await listFn();
    const matches = list.filter((item) => item.title === title).sort((a, b) => b.id - a.id);
    return matches.length ? matches[0].id : null;
  } catch (error) {
    return null;
  }
}
