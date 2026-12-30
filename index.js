// Host half of the ZenTao AI workbench.
// Serves same-origin JSON/SSE endpoints for the browser panel and owns all
// ZenTao HTTP traffic plus DeepSeek model calls.

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ZenTaoClient } from './lib/zentao.js';
import { buildMemberBoard, evaluationPeriodKey, evaluationPeriodLabel } from './lib/member-board.js';
import { createChatEngine } from './lib/chat.js';
import { createZenTaoTools } from './lib/tools.js';
import { createZenTaoCliTool } from './lib/cli-tools.js';
import { createAssignmentWatcher } from './lib/assignments.js';
import { createUsageStore } from './lib/usage.js';
import { createZenTaoApi } from './lib/zentao-api.js';
import { parseDocument } from './lib/doc.js';
import { checkForUpdate, applyUpdate, applyUpdateBuffer, currentVersion } from './lib/update.js';
import { createDeepSeekLlm } from './lib/deepseek.js';
import { loadSettings, saveSettings, loadProjectEmojis, saveProjectEmojis, loadMemberCertifications, loadMemberEvaluations, saveMemberEvaluations } from './lib/settings.js';
import { buildTeamTasksXlsx } from './lib/xlsx.js';
import { buildCalendarFeed } from './lib/calendar.js';
import { createCalDavClient } from './lib/caldav.js';
import { listMacCalendars, readMacCalendar } from './lib/localCalendar.js';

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
const MY_TASKS_TTL = 60 * 1000;
let myTasksRefreshing = null;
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
  const asList = (value) => {
    if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
    if (value === undefined || value === null) return [];
    const text = String(value);
    return text ? [text] : [];
  };
  const memberFilter = asList(query.member);
  const executionFilter = asList(query.execution);
  const statusFilter = asList(query.status);
  const start = String(query.start || '');
  const end = String(query.end || '');
  const q = String(query.q || '').trim().toLowerCase();
  const sortKey = String(query.sort || (isClosedTab ? 'resolvedDate' : 'deadline'));
  const dir = Number(query.dir) === -1 ? -1 : 1;
  // 「已完成」筛选用解决时间，其余未关闭筛选用截止时间。
  const useResolvedDate = isClosedTab || (statusFilter.length === 1 && statusFilter[0] === '__done__');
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
    if (executionFilter.length && !executionFilter.includes(String(item.executionId || ''))) return false;
    if (memberFilter.length) {
      const account = accountOf(item);
      if (!memberFilter.some((member) => (member === '__unknown__' ? !account : account === member))) return false;
    }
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
    }
    // 「今天解决」与其它指标一样，按指派人归属。
    for (const item of scoped) {
      if (item.status === 'done' && item.resolvedDate === today) ensureCard(item).todayDone += 1;
    }
  }
  // 没有任务的成员也要显示卡片（数据来自团队名册）
  if (!isClosedTab) {
    for (const person of Array.isArray(data && data.members) ? data.members : []) {
      const key = String((person && (person.account || person.key)) || '').toLowerCase();
      if (!key || cardsMap.has(key)) continue;
      cardsMap.set(key, {
        key,
        label: String((person && (person.label || person.realname || person.name)) || person.account || key),
        todo: 0,
        overdue: 0,
        today: 0,
        todayDone: 0,
        finished: 0,
        count: 0,
      });
    }
  }
  const cardTotal = (entry) => (isClosedTab ? entry.count : entry.todo + entry.overdue + entry.today + entry.todayDone + entry.finished);
  const cards = [...cardsMap.values()]
    .filter((entry) => isClosedTab ? cardTotal(entry) : true)
    .sort((a, b) => cardTotal(b) - cardTotal(a) || a.label.localeCompare(b.label, 'zh-Hans-CN'));

  let list = base;
  if (!isClosedTab && statusFilter.length) {
    const statusSet = new Set(statusFilter);
    list = list.filter((item) => {
      if (statusSet.has('__todo__') && isOpenTask(item)) return true;
      if (statusSet.has('__done__') && item.status === 'done') return true;
      if (statusSet.has('__overdue__') && overdueOf(item)) return true;
      if (statusSet.has('__today__') && todayOf(item)) return true;
      // 今天要做的：截止日期在今天或更早（不含截止日期在未来的）
      if (statusSet.has('__due__') && isOpenTask(item) && item.deadline && item.deadline <= today) return true;
      if (statusSet.has('__todayDone__') && item.status === 'done' && item.resolvedDate === today) return true;
      return statusSet.has(item.status);
    });
  }
  if (q) list = list.filter((item) => String(item.title || '').toLowerCase().indexOf(q) >= 0);

  const sortValue = (item) => {
    if (sortKey === 'id') return Number(item.id) || 0;
    if (sortKey === 'title') return item.title || '';
    if (sortKey === 'assignee') return item.assignedTo || '';
    if (sortKey === 'creator') return item.creator || '';
    if (sortKey === 'resolver') return item.resolver || '';
    if (sortKey === 'status') return item.statusText || item.status || '';
    if (sortKey === 'priority') {
      return item.priority === '' || item.priority === null || item.priority === undefined ? '' : Number(item.priority);
    }
    if (sortKey === 'deadline') return item.deadline || '';
    if (sortKey === 'resolvedDate') return item.resolvedDate || '';
    if (sortKey === 'overdue') return overdueOf(item) ? 1 : 0;
    if (sortKey === 'taskOrder') {
      // 延期（延期越久越前）→ 截止日期是今天的未开始/进行中 → 其它按截止日期从近到远 → 没有截止日期的排最后
      const toDate = (text) => {
        const [y, m, d] = String(text).split('-').map((part) => Number(part));
        return new Date(y, (m || 1) - 1, d || 1);
      };
      const statusRank = (item) => {
        if (item.status === 'wait') return 1;
        if (item.status === 'doing') return 2;
        if (item.status === 'done') return 3;
        if (item.status === 'pause') return 4;
        if (item.status === 'cancel') return 5;
        return 6;
      };
      const idText = String(Number(item.id) || 0).padStart(10, '0');
      if (overdueOf(item)) {
        const days = Math.max(0, Math.round((toDate(today) - toDate(item.deadline)) / 86400000));
        // 同一延期天数内：未开始在前、进行中在后
        return '0' + String(998 - Math.min(998, days)).padStart(3, '0') + String(statusRank(item)).padStart(1, '0') + idText;
      }
      if (isOpenTask(item) && item.deadline === today) {
        return '1' + String(statusRank(item)).padStart(1, '0') + idText;
      }
      if (item.deadline) {
        // 日期串本身就是 YYYY-MM-DD，直接当字符串比较即可保证「近的在前」
        return '2' + item.deadline + String(statusRank(item)).padStart(1, '0') + idText;
      }
      return '3' + String(statusRank(item)).padStart(1, '0') + idText;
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
  const logger = (() => {
    try {
      return typeof ctx.logger === 'function' ? ctx.logger('zentao') : null;
    } catch (error) {
      return null;
    }
  })();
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

  const stateDirPathOf = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const stateDirPath = stateDirPathOf();

  // CalDAV 日程 → 禅道任务。
  // 事件 UID 与创建出来的任务 id 记在本地，避免每轮同步重复建任务。
  const caldavStateFile = path.join(stateDirPathOf(), 'caldav-sync.json');
  const parseCaldavAccounts = (source) => {
    let list = [];
    try {
      const parsed = JSON.parse(String((source && source.caldavAccounts) || '[]'));
      if (Array.isArray(parsed)) list = parsed;
    } catch (error) {
      list = [];
    }
    const accounts = list
      .map((item, index) => ({
        id: String((item && item.id) || 'acct-' + (index + 1)),
        name: String((item && item.name) || '').trim() || 'CalDAV 账户 ' + (index + 1),
        url: String((item && item.url) || '').trim(),
        user: String((item && item.user) || '').trim(),
        password: String((item && item.password) || ''),
      }))
      .filter((item) => item.url && item.user);
    if (accounts.length) return accounts;
    // 兼容旧的单账户字段
    const legacyUrl = String((source && source.caldavUrl) || '').trim();
    const legacyUser = String((source && source.caldavUser) || '').trim();
    if (legacyUrl && legacyUser) {
      return [{ id: 'default', name: '默认账户', url: legacyUrl, user: legacyUser, password: String((source && source.caldavPassword) || '') }];
    }
    return [];
  };
  const caldavSettings = () => ({
    source: String(settings.caldavSource || 'caldav') === 'mac' ? 'mac' : 'caldav',
    localCalendars: (() => {
      try {
        const parsed = JSON.parse(String(settings.localCalendars || '[]'));
        return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
      } catch (error) {
        return [];
      }
    })(),
    url: String(settings.caldavUrl || '').trim(),
    user: String(settings.caldavUser || '').trim(),
    password: String(settings.caldavPassword || ''),
    accounts: parseCaldavAccounts(settings),
    auto: String(settings.caldavAuto ?? '1') !== '0',
    days: Math.min(60, Math.max(1, Number(settings.caldavDays) || 14)),
    execution: String(settings.caldavExecution || '其他_001').trim() || '其他_001',
  });
  const readCaldavState = async () => {
    try {
      const raw = JSON.parse(await fs.readFile(caldavStateFile, 'utf8'));
      if (raw && typeof raw === 'object') return { tasks: raw.tasks || {}, last: raw.last || null };
    } catch (error) {
      /* 首次运行 */
    }
    return { tasks: {}, last: null };
  };
  const writeCaldavState = async (state) => {
    try {
      await fs.mkdir(path.dirname(caldavStateFile), { recursive: true });
      await fs.writeFile(caldavStateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
    } catch (error) {
      /* 落盘失败不影响同步结果 */
    }
  };
  let caldavRunning = null;
  const syncCaldav = async (options = {}) => {
    const dry = Boolean(options && options.dry);
    if (!dry && caldavRunning) return caldavRunning;
    const job = (async () => {
      const conf = caldavSettings();
      const state = await readCaldavState();
      const today = new Date();
      let calendar = { name: 'Mac 系统日历' };
      let events = [];
      if (conf.source === 'mac') {
        if (!conf.localCalendars.length) {
          return { ok: false, error: '还没有选择要同步的日历（设置 → 日程同步 → 读取本机日历后勾选）' };
        }
        const read = await readMacCalendar({ days: conf.days, calendars: conf.localCalendars, skip: '' });
        events = read.events.map((event) => ({
          uid: event.uid,
          title: event.title,
          dateKey: event.date,
          startTime: event.startTime || '',
          endTime: event.endTime || '',
          allDay: Boolean(event.allDay),
          minutes: Number(event.minutes) || 0,
          calendar: event.calendar,
        }));
        calendar = { name: 'Mac 系统日历（' + events.length + ' 条）' };
      } else {
        if (!conf.accounts.length) {
          return { ok: false, error: '还没有配置 CalDAV 账户（设置 → 日程同步 → CalDAV 订阅）' };
        }
        const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        const to = new Date(today.getFullYear(), today.getMonth(), today.getDate() + conf.days);
        const all = [];
        const failures = [];
        for (const account of conf.accounts) {
          try {
            const caldav = createCalDavClient({ serverUrl: account.url, username: account.user, password: account.password });
            const fetched = await caldav.fetchEvents({ from, to });
            for (const event of fetched.events) {
              all.push(Object.assign({}, event, { uid: 'acct:' + account.id + ':' + event.uid, account: account.name }));
            }
          } catch (error) {
            failures.push(account.name + '：' + (error && error.message ? error.message : error));
          }
        }
        if (!all.length && failures.length) {
          return { ok: false, error: '所有 CalDAV 账户都拉取失败：' + failures.join('；') };
        }
        calendar = { name: 'CalDAV（' + conf.accounts.length + ' 个账户，' + all.length + ' 条）' };
        events = all;
        if (failures.length) calendar.warnings = failures;
      }
      const iterations = await client.iterationsForUser().catch(() => []);
      const fallbackTarget =
        iterations.find((item) => item.name === conf.execution) ||
        iterations.find((item) => /其他/.test(String(item.name || ''))) ||
        iterations.find((item) => item.status === 'doing') ||
        iterations[0];
      if (!fallbackTarget) return { ok: false, error: '禅道里没有可用的迭代' };
      const pickTarget = (text) => {
        const haystack = String(text || '');
        if (!haystack) return null;
        let best = null;
        for (const item of iterations) {
          const name = String(item.name || '').trim();
          const project = String(item.projectName || '').trim();
          const key = name.length >= 6 ? name : (project && project.length >= 6 ? project : name);
          if (!key || key.length < 2) continue;
          if (haystack.indexOf(key) < 0) continue;
          if (!best || key.length > best.key.length) best = { key, item };
        }
        return best ? best.item : null;
      };
      const summary = { ok: true, calendar: calendar.name || calendar.href, scanned: events.length, created: 0, updated: 0, skipped: 0, failed: [] };
      for (const event of events) {
        if (!event.uid || !event.title) {
          summary.skipped += 1;
          continue;
        }
        const mapped = state.tasks[event.uid];
        if (mapped && mapped.dateKey === event.dateKey) {
          summary.skipped += 1;
          continue;
        }
        if (mapped && mapped.id) {
          if (dry) {
            summary.updated += 1;
            summary.planned = (summary.planned || []).concat([{ action: 'update', title: event.title, date: event.dateKey, id: mapped.id }]);
            continue;
          }
          try {
            await client.setTaskSchedule(mapped.id, { estStarted: event.dateKey, deadline: event.dateKey });
            state.tasks[event.uid] = Object.assign({}, mapped, { dateKey: event.dateKey });
            summary.updated += 1;
            continue;
          } catch (error) {
            delete state.tasks[event.uid];
          }
        }
        const estimate = event.minutes > 0 ? Math.max(0.25, Math.round((event.minutes / 60) * 4) / 4) : 1;
        const target = pickTarget(event.title) || fallbackTarget;
        if (dry) {
          summary.created += 1;
          summary.planned = (summary.planned || []).concat([{ action: 'create', title: event.title, date: event.dateKey, estimate }]);
          continue;
        }
        try {
          const created = await client.createTask({
            title: event.title,
            description: '来自日程同步' + (event.startTime ? '（' + event.dateKey + ' ' + event.startTime + (event.endTime ? '-' + event.endTime : '') + '）' : '') + '\nUID:' + event.uid,
            assignedTo: settings.account,
            priority: 3,
            deadline: event.dateKey,
            estStarted: event.dateKey,
            estimate,
            executionId: target.id,
            projectId: target.projectId,
            storyId: 0,
          });
          if (created && created.id) {
            state.tasks[event.uid] = { id: created.id, dateKey: event.dateKey, title: event.title };
            summary.created += 1;
          }
        } catch (error) {
          summary.failed.push((event.title || event.uid) + '：' + (error && error.message ? error.message : String(error)));
        }
      }
      summary.lastAt = new Date().toISOString();
      summary.target = { id: fallbackTarget.id, name: fallbackTarget.name, projectName: fallbackTarget.projectName };
      if (dry) {
        summary.dry = true;
        return summary;
      }
      state.last = {
        at: summary.lastAt,
        calendar: summary.calendar,
        created: summary.created,
        updated: summary.updated,
        skipped: summary.skipped,
        failed: summary.failed.length,
        error: summary.failed.length ? summary.failed[0] : '',
      };
      await writeCaldavState(state);
      if (summary.created || summary.updated) {
        invalidate('my-tasks');
        invalidate('dashboard');
        invalidateTeamTasks();
      }
      return summary;
    })()
      .catch((error) => ({ ok: false, error: error && error.message ? error.message : String(error) }))
      .then((result) => {
        caldavRunning = null;
        return result;
      });
    return caldavRunning;
  };
  const testCaldav = async () => {
    const conf = caldavSettings();
    if (conf.source === 'mac') {
      if (!conf.localCalendars.length) return { ok: false, error: '请先点「读取本机日历」，勾选要同步的日历' };
      try {
        const data = await readMacCalendar({ days: 7, calendars: conf.localCalendars, skip: '' });
        const names = [...new Set(data.events.map((item) => item.calendar))].slice(0, 3).join('、');
        return {
          ok: true,
          calendar: 'Mac 系统日历' + (names ? '（' + names + '）' : ''),
          upcoming: data.count,
          sample: data.events.slice(0, 5).map((item) => item.date + (item.startTime ? ' ' + item.startTime : '') + ' ' + item.title),
        };
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) };
      }
    }
    if (!conf.accounts.length) return { ok: false, error: '请先添加至少一个 CalDAV 账户' };
    const today = new Date();
    const range = {
      from: new Date(today.getFullYear(), today.getMonth(), today.getDate()),
      to: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7),
    };
    const perAccount = [];
    let total = 0;
    const samples = [];
    for (const account of conf.accounts) {
      try {
        const caldav = createCalDavClient({ serverUrl: account.url, username: account.user, password: account.password });
        const calendar = await caldav.discoverCalendar();
        const { events } = await caldav.fetchEvents(range);
        total += events.length;
        perAccount.push({ id: account.id, name: account.name, ok: true, calendar: calendar.name || calendar.href, upcoming: events.length });
        for (const item of events.slice(0, 3)) samples.push(account.name + ' · ' + item.dateKey + ' ' + item.title);
      } catch (error) {
        perAccount.push({ id: account.id, name: account.name, ok: false, error: error && error.message ? error.message : String(error) });
      }
    }
    const okCount = perAccount.filter((item) => item.ok).length;
    if (!okCount) {
      return { ok: false, error: perAccount.map((item) => item.name + '：' + (item.error || '失败')).join('；'), accounts: perAccount };
    }
    return { ok: true, calendar: 'CalDAV（' + okCount + ' / ' + conf.accounts.length + ' 个账户可用）', upcoming: total, sample: samples.slice(0, 5), accounts: perAccount };
  };
  const testCaldavInline = async (raw) => {
    const account = {
      id: String((raw && raw.id) || 'inline'),
      name: String((raw && raw.name) || '未保存的账户'),
      url: String((raw && raw.url) || '').trim(),
      user: String((raw && raw.user) || '').trim(),
      password: String((raw && raw.password) || ''),
    };
    if (!account.url || !account.user) return { ok: false, error: '地址和用户名不能为空' };
    if (!account.password) {
      const saved = parseCaldavAccounts(settings).find((one) => one.url === account.url && one.user === account.user);
      account.password = saved ? saved.password : '';
    }
    if (!account.password) return { ok: false, error: '请先填写密码' };
    try {
      const caldav = createCalDavClient({ serverUrl: account.url, username: account.user, password: account.password });
      const calendar = await caldav.discoverCalendar();
      const today = new Date();
      const { events } = await caldav.fetchEvents({
        from: new Date(today.getFullYear(), today.getMonth(), today.getDate()),
        to: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7),
      });
      return {
        ok: true,
        calendar: calendar && calendar.name ? calendar.name : '日历',
        upcoming: (events || []).length,
        sample: (events || []).slice(0, 5).map((event) => ({ title: event.title, dateKey: event.dateKey, startTime: event.startTime })),
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };

  const testCaldavAccount = async (accountId) => {
    const conf = caldavSettings();
    const wanted = String(accountId || '');
    // 兼容前端只传 url/user、或账号只有一个时的场景，避免「找不到这个账户」。
    const account =
      conf.accounts.find((item) => item.id === wanted) ||
      conf.accounts.find((item) => item.url === wanted || item.user === wanted) ||
      (conf.accounts.length === 1 ? conf.accounts[0] : null);
    if (!account) return { ok: false, error: '找不到这个账户' };
    try {
      const caldav = createCalDavClient({ serverUrl: account.url, username: account.user, password: account.password });
      const calendar = await caldav.discoverCalendar();
      const today = new Date();
      const { events } = await caldav.fetchEvents({
        from: new Date(today.getFullYear(), today.getMonth(), today.getDate()),
        to: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7),
      });
      return { ok: true, name: account.name, calendar: calendar.name || calendar.href, upcoming: events.length };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  };
  if (String(settings.caldavAuto ?? '1') !== '0') {
    const timer = setInterval(() => {
      const conf = caldavSettings();
      if (!conf.auto) return;
      if (conf.source === 'mac') {
        if (!conf.localCalendars.length) return;
      } else if (!conf.accounts.length) {
        return;
      }
      syncCaldav();
    }, 30 * 60 * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    ctx.effect(() => () => clearInterval(timer));
  }

  // 日历订阅：给系统日历（iCal）用的只读 .ics 地址。
  // 地址里带 token，日历 App 无法带自定义头，所以用一个本机固定端口的小服务。
  const calendarTokenFile = path.join(stateDirPath, 'zentao', 'calendar-token.txt');
  const calendarPort = Number(config.calendarPort) || 8787;
  const calendarBind = config.calendarBind === 'lan' ? '0.0.0.0' : '127.0.0.1';
  let calendarToken = '';
  const writeCalendarToken = async (token) => {
    calendarToken = token;
    await fs.mkdir(path.dirname(calendarTokenFile), { recursive: true });
    await fs.writeFile(calendarTokenFile, token, 'utf8');
  };
  const ensureCalendarToken = async () => {
    if (calendarToken) return calendarToken;
    try {
      const saved = String(await fs.readFile(calendarTokenFile, 'utf8')).trim();
      if (/^[0-9a-f]{16,64}$/i.test(saved)) {
        calendarToken = saved;
        return calendarToken;
      }
    } catch (error) {
      /* 文件不存在就生成新的 */
    }
    await writeCalendarToken(crypto.randomBytes(16).toString('hex'));
    return calendarToken;
  };
  const lanAddress = () => {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net && net.family === 'IPv4' && !net.internal) return net.address;
      }
    }
    return '';
  };
  const readSystemProxy = () =>
    new Promise((resolve) => {
      if (process.platform !== 'darwin') return resolve(null);
      execFile('scutil', ['--proxy'], { timeout: 2000 }, (error, stdout) => {
        if (error || !stdout) return resolve(null);
        const httpEnabled = /HTTPEnable\s*:\s*1/.test(stdout);
        const socksEnabled = /SOCKSEnable\s*:\s*1/.test(stdout);
        const host = (stdout.match(/HTTPProxy\s*:\s*(\S+)/) || [])[1] || '';
        const port = (stdout.match(/HTTPPort\s*:\s*(\d+)/) || [])[1] || '';
        const exceptions = (stdout.match(/ExceptionsList\s*:\s*\{([\s\S]*?)\}/) || [])[1] || '';
        const bypassesLocal = /localhost|127\.0\.0\.1|\*\.local/i.test(exceptions);
        return resolve({ enabled: httpEnabled || socksEnabled, host, port, bypassesLocal });
      });
    });

  const calendarFeedInfo = async () => {
    const token = await ensureCalendarToken();
    const query = '/calendar.ics?token=' + encodeURIComponent(token);
    const host = calendarBind === '0.0.0.0' ? lanAddress() || '127.0.0.1' : '127.0.0.1';
    const feedUrl = 'http://' + host + ':' + calendarPort + query;
    return {
      ok: true,
      port: calendarPort,
      bind: calendarBind,
      token,
      localUrl: 'http://127.0.0.1:' + calendarPort + query,
      lanUrl: lanAddress() ? 'http://' + lanAddress() + ':' + calendarPort + query : '',
      webcalUrl: 'webcal://' + host + ':' + calendarPort + query,
      feedUrl,
      proxy: await readSystemProxy(),
    };
  };
  const calendarFeedTask = async () => {
    const tasks = client.filterDeletedTasks(await cached('calendar-feed-tasks', 3 * 60 * 1000, () => client.myTasks()));
    return buildCalendarFeed(tasks, { baseUrl: settings.baseUrl, name: '禅道任务' });
  };
  let calendarServer = null;
  const startCalendarServer = async () => {
    if (calendarServer) return calendarServer;
    await ensureCalendarToken();
    const server = createServer(async (req, res) => {
      try {
        const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = requestUrl.pathname.replace(/\/+$/, '') || '/';
        const pathToken = pathname.startsWith('/calendar.ics/') ? decodeURIComponent(pathname.slice('/calendar.ics/'.length)) : '';
        if (pathname !== '/calendar.ics' && !pathToken) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found');
          return;
        }
        const token = pathToken || String(requestUrl.searchParams.get('token') || '');
        if (!calendarToken || token !== calendarToken) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('forbidden');
          return;
        }
        const body = await calendarFeedTask();
        // macOS「日历」订阅对 chunked 响应比较挑剔：明确给出 content-length，并支持 HEAD 探测
        res.writeHead(200, {
          'content-type': 'text/calendar; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
          'content-disposition': 'inline; filename="zentao-tasks.ics"',
          'access-control-allow-origin': '*',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('calendar error: ' + (error && error.message ? error.message : String(error)));
      }
    });
    server.on('error', () => {
      /* 端口被占用等情况：不影响插件其它功能，设置页会提示 */
    });
    await new Promise((resolve) => {
      server.listen(calendarPort, calendarBind, () => resolve());
      server.once('error', () => resolve());
    });
    calendarServer = server;
    return server;
  };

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
  // 空结果不覆盖已有数据：禅道偶发 503 时会把聚合刷成空，界面跟着变空。
  const hasRows = (value) => {
    if (!value) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (Array.isArray(value.iterations)) return value.iterations.length > 0;
    if (Array.isArray(value.tasks)) return value.tasks.length > 0;
    if (Array.isArray(value.stories)) return value.stories.length > 0;
    if (Array.isArray(value.bugs)) return value.bugs.length > 0;
    if (value.lists) return Object.values(value.lists).some((list) => Array.isArray(list) && list.length > 0);
    return true;
  };
  const setSafeCache = (key, value) => {
    const prev = cache.get(key);
    if (!hasRows(value) && prev && hasRows(prev.value)) return prev.value;
    cache.set(key, { at: Date.now(), value });
    return value;
  };
  const cached = async (key, ttl, load) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await load();
    cache.set(key, { at: Date.now(), value });
    return value;
  };
  // 写操作后把相关缓存标成「过期但可用」：接口先回旧值（毫秒级），后台再刷新。
  const markStale = (...prefixes) => {
    for (const [key, entry] of cache.entries()) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) entry.at = 0;
    }
  };
  const invalidate = (prefix) => {
    for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
  };
  // 重启后不要从零重算：把重接口的缓存落盘，启动时先加载（随后后台刷新）。
  const CACHE_SNAPSHOT_FILE = path.join(stateDirPath, 'cache-snapshot.json');
  const ITEMS_CACHE_PREFIX = 'items:v2:';
  const SNAPSHOT_KEYS = new Set([
    'dashboard',
    'my-tasks',
    'team-tasks',
    'team-stories',
    'team-bugs',
    'team-iterations',
    'team-iterations-quick',
    'project-stats',
    'iterations',
  ]);
  const itemsRefreshing = new Set();
  const isSnapshotKey = (key) => SNAPSHOT_KEYS.has(String(key)) || String(key).startsWith('team-brief:') || String(key).startsWith(ITEMS_CACHE_PREFIX);
  const loadCacheSnapshot = () => {
    try {
      const raw = JSON.parse(fsSync.readFileSync(CACHE_SNAPSHOT_FILE, 'utf8'));
      let loaded = 0;
      for (const [key, entry] of Object.entries(raw || {})) {
        if (!isSnapshotKey(key)) continue;
        if (!entry || typeof entry !== 'object') continue;
        // 上次运行期间禅道不可用时可能把「空列表」写进了快照，这类条目直接丢弃，
        // 否则重启后会一直显示空数据（迭代列表/项目树加载不出来就是它）。
        if (Array.isArray(entry.value) && !entry.value.length) continue;
        if (entry.value && typeof entry.value === 'object' && Array.isArray(entry.value.iterations) && !entry.value.iterations.length) continue;
        if (key === 'team-bugs' && entry.value && Number(entry.value.schema) < 3) continue;
        cache.set(key, { at: Number(entry.at) || 0, value: entry.value });
        loaded += 1;
      }
      return loaded;
    } catch (error) {
      return 0;
    }
  };
  const saveCacheSnapshot = () => {
    try {
      const out = {};
      for (const [key, entry] of cache.entries()) {
        if (!isSnapshotKey(key)) continue;
        out[key] = { at: entry.at, value: entry.value };
      }
      fsSync.writeFileSync(CACHE_SNAPSHOT_FILE, JSON.stringify(out));
    } catch (error) {
      /* 落盘失败不影响使用 */
    }
  };
  // token 预热：禅道 token 20 分钟过期，过期后的第一次写操作要额外 4 秒重新换 token。
  // 这里每 10 分钟续一次，保证「新建任务」这类写操作点击后只付真正的接口时间。
  const tokenWarmTimer = setInterval(() => {
    Promise.resolve()
      .then(() => client.ensureApiToken && client.ensureApiToken())
      .catch(() => null);
  }, 10 * 60 * 1000);
  setTimeout(() => {
    Promise.resolve()
      .then(() => client.ensureApiToken && client.ensureApiToken())
      .catch(() => null);
  }, 2000);
  ctx.effect(() => () => clearInterval(tokenWarmTimer));

  const snapshotLoaded = loadCacheSnapshot();
  if (snapshotLoaded) logger?.info?.('zentao: 已从磁盘恢复 ' + snapshotLoaded + ' 份缓存快照');
  const snapshotTimer = setInterval(saveCacheSnapshot, 30 * 1000);
  ctx.effect(() => () => {
    clearInterval(snapshotTimer);
    saveCacheSnapshot();
  });

  const invalidateTeamTasks = (executionId) => {
    invalidate('team-tasks');
    const id = Number(executionId) || 0;
    for (const key of [...client.taskCache.keys()]) {
      const text = String(key);
      if (id) {
        // 指定迭代时只失效那一个迭代，避免一次写操作让下一轮聚合并发重拉所有迭代的任务。
        if (text === 'team-exec:' + id || text === 'team-iter-exec:' + id) client.taskCache.delete(key);
      } else if (text.startsWith('team-exec:')) {
        client.taskCache.delete(key);
      }
    }
  };
  // 从任务聚合缓存里找出某任务所属迭代，让写操作只失效对应的那一个迭代缓存。
  const teamExecIdOfTask = (taskId) => {
    const id = Number(taskId) || 0;
    if (!id) return 0;
    for (const [key, entry] of client.taskCache.entries()) {
      if (!String(key).startsWith('team-exec:')) continue;
      const rows = entry && Array.isArray(entry.value) ? entry.value : [];
      if (rows.some((row) => Number(row && row.id) === id)) return Number(String(key).slice('team-exec:'.length)) || 0;
    }
    return 0;
  };

  // 迭代统计要 4 个计数接口 × N 个迭代，是插件里最重的一次聚合。
  // 缓存改成 stale-while-revalidate：有缓存就直接回旧值（毫秒级），超过
  // freshness 窗口再后台刷新；只有缓存超过 6 小时（或压根没有）才阻塞重算。
  const ITERATIONS_STALE_MS = 6 * 60 * 60 * 1000;
  const ITERATIONS_FRESH_MS = 5 * 60 * 1000;
  let iterationsRefreshing = null;
  let quickIterationsRefreshing = null;
  const refreshTeamIterations = () => {
    if (iterationsRefreshing) return iterationsRefreshing;
    iterationsRefreshing = Promise.resolve()
      .then(() => client.teamIterations())
      .then((data) => setSafeCache('team-iterations', data))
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
      .refreshTeamStories()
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
  const refreshTeamTasks = (force = false) => {
    if (tasksRefreshing) return tasksRefreshing;
    tasksRefreshing = client
      .teamTasks(force)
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
    // 日历/仪表盘都要 my-tasks：启动时就后台拉一份，进日历不再等。
    const warmMyTasks = () => {
      if (cache.has('my-tasks')) return;
      client
        .myTasks()
        .then((value) => cache.set('my-tasks', { at: Date.now(), value }))
        .catch(() => {});
    };
    warmMyTasks();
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

  // 后台保活：每隔几分钟把重接口的缓存刷一遍，用户点开任何视图都直接命中缓存，
  // 而不是等一次 10 秒以上的现场聚合。
  const WARM_INTERVAL_MS = 3 * 60 * 1000;
  let warmRunning = false;
  const warmCycle = async () => {
    if (warmRunning) return;
    warmRunning = true;
    const setCache = (key, value) => setSafeCache(key, value);
    const steps = [
      () => client.myTasks().then((value) => setCache('my-tasks', value)),
      () => refreshTeamTasks(),
      () => refreshTeamStories(),
      () => refreshTeamIterations(),
      () => refreshTeamBrief(),
      () => cached('team-bugs', 0, () => client.refreshTeamBugs()).then((value) => setCache('team-bugs', value)),
      () => client.dashboard().then((value) => setCache('dashboard', value)),
    ];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        /* 单步失败不影响其它缓存 */
      }
    }
    warmRunning = false;
    saveCacheSnapshot();
  };
  const warmTimer = setInterval(warmCycle, WARM_INTERVAL_MS);
  warmTimer.unref?.();
  ctx.effect(() => () => clearInterval(warmTimer));
  setTimeout(() => {
    warmCycle().catch(() => {});
  }, 20 * 1000).unref?.();


  // 会话里「同一条内容不要建两次」：把已创建条目的指纹落在本地状态文件里。
  const planMemoFile = path.join(stateDirPath, 'plan-memo.json');
  let planMemoMap = null;
  const loadPlanMemo = () => {
    if (planMemoMap) return planMemoMap;
    planMemoMap = new Map();
    try {
      const raw = JSON.parse(fsSync.readFileSync(planMemoFile, 'utf8'));
      for (const [key, value] of Object.entries(raw || {})) {
        if (value && typeof value === 'object') planMemoMap.set(key, value);
      }
    } catch (error) {
      /* 首次运行时文件不存在，忽略 */
    }
    return planMemoMap;
  };
  const savePlanMemo = () => {
    try {
      const dir = path.dirname(planMemoFile);
      fsSync.mkdirSync(dir, { recursive: true });
      fsSync.writeFileSync(planMemoFile, JSON.stringify(Object.fromEntries(loadPlanMemo())), 'utf8');
    } catch (error) {
      console.warn('[zentao] 保存创建记录失败:', error && error.message ? error.message : error);
    }
  };
  const planMemo = {
    get: (key) => loadPlanMemo().get(key) || null,
    set: (key, value) => {
      loadPlanMemo().set(key, value);
      savePlanMemo();
    },
  };

  const toolsService = ctx.get('tools');
  let nativeToolDefinitions = null;
  const buildNativeToolDefinitions = () => {
    if (nativeToolDefinitions) return nativeToolDefinitions;
    if (typeof client.projects !== 'function') return [];
    nativeToolDefinitions = createZenTaoTools({
      client,
      statusOptions: STATUS_OPTIONS,
      changeStatus: (body) => changeStatus(client, body, STATUS_OPTIONS),
      createItem: (body) => createItem(client, body),
      invalidate,
    });
    return nativeToolDefinitions;
  };
  const cliTool = createZenTaoCliTool({
    cliPath: config.zentaoCliPath,
    pythonPath: config.zentaoCliPython,
  });
  const agentToolDefinitions = () => {
    const list = [];
    try {
      for (const definition of buildNativeToolDefinitions()) list.push(definition);
    } catch (error) {
      console.warn('[zentao] building native tools failed:', error && error.message ? error.message : error);
    }
    if (cliTool) list.push(cliTool);
    try {
      const service = ctx.get('tools');
      if (service && (typeof service.getAll === 'function' || typeof service.list === 'function')) {
        const raw = typeof service.getAll === 'function' ? service.getAll() : service.list();
        let entries = [];
        if (Array.isArray(raw)) entries = raw;
        else if (raw instanceof Map) entries = Array.from(raw.values());
        else if (raw && typeof raw[Symbol.iterator] === 'function') entries = Array.from(raw);
        else if (raw && typeof raw === 'object') entries = Object.values(raw);
        for (const definition of entries) {
          if (
            definition &&
            typeof definition.name === 'string' &&
            definition.name.startsWith('mcp__') &&
            typeof definition.execute === 'function'
          ) {
            list.push(definition);
          }
        }
      }
    } catch (error) {
      console.warn('[zentao] collecting MCP tools failed:', error && error.message ? error.message : error);
    }
    const seen = new Set();
    return list.filter((definition) => {
      if (!definition || typeof definition.name !== 'string' || seen.has(definition.name)) return false;
      seen.add(definition.name);
      return true;
    });
  };

  // Expose the registered ZenTao capabilities to the native agent.
  if (toolsService && typeof toolsService.register === 'function' && typeof client.projects === 'function') {
    try {
      for (const definition of buildNativeToolDefinitions()) toolsService.register(definition);
    } catch (error) {
      // Tools must never stop the panel from loading.
      console.warn('[zentao] tool registration failed:', error && error.message ? error.message : error);
    }
  }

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
    planMemo,
    tools: agentToolDefinitions,
    createTask: async (body) => {
      const result = await client.createTask(body);
      invalidate('items:');
      invalidate('dashboard');
      invalidate('my-tasks');
      return result;
    },
  });

  // 一次会话内的创建结果备忘（token → 结果），用于中断重试时幂等返回
const taskCreateMemo = new Map();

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
    try {
      const assignable = await client.assignOptions(kind, 0, executionId);
      const all = new Map();
      for (const user of [...(assigned || []), ...(assignable && assignable.users ? assignable.users : [])]) {
        if (user && user.value && user.value !== 'closed' && !all.has(String(user.value))) all.set(String(user.value), user);
      }
      assigned = [...all.values()];
    } catch (error) {
      /* keep create-form options when the account table is unavailable */
    }
    let productOptions = (options.product || [])
      .map((p) => ({ value: Number(p.value), label: String(p.label || '') }))
      .filter((p) => p.value > 0);
    if (!productOptions.length) {
      try {
        const resolved = await client.executionProductOptions(executionId, projectId);
        productOptions = (resolved.products || []).map((p) => ({ value: Number(p.value), label: String(p.label || '') }));
      } catch (error) {
        productOptions = [];
      }
    }
    const selectedProduct = Number((options.product || []).find((o) => o.selected)?.value || 0);
    const productId = (productOptions.find((p) => p.value === selectedProduct) || productOptions[0] || { value: 0 }).value || 0;
    const priorities = [1, 2, 3, 4].map((n) => ({ value: String(n), label: 'P' + n }));
    const users = assigned
      .map((u) => ({ value: u.value, label: String(u.label || u.value).replace(/^[A-Za-z]:/, '') }))
      .filter((u) => u.value && u.value !== 'closed');
    return {
      executionId: Number(executionId) || 0,
      projectId: Number(projectId) || 0,
      kind,
      productId,
      products: productOptions,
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
      return json(res, 200, { ok: true, version: await currentVersion(), chatMode, account: me.account, realname: me.realname, assignmentWatch: watchEnabled() });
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
        ? await client.projects(true)
        : await cached('tree', 20000, () => client.projects());
      if (fresh) cache.set('tree', { at: Date.now(), value: projects });
      return json(res, 200, { ok: true, projects, baseUrl: client.baseUrl, config: { showClosed } });
    }

    if (method === 'GET' && path === 'executions') {
      const projectId = Number(url.searchParams.get('projectId') || 0);
      if (!projectId) return json(res, 400, { ok: false, error: 'projectId required' });
      const fresh = url.searchParams.get('fresh') === '1';
      const executions = fresh
        ? await client.executions(projectId, true)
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
        report: () => client.testReports(executionId, fresh),
      };
      const load = loaders[type];
      // 最快路径：团队聚合缓存里已经有这个迭代的数据，直接切一刀返回，不再打禅道。
      const fromAggregateCache = () => {
        const perExecPrefix = { story: 'team-story-exec:', task: 'team-exec:', bug: 'team-bug-exec:' }[type];
        if (perExecPrefix) {
          const perExec = client.taskCache.get(perExecPrefix + executionId);
          if (perExec && Array.isArray(perExec.value) && perExec.value.length) {
            // 旧版 teamBugs 缓存里的 BUG 行没有 type/resolution；没有这些字段就重新取。
            // 旧版团队需求缓存里的行没有 priority；没有这个字段也重新取。
            const valid =
              type === 'bug'
                ? perExec.value.every((row) => row && row.type === 'bug' && Object.prototype.hasOwnProperty.call(row, 'resolution'))
                : type === 'story'
                  ? perExec.value.every((row) => row && Object.prototype.hasOwnProperty.call(row, 'priority'))
                  : true;
            if (valid) return perExec.value;
          }
        }
        const allKey = type === 'story' ? 'team-stories-all' : type === 'bug' ? 'team-bugs-all' : '';
        if (!allKey) return null;
        const all = client.taskCache.get(allKey);
        const rows = all && all.value && (type === 'story' ? all.value.stories : all.value.bugs);
        if (!Array.isArray(rows) || !rows.length) return null;
        const target = Number(executionId) || 0;
        const hit = rows.filter((row) => {
          if (!row) return false;
          if (Number(row.executionId) === target) return true;
          if (type !== 'story' || !Array.isArray(row.iterations)) return false;
          return row.iterations.some((text) => String(text).includes('#' + target));
        });
        if (!hit.length) return null;
        if (type === 'bug') {
          return hit.every((row) => row && row.type === 'bug' && Object.prototype.hasOwnProperty.call(row, 'resolution')) ? hit : null;
        }
        if (type === 'story') {
          return hit.every((row) => row && Object.prototype.hasOwnProperty.call(row, 'priority')) ? hit : null;
        }
        return hit;
      };
      if (!fresh) {
        const cachedRows = fromAggregateCache();
        if (cachedRows) return json(res, 200, { ok: true, cached: true, fromAggregate: true, items: cachedRows, type });
      }
      // 22.x 单请求 0.2–6 秒，这几种列表缓存长一点：默认 10 分钟，手动刷新走 fresh=1。
      const ttl = 10 * 60 * 1000;
      const key = `${ITEMS_CACHE_PREFIX}${type}:${executionId}`;
      if (!fresh) {
        const hit = cache.get(key);
        if (hit) {
          if (Date.now() - hit.at > 60 * 1000 && !itemsRefreshing.has(key)) {
            itemsRefreshing.add(key);
            Promise.resolve(load())
              .then((value) => cache.set(key, { at: Date.now(), value }))
              .catch(() => null)
              .finally(() => itemsRefreshing.delete(key));
          }
          return json(res, 200, { ok: true, cached: true, items: hit.value, type });
        }
      }
      const items = await load();
      cache.set(key, { at: Date.now(), value: items });
      return json(res, 200, { ok: true, items, type });
    }

    if (method === 'GET' && path === 'calendar-feed') {
      const info = await calendarFeedInfo();
      await startCalendarServer();
      return json(res, 200, info);
    }

    if (method === 'GET' && path === 'calendar-feed/download') {
      const feed = await calendarFeedTask();
      res.writeHead(200, {
        'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': 'attachment; filename="zentao-tasks.ics"',
        'cache-control': 'no-store',
      });
      res.end(feed);
      return;
    }

    if (method === 'POST' && path === 'calendar-feed/regenerate') {
      await writeCalendarToken(crypto.randomBytes(16).toString('hex'));
      const info = await calendarFeedInfo();
      return json(res, 200, info);
    }

    if (method === 'GET' && path === 'caldav-status') {
      const state = await readCaldavState();
      const conf = caldavSettings();
      return json(res, 200, {
        ok: true,
        source: conf.source,
        configured: conf.source === 'mac' ? conf.localCalendars.length > 0 : conf.accounts.length > 0,
        accounts: conf.accounts.map((item) => ({ id: item.id, name: item.name, url: item.url, user: item.user, hasPassword: Boolean(item.password) })),
        localCalendars: conf.localCalendars,
        auto: conf.auto,
        days: conf.days,
        execution: conf.execution,
        last: state.last,
        mapped: Object.keys(state.tasks || {}).length,
      });
    }

    if (method === 'POST' && path === 'caldav-sync') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const result = await syncCaldav({ dry: Boolean(body && body.dry) });
      return json(res, 200, result);
    }

    if (method === 'GET' && path === 'local-calendars') {
      try {
        const calendars = await listMacCalendars();
        return json(res, 200, { ok: true, calendars });
      } catch (error) {
        const reason = await client.upstreamReason().catch(() => '');
        return json(res, 200, { ok: false, error: reason || error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'caldav-test') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const accountId = String((body && body.accountId) || '');
      // 前端可能传未保存的账户（刚填完就点「测试」），直接用它测，不必先保存。
      if (body && body.account && body.account.url) {
        return json(res, 200, await testCaldavInline(body.account));
      }
      const result = accountId ? await testCaldavAccount(accountId) : await testCaldav();
      return json(res, 200, result);
    }

    if (method === 'GET' && path === 'team-bugs') {
      const fresh = url.searchParams.get('fresh') === '1';
      const force = url.searchParams.get('force') === '1';
      try {
        const data = fresh
          ? await client.refreshTeamBugs(force)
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
        // 这三张趋势图只给高层管理看，且口径是团队总人数/任务数，不是当前账号个人数据。
        const briefHit = cache.get(briefCacheKey());
        const brief = briefHit && briefHit.value ? briefHit.value : await refreshTeamBrief();
        if (!brief || brief.isTop !== true) {
          return json(res, 200, { ok: true, restricted: true, from, to, days: [] });
        }
        const data = fresh ? await client.closedByDay(from, to) : await cached(key, 5 * 60 * 1000, () => client.closedByDay(from, to));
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
      const query = {};
      for (const [key, value] of url.searchParams.entries()) {
        if (key === 'member' || key === 'execution' || key === 'status') {
          if (!Array.isArray(query[key])) query[key] = [];
          query[key].push(value);
        } else {
          query[key] = value;
        }
      }
      try {
        if (fresh) {
          if (tasksRefreshing) await tasksRefreshing;
          // 不再 dropTaskCounts()：清空所有 team-exec 缓存会让这一轮聚合并发重拉全部迭代
          // 的任务（实测 5 秒以上）。各迭代缓存有 3 分钟 TTL，写操作也会就地更新/定向失效。
          const data = await refreshTeamTasks(true);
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
      // quick=1：只回迭代名称/状态/日期（3 个请求），计数用缓存或留空，
      // 前端先渲染骨架再拉完整数据。禅道单请求约 0.8–1s，4×N 的计数是首屏慢的主因。
      const quick = url.searchParams.get('quick') === '1';
      try {
        // quick 本身也做并发合并：刷新页面时 quick 与非 fresh 可能同时打进来。
        const loadQuick = () => {
          if (quickIterationsRefreshing) return quickIterationsRefreshing;
          quickIterationsRefreshing = Promise.resolve()
            .then(() => client.teamIterations({ counts: false }))
            .then((data) => setSafeCache('team-iterations-quick', data))
            .finally(() => {
              quickIterationsRefreshing = null;
            });
          return quickIterationsRefreshing;
        };
        const refreshPromise = () => refreshTeamIterations();
        if (quick && !fresh) {
          const quickKey = 'team-iterations-quick';
          const hitQuick = cache.get(quickKey);
          if (hitQuick && Date.now() - hitQuick.at < 60 * 1000) {
            return json(res, 200, Object.assign({ ok: true, cached: true, quick: true, refreshing: Boolean(iterationsRefreshing) }, hitQuick.value));
          }
          const data = await loadQuick();
          setSafeCache(quickKey, data);
          return json(res, 200, Object.assign({ ok: true, quick: true, refreshing: Boolean(iterationsRefreshing) }, data));
        }
        if (fresh) {
          // 手动刷新不再阻塞等 4×N 个计数（冷的时候要十几秒）：先回当前/快速数据，
          // 完整聚合放后台，前端轮询 refreshing 标志取回新计数。
          if (!iterationsRefreshing) dropIterationCounts();
          refreshPromise();
          const hitQuick = cache.get('team-iterations-quick');
          if (hitQuick && hitQuick.value) {
            return json(res, 200, Object.assign({ ok: true, cached: true, quick: true, refreshing: true }, hitQuick.value));
          }
          const data = await loadQuick();
          return json(res, 200, Object.assign({ ok: true, quick: true, refreshing: true }, data));
        }
        const hit = cache.get('team-iterations');
        if (hit) {
          // 先回旧值（毫秒级返回），超过 freshness 窗口再后台刷新；刷新期间带上 refreshing。
          if (Date.now() - hit.at > ITERATIONS_FRESH_MS && !iterationsRefreshing) refreshPromise();
          return json(res, 200, Object.assign({ ok: true, cached: true, refreshing: Boolean(iterationsRefreshing) }, hit.value));
        }
        // 冷启动且没有任何缓存：不要阻塞等十几秒的 4×N 聚合，先回快速数据让页面可用，
        // 完整统计后台补；前端看到 refreshing 会轮询取回。
        refreshPromise();
        const data = await loadQuick();
        return json(res, 200, Object.assign({ ok: true, quick: true, refreshing: true }, data));
      } catch (error) {
        const reason = await client.upstreamReason().catch(() => '');
        return json(res, 200, { ok: false, error: reason || error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'project-stats') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        if (fresh) invalidate('project-stats');
        const hit = cache.get('project-stats');
        if (hit && !fresh) return json(res, 200, Object.assign({ ok: true, cached: true }, hit.value));
        const data = await client.projectStats(fresh);
        setSafeCache('project-stats', data);
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (error) {
        const reason = await client.upstreamReason().catch(() => '');
        return json(res, 200, { ok: false, error: reason || error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'member-board') {
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        // 成员看板仅高层管理可见；只读取权限分组，避免等待完整团队概况聚合。
        const access = await client.memberAccess(fresh).catch(() => null);
        if (!access || access.isTop !== true) {
          return json(res, 200, {
            ok: true,
            restricted: true,
            members: [],
            totals: { members: 0, projects: 0, iterations: 0 },
          });
        }
        const loadTasks = async () => {
          if (fresh) return (await refreshTeamTasks(true)) || { tasks: [], members: [] };
          const hit = cache.get('team-tasks');
          if (hit && hit.value) return hit.value;
          return (await refreshTeamTasks()) || { tasks: [], members: [] };
        };
        const loadStories = async () => {
          if (fresh) {
            if (storiesRefreshing) await storiesRefreshing;
            dropStoryCounts();
            if (typeof client.clearStoriesCache === 'function') client.clearStoriesCache();
            return (await refreshTeamStories()) || { stories: [], members: [] };
          }
          const hit = cache.get('team-stories');
          if (hit && hit.value) return hit.value;
          const data = await client.teamStories().catch(() => null);
          if (data) setSafeCache('team-stories', data);
          return data || { stories: [], members: [] };
        };
        const loadBugs = async () => {
          if (fresh) {
            const data = await client.refreshTeamBugs(true);
            setSafeCache('team-bugs', data);
            return data;
          }
          const hit = cache.get('team-bugs');
          if (hit && hit.value) return hit.value;
          const data = await client.teamBugs();
          setSafeCache('team-bugs', data);
          return data;
        };
        const loadIterations = async () => {
          if (!fresh) {
            const hit = cache.get('team-iterations-quick') || cache.get('team-iterations');
            if (hit && hit.value) return hit.value;
          }
          const data = await client.teamIterations({ counts: false });
          setSafeCache('team-iterations-quick', data);
          return data;
        };
        const loadProjects = () => client.projects(fresh);
        const loadRoles = () => client.teamRoles(fresh).catch(() => new Map());
        const loadDepartments = () => client.teamDepartments(fresh).catch(() => new Map());
        const [tasksData, storiesData, bugsData, iterationsData, projectsData, rolesData, departmentsData] = await Promise.all([
          loadTasks(),
          loadStories(),
          loadBugs(),
          loadIterations(),
          loadProjects(),
          loadRoles(),
          loadDepartments(),
        ]);
        const certificationsData = loadMemberCertifications();
        const evaluationsData = loadMemberEvaluations();
        const board = buildMemberBoard({
          projects: Array.isArray(projectsData) ? projectsData : [],
          tasks: Array.isArray(tasksData && tasksData.tasks) ? tasksData.tasks : [],
          members: Array.isArray(tasksData && tasksData.members) ? tasksData.members : [],
          stories: Array.isArray(storiesData && storiesData.stories) ? storiesData.stories : [],
          bugs: Array.isArray(bugsData && bugsData.bugs) ? bugsData.bugs : [],
          iterations: Array.isArray(iterationsData && iterationsData.iterations) ? iterationsData.iterations : [],
          roles: rolesData,
          departments: departmentsData,
          zentaoBaseUrl: client.baseUrl,
          certifications: certificationsData.certifications,
          memberCertifications: certificationsData.members,
          ratings: certificationsData.ratings || {},
          excluded: certificationsData.excluded || [],
          evaluations: evaluationsData,
        });
        // 浏览器页面受 CSP 限制时不能直接加载禅道域名图片，统一走同源代理。
        for (const member of Array.isArray(board.members) ? board.members : []) {
          if (member.account) {
            member.avatarUrl = '/zentao/api/member-avatar?account=' + encodeURIComponent(member.account);
          }
        }
        return json(res, 200, Object.assign({ ok: true }, board));
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'member-evaluations') {
      try {
        const access = await client.memberAccess(false).catch(() => null);
        if (!access || access.isTop !== true) {
          return json(res, 403, { ok: false, error: '仅高层管理可评估成员' });
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const account = String(body.account || '').trim();
        if (!account) return json(res, 400, { ok: false, error: '缺少成员账号' });
        const periodType = ['month', 'quarter', 'half', 'year'].includes(body.periodType) ? body.periodType : 'month';
        const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ''))
          ? String(body.date)
          : new Date().toISOString().slice(0, 10);
        const dimensions = (Array.isArray(body.dimensions) ? body.dimensions : [])
          .map((item, index) => {
            if (!item || typeof item !== 'object') return null;
            const label = String(item.label || '').trim();
            if (!label) return null;
            const score = Number(item.score);
            return {
              key: String(item.key || 'dim' + (index + 1)),
              label,
              score: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : 0,
            };
          })
          .filter(Boolean);
        if (dimensions.length < 3) {
          return json(res, 400, { ok: false, error: '评分维度数据不完整' });
        }
        const total = Math.round(dimensions.reduce((sum, item) => sum + item.score, 0) / dimensions.length);
        const sorted = dimensions.slice().sort((a, b) => b.score - a.score);
        const top = sorted[0];
        const low = sorted[sorted.length - 1];
        const periodKey = evaluationPeriodKey(date, periodType);
        const periodLabel = evaluationPeriodLabel(periodType, periodKey);
        const records = loadMemberEvaluations().filter(
          (record) =>
            !(
              String(record.account || '').toLowerCase() === account.toLowerCase() &&
              record.periodType === periodType &&
              record.periodKey === periodKey
            ),
        );
        const record = {
          id: 'eval-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
          account,
          periodType,
          periodKey,
          date,
          mode: body.mode === 'manual' ? 'manual' : 'auto',
          dimensions,
          total,
          encouragement: String(body.encouragement || '').trim() || '「' + top.label + '」表现突出，整体节奏稳定，继续保持这份投入。',
          advice: String(body.advice || '').trim() || '建议在「' + low.label + '」上多做积累和复盘，持续打磨会更稳。',
          createdAt: Date.now(),
        };
        records.push(record);
        saveMemberEvaluations(records);
        return json(res, 200, { ok: true, record: Object.assign({}, record, { periodLabel }) });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'GET' && path === 'member-avatar') {
      const account = String(url.searchParams.get('account') || '').trim().toLowerCase();
      if (!account) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('missing account');
        return;
      }
      try {
        const avatar = typeof client.userAvatar === 'function'
          ? await client.userAvatar(account).catch(() => '')
          : '';
        if (!avatar || !/^\/data\/upload\/[\w./-]+$/.test(avatar)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('avatar not found');
          return;
        }
        const imageRes = await fetch(client.baseUrl + avatar);
        if (!imageRes.ok) {
          res.writeHead(imageRes.status, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('avatar fetch failed');
          return;
        }
        const body = Buffer.from(await imageRes.arrayBuffer());
        res.writeHead(200, {
          'content-type': imageRes.headers.get('content-type') || 'image/jpeg',
          'content-length': body.length,
          'cache-control': 'public, max-age=3600',
        });
        res.end(body);
      } catch (error) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('avatar unavailable');
      }
      return;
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
      if (body.delete === true) update.delete = true;
      if (!Object.keys(update).length) return json(res, 400, { ok: false, error: '没有要修改的字段' });
      const failed = [];
      let updated = 0;
      let cursor = 0;
      const affectedExecIds = new Set();
      const worker = async () => {
        while (cursor < ids.length) {
          const id = ids[cursor];
          cursor += 1;
          try {
            const execId = teamExecIdOfTask(id);
            if (execId) affectedExecIds.add(execId);
            if (update.executionId) await client.setTaskExecution(id, update.executionId);
            if (update.statusKey) await client.changeTaskStatus(id, update.statusKey);
            if (update.assignedTo) await client.assignTask(id, update.assignedTo);
            if (update.deadline) await client.setTaskDeadline(id, update.deadline);
            if (update.delete) await client.deleteTask(id);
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
      if (affectedExecIds.size) affectedExecIds.forEach((execId) => invalidateTeamTasks(execId));
      else invalidateTeamTasks();
      return json(res, 200, { ok: true, updated, failed });
    }

    if (method === 'GET' && path === 'my-tasks') {
      try {
        const fresh = url.searchParams.get('fresh') === '1';
        // 日历/仪表盘都靠这份数据；强制刷新串行化，避免连点刷新把禅道压垮。
        const refreshMyTasks = () => {
          if (!myTasksRefreshing) {
            myTasksRefreshing = client
              .myTasks(true)
              .then((value) => {
                const visible = client.filterDeletedTasks(value);
                cache.set('my-tasks', { at: Date.now(), value: visible });
                return visible;
              })
              .finally(() => {
                myTasksRefreshing = null;
              });
          }
          return myTasksRefreshing;
        };
        if (fresh) {
          const tasks = await refreshMyTasks();
          return json(res, 200, { ok: true, tasks });
        }
        const hit = cache.get('my-tasks');
        if (hit) {
          // 过期就后台刷新，先把旧数据秒回，日历不再等统计。
          if (Date.now() - hit.at > MY_TASKS_TTL) refreshMyTasks().catch(() => {});
          return json(res, 200, { ok: true, tasks: client.filterDeletedTasks(hit.value), cached: true });
        }
        const tasks = await refreshMyTasks();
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
        // 创建需求/BUG 的指派人下拉应使用禅道用户表，而不是从任务反推成员
        //（空迭代或团队未维护时，taskTeam 只会兜底返回当前账号）。
        const allUsers = await client.assignableUsers().catch(() => []);
        if (allUsers.length) return json(res, 200, { ok: true, users: allUsers });
        // 快路径：团队任务列表已经把该迭代的任务拉下来了，直接从缓存里的指派人反推，
        // 不再为了一个下拉框单独去请求 executions/{id}/tasks（22.7 单请求 1–6 秒）。
        const cachedRows = client.taskCache && client.taskCache.get(`team-exec:${executionId}`);
        const cachedList = cachedRows && Array.isArray(cachedRows.value) ? cachedRows.value : [];
        if (cachedList.length) {
          const seen = new Map();
          for (const task of cachedList) {
            const account = String(task.assignedToAccount || '');
            if (!account || account === 'closed') continue;
            if (!seen.has(account)) seen.set(account, { value: account, label: String(task.assignedTo || account) });
          }
          if (seen.size) return json(res, 200, { ok: true, users: [...seen.values()], fromCache: true });
        }
        const users = await cached(`team:${executionId}`, 5 * 60 * 1000, () => client.taskTeam(executionId));
        return json(res, 200, { ok: true, users });
      } catch (error) {
        return json(res, 200, { ok: false, error: error?.message || String(error) });
      }
    }

    if (method === 'POST' && path === 'task-create') {
      const body = JSON.parse((await readBody(req)) || '{}');
      // 一句话添加待办会带 clientToken：请求被中断后重试时直接返回上一次的结果，
      // 避免「其实已经建好了但前端超时」导致重复创建。
      const token = String(body.clientToken || '').slice(0, 80);
      if (token && taskCreateMemo.has(token)) {
        const hit = taskCreateMemo.get(token);
        if (Date.now() - hit.at < 10 * 60 * 1000) {
          return json(res, 200, { ok: true, result: hit.result, replayed: true });
        }
        taskCreateMemo.delete(token);
      }
      try {
        const result = await client.createTask(body);
        if (token && result && result.ok) taskCreateMemo.set(token, { at: Date.now(), result });
        if (taskCreateMemo.size > 200) {
          const now = Date.now();
          for (const [key, value] of taskCreateMemo) {
            if (now - value.at > 10 * 60 * 1000) taskCreateMemo.delete(key);
          }
        }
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
          caldavSource: String(settings.caldavSource || 'caldav') === 'mac' ? 'mac' : 'caldav',
          caldavUrl: String(settings.caldavUrl || ''),
          caldavUser: String(settings.caldavUser || ''),
          hasCaldavPassword: Boolean(settings.caldavPassword),
          caldavAuto: String(settings.caldavAuto ?? '1') !== '0',
          caldavDays: Number(settings.caldavDays) || 14,
          caldavExecution: String(settings.caldavExecution || '其他_001'),
          caldavAccounts: JSON.stringify(parseCaldavAccounts(settings).map((item) => ({ id: item.id, name: item.name, url: item.url, user: item.user, hasPassword: Boolean(item.password) }))),
          localCalendars: String(settings.localCalendars || '[]'),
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
        if (body.caldavSource === 'mac' || body.caldavSource === 'caldav') settings.caldavSource = body.caldavSource;
        if (typeof body.caldavUrl === 'string') settings.caldavUrl = body.caldavUrl.trim();
        if (typeof body.caldavUser === 'string') settings.caldavUser = body.caldavUser.trim();
        if (body.caldavPassword) settings.caldavPassword = String(body.caldavPassword);
        if (body.clearCaldavPassword === true) settings.caldavPassword = '';
        if (typeof body.caldavAuto === 'boolean') settings.caldavAuto = body.caldavAuto ? '1' : '0';
        if (body.caldavDays != null) settings.caldavDays = String(Math.min(60, Math.max(1, Number(body.caldavDays) || 14)));
        if (typeof body.caldavExecution === 'string') settings.caldavExecution = body.caldavExecution.trim() || '其他_001';
        if (typeof body.caldavAccounts === 'string') {
          const existing = parseCaldavAccounts(settings);
          const byId = new Map(existing.map((item) => [item.id, item]));
          let incoming = [];
          try {
            const parsed = JSON.parse(body.caldavAccounts);
            incoming = Array.isArray(parsed) ? parsed : [];
          } catch (error) {
            incoming = [];
          }
          const accounts = incoming
            .map((item, index) => {
              const url = String((item && item.url) || '').trim();
              const user = String((item && item.user) || '').trim();
              const id = String((item && item.id) || '');
              // 没带 id 时，按 url+账号 找回原账户，保证密码不会因为 id 变化被清掉。
              const previous =
                byId.get(id) ||
                existing.find((one) => one.url === url && one.user === user) ||
                {};
              const accountId = id || previous.id || 'acct-' + (index + 1);
              const password = item && item.password ? String(item.password) : String(previous.password || '');
              return {
                id: accountId,
                name: String((item && item.name) || '').trim() || 'CalDAV 账户 ' + (index + 1),
                url,
                user,
                password,
              };
            })
            .filter((item) => item.url && item.user);
          settings.caldavAccounts = JSON.stringify(accounts);
        }
        if (typeof body.localCalendars === 'string') {
          try {
            const list = JSON.parse(body.localCalendars);
            settings.localCalendars = JSON.stringify(Array.isArray(list) ? list.map(String).filter(Boolean) : []);
          } catch (error) {
            settings.localCalendars = '[]';
          }
        }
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

    if (method === 'GET' && path === 'execution-picker') {
      try {
        const data = await cached('execution-picker', 60 * 1000, async () => {
          const [executions, projects] = await Promise.all([
            client.allExecutions(),
            client.projects().catch(() => []),
          ]);
          const projectName = new Map((projects || []).map((item) => [Number(item.id), item.name]));
          const rows = (executions || [])
            .filter((item) => item && (item.status === 'doing' || item.status === 'wait'))
            .map((item) => ({
              id: Number(item.id),
              name: item.name || '',
              status: item.status || '',
              statusText: item.statusText || ({ doing: '进行中', wait: '未开始', suspended: '已挂起', closed: '已关闭' }[item.status] || item.status || ''),
              projectId: Number(item.projectId) || 0,
              projectName: projectName.get(Number(item.projectId)) || '',
            }))
            .sort((a, b) => (a.status === b.status ? a.id - b.id : a.status === 'doing' ? -1 : 1));
          return { executions: rows };
        });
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
        invalidateTeamTasks(teamExecIdOfTask(Number(body.id)));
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
        const executionId = Number(url.searchParams.get('executionId') || 0);
        const data = await client.taskAssignOptions(id, executionId);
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
        markStale('my-tasks', 'dashboard', 'team-iterations', 'team-brief');
        // 任务行缓存已在 lib 里就地更新，这里只让聚合缓存失效并清掉该迭代的统计缓存，
        // 不再清空所有 team-exec 缓存（那会让下一轮聚合重拉全部迭代的任务，实测 5 秒以上）。
        invalidate('team-tasks');
        const execId = Number(result && result.executionId) || 0;
        if (execId) client.taskCache.delete('team-iter-exec:' + execId);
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
        invalidateTeamTasks(teamExecIdOfTask(Number(body.id)));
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
        invalidateTeamTasks(teamExecIdOfTask(Number(body.id)));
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
        invalidateTeamTasks(teamExecIdOfTask(Number(body.id)));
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

    if (method === 'POST' && path === 'task-delete') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = Number(body.id || 0);
      if (!id) return json(res, 400, { ok: false, error: 'id required' });
      try {
        const data = await client.deleteTask(id);
        invalidate('my-tasks');
        invalidate('calendar-feed-tasks');
        invalidate('team-tasks');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
        invalidate('items:');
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
        invalidateTeamTasks(teamExecIdOfTask(Number(body.id)));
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
        const result = await client.setBugStatus(
          Number(body.id),
          String(body.statusKey || ''),
          Number(body.executionId) || 0,
        );
        invalidate('items:');
        invalidate('team-bugs');
        invalidate('team-brief');
        invalidate('dashboard');
        invalidate('burn:');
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
      const executionId = Number(url.searchParams.get('executionId') || 0);
      const data = await cached(`assign:${type}:${id}`, 30000, () => client.assignOptions(type, id, executionId));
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
      if (result && result.ok !== false && body.kind === 'story') {
        invalidate('team-stories');
        invalidate('team-brief');
        invalidate('dashboard');
        if (typeof client.clearStoriesCache === 'function') client.clearStoriesCache();
        for (const cacheKey of [...client.taskCache.keys()]) {
          if (String(cacheKey).startsWith('team-story-exec:')) client.taskCache.delete(cacheKey);
        }
      }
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

  // 日历订阅用的本机固定端口服务（系统日历不能带自定义请求头，只能靠 URL 里的 token）
  ctx.effect(() => {
    startCalendarServer();
    return () => {
      if (calendarServer) {
        try {
          calendarServer.close();
        } catch (error) {
          /* ignore */
        }
        calendarServer = null;
      }
    };
  });

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => {
      return scope.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          const gatePath = String(req.url || '').split('?')[0];
          // 图片由浏览器 <img> 直接加载，无法附带自定义请求头，头像代理单独放行。
          if (req.headers['x-zentao-client'] !== '1' && gatePath !== ROUTE_PREFIX + '/member-avatar') {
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
    return {
      ...result,
      id,
      kind,
      name: body.title,
      url: id ? `/index.php?m=story&f=view&storyID=${encodeURIComponent(String(id))}` : '',
    };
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
    return {
      ...result,
      id,
      kind,
      name: body.title,
      url: id ? `/index.php?m=bug&f=view&bugID=${encodeURIComponent(String(id))}` : '',
    };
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
