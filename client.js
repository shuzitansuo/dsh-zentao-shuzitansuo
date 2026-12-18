// Browser half of the ZenTao AI workbench.
// Plain JavaScript (no JSX): React comes from the module table.

window.__ModuleLoader__.load({
  id: '@local/dsh-zentao',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const { useState, useEffect, useRef, useCallback } = React;

    const PLUGIN_VERSION_FALLBACK = 'v0.2.40';
    const normalizePluginVersion = (value) => {
      const text = String(value || '').trim();
      return text ? (text.startsWith('v') || text.startsWith('V') ? text : 'v' + text) : '';
    };
    const HEADERS = { 'x-zentao-client': '1' };
    const LAYOUT_KEY = 'dsh-zentao-layout-v1';
    const LAYOUT_VERSION = 2;
    const LEFT_MIN_WIDTH = 260;
    const LEFT_DEFAULT_WIDTH = 300;
    const CONTEXT_LABEL = { project: '项目', execution: '迭代', story: '需求', bug: 'BUG' };

    // Batch task creation: one pasted line per task. Iteration matching is
    // deliberately local and deterministic (project/iteration name keywords),
    // so the preview never sends anything before the user confirms it.
    const BATCH_LINE_PREFIX = /^\s*(?:(?:\d+)[.、)）]|[-*•])\s*/;
    const BATCH_KEYWORD_STOP = new Set(['项目', '系统', '平台', '迭代', '管理', '工作台', '任务', '开发', '测试']);
    const batchNorm = (value) =>
      String(value || '')
        .toLowerCase()
        .replace(/[\s/\\|,，、;；:：()（）【】\[\]「」<>《》\-—_·•]+/g, '');
    const batchTokens = (value) =>
      String(value || '')
        .split(/[\s/\\|,，、;；:：()（）【】\[\]「」<>《》\-—_·•]+/)
        .map(batchNorm)
        .filter((token) => token.length >= 2 && !BATCH_KEYWORD_STOP.has(token));
    function parseBatchTaskLines(text) {
      return String(text || '')
        .split(/\r?\n/)
        .map((line) => line.replace(BATCH_LINE_PREFIX, '').trim())
        .filter(Boolean);
    }
    function matchBatchIteration(title, iterations, fallbackId) {
      const titleNorm = batchNorm(title);
      const all = iterations || [];
      const doing = all.filter((item) => item.status === 'doing');
      // Default to an in-progress iteration; only fall back to pending ones
      // when the project has no in-progress iteration at all.
      const candidates = doing.length ? doing : all;
      let best = null;
      let bestScore = 0;
      for (const item of candidates) {
        const projectNorm = batchNorm(item.projectName);
        const nameNorm = batchNorm(item.name);
        let score = 0;
        if (nameNorm && titleNorm.includes(nameNorm)) score += 24;
        if (projectNorm && titleNorm.includes(projectNorm)) score += 16;
        for (const token of batchTokens(item.projectName)) {
          if (titleNorm.includes(token)) score += Math.min(12, token.length * 2);
        }
        for (const token of batchTokens(item.name)) {
          if (titleNorm.includes(token)) score += Math.min(12, token.length * 2);
        }
        if (item.status === 'doing') score += 2;
        if (score > bestScore) {
          best = item;
          bestScore = score;
        }
      }
      if (best && bestScore >= 4) return { iteration: best, matched: true };
      const fallback =
        all.find((item) => String(item.id) === String(fallbackId) && item.status === 'doing') ||
        doing[0] ||
        all[0] ||
        null;
      return { iteration: fallback, matched: false };
    }

    let seq = 0;
    const uid = (p) => (p || 'id') + '-' + Date.now().toString(36) + '-' + seq++;

    // 禅道某些字段返回的是转义 HTML（&quot; 等），展示前统一还原
    const decodeEntities = (value) => {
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
    };
    const decodeRowTitles = (rows, key) =>
      (rows || []).map((row) => (row && row[key] ? Object.assign({}, row, { [key]: decodeEntities(row[key]) }) : row));

    // 创建类请求：被中断（AbortError / "This operation was aborted"）时用同一
    // clientToken 重试一次——宿主按 token 记住结果，重试不会重复创建。
    async function apiCreate(path, payload) {
      const clientToken = 'ct-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const body = JSON.stringify(Object.assign({}, payload, { clientToken }));
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await api(path, {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body,
          });
        } catch (error) {
          lastError = error;
          const message = error && error.message ? error.message : String(error);
          const retryable = /abort|aborted|超时|timeout|network|Failed to fetch|503|502|504|no available server|服务不可用/i.test(message);
          if (!retryable || attempt === 2) break;
          await sleep(attempt === 0 ? 700 : 1600);
        }
      }
      throw lastError || new Error('创建请求失败');
    }

    async function api(path, options) {
      const res = await fetch(path, Object.assign({ headers: HEADERS }, options));
      let data;
      let text = '';
      try {
        text = await res.text();
        data = JSON.parse(text);
      } catch (error) {
        const hint = res.status === 404 || res.status === 405
          ? '插件接口没加载，重启 DeepSeek Harness 后重试'
          : text && text.trim().startsWith('<')
            ? '返回了页面而不是数据，登录可能已失效'
            : '返回内容不是 JSON';
        throw new Error('接口返回异常（HTTP ' + res.status + ' · ' + path + '）' + (hint ? '：' + hint : ''));
      }
      if (!data.ok) throw new Error(data.error || '请求失败');
      return data;
    }

    // Shared "assigned to me" notification state. The sidebar entry and the
    // workbench read the same store; one 20s poll feeds both.
    const ASSIGN_TOAST_KEY = 'dsh-zentao-assign-toast-v1';
    const assignmentStore = { unread: 0, events: [], updatedAt: 0, disabled: false, loaded: false, listeners: new Set() };
    let assignmentTimer = null;

    function assignToastEnabled() {
      try {
        return localStorage.getItem(ASSIGN_TOAST_KEY) !== 'off';
      } catch (error) {
        return true;
      }
    }

    function setAssignToastEnabled(enabled) {
      try {
        localStorage.setItem(ASSIGN_TOAST_KEY, enabled ? 'on' : 'off');
      } catch (error) {
        /* ignore */
      }
    }

    // Startup "today's todos" reminder. It lives in the root overlay slot, so
    // it appears even when the workbench panel has never been opened.
    const TODAY_REMINDER_KEY = 'dsh-zentao-today-reminder-v1';
    const TODAY_REMINDER_SEEN_KEY = 'dsh-zentao-today-reminder-seen-v1';
    const OPEN_TODAY_TASKS_EVENT = 'dsh-zentao-open-today-tasks';
    const TODAY_TASKS_PENDING_KEY = '__dshZentaoTodayTasksPending';
    const todayReminderStore = { enabled: todayReminderEnabled(), listeners: new Set() };
    let pendingOpenTodayTasks = false;

    function todayTasksPending() {
      if (pendingOpenTodayTasks) return true;
      try {
        return Boolean(window[TODAY_TASKS_PENDING_KEY]);
      } catch (error) {
        return false;
      }
    }

    function setTodayTasksPending(value) {
      pendingOpenTodayTasks = Boolean(value);
      try {
        window[TODAY_TASKS_PENDING_KEY] = Boolean(value);
      } catch (error) {
        /* window unavailable */
      }
    }

    function todayReminderEnabled() {
      try {
        return localStorage.getItem(TODAY_REMINDER_KEY) !== 'off';
      } catch (error) {
        return true;
      }
    }

    function setTodayReminderEnabled(enabled) {
      todayReminderStore.enabled = Boolean(enabled);
      try {
        localStorage.setItem(TODAY_REMINDER_KEY, enabled ? 'on' : 'off');
      } catch (error) {
        /* ignore */
      }
      for (const listener of todayReminderStore.listeners) listener(todayReminderStore.enabled);
    }

    function subscribeTodayReminder(listener) {
      todayReminderStore.listeners.add(listener);
      listener(todayReminderStore.enabled);
      return () => todayReminderStore.listeners.delete(listener);
    }

    function todayReminderSeen() {
      try {
        return sessionStorage.getItem(TODAY_REMINDER_SEEN_KEY) === '1';
      } catch (error) {
        return false;
      }
    }

    function markTodayReminderSeen() {
      try {
        sessionStorage.setItem(TODAY_REMINDER_SEEN_KEY, '1');
      } catch (error) {
        /* ignore */
      }
    }

    function localDateKey(date) {
      const value = date || new Date();
      return (
        value.getFullYear() +
        '-' +
        String(value.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(value.getDate()).padStart(2, '0')
      );
    }

    function applyAssignmentSnapshot(data) {
      if (!data) return;
      assignmentStore.unread = Number(data.unread) || 0;
      assignmentStore.events = Array.isArray(data.events) ? data.events : [];
      assignmentStore.updatedAt = Number(data.updatedAt) || 0;
      assignmentStore.disabled = data.disabled === true;
      assignmentStore.loaded = true;
      for (const listener of assignmentStore.listeners) listener();
    }

    function subscribeAssignments(listener) {
      assignmentStore.listeners.add(listener);
      listener();
      return () => assignmentStore.listeners.delete(listener);
    }

    async function refreshAssignments() {
      try {
        const data = await api('/zentao/api/assignments');
        applyAssignmentSnapshot(data);
      } catch (error) {
        /* host without the endpoint yet: stay silent */
      }
    }

    function startAssignmentPolling() {
      if (assignmentTimer) return;
      refreshAssignments();
      assignmentTimer = setInterval(refreshAssignments, 20000);
    }

    async function markAssignmentsRead(ids) {
      try {
        const data = await api('/zentao/api/assignments/read', {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify(ids === null ? { all: true } : { ids }),
        });
        applyAssignmentSnapshot(data);
      } catch (error) {
        /* ignore: the poll will resync */
      }
    }

    async function dismissAssignments(ids) {
      const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
      if (!wanted.size) return;
      // Optimistic dismiss so the × always gives immediate feedback.
      assignmentStore.events = assignmentStore.events.filter((event) => !wanted.has(String(event.id)));
      assignmentStore.unread = assignmentStore.events.filter((event) => !event.read).length;
      for (const listener of assignmentStore.listeners) listener();
      try {
        const data = await api('/zentao/api/assignments/delete', {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify({ ids: Array.from(wanted) }),
        });
        applyAssignmentSnapshot(data);
      } catch (error) {
        // Older host without the delete endpoint: keep the local dismissal
        // until the next successful refresh.
        refreshAssignments();
      }
    }

    function clamp(n, min, max) {
      return Math.min(max, Math.max(min, n));
    }

    function loadTreeSort() {
      try {
        const raw = JSON.parse(localStorage.getItem('dsh-zentao-tree-sort-v1') || 'null');
        if (raw && (raw.key === 'name' || raw.key === 'status') && (raw.dir === 1 || raw.dir === -1)) return raw;
      } catch (error) {
        /* storage may be unavailable */
      }
      return { key: null, dir: 1 };
    }

    // ZenTao project status ordering used by the tree header: not started first,
    // then in progress, suspended, closed.
    function projectStatusRank(status) {
      switch (status) {
        case 'wait':
          return 0;
        case 'doing':
          return 1;
        case 'suspended':
        case 'delayed':
          return 2;
        case 'closed':
          return 3;
        default:
          return 1;
      }
    }

    function loadLayout() {
      const fallback = { leftOpen: true, rightOpen: true, leftW: LEFT_DEFAULT_WIDTH, rightW: 420, leftAutoFolded: false };
      const viewport = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280;
      // Leave at least a usable dashboard/calendar column in the current viewport.
      const MIN_MIDDLE = 680;
      const budget = Math.max(560, viewport - MIN_MIDDLE);
      try {
        const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
        // A layout persisted before v2 carries the old 340px default; start those
        // from the new default width while keeping the user's open/closed choice.
        const widthsTrusted = saved && Number(saved.v) >= LAYOUT_VERSION;
        if (!saved) {
          return {
            leftOpen: true,
            rightOpen: true,
            leftW: LEFT_DEFAULT_WIDTH,
            rightW: Math.min(fallback.rightW, Math.max(280, budget - 300)),
          };
        }
        let leftW = clamp(
          widthsTrusted && Number(saved.leftW) ? Number(saved.leftW) : fallback.leftW,
          LEFT_MIN_WIDTH,
          560,
        );
        let rightW = clamp(
          widthsTrusted && Number(saved.rightW) ? Number(saved.rightW) : fallback.rightW,
          260,
          640,
        );
        if (leftW + rightW > budget) {
          const over = leftW + rightW - budget;
          rightW = Math.max(260, rightW - over);
          if (leftW + rightW > budget) leftW = Math.max(LEFT_MIN_WIDTH, leftW - (leftW + rightW - budget));
        }
        return {
          leftOpen: saved.leftOpen !== false,
          rightOpen: saved.rightOpen !== false,
          leftW,
          rightW,
          // Kept so fit() can re-open a tree that only folded because of a narrow
          // window, using the real pane width instead of guessing from the viewport.
          leftAutoFolded: saved.leftAutoFolded === true && saved.leftOpen === false,
        };
      } catch (error) {
        return fallback;
      }
    }

    const CALENDAR_MODE_KEY = 'dsh-zentao-calendar-mode-v1';
    const CALENDAR_MODE_OPTIONS = [
      { value: 'week', label: '周视图' },
      { value: 'month', label: '月视图' },
      { value: 'day', label: '日视图' },
    ];

    const DEFAULT_VIEW_KEY = 'dsh-zentao-default-view-v1';
    const DEFAULT_VIEW_OPTIONS = [
      { value: 'dashboard', label: '仪表盘' },
      { value: 'calendar', label: '日历' },
      { value: 'list', label: '项目' },
      { value: 'team', label: '任务' },
      { value: 'iterations', label: '迭代' },
      { value: 'stories', label: '需求' },
      { value: 'bugs', label: 'BUG' },
    ];



    const REQ_STAGE_OPTIONS = [
      { value: 'wait', label: '未开始' },
      { value: 'planning', label: '计划中' },
      { value: 'planned', label: '已计划' },
      { value: 'projected', label: '已立项' },
      { value: 'designing', label: '设计中' },
      { value: 'designed', label: '已设计' },
      { value: 'developing', label: '研发中' },
      { value: 'developed', label: '研发完毕' },
      { value: 'testing', label: '测试中' },
      { value: 'tested', label: '测试完毕' },
      { value: 'verified', label: '已验证' },
      { value: 'released', label: '已发布' },
      { value: 'closed', label: '已关闭' },
    ];
    const REQ_STATUS_OPTIONS = [
      { value: 'active', label: '已激活' },
      { value: 'closed', label: '已关闭' },
    ];
    const EXEC_STATUS_TEXT = { wait: '未开始', doing: '进行中', suspended: '已挂起', closed: '已关闭' };
    const EXEC_STATUS_OPTIONS = [
      { value: 'wait', label: '未开始' },
      { value: 'doing', label: '进行中' },
      { value: 'suspended', label: '已挂起' },
      { value: 'closed', label: '已关闭' },
    ];

    function loadDefaultView() {
      try {
        const value = localStorage.getItem(DEFAULT_VIEW_KEY);
        return DEFAULT_VIEW_OPTIONS.some((item) => item.value === value) ? value : 'dashboard';
      } catch (error) {
        return 'dashboard';
      }
    }

    function loadCalendarMode() {
      try {
        const value = localStorage.getItem(CALENDAR_MODE_KEY);
        return CALENDAR_MODE_OPTIONS.some((item) => item.value === value) ? value : 'week';
      } catch (error) {
        return 'week';
      }
    }

    function saveCalendarMode(value) {
      try {
        if (CALENDAR_MODE_OPTIONS.some((item) => item.value === value)) {
          localStorage.setItem(CALENDAR_MODE_KEY, value);
        }
      } catch (error) {
        /* storage may be unavailable */
      }
    }

    function saveDefaultView(value) {
      try {
        if (DEFAULT_VIEW_OPTIONS.some((item) => item.value === value)) localStorage.setItem(DEFAULT_VIEW_KEY, value);
      } catch (error) {
        /* storage may be unavailable */
      }
    }

    const CHAT_KEY = 'dsh-zentao-chat-v1';
    const SHOW_ACTIVE_KEY = 'dsh-zentao-show-active-v1';
    const COL_WIDTHS_KEY = 'dsh-zentao-col-widths-v1';
    const COL_ORDER_KEY = 'dsh-zentao-col-order-v1';
    const CAL_TASK_ORDER_KEY = 'dsh-zentao-calendar-task-order-v1';
    const CAL_DAY_TIMES_KEY = 'dsh-zentao-calendar-task-times-v1';
    // 已挂子任务的父任务，禅道不接受改预计工时，这里按本地时长记忆块高度
    const CAL_DAY_DURATIONS_KEY = 'dsh-zentao-calendar-task-durations-v1';
    const DASH_CARD_ORDER_KEY = 'dsh-zentao-dashboard-card-order-v1';
    const DASH_LIST_ORDER_KEY = 'dsh-zentao-dashboard-list-order-v1';
    const DASH_PANEL_ORDER_KEY = 'dsh-zentao-dashboard-panel-order-v1';
    const DASH_WIDGET_ORDER_KEY = 'dsh-zentao-dashboard-widget-order-v1';
    const DASH_WIDGET_HIDDEN_KEY = 'dsh-zentao-dashboard-hidden-widgets-v1';
    const DASH_WIDGET_SIZE_KEY = 'dsh-zentao-dashboard-widget-sizes-v1';
    const DASH_RANK_PLACED_KEY = 'dsh-zentao-dashboard-rank-below-bubble-v1';
    const DASH_WIDGET_MIN_COLS = 2;
    const DASH_WIDGET_MAX_COLS = 6;
    const DASH_WIDGET_MIN_HEIGHT = 120;
    const DASH_WIDGET_MAX_HEIGHT = 900;
    const DASH_CARD_DEFAULTS = ['story', 'bug', 'task'];
    const DASH_LIST_DEFAULTS = ['story', 'bug', 'task'];
    const DASH_PANEL_DEFAULTS = ['quickAdd', 'calendar'];
    const DASH_WIDGET_DEFAULTS = [
      'doneRank',
      'myTasksToday',
      'myTasksOverdue',
      'briefMembers',
      'briefIterations',
      'burnBugs',
      'workload',
      'summaryBug',
      'summaryTask',
      'summaryStory',
      'listBug',
      'listTask',
      'listStory',
      'burnStories',
      'burnTasks',
    ];
    const DASH_WIDGET_DEFAULT_HIDDEN = ['workload'];
    const DASH_WIDGET_DEFAULT_SIZES = {
      doneRank: { cols: 2, height: 402 },
      myTasksToday: { cols: 2, height: 398 },
      myTasksOverdue: { cols: 2, height: 394 },
      briefIterations: { cols: 2, height: 237 },
      briefMembers: { cols: 2, height: 238 },
      listBug: { cols: 2, height: 258 },
      burnTasks: { cols: 2, height: 233 },
    };
    const DASH_WIDGET_LABELS = {
      myTasksToday: '今日任务',
      myTasksOverdue: '延期任务',
      briefIterations: '进行中迭代',
      briefMembers: '团队成员',
      workload: '团队投入时间',
      burnBugs: '本周关闭 BUG 数量',
      burnStories: '本周关闭研发需求数量',
      burnTasks: '本周完成任务数量',
      doneRank: '今日完成任务排行榜',
      summaryStory: '研发需求统计',
      summaryBug: 'BUG 统计',
      summaryTask: '任务统计',
      listStory: '本周待完成的研发需求',
      listBug: '本周待完成的 BUG',
      listTask: '本周待完成的任务',
    };
    const DASH_WIDGET_SPANS = {
      myTasksToday: 2,
      myTasksOverdue: 2,
      briefIterations: 2,
      briefMembers: 2,
      workload: 6,
      burnBugs: 2,
      burnStories: 2,
      burnTasks: 2,
      doneRank: 2,
      summaryStory: 2,
      summaryBug: 2,
      summaryTask: 2,
      listStory: 2,
      listBug: 2,
      listTask: 2,
    };
    const clampDashCols = (value, fallback) => {
      const number = Number(value);
      const base = Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
      return Math.min(DASH_WIDGET_MAX_COLS, Math.max(DASH_WIDGET_MIN_COLS, base));
    };
    const clampDashHeight = (value, fallback) => {
      const number = Number(value);
      const base = Number.isFinite(number) && number > 0 ? number : fallback;
      return Math.min(DASH_WIDGET_MAX_HEIGHT, Math.max(DASH_WIDGET_MIN_HEIGHT, Math.round(base)));
    };
    const normalizeDashOrder = (raw, defaults) => {
      const values = Array.isArray(raw) ? raw.filter((value) => defaults.includes(value)) : [];
      const unique = [...new Set(values)];
      return unique.concat(defaults.filter((value) => !unique.includes(value)));
    };
    const defaultDashWidgetSizes = () => {
      const sizes = {};
      for (const [key, value] of Object.entries(DASH_WIDGET_DEFAULT_SIZES)) {
        sizes[key] = { cols: value.cols, height: value.height };
      }
      return sizes;
    };
    const DAY_START_MIN = 8 * 60;
    const DAY_END_MIN = 24 * 60;
    const DAY_SLOT_MIN = 30;
    const DAY_SNAP_MIN = 15;
    const DAY_HOUR_PX = 56;
    const DAY_PX_PER_MIN = DAY_HOUR_PX / 60;
    const clockText = (minutes) => {
      const total = Math.max(0, Math.min(24 * 60, Math.round(Number(minutes) || 0)));
      return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
    };

    // 自然语言快速添加：解析日期、时间与重复短语。ZenTao 没有重复任务字段，
    // 因此「每个工作日 / 每周X」只剥离词语，按单次任务创建。
    const NATURAL_CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    const naturalCnNumber = (raw) => {
      if (/^\d+$/.test(raw)) return Number(raw);
      if (raw === '十') return 10;
      if (raw.includes('十')) {
        const parts = raw.split('十');
        const tens = parts[0] ? NATURAL_CN_DIGITS[parts[0]] : 1;
        const ones = parts[1] ? NATURAL_CN_DIGITS[parts[1]] : 0;
        return Number.isFinite(tens) && Number.isFinite(ones) ? tens * 10 + ones : NaN;
      }
      return NATURAL_CN_DIGITS[raw];
    };
    const NATURAL_DATE_TOKEN = '([0-9]{1,2}|[一二两三四五六七八九十]{1,3})';
    const NATURAL_MONTH_DAY_RE = new RegExp(NATURAL_DATE_TOKEN + '月' + NATURAL_DATE_TOKEN + '[日号]');
    const NATURAL_WEEKDAY_CHARS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
    const NATURAL_RELATIVE_DAYS = { 大后天: 3, 后天: 2, 明天: 1, 明日: 1, 今天: 0, 今日: 0, 昨天: -1, 昨日: -1, 前天: -2 };
    const naturalDateKey = (date) =>
      date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
    const naturalTodayKey = () => naturalDateKey(new Date());
    const parseNaturalDate = (text, baseKey) => {
      const original = String(text || '').trim();
      let working = original
        .replace(/明晚/g, '明天晚上')
        .replace(/今晚/g, '今天晚上')
        .replace(/昨晚/g, '昨天晚上')
        .replace(/明早/g, '明天早上')
        .replace(/今早/g, '今天早上')
        .replace(/昨早/g, '昨天早上');
      const base = new Date((baseKey || naturalTodayKey()) + 'T00:00:00');
      let date = '';
      const makeDate = (year, month, day) => {
        const d = new Date(year, month - 1, day);
        if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
        return d;
      };
      const consume = (regex) => {
        const m = working.match(regex);
        if (!m) return null;
        working = (working.slice(0, m.index) + ' ' + working.slice(m.index + m[0].length)).trim();
        return m;
      };
      const setDate = (d) => {
        if (d && !date) date = naturalDateKey(d);
      };
      const iso = consume(/([0-9]{4})[-/.]([0-9]{1,2})[-/.]([0-9]{1,2})/);
      if (iso) setDate(makeDate(Number(iso[1]), Number(iso[2]), Number(iso[3])));
      if (!date) {
        const ymd = consume(/([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})[日号]/);
        if (ymd) setDate(makeDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3])));
      }
      if (!date) {
        const md = consume(NATURAL_MONTH_DAY_RE);
        if (md) {
          const month = naturalCnNumber(md[1]);
          const day = naturalCnNumber(md[2]);
          if (Number.isFinite(month) && Number.isFinite(day)) {
            let d = makeDate(base.getFullYear(), month, day);
            if (d && d < base) d = makeDate(base.getFullYear() + 1, month, day);
            setDate(d);
          }
        }
      }
      if (!date) {
        const wd = consume(/(?:在\s*)?(下下|下个|下|这个|这|本)?(?:周|星期|礼拜)([一二三四五六日天])/);
        if (wd) {
          const prefix = wd[1] || '';
          const target = NATURAL_WEEKDAY_CHARS[wd[2]];
          const offsetFromMonday = base.getDay() === 0 ? 6 : base.getDay() - 1;
          const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offsetFromMonday);
          let d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + (target === 0 ? 6 : target - 1));
          if (prefix.startsWith('下')) {
            d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (prefix === '下下' ? 14 : 7));
          } else if (!prefix && d < base) {
            d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7);
          }
          setDate(d);
        }
      }
      if (!date) {
        // 「下周」没有具体星期几时，默认下周一。
        const nextWeek = consume(/(?:在\s*)?下(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天])/);
        if (nextWeek) {
          const offsetFromMonday = base.getDay() === 0 ? 6 : base.getDay() - 1;
          const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offsetFromMonday + 7);
          setDate(monday);
        }
      }
      if (!date) {
        // 「下个月」没有具体日期时，默认下个月 1 日。
        const nextMonth = consume(/(?:在\s*)?下(?:个)?月(?:份)?(?:\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*[日号])?/);
        if (nextMonth) {
          const day = nextMonth[1] ? naturalCnNumber(nextMonth[1]) : 1;
          const d = makeDate(base.getFullYear(), base.getMonth() + 2, Number.isFinite(day) ? day : 1);
          setDate(d || makeDate(base.getFullYear(), base.getMonth() + 2, 1));
        }
      }
      if (!date) {
        const rel = consume(/(?:在\s*)?(大后天|后天|明天|明日|今天|今日|昨天|昨日|前天)/);
        if (rel) setDate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + NATURAL_RELATIVE_DAYS[rel[1]]));
      }
      if (!date) {
        const after = consume(/([0-9]+|[一二两三四五六七八九十]{1,3})天后/);
        if (after) {
          const days = naturalCnNumber(after[1]);
          if (Number.isFinite(days)) setDate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + days));
        }
      }
      let title = working
        .replace(/[（(【\[]\s*[）)】\]]/g, ' ')
        .replace(/^[\s,，。、;；:：\-—]+/, '')
        .replace(/[\s,，。、;；:：\-—]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) title = original;
      return { title, date };
    };
    const NATURAL_TIME_PERIOD = '凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间';
    const parseNaturalTime = (text) => {
      const original = String(text || '').trim();
      let working = original;
      let startTime = null;
      let endTime = null;
      const periodHour = (hour, period) => {
        if (period === '凌晨') return hour === 12 ? 0 : hour;
        if (period === '中午') return hour < 11 ? hour + 12 : hour;
        if (period === '下午' || period === '傍晚' || period === '晚上' || period === '夜里' || period === '夜间') {
          if (hour === 12) return 0;
          return hour < 12 ? hour + 12 : hour;
        }
        return hour;
      };
      const takeTime = (regex, hourIndex, minuteIndex, periodIndex, suffixIndex) => {
        const before = working;
        const m = working.match(regex);
        if (!m) return false;
        const rawHour = m[hourIndex];
        const rawMinute = minuteIndex == null ? '' : m[minuteIndex] || '';
        const period = periodIndex == null ? '' : m[periodIndex] || '';
        let hour = /^[0-9]+$/.test(rawHour) ? Number(rawHour) : naturalCnNumber(rawHour);
        let minute = 0;
        let keepSuffix = false;
        if (suffixIndex != null) {
          const suffix = m[suffixIndex] || '';
          if (suffix === '半') minute = 30;
          else if (suffix === '一刻') minute = 15;
          else if (suffix === '三刻') minute = 45;
          else if (suffix === '整') {
            minute = 0;
            // 「7点整理周报」里的「整」是动词开头，不是整点后缀；保留它。
            const nextChar = before[m.index + m[0].length] || '';
            if (nextChar && !/[\s,，。、;；:：]/.test(nextChar)) keepSuffix = true;
          } else if (suffix) {
            const numeric = suffix.match(/[0-9]{1,2}/);
            if (numeric) minute = Number(numeric[0]);
          }
        } else if (rawMinute) {
          minute = Number(rawMinute);
        }
        if (!period && rawHour === '一' && !m[suffixIndex] && !rawMinute) {
          working = before;
          return false;
        }
        if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
          working = before;
          return false;
        }
        hour = periodHour(hour, period);
        if (hour < 0 || hour > 23) {
          working = before;
          return false;
        }
        working = (
          before.slice(0, m.index) +
          ' ' +
          (keepSuffix ? '整' : '') +
          before.slice(m.index + m[0].length)
        ).trim();
        startTime = hour * 60 + minute;
        return true;
      };
      // 时间区间：「明天上午九点到12点」「9:30-11:00」「晚上8点至10点」
      const tokenBody =
        '(?:(?:' + NATURAL_TIME_PERIOD + ')\\s*)?' +
        '(?:[0-9]{1,2}|[一二两三四五六七八九十]{1,3})\\s*(?:[:：]\\s*[0-9]{1,2}|点|时)' +
        '(?:\\s*(?:半|一刻|三刻|整|[0-9]{1,2}\\s*分?))?';
      const rangeRe = new RegExp('(?:在\\s*)?(' + tokenBody + ')\\s*(?:到|至|~|～|-|—|－)\\s*(' + tokenBody + ')');
      const looseTime = (chunk) => {
        const m = String(chunk || '').match(
          new RegExp('(' + NATURAL_TIME_PERIOD + ')?\\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\\s*(?:[:：]\\s*([0-9]{1,2})|点|时)\\s*(半|一刻|三刻|整|([0-9]{1,2})\\s*分?)?'),
        );
        if (!m) return null;
        const hourRaw = m[2];
        let hour = /^[0-9]+$/.test(hourRaw) ? Number(hourRaw) : naturalCnNumber(hourRaw);
        let minute = 0;
        if (m[3]) minute = Number(m[3]);
        else if (m[4] === '半') minute = 30;
        else if (m[4] === '一刻') minute = 15;
        else if (m[4] === '三刻') minute = 45;
        else if (m[5]) minute = Number(m[5]);
        if (!Number.isFinite(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
        return { value: periodHour(hour, m[1]) * 60 + minute, hour, hadPeriod: !!m[1] };
      };
      const rangeMatch = working.match(rangeRe);
      if (rangeMatch) {
        const first = looseTime(rangeMatch[1]);
        const second = looseTime(rangeMatch[2]);
        if (first && second) {
          let end = second.value;
          if (!second.hadPeriod && second.hour < 12 && end <= first.value) end += 12 * 60;
          if (end > first.value) {
            startTime = first.value;
            endTime = end;
            working = (working.slice(0, rangeMatch.index) + ' ' + working.slice(rangeMatch.index + rangeMatch[0].length)).trim();
          }
        }
      }
      const colonRe = new RegExp('(?:在\\s*)?(' + NATURAL_TIME_PERIOD + ')?\\s*([0-9]{1,2})\\s*[:：]\\s*([0-9]{1,2})');
      let matched = startTime != null ? true : takeTime(colonRe, 2, 3, 1, null);
      if (startTime == null && !matched) {
        const pointRe = new RegExp(
          '(?:在\\s*)?(' + NATURAL_TIME_PERIOD + ')?\\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\\s*(?:点|时)(?:\\s*(半|一刻|三刻|整|([0-9]{1,2})\\s*分?))?',
        );
        matched = takeTime(pointRe, 2, null, 1, 3);
      }
      let title = working
        .replace(/[（(【\[]\s*[）)】\]]/g, ' ')
        .replace(/^[\s,，。、;；:：\-—]+/, '')
        .replace(/[\s,，。、;；:：\-—]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) title = original;
      return { title, startTime, endTime };
    };
    const stripNaturalRecurrence = (text) => {
      const original = String(text || '').trim();
      const match = /每(?:个)?(工作日|天|日|(?:周|星期|礼拜)[一二三四五六日天])/.exec(original);
      if (!match) return { title: original, label: '' };
      const token = match[0];
      let label = '每天';
      if (match[1] === '工作日') label = '每个工作日';
      else if (match[1] === '天' || match[1] === '日') label = '每天';
      else label = '每' + match[1];
      const title = (original.slice(0, match.index) + original.slice(match.index + token.length))
        .replace(/^[\s,，。、;；:：\-—]+/, '')
        .replace(/[\s,，。、;；:：\-—]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      return { title: title || original, label };
    };
    const parseNaturalTask = (text, baseKey) => {
      const recurrence = stripNaturalRecurrence(text);
      const dateParsed = parseNaturalDate(recurrence.title, baseKey);
      const timeParsed = parseNaturalTime(dateParsed.title);
      return {
        title: timeParsed.title,
        date: dateParsed.date,
        startTime: timeParsed.startTime,
        endTime: timeParsed.endTime == null ? null : timeParsed.endTime,
        recurrenceLabel: recurrence.label,
      };
    };
    const COLUMN_KEYS = ['id', 'title', 'module', 'priority', 'assignee', 'status'];
    const PINNED_KEY = 'dsh-zentao-pinned-v1';

    function loadPinned() {
      try {
        const raw = JSON.parse(localStorage.getItem(PINNED_KEY) || '[]');
        if (!Array.isArray(raw)) return [];
        return raw.filter((item) => item && item.executionId && item.executionName);
      } catch (error) {
        return [];
      }
    }

    function savePinned(items) {
      try {
        localStorage.setItem(PINNED_KEY, JSON.stringify(items));
      } catch (error) {
        /* storage unavailable */
      }
    }


    // 农历 / 二十四节气（1900–2100 通用农历数据表 + 标准节气算法）
    const LUNAR_INFO = [
      0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
      0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
      0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
      0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
      0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
      0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5d0, 0x14573, 0x052d0, 0x0a9a8, 0x0e950, 0x06aa0,
      0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
      0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b5a0, 0x195a6,
      0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
      0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0,
      0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
      0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
      0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
      0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
      0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
      0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
      0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
      0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
      0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
      0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252,
      0x0d520,
    ];
    const lunarLeapMonth = (year) => LUNAR_INFO[year - 1900] & 0xf;
    const lunarLeapDays = (year) => (lunarLeapMonth(year) ? ((LUNAR_INFO[year - 1900] & 0x10000) ? 30 : 29) : 0);
    const lunarMonthDays = (year, month) => ((LUNAR_INFO[year - 1900] & (0x10000 >> month)) ? 30 : 29);
    const lunarYearDays = (year) => {
      let sum = 348;
      for (let bit = 0x8000; bit > 0x8; bit >>= 1) sum += LUNAR_INFO[year - 1900] & bit ? 1 : 0;
      return sum + lunarLeapDays(year);
    };
    const solarToLunar = (date) => {
      let offset = Math.floor((Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(1900, 0, 31)) / 86400000);
      let year = 1900;
      let temp = 0;
      for (; year < 2101 && offset > 0; year += 1) {
        temp = lunarYearDays(year);
        offset -= temp;
      }
      if (offset < 0) {
        offset += temp;
        year -= 1;
      }
      const leap = lunarLeapMonth(year);
      let isLeap = false;
      let month = 1;
      for (; month < 13 && offset > 0; month += 1) {
        if (leap > 0 && month === leap + 1 && !isLeap) {
          month -= 1;
          isLeap = true;
          temp = lunarLeapDays(year);
        } else {
          temp = lunarMonthDays(year, month);
        }
        if (isLeap && month === leap + 1) isLeap = false;
        offset -= temp;
      }
      if (offset === 0 && leap > 0 && month === leap + 1) {
        if (isLeap) {
          isLeap = false;
        } else {
          isLeap = true;
          month -= 1;
        }
      }
      if (offset < 0) {
        offset += temp;
        month -= 1;
      }
      return { year, month, day: offset + 1, isLeap };
    };
    const SOLAR_TERMS = [
      '小寒', '大寒', '立春', '雨水', '惊蛰', '春分', '清明', '谷雨', '立夏', '小满', '芒种', '夏至',
      '小暑', '大暑', '立秋', '处暑', '白露', '秋分', '寒露', '霜降', '立冬', '小雪', '大雪', '冬至',
    ];
    const SOLAR_TERM_INFO = [
      0, 21208, 42467, 63836, 85337, 107014, 128867, 150921, 173149, 195551, 218072, 240693,
      263343, 285989, 308563, 331033, 353350, 375494, 397447, 419210, 440795, 462224, 483532, 504758,
    ];
    const solarTermOf = (date) => {
      const month = date.getMonth();
      for (const index of [month * 2, month * 2 + 1]) {
        const ms =
          31556925974.7 * (date.getFullYear() - 1900) +
          SOLAR_TERM_INFO[index] * 60000 +
          Date.UTC(1900, 0, 6, 2, 5);
        if (new Date(ms).getUTCDate() === date.getDate()) return SOLAR_TERMS[index];
      }
      return '';
    };
    const LUNAR_MONTH_NAMES = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
    const LUNAR_DAY_NAMES = (() => {
      const digits = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
      const names = [];
      for (let day = 1; day <= 30; day += 1) {
        if (day === 10) names.push('初十');
        else if (day === 20) names.push('二十');
        else if (day === 30) names.push('三十');
        else if (day < 10) names.push('初' + digits[day - 1]);
        else if (day < 20) names.push('十' + digits[day - 11]);
        else names.push('廿' + digits[day - 21]);
      }
      return names;
    })();
    const LUNAR_FESTIVALS = {
      '1-1': '春节',
      '1-15': '元宵节',
      '2-2': '龙抬头',
      '5-5': '端午节',
      '7-7': '七夕',
      '7-15': '中元节',
      '8-15': '中秋节',
      '9-9': '重阳节',
      '12-8': '腊八节',
      '12-23': '小年',
    };
    const lunarLabelOf = (date) => {
      const lunar = solarToLunar(date);
      if (!lunar.isLeap) {
        const festival = LUNAR_FESTIVALS[lunar.month + '-' + lunar.day];
        if (festival) return { text: festival, type: 'festival' };
      }
      // 除夕：农历腊月最后一天（次日为正月初一）
      const next = new Date(date);
      next.setDate(date.getDate() + 1);
      const nextLunar = solarToLunar(next);
      if (nextLunar.month === 1 && nextLunar.day === 1) return { text: '除夕', type: 'festival' };
      const term = solarTermOf(date);
      if (term) return { text: term, type: 'term' };
      if (lunar.day === 1) {
        return { text: (lunar.isLeap ? '闰' : '') + LUNAR_MONTH_NAMES[lunar.month - 1] + '月', type: 'lunar' };
      }
      return { text: LUNAR_DAY_NAMES[lunar.day - 1], type: 'lunar' };
    };

    // 中国法定节假日调休标记：休 = 放假，班 = 补班（2025-2026 国务院办公厅安排）
    const CN_DAY_TAGS = (() => {
      const tags = {};
      const keyOf = (date) =>
        `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const range = (start, end, tag) => {
        const cursor = new Date(start + 'T00:00:00');
        const stop = new Date(end + 'T00:00:00');
        while (cursor <= stop) {
          tags[keyOf(cursor)] = tag;
          cursor.setDate(cursor.getDate() + 1);
        }
      };
      const day = (date, tag) => {
        tags[date] = tag;
      };
      // 2025
      day('2025-01-01', '休');
      range('2025-01-28', '2025-02-04', '休');
      day('2025-01-26', '班');
      day('2025-02-08', '班');
      range('2025-04-04', '2025-04-06', '休');
      range('2025-05-01', '2025-05-05', '休');
      day('2025-04-27', '班');
      range('2025-05-31', '2025-06-02', '休');
      range('2025-10-01', '2025-10-08', '休');
      day('2025-09-28', '班');
      day('2025-10-11', '班');
      // 2026
      range('2026-01-01', '2026-01-03', '休');
      day('2026-01-04', '班');
      range('2026-02-15', '2026-02-23', '休');
      day('2026-02-14', '班');
      day('2026-02-28', '班');
      range('2026-04-04', '2026-04-06', '休');
      range('2026-05-01', '2026-05-05', '休');
      day('2026-05-09', '班');
      range('2026-06-19', '2026-06-21', '休');
      range('2026-09-25', '2026-09-27', '休');
      range('2026-10-01', '2026-10-07', '休');
      day('2026-09-20', '班');
      day('2026-10-10', '班');
      // 2027（国办发明电〔2026〕10号）
      range('2027-01-01', '2027-01-03', '休');
      range('2027-02-05', '2027-02-13', '休');
      day('2027-01-31', '班');
      day('2027-02-14', '班');
      range('2027-04-03', '2027-04-05', '休');
      range('2027-05-01', '2027-05-05', '休');
      day('2027-05-08', '班');
      day('2027-06-09', '休');
      day('2027-09-15', '休');
      range('2027-10-01', '2027-10-07', '休');
      day('2027-09-26', '班');
      day('2027-10-09', '班');
      return tags;
    })();
    const cnDateKeyOf = (date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const cnDayTagOf = (date) => CN_DAY_TAGS[cnDateKeyOf(date)] || '';
    const cnIsWeekendDay = (date) => date.getDay() === 0 || date.getDay() === 6;
    const cnIsMakeupWorkday = (date) => cnDayTagOf(date) === '班';
    const cnIsNonWorkday = (date) => {
      const tag = cnDayTagOf(date);
      if (tag === '班') return false;
      if (tag === '休') return true;
      return cnIsWeekendDay(date);
    };

    function loadColOrder() {
      try {
        const raw = JSON.parse(localStorage.getItem(COL_ORDER_KEY) || 'null');
        if (!Array.isArray(raw) || raw.length !== COLUMN_KEYS.length) return null;
        const unique = Array.from(new Set(raw));
        if (unique.length !== COLUMN_KEYS.length) return null;
        if (!COLUMN_KEYS.every((key) => unique.indexOf(key) >= 0)) return null;
        return unique;
      } catch (error) {
        return null;
      }
    }

    function saveColOrder(order) {
      try {
        if (order) localStorage.setItem(COL_ORDER_KEY, JSON.stringify(order));
        else localStorage.removeItem(COL_ORDER_KEY);
      } catch (error) {
        /* storage unavailable */
      }
    }
    const COL_WIDTH_LIMITS = { min: 40, max: 520 };
    const COLUMN_MIN_WIDTHS = {
      'zt-col-id': 54,
      'zt-col-priority': 56,
      'zt-col-assignee': 86,
      'zt-col-state': 86,
      'zt-col-storystate': 86,
      'zt-col-deadline': 96,
      'zt-col-date': 96,
      'zt-col-owner': 96,
    };

    // 需求 / BUG / 迭代三张表：列宽按比例保存，可拖动表头右缘调整。
    function loadColFractions(key) {
      try {
        const raw = JSON.parse(localStorage.getItem(key) || 'null');
        if (!raw || typeof raw !== 'object') return {};
        const clean = {};
        for (const [name, value] of Object.entries(raw)) {
          const num = Number(value);
          if (Number.isFinite(num) && num > 0.02 && num < 0.8) clean[name] = num;
        }
        return clean;
      } catch (error) {
        return {};
      }
    }

    function saveColFractions(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value || {}));
      } catch (error) {
        /* storage unavailable */
      }
    }

    // 通用：拖动表头右缘按比例调整列宽（相邻列互相让位），松开后写入本地配置。
    function startFractionColResize(event, options) {
      const { key, columns, widths, setWidths, storageKey } = options;
      event.preventDefault();
      event.stopPropagation();
      const table = event.currentTarget.closest('table');
      const tableWidth = Math.max(1, table ? table.getBoundingClientRect().width : 1000);
      const index = columns.findIndex((column) => column.key === key);
      if (index < 0) return;
      const startX = event.clientX;
      const startFractions = columns.map((column) => {
        const value = widths[column.key];
        return typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
      });
      const move = (ev) => {
        const next = startFractions.slice();
        const min = Math.max(0.03, (columns[index].min || 64) / tableWidth);
        const delta = (ev.clientX - startX) / tableWidth;
        let target = Math.min(0.7, Math.max(min, startFractions[index] + delta));
        const neighbor = index + 1 < next.length ? index + 1 : index - 1;
        if (neighbor < 0) return;
        let rest = next[neighbor] - (target - startFractions[index]);
        if (rest < min) {
          target = startFractions[index] + (next[neighbor] - min);
          rest = min;
        }
        next[index] = target;
        next[neighbor] = rest;
        const result = {};
        columns.forEach((column, i) => {
          result[column.key] = Number(next[i].toFixed(4));
        });
        setWidths(result);
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setWidths((prev) => {
          saveColFractions(storageKey, prev);
          return prev;
        });
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }

    function loadColWidths() {
      try {
        const raw = JSON.parse(localStorage.getItem(COL_WIDTHS_KEY) || 'null');
        if (!raw || typeof raw !== 'object') return null;
        const base = ['id', 'title', 'module', 'priority', 'assignee', 'status'];
        const extra = ['storyState', 'deadline', 'owner', 'begin', 'end', 'testtaskName', 'date'];
        const minByKey = { id: 54, priority: 56, assignee: 86, status: 86, storyState: 86, deadline: 96, owner: 96, begin: 96, end: 96, date: 96 };
        const out = {};
        for (const key of base.concat(extra)) {
          const value = Number(raw[key]);
          if (Number.isFinite(value) && value > 0) {
            out[key] = clamp(value, minByKey[key] || COL_WIDTH_LIMITS.min, COL_WIDTH_LIMITS.max);
          }
        }
        // Hidden columns are absent from snapshots; the rest still persist.
        return out.id && out.title ? out : null;
      } catch (error) {
        return null;
      }
    }

    function saveColWidths(widths) {
      try {
        if (widths) localStorage.setItem(COL_WIDTHS_KEY, JSON.stringify(widths));
        else localStorage.removeItem(COL_WIDTHS_KEY);
      } catch (error) {
        /* storage unavailable */
      }
    }

    /** null = the user never chose; the default (only active) applies. */
    function readShowActiveOnly() {
      try {
        const raw = localStorage.getItem(SHOW_ACTIVE_KEY);
        if (raw === '0') return false;
        if (raw === '1') return true;
      } catch (error) {
        /* storage unavailable */
      }
      return null;
    }
    const INPUT_H_KEY = 'dsh-zentao-input-height-v1';
    const DEFAULT_INPUT_H = 96;

    function newConversation() {
      const id = 'conv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      return { id, title: '新会话', titleEdited: false, createdAt: Date.now(), updatedAt: Date.now(), archived: false, messages: [] };
    }

    function loadChatStore() {
      try {
        const raw = JSON.parse(localStorage.getItem(CHAT_KEY) || 'null');
        if (!raw || !Array.isArray(raw.items) || raw.items.length === 0) return null;
        const items = raw.items
          .filter((c) => c && c.id && Array.isArray(c.messages))
          .map((c) => ({
            id: String(c.id),
            title: String(c.title || '新会话'),
            createdAt: Number(c.createdAt) || Date.now(),
            updatedAt: Number(c.updatedAt) || Date.now(),
            archived: c.archived === true,
            titleEdited: c.titleEdited === true,
            messages: c.messages
              .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
              .map((m, index) => ({
                id: String(m.id || 'restored-' + index),
                role: m.role,
                at: Number(m.at) || 0,
                text: String(m.text || ''),
                cards: Array.isArray(m.cards) ? m.cards : [],
              })),
          }));
        if (!items.length) return null;
        return { version: 1, activeId: String(raw.activeId || ''), items };
      } catch (error) {
        return null;
      }
    }

    function saveChatStore(items, activeId) {
      try {
        const capped = items.slice(0, 20).map((c) => Object.assign({}, c, { messages: c.messages.slice(-200) }));
        localStorage.setItem(CHAT_KEY, JSON.stringify({ version: 1, activeId, items: capped }));
      } catch (error) {
        /* storage full: keep working in memory */
      }
    }

    function makeChatBoot() {
      const stored = loadChatStore();
      const items = stored ? stored.items : [newConversation()];
      const activeId = stored && items.some((c) => c.id === stored.activeId) ? stored.activeId : items[0].id;
      const active = items.find((c) => c.id === activeId) || items[0];
      return { items, activeId, messages: Array.isArray(active.messages) ? active.messages : [] };
    }

    function conversationTitle(messages) {
      const first = (messages || []).find((m) => m.role === 'user' && m.text);
      const text = first ? String(first.text).replace(/\s+/g, ' ').trim() : '';
      if (!text) return '';
      return text.length > 22 ? text.slice(0, 22) + '…' : text;
    }

    function formatChatTime(ts) {
      const date = new Date(Number(ts) || Date.now());
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      if (date.toDateString() === now.toDateString()) return pad(date.getHours()) + ':' + pad(date.getMinutes());
      return date.getMonth() + 1 + '/' + date.getDate();
    }

    function detectChatIntent(text) {
      if (!text) return false;
      if (/(创建|新增|添加|新建).{0,6}(迭代|执行|sprint)|(迭代|执行).{0,6}(创建|新增|添加|新建)/i.test(text)) return true;
      if (/(状态|阶段|方案)/.test(text) && /(改|变|设|调|换|关|停|开|挂|激)/.test(text)) return true;
      if (/(迭代|执行|项目).*(开始|启动|关闭|关掉|挂起|暂停|激活|恢复|结束|完成|归档)|(开始|启动|关闭|关掉|挂起|暂停|激活|恢复|归档).{0,4}(迭代|执行|项目)/.test(text)) return true;
      if (/用例|测试用例/.test(text)) return true;
      if (/(状态|阶段|方案).*(改为|变更|修改|设置)|(改为|变更).*(状态|阶段|方案)/.test(text)) return false;
      if (/bug|缺陷|问题单/i.test(text) && /(录入|新建|创建|提|报)/.test(text)) return true;
      if (/(录入|新建|创建|添加|提).*(需求|story)/i.test(text) || /(需求|story).*(录入|新建|创建)/i.test(text)) return true;
      return false;
    }

    function Icon(props) {
      // TDesign "chart-bar" icon, sized by the sidebar entry.
      const s = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'square' };
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: props.size || 20, height: props.size || 20, 'aria-hidden': true, style: { display: 'block' } },
        h('path', Object.assign({ key: 'bars', d: 'M7 10H11V21H7V10Z M15 6H19V21H15V6Z' }, s)),
        h('path', Object.assign({ key: 'axis', d: 'M21 21H3V3' }, s)),
      );
    }

    function GlyphIcon(props) {
      // 24px grid line icons with round caps, matching the shell's icon family.
      const name = props.name;
      const size = props.size || 16;
      const s = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
      const paths = {
        'chevron-left': ['m15 18-6-6 6-6'],
        'chevron-right': ['m9 18 6-6-6-6'],
        'chevron-down': ['m6 9 6 6 6-6'],
        'chevron-up': ['m18 15-6-6-6 6'],
        plus: ['M12 5L12 19M19 12L5 12'],
        reset: ['M5.75 7H14C17.3137 7 20 9.68629 20 13C20 16.3137 17.3137 19 14 19L6.5 19M8 10.5L4.5 7L8 3.5'],
        refresh: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'],
        close: ['M16.9503 7.05029L12.0005 12M12.0005 12L7.05078 16.9498M12.0005 12L16.9503 16.9498M12.0005 12L7.05078 7.05029'],
        trash: ['M21 5H3M5 5H19L18.5 22H5.5L5 5ZM8.5 2H15.5V5H8.5V2Z', 'M12 9V18'],
        'arrow-up': ['M17.5 10.5L12 5L6.5 10.5M12 6.25V19.25'],
        'arrow-down': ['M17.5 13.5L12 19L6.5 13.5M12 17.75V4.75'],
        file: ['M14 2V8H20M14 2H15L20 7V8M14 2H4V22H20V8'],
        bug: ['M7 13H4M7 13V16C7 18.7614 9.23858 21 12 21C14.7614 21 17 18.7614 17 16V13M7 13V9H17V13M20 13H17M12 9V20M6.55 16.45L4 19V21M17.45 16.45L20 19V21M6.65 9.65L4 7V5M17.35 9.65L20 7V5M8 6C8 3.79086 9.79086 2 12 2C14.2091 2 16 3.79086 16 6H8Z'],
        'view-list': ['M3 5H21M3 12H21M3 19H21'],
        calendar: ['M8 2.5V6.5', 'M16 2.5V6.5', 'M4.5 6.5H19.5V20.5H4.5Z', 'M4.5 10.5H19.5'],
        history: ['M2.552 13C3.0517 17.7767 7.09104 21.5 12 21.5C17.2467 21.5 21.5 17.2467 21.5 12C21.5 6.7533 17.2467 2.5 12 2.5C10.3719 2.5 8.8394 2.90957 7.5 3.63131C5.69871 4.60193 4.24661 6.13714 3.38065 8M12 7V12L14.5 14.5M2.5 3.5V8.5H7.5'],
        archive: ['M20 6.5L4 6.5M18 3L6 3M22 10V21L2 21L2 10L22 10Z'],
        bell: ['M5 8V13L3 16V19H21V16L19 13V8C19 4.13401 15.866 1 12 1C8.13401 1 5 4.13401 5 8Z', 'M8.5 19H15.5C15.5 20.933 13.933 22.5 12 22.5C10.067 22.5 8.5 20.933 8.5 19Z'],
        'new-chat': ['M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 14.6624 3.04042 17.0817 4.73686 18.8737L3 22H12Z', 'M12 8.5V15.5M8.5 12H15.5'],
        copy: ['M5 8.5H14.5C15.3 8.5 16 9.2 16 10V19C16 19.8 15.3 20.5 14.5 20.5H5C4.2 20.5 3.5 19.8 3.5 19V10C3.5 9.2 4.2 8.5 5 8.5Z', 'M9.5 4.5H18.5C19.3 4.5 20 5.2 20 6V15.5'],
        attach: ['m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48'],
        edit: ['M14.1048 6.00427L4.78744 15.3216L3.99805 20.0001L8.67652 19.2107L17.9939 9.89336L14.1048 6.00427ZM14.1048 6.00427L17.1615 2.94727L21.0506 6.83635L17.9939 9.89336'],
        bookmark: ['M6.5 3H17.5V21L12 16.5L6.5 21V3Z'],
        'fold-vertical': ['M7 3L12 8L17 3', 'M7 21L12 16L17 21'],
        'unfold-vertical': ['M7 9L12 4L17 9', 'M7 15L12 20L17 15'],
        folder: ['M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'],
        'folder-open': ['m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'],
        mic: ['M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'],
        clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 6v6l4 2'],
        settings: [
          'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
          'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
        ],
        search: [
          'M15.8033 15.8033C12.8744 18.7322 8.12563 18.7322 5.1967 15.8033C2.26777 12.8744 2.26777 8.12563 5.1967 5.1967C8.12563 2.26777 12.8744 2.26777 15.8033 5.1967C18.7322 8.12563 18.7322 12.8744 15.8033 15.8033Z',
          'M15.8027 15.8037L21.106 21.107',
        ],
      };
      const children = (paths[name] || []).map((d, index) => h('path', Object.assign({ key: 'p' + index, d }, s)));
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } }, children);
    }

    // 列表筛选通用下拉：统一为可多选（空数组表示「全部」）。
    function MultiFilterSelect(props) {
      const value = Array.isArray(props.value) ? props.value.map(String) : [];
      const options = Array.isArray(props.options) ? props.options : [];
      const allLabel = props.allLabel || '全部';
      const [open, setOpen] = useState(false);
      const wrapRef = useRef(null);
      useEffect(() => {
        if (!open) return undefined;
        const onDocMouseDown = (event) => {
          if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
        };
        document.addEventListener('mousedown', onDocMouseDown);
        return () => document.removeEventListener('mousedown', onDocMouseDown);
      }, [open]);
      const picked = options.filter((option) => value.includes(String(option.value)));
      const summary = picked.length === 0 ? allLabel : picked.length === 1 ? picked[0].label : '已选 ' + picked.length + ' 项';
      return h(
        'div',
        { className: 'zt-multi-select', ref: wrapRef },
        h(
          'button',
          {
            className: 'zt-team-input zt-team-select zt-multi-select-btn' + (props.className ? ' ' + props.className : ''),
            type: 'button',
            title: (props.title || allLabel) + '（可多选）',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen((prev) => !prev),
          },
          h('span', { className: 'zt-multi-select-value' }, summary),
          h(GlyphIcon, { name: 'chevron-down', size: 12 }),
        ),
        open
          ? h(
              'div',
              { className: 'zt-multi-select-menu', role: 'listbox', 'aria-multiselectable': 'true' },
              h(
                'label',
                { className: 'zt-multi-select-item' },
                h('input', {
                  type: 'checkbox',
                  checked: value.length === 0,
                  onChange: () => props.onChange([]),
                }),
                h('span', null, allLabel),
              ),
              options.map((option) =>
                h(
                  'label',
                  { key: String(option.value), className: 'zt-multi-select-item' },
                  h('input', {
                    type: 'checkbox',
                    checked: value.includes(String(option.value)),
                    onChange: (event) => {
                      const key = String(option.value);
                      const next = event.target.checked
                        ? value.concat(value.includes(key) ? [] : [key])
                        : value.filter((item) => item !== key);
                      props.onChange(next);
                    },
                  }),
                  h('span', null, option.label),
                ),
              ),
            )
          : null,
      );
    }

    function StatusDot(props) {
      const map = { doing: 'success', wait: 'idle', suspended: 'warn', closed: 'idle', active: 'success', resolved: 'success' };
      return h('span', { className: 'zt-dot zt-dot-' + (map[props.status] || 'idle') });
    }

    // TDesign Empty geometry: centred icon, secondary-colour title, placeholder caption.
    function EmptyState(props) {
      return h(
        'div',
        { className: 'zt-empty-state' },
        h('div', { className: 'zt-empty-image' }, h(GlyphIcon, { name: props.icon || 'file', size: 32 })),
        h('div', { className: 'zt-empty-title' }, props.title),
        props.description ? h('div', { className: 'zt-empty-description' }, props.description) : null,
      );
    }

    // TDesign tag tones for the list columns.
    function priorityTone(priority) {
      const n = Number(priority);
      if (n === 1) return 'error';
      if (n === 2) return 'warning';
      return 'default';
    }

    const TEAM_CARD_ACCENTS = ['#2f7cf6', '#e34d59', '#ed7b2f', '#2ba471', '#7b61ff', '#00a6a6', '#d46b08', '#eb2f96'];

    function teamCardAccent(key, index) {
      if (Number.isInteger(index)) return TEAM_CARD_ACCENTS[index % TEAM_CARD_ACCENTS.length];
      const text = String(key || '');
      let hash = 0;
      for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
      return TEAM_CARD_ACCENTS[hash % TEAM_CARD_ACCENTS.length];
    }

    function shortListDate(value) {
      const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!match) return value || '';
      return match[1] === String(new Date().getFullYear()) ? match[2] + '-' + match[3] : value;
    }

    function stageTone(stage) {
      const map = {
        wait: 'default',
        planning: 'primary',
        planned: 'primary',
        developing: 'primary',
        developed: 'primary',
        testing: 'warning',
        tested: 'success',
        verified: 'success',
        released: 'success',
        done: 'success',
        closed: 'default',
      };
      return map[stage] || 'default';
    }

    function statusTone(status) {
      const map = {
        doing: 'primary', active: 'primary', confirmed: 'primary', planned: 'primary', projected: 'primary',
        developing: 'primary', developed: 'primary',
        testing: 'warning', suspended: 'warning', postponed: 'warning',
        tested: 'success', verified: 'success', released: 'success',
        fixed: 'success', resolved: 'success', done: 'success',
        wait: 'default', pause: 'warning', cancel: 'default',
        closed: 'default', changed: 'warning',
      };
      return map[status] || 'default';
    }

    // ── Markdown renderer for assistant replies ────────────────────────────────
    // Zero-dependency, subset-of-GFM renderer: headings, bold/italic/strike,
    // inline code, fenced code, links/images, blockquotes, ul/ol (2 levels),
    // simple pipe tables, hr and paragraphs. Raw HTML is shown as text.
    function mdInline(text) {
      const source = String(text === undefined || text === null ? '' : text);
      const re = /(`[^`\n]+`)|(!?\[[^\]]*\]\([^)\s]+\))|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)/g;
      const out = [];
      let last = 0;
      let match;
      let key = 0;
      while ((match = re.exec(source))) {
        if (match.index > last) out.push(source.slice(last, match.index));
        const token = match[0];
        if (token.charAt(0) === '`') {
          out.push(h('code', { key: 'c' + key++, className: 'zt-md-code' }, token.slice(1, -1)));
        } else if (token.charAt(0) === '!' || token.charAt(0) === '[') {
          const image = token.charAt(0) === '!';
          const link = token.match(/^(!?)\[([^\]]*)\]\(([^)\s]+)\)$/);
          if (!link) {
            out.push(token);
          } else {
            const label = link[2];
            const href = link[3];
            const safe = /^(https?:|mailto:|#|\/)/i.test(href) ? href : '';
            if (!safe) {
              out.push(token);
            } else if (image) {
              out.push(h('img', { key: 'i' + key++, className: 'zt-md-image', src: safe, alt: label }));
            } else {
              out.push(
                h('a', { key: 'a' + key++, className: 'zt-md-link', href: safe, target: '_blank', rel: 'noreferrer noopener' }, mdInline(label)),
              );
            }
          }
        } else if (token.startsWith('**') || token.startsWith('__')) {
          out.push(h('strong', { key: 'b' + key++ }, mdInline(token.slice(2, -2))));
        } else if (token.startsWith('~~')) {
          out.push(h('del', { key: 'd' + key++ }, mdInline(token.slice(2, -2))));
        } else if (token.startsWith('*') || token.startsWith('_')) {
          out.push(h('em', { key: 'e' + key++ }, mdInline(token.slice(1, -1))));
        } else {
          out.push(token);
        }
        last = match.index + token.length;
      }
      if (last < source.length) out.push(source.slice(last));
      return out;
    }

    function mdTable(lines) {
      const cells = (line) =>
        line
          .replace(/^\s*\|/, '')
          .replace(/\|\s*$/, '')
          .split('|')
          .map((cell) => cell.trim());
      const aligns = cells(lines[1]).map((cell) => {
        if (/^:-+:$/.test(cell)) return 'center';
        if (/^-+:$/.test(cell)) return 'right';
        return 'left';
      });
      const head = cells(lines[0]);
      const body = lines.slice(2).map((line) => cells(line));
      return h(
        'div',
        { key: 'tbl' + lines[0].length + head.join(''), className: 'zt-md-table-wrap' },
        h(
          'table',
          { className: 'zt-md-table' },
          h('thead', null, h('tr', null, head.map((cell, index) => h('th', { key: index, style: { textAlign: aligns[index] || 'left' } }, mdInline(cell))))),
          h(
            'tbody',
            null,
            body.map((row, rowIndex) =>
              h(
                'tr',
                { key: rowIndex },
                row.map((cell, index) => h('td', { key: index, style: { textAlign: aligns[index] || 'left' } }, mdInline(cell))),
              ),
            ),
          ),
        ),
      );
    }

    function renderMarkdown(text) {
      const source = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n');
      const lines = source.split('\n');
      const blocks = [];
      let i = 0;
      let key = 0;
      const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line);
      const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line) || /^\s*\|?\s*:?-{2,}:?\s*\|?\s*$/.test(line);

      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
          i += 1;
          continue;
        }
        const fence = line.match(/^\s*```\s*([A-Za-z0-9_+-]*)\s*$/);
        if (fence) {
          const code = [];
          i += 1;
          while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
            code.push(lines[i]);
            i += 1;
          }
          i += 1;
          blocks.push(h('pre', { key: 'pre' + key++, className: 'zt-md-pre' }, h('code', null, code.join('\n'))));
          continue;
        }
        const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
        if (heading) {
          const level = Math.min(6, heading[1].length);
          blocks.push(h('h' + level, { key: 'h' + key++, className: 'zt-md-h zt-md-h' + level }, mdInline(heading[2])));
          i += 1;
          continue;
        }
        if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
          blocks.push(h('hr', { key: 'hr' + key++, className: 'zt-md-hr' }));
          i += 1;
          continue;
        }
        if (/^\s{0,3}>\s?/.test(line)) {
          const quoted = [];
          while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
            quoted.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
            i += 1;
          }
          blocks.push(h('blockquote', { key: 'q' + key++, className: 'zt-md-quote' }, renderMarkdown(quoted.join('\n'))));
          continue;
        }
        if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
          const tableLines = [line, lines[i + 1]];
          i += 2;
          while (i < lines.length && isTableRow(lines[i])) {
            tableLines.push(lines[i]);
            i += 1;
          }
          blocks.push(mdTable(tableLines));
          continue;
        }
        const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
        const ordered = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
        if (bullet || ordered) {
          const items = [];
          const pattern = ordered ? /^(\s*)\d+[.)]\s+(.*)$/ : /^(\s*)[-*+]\s+(.*)$/;
          while (i < lines.length) {
            const current = lines[i];
            const match = current.match(pattern);
            if (match) {
              items.push({ depth: Math.min(2, Math.floor(match[1].replace(/\t/g, '  ').length / 2)), text: match[2] });
              i += 1;
              continue;
            }
            if (!current.trim()) break;
            if (items.length && /^\s{2,}\S/.test(current)) {
              items[items.length - 1].text += ' ' + current.trim();
              i += 1;
              continue;
            }
            break;
          }
          const listTag = ordered ? 'ol' : 'ul';
          blocks.push(
            h(
              listTag,
              { key: 'list' + key++, className: 'zt-md-list' },
              items.map((item, index) =>
                h(
                  'li',
                  { key: index, className: 'zt-md-li', style: item.depth ? { marginLeft: item.depth * 16 + 'px' } : undefined },
                  mdInline(item.text),
                ),
              ),
            ),
          );
          continue;
        }
        const paragraph = [];
        while (i < lines.length) {
          const current = lines[i];
          if (!current.trim()) break;
          if (paragraph.length && (/^\s{0,3}(#{1,6})\s+/.test(current) || /^\s*```/.test(current) || /^(\s*)[-*+]\s+/.test(current) || /^(\s*)\d+[.)]\s+/.test(current) || /^\s{0,3}>/.test(current))) break;
          paragraph.push(current);
          i += 1;
        }
        blocks.push(h('p', { key: 'p' + key++, className: 'zt-md-p' }, paragraph.flatMap((part, index) => (index ? [h('br', { key: 'br' + index }), ...mdInline(part)] : mdInline(part)))));
      }
      return blocks;
    }

    // ── WAV recording helpers (16 kHz mono PCM16, what DSH speech expects) ──
    function mergeFloat32(chunks) {
      let total = 0;
      for (const chunk of chunks) total += chunk.length;
      const out = new Float32Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    }

    function resampleLinear(samples, fromRate, toRate) {
      if (fromRate === toRate || !samples.length) return samples;
      const ratio = fromRate / toRate;
      const length = Math.max(1, Math.round(samples.length / ratio));
      const out = new Float32Array(length);
      for (let i = 0; i < length; i += 1) {
        const pos = i * ratio;
        const index = Math.floor(pos);
        const frac = pos - index;
        const a = samples[index] || 0;
        const b = samples[index + 1] || a;
        out[i] = a + (b - a) * frac;
      }
      return out;
    }

    function encodeWavPcm16(samples, sampleRate) {
      const bytesPerSample = 2;
      const buffer = new ArrayBuffer(44 + samples.length * bytesPerSample);
      const view = new DataView(buffer);
      const writeString = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
      };
      writeString(0, 'RIFF');
      view.setUint32(4, 36 + samples.length * bytesPerSample, true);
      writeString(8, 'WAVE');
      writeString(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * bytesPerSample, true);
      view.setUint16(32, bytesPerSample, true);
      view.setUint16(34, 16, true);
      writeString(36, 'data');
      view.setUint32(40, samples.length * bytesPerSample, true);
      let offset = 44;
      for (let i = 0; i < samples.length; i += 1) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
      }
      return new Uint8Array(buffer);
    }

    function bytesToBase64(bytes) {
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      return btoa(binary);
    }

    function Workbench(props) {
      const layoutSvc = props.layout;
      const isMac = (() => {
        try {
          return /Mac/i.test((navigator.platform || '') + ' ' + (navigator.userAgent || ''));
        } catch (error) {
          return false;
        }
      })();
      const [layout, setLayout] = useState(loadLayout);
      const [projects, setProjects] = useState([]);
      const [baseUrl, setBaseUrl] = useState('');
      const [treeError, setTreeError] = useState('');
      const [treeBusy, setTreeBusy] = useState(false);
      const [filter, setFilter] = useState('');
      const [openProjects, setOpenProjects] = useState({});
      const [execs, setExecs] = useState({});
      const [selection, setSelection] = useState({ projectId: 0, projectName: '', executionId: 0, executionName: '' });
      const [tab, setTab] = useState('task');
      const [me, setMe] = useState({ account: '', realname: '' });
      const [onlyMine, setOnlyMine] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-only-mine-v1') === '1';
        } catch (error) {
          return false;
        }
      });
      const [items, setItems] = useState({ story: [], bug: [], task: [], testtask: [], report: [] });
      // 每次打开软件默认进入仪表盘；从今日待办提醒进入时直接落到「全员任务」。
      const initialReminder = todayTasksPending();
      const [view, setView] = useState(() => (initialReminder ? 'team' : loadDefaultView()));
      // 团队视图也用本地快照先画一帧，避免每次进页面都空等网络。
      const readSnapshotState = (key, patch) => {
        try {
          const raw = localStorage.getItem(key);
          const parsed = raw ? JSON.parse(raw) : null;
          // 快照只用来「立刻有东西看」，loaded 一律置 false：进入视图时会再拉一次最新数据。
          if (parsed && typeof parsed === 'object') return Object.assign({ loading: false, error: '' }, parsed, { loaded: false });
        } catch (error) {
          /* ignore */
        }
        return Object.assign({ loading: false, error: '' }, patch);
      };
      const writeSnapshotState = (key, value) => {
        try {
          localStorage.setItem(key, JSON.stringify(value));
        } catch (error) {
          /* ignore */
        }
      };
      const [teamTasks, setTeamTasks] = useState(() => readSnapshotState('dsh-zentao-team-tasks-v1', { tasks: [], members: [], executions: [], loaded: false }));
      const [teamStories, setTeamStories] = useState(() => readSnapshotState('dsh-zentao-team-stories-v1', { stories: [], members: [], iterations: [], loaded: false }));
      const [teamBugs, setTeamBugs] = useState(() => readSnapshotState('dsh-zentao-team-bugs-v1', { bugs: [], loaded: false }));
      const [bugFilters, setBugFilters] = useState({ status: [], member: [], execution: [], resolvedFrom: '', resolvedTo: '', q: '' });
      const [bugSort, setBugSort] = useState({ key: 'status', dir: 1 });
      const [bugPage, setBugPage] = useState(1);
      const [bugPageSize, setBugPageSize] = useState(20);
      const [reqFilters, setReqFilters] = useState({ execution: [], member: [], status: [], stage: [], q: '', closedFrom: '', closedTo: '' });
      const [reqPage, setReqPage] = useState(1);
      const [reqPageSize, setReqPageSize] = useState(20);
      // 默认按状态排：已激活（active）在前，其余按 变更 > 研发中… 的固定优先级
      const [reqSort, setReqSort] = useState({ key: 'status', dir: 1 });
      const [reqSelected, setReqSelected] = useState([]);
      const [reqBulkBusy, setReqBulkBusy] = useState(false);
      const [reqCell, setReqCell] = useState(null);
      const [teamIterations, setTeamIterations] = useState(() => readSnapshotState('dsh-zentao-team-iterations-v1', { iterations: [], loaded: false }));
      const [iterFilters, setIterFilters] = useState({ project: [], status: [], delayed: [], q: '' });
      const [iterPage, setIterPage] = useState(1);
      const [iterPageSize, setIterPageSize] = useState(20);
      const [iterSort, setIterSort] = useState({ key: 'priority', dir: 1 });
      const [iterSelected, setIterSelected] = useState([]);
      const [teamFilters, setTeamFilters] = useState(() =>
        initialReminder
          ? { member: [], execution: [], status: ['__todo__'], start: '', end: '', q: '' }
          : { member: [], execution: [], status: [], start: '', end: '', q: '' },
      );
      // 默认按「延期 → 未开始 → 进行中 → 已完成 → 已暂停 → 已取消」排，延期内部按天数从长到短
      const [teamSort, setTeamSort] = useState({ key: 'taskOrder', dir: 1 });
      // 「任务总览」是否显示 0 任务的成员卡片（默认显示）
      const [showEmptyMemberCards, setShowEmptyMemberCards] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-team-show-empty-cards-v1') !== '0';
        } catch (error) {
          return true;
        }
      });
      const toggleShowEmptyMemberCards = () => {
        setShowEmptyMemberCards((prev) => {
          const next = !prev;
          try {
            localStorage.setItem('dsh-zentao-team-show-empty-cards-v1', next ? '1' : '0');
          } catch (error) {
            /* ignore */
          }
          return next;
        });
      };
      const [teamPage, setTeamPage] = useState(1);
      const [teamPageSize, setTeamPageSize] = useState(20);
      const [teamExporting, setTeamExporting] = useState(false);
      const [teamSelected, setTeamSelected] = useState([]);
      const [teamBulkDelete, setTeamBulkDelete] = useState(null);
      const [teamBlankMenu, setTeamBlankMenu] = useState(null);
      const [taskIterPicker, setTaskIterPicker] = useState(null);
      const [teamBulkBusy, setTeamBulkBusy] = useState(false);
      const [teamTab, setTeamTab] = useState('open');
      useEffect(() => {
        const applyTodayTasks = (account) => {
          const next = {
            member: account ? [account] : [],
            execution: [],
            status: ['__todo__'],
            start: '',
            end: '',
            q: '',
          };
          setView('team');
          setTeamTab('open');
          setTeamFilters(next);
          setTeamPage(1);
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort: teamSort, pageSize: teamPageSize });
        };
        const openTodayTasks = () => {
          setTodayTasksPending(false);
          if (me.account) {
            applyTodayTasks(me.account);
            return;
          }
          api('/zentao/api/config')
            .then((data) => applyTodayTasks(String((data && data.account) || '')))
            .catch(() => applyTodayTasks(''));
        };
        window.addEventListener(OPEN_TODAY_TASKS_EVENT, openTodayTasks);
        return () => window.removeEventListener(OPEN_TODAY_TASKS_EVENT, openTodayTasks);
      }, [me.account, teamSort, teamPageSize]);
      useEffect(() => {
        if (!initialReminder && !todayTasksPending()) return;
        setTodayTasksPending(false);
        const next = { member: me.account ? [me.account] : [], execution: [], status: ['__todo__'], start: '', end: '', q: '' };
        const apply = (account) => {
          const filters = Object.assign({}, next, { member: account ? [account] : [] });
          setView('team');
          setTeamTab('open');
          setTeamFilters(filters);
          setTeamPage(1);
          loadTeamTasks(false, { tab: 'open', filters, page: 1, sort: teamSort, pageSize: teamPageSize });
        };
        if (me.account) {
          apply(me.account);
          return;
        }
        api('/zentao/api/config')
          .then((data) => apply(String((data && data.account) || '')))
          .catch(() => {});
        // Initial reminder target is consumed once for this mount.
      }, []);
      const [closedFilters, setClosedFilters] = useState({ member: [], execution: [], start: '', end: '', q: '' });
      const [closedSort, setClosedSort] = useState({ key: 'resolvedDate', dir: 1 });
      const [closedPage, setClosedPage] = useState(1);
      const [closedPageSize, setClosedPageSize] = useState(20);
      const closedStartPickerRef = useRef(null);
      const closedEndPickerRef = useRef(null);
      const [closedColWidths, setClosedColWidths] = useState(() => {
        try {
          const saved = JSON.parse(localStorage.getItem('dsh-zentao-team-closed-col-widths-v1') || '{}');
          if (!saved || typeof saved !== 'object') return {};
          const mins = { title: 176, creator: 96, resolver: 112, resolvedDate: 104, status: 90, execution: 170 };
          const tableMin = 880;
          const clean = {};
          for (const [key, value] of Object.entries(saved)) {
            if (typeof value === 'number' && value > 0 && value < 1) {
              clean[key] = Math.max(value, (mins[key] || 60) / tableMin);
            }
          }
          return clean;
        } catch (error) {
          return {};
        }
      });
      const teamStartPickerRef = useRef(null);
      const teamEndPickerRef = useRef(null);
      const dashboardBusyRef = useRef(false);
      const dashboardSeqRef = useRef(0);
      const dashboardFreshAtRef = useRef(0);
      const briefBusyRef = useRef(false);
      const briefPokedRef = useRef(false);
      // 从别的视图跳进任务列表时记下来源，点「返回」就回到那一页。
      const jumpReturnRef = useRef('');
      const briefSeqRef = useRef(0);
      const teamBusyRef = useRef(false);
      const teamPendingRef = useRef(null);
      const teamSeqRef = useRef(0);
      const teamAbortRef = useRef(null);
      const bugSeqRef = useRef(0);
      const bugAbortRef = useRef(null);
      const reqBusyRef = useRef(false);
      const reqSeqRef = useRef(0);
      // 新建任务弹窗：标题自动匹配迭代的防抖计时器 + 上一次已加载候选的迭代 id
      const taskTitleMatchTimerRef = useRef(null);
      const taskMatchedExecRef = useRef('');
      const iterBusyRef = useRef(false);
      const iterFastAtRef = useRef(0);
      const iterSeqRef = useRef(0);
      const iterPollRef = useRef(0);
      const iterAbortRef = useRef(null);
      const teamFreshAtRef = useRef(0);
      const dashScrollTimersRef = useRef(new Map());
      const [teamColWidths, setTeamColWidths] = useState(() => {
        try {
          const saved = JSON.parse(localStorage.getItem('dsh-zentao-team-col-widths-v1') || '{}');
          if (!saved || typeof saved !== 'object') return {};
          const mins = { title: 160, creator: 96, assignee: 112, status: 74, deadline: 96, resolvedDate: 96, overdue: 70, overdueDays: 80, execution: 160 };
          const tableMin = 880;
          const clean = {};
          for (const [key, value] of Object.entries(saved)) {
            if (typeof value === 'number' && value > 0 && value < 1) {
              clean[key] = Math.max(value, (mins[key] || 60) / tableMin);
            }
          }
          return clean;
        } catch (error) {
          return {};
        }
      });
      const [reqColWidths, setReqColWidths] = useState(() => loadColFractions('dsh-zentao-req-col-widths-v1'));
      const [bugColWidths, setBugColWidths] = useState(() => loadColFractions('dsh-zentao-bug-col-widths-v1'));
      const [iterColWidths, setIterColWidths] = useState(() => loadColFractions('dsh-zentao-iter-col-widths-v1'));
      const [pinned, setPinned] = useState(loadPinned);
      const [dashWidgetOrder, setDashWidgetOrder] = useState(() => {
        try {
          const rankPlaced = localStorage.getItem(DASH_RANK_PLACED_KEY) === '1';
          const saved = JSON.parse(localStorage.getItem(DASH_WIDGET_ORDER_KEY) || 'null');
          if (Array.isArray(saved)) {
            const next = saved.slice();
            if (!next.includes('doneRank')) {
              const anchor = next.indexOf('burnTasks');
              if (anchor >= 0) next.splice(anchor + 1, 0, 'doneRank');
              else next.push('doneRank');
            }
            if (!rankPlaced) {
              next.splice(next.indexOf('doneRank'), 1);
              next.unshift('doneRank');
              try { localStorage.setItem(DASH_RANK_PLACED_KEY, '1'); } catch (error) { /* ignore */ }
            }
            return normalizeDashOrder(next, DASH_WIDGET_DEFAULTS);
          }
          const order = DASH_WIDGET_DEFAULTS.slice();
          const legacyCards = normalizeDashOrder(
            JSON.parse(localStorage.getItem(DASH_CARD_ORDER_KEY) || 'null'),
            DASH_CARD_DEFAULTS,
          );
          const legacyLists = normalizeDashOrder(
            JSON.parse(localStorage.getItem(DASH_LIST_ORDER_KEY) || 'null'),
            DASH_LIST_DEFAULTS,
          );
          const cardMap = { story: 'summaryStory', bug: 'summaryBug', task: 'summaryTask' };
          const listMap = { story: 'listStory', bug: 'listBug', task: 'listTask' };
          const summarySlots = order.map((key, index) => (key.startsWith('summary') ? index : -1)).filter((index) => index >= 0);
          const listSlots = order.map((key, index) => (key.startsWith('list') ? index : -1)).filter((index) => index >= 0);
          legacyCards.forEach((key, index) => {
            if (summarySlots[index] !== undefined) order[summarySlots[index]] = cardMap[key];
          });
          legacyLists.forEach((key, index) => {
            if (listSlots[index] !== undefined) order[listSlots[index]] = listMap[key];
          });
          if (!rankPlaced) {
            try { localStorage.setItem(DASH_RANK_PLACED_KEY, '1'); } catch (error) { /* ignore */ }
          }
          return order;
        } catch (error) {
          return DASH_WIDGET_DEFAULTS.slice();
        }
      });
      const [dashWidgetHidden, setDashWidgetHidden] = useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(DASH_WIDGET_HIDDEN_KEY) || 'null');
          if (Array.isArray(raw)) return DASH_WIDGET_DEFAULTS.filter((key) => raw.includes(key));
        } catch (error) {
          /* fall back to the default hidden cards */
        }
        return DASH_WIDGET_DEFAULTS.filter((key) => DASH_WIDGET_DEFAULT_HIDDEN.includes(key));
      });
      const [dashSettingsOpen, setDashSettingsOpen] = useState(false);
      const [dashCardMenuKey, setDashCardMenuKey] = useState(null);
      const [dashWidgetSizes, setDashWidgetSizes] = useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(DASH_WIDGET_SIZE_KEY) || 'null');
          const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
          const sizes = {};
          for (const key of DASH_WIDGET_DEFAULTS) {
            const value = source[key] || DASH_WIDGET_DEFAULT_SIZES[key];
            if (!value || typeof value !== 'object') continue;
            const cols = clampDashCols(value.cols, DASH_WIDGET_SPANS[key] || 6);
            const height = Number(value.height) > 0 ? clampDashHeight(value.height, 0) : 0;
            sizes[key] = height ? { cols, height } : { cols };
          }
          return sizes;
        } catch (error) {
          return defaultDashWidgetSizes();
        }
      });
      const [dashResizing, setDashResizing] = useState(null);
      const [dashPanelOrder, setDashPanelOrder] = useState(() => {
        try {
          return normalizeDashOrder(JSON.parse(localStorage.getItem(DASH_PANEL_ORDER_KEY) || 'null'), DASH_PANEL_DEFAULTS);
        } catch (error) {
          return DASH_PANEL_DEFAULTS.slice();
        }
      });
      const [dashDrag, setDashDrag] = useState(null);
      const [dashDrop, setDashDrop] = useState(null);
      const [dashboard, setDashboard] = useState(() => {
        try {
          const cached = JSON.parse(localStorage.getItem('dsh-zentao-dashboard-v1') || 'null');
          if (cached && cached.weekStart) return { loading: false, error: '', data: cached };
        } catch (error) {
          /* ignore a broken cache */
        }
        return { loading: false, error: '', data: null };
      });
      // 点助手形象时切到「情绪价值」话术；null 表示正常展示团队数据。
      const [briefMood, setBriefMood] = useState(null);
      const [teamBrief, setTeamBrief] = useState(() => {
        try {
          const cached = JSON.parse(localStorage.getItem('dsh-zentao-team-brief-v1') || 'null');
          if (cached && typeof cached === 'object' && typeof cached.isTop === 'boolean') {
            return { loading: false, error: '', data: cached };
          }
        } catch (error) {
          /* ignore a broken cache */
        }
        return { loading: false, error: '', data: null };
      });
      const [workloadView, setWorkloadView] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-workload-view') === 'table' ? 'table' : 'chart';
        } catch (error) {
          return 'chart';
        }
      });
      const setWorkloadViewPersist = (next) => {
        setWorkloadView(next);
        try {
          localStorage.setItem('dsh-zentao-workload-view', next);
        } catch (error) {
          /* 忽略 */
        }
      };

      const [burnRange, setBurnRange] = useState(() => {
        const now = new Date();
        const iso = (date) =>
          date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
        const mondayOffset = (now.getDay() + 6) % 7;
        const thisMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - mondayOffset);
        return {
          from: iso(thisMonday),
          to: iso(now),
          data: null,
          loading: false,
          error: '',
        };
      });
      const burnBusyRef = useRef(false);
      const [calendarMonth, setCalendarMonth] = useState(() => {
        const now = new Date();
        return { year: now.getFullYear(), month: now.getMonth() + 1 };
      });
      const [calendarMode, setCalendarMode] = useState(() => loadCalendarMode());
      const [showDoneTasks, setShowDoneTasks] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-calendar-done-v1') !== '0';
        } catch (error) {
          return true;
        }
      });
      const [showNonWorkdays, setShowNonWorkdays] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-calendar-nonwork-v1') !== '0';
        } catch (error) {
          return true;
        }
      });
      const [calendarTaskOrder, setCalendarTaskOrder] = useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(CAL_TASK_ORDER_KEY) || 'null');
          return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        } catch (error) {
          return {};
        }
      });
      const orderedTasksFor = (tasks, dateKey, options) => {
        const order = Array.isArray(calendarTaskOrder[dateKey]) ? calendarTaskOrder[dateKey] : [];
        if (!order.length) {
          if (!options || !options.doneLast) return tasks.slice();
          return tasks.slice().sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0));
        }
        const taskById = new Map(tasks.map((task) => [String(task.id), task]));
        const known = order.map((id) => taskById.get(String(id))).filter(Boolean);
        const knownIds = new Set(known.map((task) => String(task.id)));
        const remaining = tasks.filter((task) => !knownIds.has(String(task.id)));
        if (!remaining.length) {
          return options && options.doneLast
            ? known.slice().sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0))
            : known;
        }
        const result = known.slice();
        for (const task of remaining) {
          const sourceIndex = tasks.findIndex((item) => String(item.id) === String(task.id));
          let insertAt = result.length;
          for (let i = sourceIndex - 1; i >= 0; i -= 1) {
            const pos = result.findIndex((item) => String(item.id) === String(tasks[i].id));
            if (pos >= 0) {
              insertAt = pos + 1;
              break;
            }
          }
          if (insertAt === result.length) {
            for (let i = sourceIndex + 1; i < tasks.length; i += 1) {
              const pos = result.findIndex((item) => String(item.id) === String(tasks[i].id));
              if (pos >= 0) {
                insertAt = pos;
                break;
              }
            }
          }
          result.splice(insertAt, 0, task);
        }
        if (options && options.doneLast) {
          return result.slice().sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0));
        }
        return result;
      };
      const [calDragTarget, setCalDragTarget] = useState(null);
      const [calDragSource, setCalDragSource] = useState(null);
      const [calendarDayTimes, setCalendarDayTimes] = useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(CAL_DAY_TIMES_KEY) || 'null');
          return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        } catch (error) {
          return {};
        }
      });
      const [calendarDayDurations, setCalendarDayDurations] = useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(CAL_DAY_DURATIONS_KEY) || 'null');
          return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        } catch (error) {
          return {};
        }
      });
      // 日视图块时长：父任务（有子任务）禅道不接受改预计工时，用本地记忆覆盖
      const dayDurationOf = (task) => {
        const estimate = Number(task.estimate);
        if (Number.isFinite(estimate) && estimate > 0) {
          // 任务本身有预计工时（含父任务不再挂子任务的情况）时以禅道为准
          return Math.max(DAY_SNAP_MIN, Math.round((estimate * 60) / DAY_SNAP_MIN) * DAY_SNAP_MIN);
        }
        const override = Number(calendarDayDurations[String(task.id)]);
        if (Number.isFinite(override) && override >= DAY_SNAP_MIN) return Math.round(override / DAY_SNAP_MIN) * DAY_SNAP_MIN;
        // 父任务禅道不返回预计工时（由子任务合计），没拖过时按 1 小时展示
        return 60;
      };
      const [dayTaskId, setDayTaskId] = useState(null);
      const [dayDetail, setDayDetail] = useState(null);
      const [dayResize, setDayResize] = useState(null);
      const [dayNow, setDayNow] = useState(() => new Date());
      const [quickAddText, setQuickAddText] = useState('');
      const [quickAddBusy, setQuickAddBusy] = useState(false);
      // 快速添加时用于按名称匹配迭代的候选列表
      const [quickIterations, setQuickIterations] = useState([]);
      const [quickAddMessage, setQuickAddMessage] = useState(null);
      const dayClickBlockedRef = useRef(0);
      const dayEstimateFixRef = useRef(new Set());

      useEffect(() => {
        try {
          localStorage.setItem('dsh-zentao-calendar-done-v1', showDoneTasks ? '1' : '0');
        } catch (error) {
          /* ignore */
        }
      }, [showDoneTasks]);

      useEffect(() => {
        try {
          localStorage.setItem('dsh-zentao-calendar-nonwork-v1', showNonWorkdays ? '1' : '0');
        } catch (error) {
          /* ignore */
        }
      }, [showNonWorkdays]);

      useEffect(() => {
        try {
          localStorage.setItem(CAL_TASK_ORDER_KEY, JSON.stringify(calendarTaskOrder));
        } catch (error) {
          /* ignore */
        }
      }, [calendarTaskOrder]);

      useEffect(() => {
        try {
          localStorage.setItem(DASH_WIDGET_ORDER_KEY, JSON.stringify(dashWidgetOrder));
        } catch (error) {
          /* ignore */
        }
      }, [dashWidgetOrder]);

      useEffect(() => {
        try {
          localStorage.setItem(DASH_WIDGET_HIDDEN_KEY, JSON.stringify(dashWidgetHidden));
        } catch (error) {
          /* ignore */
        }
      }, [dashWidgetHidden]);

      useEffect(() => {
        if (!dashSettingsOpen) return undefined;
        const closeOnOutside = (event) => {
          if (event.target && event.target.closest && event.target.closest('.zt-dash-settings-wrap')) return;
          setDashSettingsOpen(false);
        };
        document.addEventListener('mousedown', closeOnOutside);
        return () => document.removeEventListener('mousedown', closeOnOutside);
      }, [dashSettingsOpen]);

      useEffect(() => {
        if (!dashCardMenuKey) return undefined;
        const closeOnOutside = (event) => {
          if (event.target && event.target.closest && event.target.closest('.zt-dash-card-menu-wrap')) return;
          setDashCardMenuKey(null);
        };
        document.addEventListener('mousedown', closeOnOutside);
        return () => document.removeEventListener('mousedown', closeOnOutside);
      }, [dashCardMenuKey]);

      useEffect(() => {
        try {
          localStorage.setItem(DASH_PANEL_ORDER_KEY, JSON.stringify(dashPanelOrder));
        } catch (error) {
          /* ignore */
        }
      }, [dashPanelOrder]);

      const reorderDashKeys = (keys, from, to, after) => {
        if (!from || !to || from === to) return keys;
        const next = keys.filter((key) => key !== from);
        const targetIndex = next.indexOf(to);
        if (targetIndex < 0) return keys;
        next.splice(targetIndex + (after ? 1 : 0), 0, from);
        return next;
      };
      const beginDashDrag = (group, key) => (event) => {
        event.stopPropagation();
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', key);
        }
        setDashDrag({ group, key });
        setDashDrop(null);
      };
      const dashAfter = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const parent = event.currentTarget.parentElement;
        const columns = parent ? getComputedStyle(parent).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 1;
        return columns > 1 ? event.clientX > rect.left + rect.width / 2 : event.clientY > rect.top + rect.height / 2;
      };
      const dragOverDash = (group, key) => (event) => {
        if (!dashDrag || dashDrag.group !== group) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const after = dashAfter(event);
        setDashDrop((prev) =>
          prev && prev.group === group && prev.key === key && prev.after === after ? prev : { group, key, after },
        );
      };
      const dropDash = (group, key) => (event) => {
        if (!dashDrag || dashDrag.group !== group) return;
        event.preventDefault();
        const after = dashAfter(event);
        setDashWidgetOrder((prev) => (group === 'widgets' ? reorderDashKeys(prev, dashDrag.key, key, after) : prev));
        setDashPanelOrder((prev) => (group === 'panels' ? reorderDashKeys(prev, dashDrag.key, key, after) : prev));
        setDashDrag(null);
        setDashDrop(null);
      };
      const endDashDrag = () => {
        setDashDrag(null);
        setDashDrop(null);
      };
      const toggleDashWidget = (key, visible) => {
        setDashWidgetHidden((prev) => {
          const next = new Set(prev);
          if (visible) next.delete(key);
          else next.add(key);
          return DASH_WIDGET_DEFAULTS.filter((item) => next.has(item));
        });
      };
      const hideDashWidget = (key) => {
        toggleDashWidget(key, false);
        setDashCardMenuKey(null);
      };
      const resetDashLayout = () => {
        const order = DASH_WIDGET_DEFAULTS.slice();
        const hidden = DASH_WIDGET_DEFAULTS.filter((key) => DASH_WIDGET_DEFAULT_HIDDEN.includes(key));
        const sizes = defaultDashWidgetSizes();
        setDashWidgetOrder(order);
        setDashWidgetHidden(hidden);
        setDashWidgetSizes(sizes);
        setDashDrag(null);
        setDashDrop(null);
        setDashResizing(null);
        setDashCardMenuKey(null);
        setDashSettingsOpen(false);
        try {
          localStorage.setItem(DASH_WIDGET_ORDER_KEY, JSON.stringify(order));
          localStorage.setItem(DASH_WIDGET_HIDDEN_KEY, JSON.stringify(hidden));
          localStorage.setItem(DASH_WIDGET_SIZE_KEY, JSON.stringify(sizes));
        } catch (error) {
          /* ignore */
        }
      };
      const renderDashCardMenu = (key) =>
        h(
          'div',
          { className: 'zt-dash-card-menu-wrap' },
          h(
            'button',
            {
              type: 'button',
              className: 'zt-icon-btn zt-dash-card-menu-btn',
              title: '卡片设置',
              'aria-label': '卡片设置',
              'aria-haspopup': 'menu',
              'aria-expanded': dashCardMenuKey === key ? 'true' : 'false',
              draggable: false,
              onDragStart: (event) => event.preventDefault(),
              onClick: (event) => {
                event.stopPropagation();
                setDashCardMenuKey((current) => (current === key ? null : key));
              },
            },
            h(GlyphIcon, { name: 'settings', size: 14 }),
          ),
          dashCardMenuKey === key
            ? h(
                'div',
                { className: 'zt-dash-card-menu', role: 'menu' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'zt-dash-card-menu-item',
                    role: 'menuitem',
                    onClick: (event) => {
                      event.stopPropagation();
                      hideDashWidget(key);
                    },
                  },
                  '隐藏该卡片',
                ),
              )
            : null,
        );
      const beginDashResize = (key) => (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const handle = event.currentTarget;
        const widget = handle.closest('.zt-dash-widget');
        const flow = handle.closest('.zt-dash-flow');
        if (!widget || !flow) return;
        const rect = widget.getBoundingClientRect();
        const flowStyle = getComputedStyle(flow);
        const gap = parseFloat(flowStyle.columnGap || flowStyle.gap) || 14;
        const gridWidth = flow.clientWidth || rect.width;
        const columnCount = Math.max(1, flowStyle.gridTemplateColumns.split(/\s+/).filter(Boolean).length || 6);
        const step = (gridWidth - gap * (columnCount - 1)) / columnCount + gap;
        const saved = dashWidgetSizes[key] || {};
        const startCols = clampDashCols(saved.cols, DASH_WIDGET_SPANS[key] || 6);
        const startHeight = clampDashHeight(saved.height, rect.height || DASH_WIDGET_MIN_HEIGHT);
        const startX = event.clientX;
        const startY = event.clientY;
        const pointerId = event.pointerId;
        let latest = { cols: startCols, height: Math.round(startHeight) };
        const onMove = (moveEvent) => {
          if (step > 0) {
            const cols = clampDashCols(startCols + Math.round((moveEvent.clientX - startX) / step), startCols);
            const height = clampDashHeight(startHeight + (moveEvent.clientY - startY), startHeight);
            latest = { cols, height };
            setDashWidgetSizes((prev) => Object.assign({}, prev, { [key]: latest }));
          }
        };
        const finish = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          try {
            handle.releasePointerCapture(pointerId);
          } catch (error) {
            /* ignore */
          }
          const next = Object.assign({}, dashWidgetSizes, { [key]: latest });
          try {
            localStorage.setItem(DASH_WIDGET_SIZE_KEY, JSON.stringify(next));
          } catch (error) {
            /* ignore */
          }
          setDashWidgetSizes(next);
          setDashResizing(null);
        };
        setDashResizing(key);
        try {
          handle.setPointerCapture(pointerId);
        } catch (error) {
          /* ignore */
        }
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
      };
      const handleDashWidgetScroll = (event) => {
        const widget = event.currentTarget;
        if (!widget || !widget.classList) return;
        widget.classList.add('zt-dash-scrolling');
        const timers = dashScrollTimersRef.current;
        const existing = timers.get(widget);
        if (existing) clearTimeout(existing);
        timers.set(widget, setTimeout(() => {
          timers.delete(widget);
          widget.classList.remove('zt-dash-scrolling');
        }, 800));
      };
      const dashDropClass = (group, key) =>
        dashDrop && dashDrop.group === group && dashDrop.key === key ? ' zt-dash-drop-target' : '';
      const dashPanelHandle = (key) =>
        h(
          'span',
          {
            className: 'zt-dash-panel-handle',
            draggable: true,
            title: '拖动调整卡片位置',
            onDragStart: beginDashDrag('panels', key),
            onDragEnd: endDashDrag,
          },
          h('span', { className: 'zt-dash-grip', 'aria-hidden': true }),
        );

      useEffect(() => {
        try {
          localStorage.setItem(CAL_DAY_TIMES_KEY, JSON.stringify(calendarDayTimes));
        } catch (error) {
          /* ignore */
        }
      }, [calendarDayTimes]);

      useEffect(() => {
        try {
          localStorage.setItem(CAL_DAY_DURATIONS_KEY, JSON.stringify(calendarDayDurations));
        } catch (error) {
          /* ignore */
        }
      }, [calendarDayDurations]);

      useEffect(() => {
        const timer = setInterval(() => setDayNow(new Date()), 30 * 1000);
        return () => clearInterval(timer);
      }, []);
      const [selectedDate, setSelectedDate] = useState(() => {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      });

      useEffect(() => {
        setDayTaskId(null);
        setDayDetail(null);
      }, [selectedDate]);
      const [weekAnchor, setWeekAnchor] = useState(() => {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      });
      // 日历/仪表盘打开时先用上一次的快照秒渲染，网络结果随后覆盖。
      const [myTasks, setMyTasks] = useState(() => {

        try {
          const raw = localStorage.getItem('dsh-zentao-my-tasks-v1');
          const parsed = raw ? JSON.parse(raw) : null;
          if (parsed && Array.isArray(parsed.tasks)) return { loading: false, error: '', tasks: parsed.tasks };
        } catch (error) {
          /* 快照损坏就忽略 */
        }
        return { loading: false, error: '', tasks: [] };
      });

      const myTasksRef = useRef(myTasks);
      const deletedTaskIdsRef = useRef(new Set());
      const createdTaskRowsRef = useRef(new Map());
      const myTasksSeqRef = useRef(0);
      useEffect(() => {
        myTasksRef.current = myTasks;
      }, [myTasks]);

      // Give every task on a day a stable default start time once. Without this,
      // dragging/resizing one block would shift every later auto-arranged block.
      useEffect(() => {
        if (calendarMode !== 'day' || !selectedDate) return;
        const dayTasks = (myTasks.tasks || []).filter((task) => task.deadline === selectedDate && !(Number(task.parent) > 0));
        if (!dayTasks.length) return;
        const missing = dayTasks.some((task) => !Number.isFinite(Number(calendarDayTimes[String(task.id)])));
        if (!missing) return;
        const ordered = orderedTasksFor(dayTasks, selectedDate, { doneLast: false });
        const next = Object.assign({}, calendarDayTimes);
        const durationOf = dayDurationOf;
        let cursor = DAY_START_MIN;
        ordered.forEach((task) => {
          const key = String(task.id);
          const existing = Number(next[key]);
          if (Number.isFinite(existing)) {
            cursor = Math.max(cursor, existing + durationOf(task));
          } else {
            next[key] = cursor;
            cursor += durationOf(task);
          }
        });
        setCalendarDayTimes(next);
      }, [calendarMode, selectedDate, myTasks.tasks, calendarDayTimes]);

      // Existing tasks may carry estimates such as 4.8h from an older ZenTao
      // entry. Normalize them to the calendar's 15-minute grid once they are
      // shown in the day view, and write the rounded value back to ZenTao.
      useEffect(() => {
        dayEstimateFixRef.current = new Set();
      }, [selectedDate]);

      useEffect(() => {
        if (calendarMode !== 'day' || !selectedDate) return;
        const dayTasks = (myTasks.tasks || []).filter((task) => task.deadline === selectedDate && !(Number(task.parent) > 0));
        const changed = [];
        const nextEstimates = new Map();
        for (const task of dayTasks) {
          const id = String(task.id);
          const estimate = Number(task.estimate);
          if (!Number.isFinite(estimate) || estimate <= 0) continue;
          if (dayEstimateFixRef.current.has(id)) continue;
          if (Math.abs(estimate * 4 - Math.round(estimate * 4)) < 0.000001) continue;
          const rounded = Math.max(0.25, Math.round(estimate * 4) / 4);
          dayEstimateFixRef.current.add(id);
          nextEstimates.set(id, rounded);
          changed.push({ task, estimate: rounded });
        }
        if (!changed.length) return;
        setMyTasks((prev) => Object.assign({}, prev, {
          tasks: (prev.tasks || []).map((task) =>
            nextEstimates.has(String(task.id))
              ? Object.assign({}, task, { estimate: nextEstimates.get(String(task.id)) })
              : task,
          ),
        }));
        setCalendarDayTimes((prev) => {
          const dayIds = new Set(dayTasks.map((task) => String(task.id)));
          let next = null;
          for (const [key, raw] of Object.entries(prev)) {
            if (!dayIds.has(key)) continue;
            const value = Number(raw);
            if (!Number.isFinite(value)) continue;
            const snapped = Math.max(DAY_START_MIN, Math.min(DAY_END_MIN, Math.round(value / DAY_SNAP_MIN) * DAY_SNAP_MIN));
            if (snapped !== value) {
              if (!next) next = Object.assign({}, prev);
              next[key] = snapped;
            }
          }
          return next || prev;
        });
        Promise.allSettled(changed.map(({ task, estimate }) =>
          api('/zentao/api/task-schedule', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              id: task.id,
              estimate,
              estStarted: task.estStarted || selectedDate,
              deadline: task.deadline || selectedDate,
            }),
          }),
        )).then((results) => {
          const failed = results.filter((result) => result.status === 'rejected' || !result.value || !result.value.ok);
          if (failed.length) {
            setActionError('部分任务预计工时同步失败，已按 15 分钟显示');
          }
          loadMyTasks(true);
          if (dayTaskId && changed.some(({ task }) => String(task.id) === String(dayTaskId))) {
            refreshDayTaskDetail(dayTaskId);
          }
        });
      }, [calendarMode, selectedDate, myTasks.tasks]);

      const [taskModal, setTaskModal] = useState(null);
      const [completingTasks, setCompletingTasks] = useState([]);
      const dragTaskRef = useRef(null);
      const modalDialogRef = useRef(null);
      const [sort, setSort] = useState({ key: '', dir: 'asc' });
      const [showActiveOnly, setShowActiveOnly] = useState(() => {
        const stored = readShowActiveOnly();
        return stored === null ? true : stored;
      });
      const [colWidths, setColWidths] = useState(loadColWidths);
      const [colOrder, setColOrder] = useState(loadColOrder);
      const [lightsPad, setLightsPad] = useState(0);
      const [dshLeftCollapsed, setDshLeftCollapsed] = useState(false);
      const [cellEditor, setCellEditor] = useState(null);
      const [calendarStatusMenu, setCalendarStatusMenu] = useState(null);
      // 双击任务卡片改名：{ id, value, saving }
      const [dayTitleEdit, setDayTitleEdit] = useState(null);
      const [calendarTaskMenu, setCalendarTaskMenu] = useState(null);
      const [taskDeleteConfirm, setTaskDeleteConfirm] = useState(null);
      const [statusMenu, setStatusMenu] = useState(null);
      const [actionError, setActionError] = useState('');
      const [chatMode, setChatMode] = useState(null);
      const [searchOpen, setSearchOpen] = useState(false);
      const searchInputRef = useRef(null);
      const [treeSort, setTreeSort] = useState(loadTreeSort);
      const [composerMenu, setComposerMenu] = useState(null);
      const [historyOpen, setHistoryOpen] = useState(false);
      const [showArchived, setShowArchived] = useState(false);
      const [assignMenuOpen, setAssignMenuOpen] = useState(false);
      const assignMenuRef = useRef(null);
      const assignBellRef = useRef(null);
      const [assignEvents, setAssignEvents] = useState({ unread: 0, events: [], updatedAt: 0, disabled: false });
      const [assignToast, setAssignToast] = useState(null);
      const [copiedMsgId, setCopiedMsgId] = useState('');
      const [docBusy, setDocBusy] = useState(false);
      const [pendingImages, setPendingImages] = useState([]);
      const [updateState, setUpdateState] = useState({ checking: false, text: '', tone: '', available: '', latest: '', current: '', notes: '', applying: false, ready: '' });
      const [pluginVersion, setPluginVersion] = useState(PLUGIN_VERSION_FALLBACK);
      const updatePopRef = useRef(null);
      const updateBtnRef = useRef(null);
      const [modelInfo, setModelInfo] = useState({ models: [], current: '' });
      const [listMenu, setListMenu] = useState(null);
      const [itemModal, setItemModal] = useState(null);
      const [treeMenu, setTreeMenu] = useState(null);
      const [iterationModal, setIterationModal] = useState(null);
      const iterationDialogRef = useRef(null);
      const [projectEmojis, setProjectEmojis] = useState(() => {
        try {
          const saved = JSON.parse(localStorage.getItem('dsh-zentao-project-emoji-v1') || '{}');
          return saved && typeof saved === 'object' ? saved : {};
        } catch (error) {
          return {};
        }
      });
      const [emojiModal, setEmojiModal] = useState(null);
      const emojiDialogRef = useRef(null);

      const commitProjectEmojis = useCallback((next) => {
        setProjectEmojis(next);
        try {
          localStorage.setItem('dsh-zentao-project-emoji-v1', JSON.stringify(next));
        } catch (error) {
          /* ignore quota errors */
        }
        api('/zentao/api/project-emojis', {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify({ emojis: next }),
        }).catch(() => {});
      }, []);

      useEffect(() => {
        let alive = true;
        api('/zentao/api/project-emojis')
          .then((res) => {
            if (!alive || !res || !res.ok) return;
            const host = res.emojis || {};
            let local = {};
            try {
              local = JSON.parse(localStorage.getItem('dsh-zentao-project-emoji-v1') || '{}') || {};
            } catch (error) {
              local = {};
            }
            if (!Object.keys(host).length && Object.keys(local).length) {
              // 一次性迁移旧版本浏览器里的数据到宿主文件。
              commitProjectEmojis(local);
            } else {
              setProjectEmojis(host);
            }
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [commitProjectEmojis]);
      const storyImageInputRef = useRef(null);
      const itemDialogRef = useRef(null);
      const itemModalIterationRef = useRef(0);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [settingsTab, setSettingsTab] = useState('zentao');
      const [syncSection, setSyncSection] = useState('overview');
      const [caldavStatus, setCaldavStatus] = useState(null);
      const [localCalendars, setLocalCalendars] = useState([]);
      const [localCalBusy, setLocalCalBusy] = useState(false);
      const [calendarFeed, setCalendarFeed] = useState(null);
      const [caldavBusy, setCaldavBusy] = useState('');
      const [caldavMessage, setCaldavMessage] = useState(null);
      const [settingsLoading, setSettingsLoading] = useState(false);
      const [settingsSaving, setSettingsSaving] = useState(false);
      const [settingsError, setSettingsError] = useState('');
      const [settingsForm, setSettingsForm] = useState({
        baseUrl: '',
        account: '',
        password: '',
        deepseekApiKey: '',
        deepseekBaseUrl: 'https://api.deepseek.com',
        deepseekModel: 'deepseek-chat',
        defaultView: loadDefaultView(),
        calendarMode: loadCalendarMode(),
        assignmentWatch: true,
        hasPassword: false,
        hasDeepseekKey: false,
      });
      const settingsDialogRef = useRef(null);
      const docInputRef = useRef(null);
      const importUpdateInputRef = useRef(null);
      const [editingConvId, setEditingConvId] = useState('');
      const [editingTitle, setEditingTitle] = useState('');
      const copiedTimerRef = useRef(null);
      const [assignToastOn, setAssignToastOn] = useState(assignToastEnabled);
      const [todayReminderOn, setTodayReminderOn] = useState(todayReminderEnabled);
      // 浮动小助手：把右侧会话栏收成右下角气泡，点开才展开会话窗口
      const [floatChat, setFloatChat] = useState(() => {
        try {
          return localStorage.getItem('dsh-zentao-float-chat-v1') !== 'off';
        } catch (error) {
          return true;
        }
      });
      const [floatChatOpen, setFloatChatOpen] = useState(false);
      // 右下角小助手拖拽后的位置：存的是「离右下角的距离」，缩放窗口时自动跟着右下角走
      const [floatFabPos, setFloatFabPos] = useState(() => {
        try {
          const saved = JSON.parse(localStorage.getItem('dsh-zentao-float-fab-v1') || 'null');
          if (saved && Number.isFinite(saved.right) && Number.isFinite(saved.bottom)) {
            return { right: saved.right, bottom: saved.bottom };
          }
          if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
            return {
              right: Math.max(8, window.innerWidth - saved.x - 86),
              bottom: Math.max(8, window.innerHeight - saved.y - 86),
            };
          }
        } catch (error) {
          /* ignore */
        }
        return null;
      });
      const [viewportTick, setViewportTick] = useState(0);
      const floatFabDragRef = useRef(null);
      useEffect(() => {
        // 缩放窗口时把小助手放回默认的右下角，避免它停在旧坐标上/飞出可视区
        const onResize = () => {
          setViewportTick((value) => value + 1);
          setFloatFabPos((prev) => {
            if (!prev) return prev;
            try {
              localStorage.removeItem('dsh-zentao-float-fab-v1');
            } catch (error) {
              /* ignore */
            }
            return null;
          });
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, []);
      const toggleFloatChat = () => {
        const next = !floatChat;
        setFloatChat(next);
        if (!next) setFloatChatOpen(false);
        try {
          localStorage.setItem('dsh-zentao-float-chat-v1', next ? 'on' : 'off');
        } catch (error) {
          /* ignore */
        }
      };
      const assignNotifiedRef = useRef(null);
      const [iterationOptions, setIterationOptions] = useState(null);
      const [iterationLoading, setIterationLoading] = useState(false);
      const [modelState, setModelState] = useState(null);
      const [recording, setRecording] = useState(false);
      const [transcribing, setTranscribing] = useState(false);
      const [voiceStarting, setVoiceStarting] = useState(false);
      const recorderRef = useRef(null);
      const voiceStartingRef = useRef(false);
      const voiceBaseRef = useRef('');
      const voiceSessionRef = useRef(0);
      const voicePartialTimerRef = useRef(null);
      const voicePartialBusyRef = useRef(false);
      const [draggingCol, setDraggingCol] = useState('');
      const [dropHint, setDropHint] = useState({ key: '', side: '' });
      const [loading, setLoading] = useState(false);
      const itemsLoadSeqRef = useRef(0);
      const itemsAbortRef = useRef(null);
      const [listError, setListError] = useState('');
      const [contexts, setContexts] = useState([]);
      const [boot] = useState(makeChatBoot);
      const [conversations, setConversations] = useState(boot.items);
      const [activeId, setActiveId] = useState(boot.activeId);
      const [messages, setMessages] = useState(boot.messages);
      const [input, setInput] = useState('');
      const [busy, setBusy] = useState(false);
      const [statusText, setStatusText] = useState('');
      const [dropActive, setDropActive] = useState(false);
      const [inputH, setInputH] = useState(() => {
        try {
          const saved = Number(localStorage.getItem(INPUT_H_KEY));
          return Number.isFinite(saved) && saved >= 72 && saved <= 420 ? saved : DEFAULT_INPUT_H;
        } catch (error) {
          return DEFAULT_INPUT_H;
        }
      });
      const convId = useRef(boot.activeId);
      const scrollRef = useRef(null);
      const busyRef = useRef(false);
      const rootRef = useRef(null);
      const fittedWidthRef = useRef(0);
      const leftFoldSuppressedRef = useRef(false);
      const flowStartRef = useRef(null);
      const flowActiveRef = useRef(false);
      const pendingEditRef = useRef(null);

      useEffect(() => {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(Object.assign({ v: LAYOUT_VERSION }, layout)));
      }, [layout]);

      useEffect(() => {
        try {
          localStorage.setItem(INPUT_H_KEY, String(inputH));
        } catch (error) {
          /* ignore */
        }
      }, [inputH]);

      // Fold the active conversation's messages back into the conversation list
      // so switching, reloading and the history dropdown all see the same data.
      useEffect(() => {
        setConversations((prev) => {
          const index = prev.findIndex((c) => c.id === convId.current);
          if (index < 0) return prev;
          const current = prev[index];
          // A manually renamed conversation keeps its title; otherwise follow
          // the first user message.
          const title = current.titleEdited ? current.title : conversationTitle(messages) || '新会话';
          if (current.messages === messages && current.title === title) return prev;
          const next = prev.slice();
          next[index] = Object.assign({}, current, { messages, title, updatedAt: Date.now() });
          return next;
        });
      }, [messages]);

      // Debounced persistence: token streaming must not write localStorage per chunk.
      useEffect(() => {
        const timer = setTimeout(() => saveChatStore(conversations, activeId), 500);
        return () => clearTimeout(timer);
      }, [conversations, activeId]);

      // Keep the three columns inside the available width: the side panes never
      // squeeze the conversation off-screen, and a narrow window shrinks them.
      useEffect(() => {
        const fit = () => {
          const el = rootRef.current;
          const width = (el && el.clientWidth) || window.innerWidth || 1200;
          // Only a shrinking window folds the tree away; growing back (or the user
          // re-opening it) must not be undone by the next resize tick.
          const firstFit = fittedWidthRef.current === 0;
          const shrinking = firstFit || width < fittedWidthRef.current;
          fittedWidthRef.current = width;
          setLayout((prev) => {
            const avail = Math.max(480, width - 24);
            const railLeft = prev.leftOpen ? 0 : 40;
            const railRight = prev.rightOpen ? 0 : 40;
            const middleMin = 560;
            const MIDDLE_FLOOR = 480; // 中间列表低于这个宽度就没法用，宁可把左树收起
            const NAV_RAIL = 52; // 左侧图标导航条
            const SPLITTERS = 16; // 左右两条拖拽分隔条
            let leftW = prev.leftOpen ? clamp(prev.leftW, LEFT_MIN_WIDTH, 560) : prev.leftW;
            let rightW = prev.rightOpen ? clamp(prev.rightW, 260, 640) : prev.rightW;
            const budget = avail - railLeft - railRight - middleMin;
            let leftOpen = prev.leftOpen;
            if (prev.leftOpen && prev.rightOpen && leftW + rightW > budget) {
              const over = leftW + rightW - budget;
              const shrinkRight = Math.min(over, Math.max(0, rightW - 260));
              rightW -= shrinkRight;
              const rest = over - shrinkRight;
              if (rest > 0) leftW = Math.max(LEFT_MIN_WIDTH, leftW - rest);
            } else if (prev.leftOpen && !prev.rightOpen && leftW > budget) {
              leftW = Math.max(LEFT_MIN_WIDTH, budget);
            } else if (!prev.leftOpen && prev.rightOpen && rightW > budget) {
              rightW = Math.max(260, budget);
            }
            // Even with every pane at its minimum the list column would drop under
            // MIDDLE_FLOOR: fold the tree away so the list keeps a usable width.
            const compactWidth = NAV_RAIL + LEFT_MIN_WIDTH + 260 + SPLITTERS + MIDDLE_FLOOR;
            const roomyWidth = NAV_RAIL + LEFT_DEFAULT_WIDTH + 260 + SPLITTERS + MIDDLE_FLOOR;
            if (width >= compactWidth) leftFoldSuppressedRef.current = false;
            if (leftOpen && shrinking && !leftFoldSuppressedRef.current) {
              const rightCol = prev.rightOpen ? rightW : 40;
              if (width - NAV_RAIL - leftW - rightCol - SPLITTERS < MIDDLE_FLOOR) leftOpen = false;
            } else if (!leftOpen && prev.leftAutoFolded && width >= roomyWidth) {
              // The fold was the window's doing, not the user's: give the tree back
              // once there is room for it at its default width again.
              leftOpen = true;
              leftW = Math.max(leftW, LEFT_DEFAULT_WIDTH);
            }
            const autoFolded = leftOpen ? false : prev.leftOpen ? true : prev.leftAutoFolded === true;
            if (leftOpen === prev.leftOpen && leftW === prev.leftW && rightW === prev.rightW && autoFolded === prev.leftAutoFolded) {
              return prev;
            }
            return Object.assign({}, prev, { leftOpen, leftW, rightW, leftAutoFolded: autoFolded });
          });
        };
        fit();
        const raf = requestAnimationFrame(fit);
        window.addEventListener('resize', fit);
        return () => {
          cancelAnimationFrame(raf);
          window.removeEventListener('resize', fit);
        };
      }, [chatMode]);

      useEffect(() => {
        busyRef.current = busy;
      }, [busy]);

      useEffect(() => {
        try {
          localStorage.setItem('dsh-zentao-tree-sort-v1', JSON.stringify(treeSort));
        } catch (error) {
          /* storage may be unavailable */
        }
      }, [treeSort]);

      useEffect(() => {
        startAssignmentPolling();
        return subscribeAssignments(() => {
          const next = {
            unread: assignmentStore.unread,
            events: assignmentStore.events,
            updatedAt: assignmentStore.updatedAt,
            disabled: assignmentStore.disabled,
          };
          setAssignEvents(next);
          // Ignore the empty pre-fetch store; the first real snapshot sets the baseline.
          if (!assignmentStore.loaded) return;
          if (assignNotifiedRef.current === null) {
            assignNotifiedRef.current = next.unread;
            return;
          }
          if (
            next.unread > assignNotifiedRef.current &&
            assignToastEnabled() &&
            next.events.length &&
            next.events[0].read !== true
          ) {
            setAssignToast(next.events[0]);
          }
          assignNotifiedRef.current = next.unread;
        });
      }, []);

      const readImageFile = (file) =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const result = String(reader.result || '');
            const comma = result.indexOf(',');
            resolve({
              name: file.name || '粘贴的图片',
              mimeType: file.type || 'image/png',
              data: comma >= 0 ? result.slice(comma + 1) : result,
              preview: result,
            });
          };
          reader.onerror = () => reject(new Error('读取图片失败'));
          reader.readAsDataURL(file);
        });

      const handleImagePaste = async (event) => {
        const items = event.clipboardData && event.clipboardData.items ? Array.from(event.clipboardData.items) : [];
        const files = items
          .filter((item) => item.kind === 'file' && item.type && item.type.indexOf('image/') === 0)
          .map((item) => item.getAsFile())
          .filter(Boolean)
          .slice(0, 4);
        if (!files.length) return;
        event.preventDefault();
        const limit = 4 - pendingImages.length;
        if (limit <= 0) {
          setActionError('最多一次粘贴 4 张图片');
          return;
        }
        const accepted = [];
        for (const file of files.slice(0, limit)) {
          if (file.size > 3 * 1024 * 1024) {
            setActionError('单张图片不能超过 3MB');
            continue;
          }
          try {
            accepted.push(await readImageFile(file));
          } catch (error) {
            setActionError(error.message);
          }
        }
        if (accepted.length) setPendingImages((prev) => prev.concat(accepted).slice(0, 4));
      };

      const removePendingImage = (index) => {
        setPendingImages((prev) => prev.filter((_, i) => i !== index));
      };

      const onDocumentSelected = async (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;
        if (file.size > 8 * 1024 * 1024) {
          setActionError('文件太大（上限 8MB）');
          return;
        }
        setDocBusy(true);
        try {
          const buffer = await file.arrayBuffer();
          const data = await api('/zentao/api/doc/parse', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ name: file.name, base64: bytesToBase64(new Uint8Array(buffer)) }),
          });
          if (!data.ok) throw new Error(data.error || '解析失败');
          send('', { type: 'quick', value: 'doc', docItems: data.items || [], docName: data.name || file.name });
        } catch (error) {
          setActionError('读取文档失败：' + error.message);
        } finally {
          setDocBusy(false);
        }
      };

      const copyMessageText = async (text, id) => {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
          } else {
            const area = document.createElement('textarea');
            area.value = text;
            area.setAttribute('readonly', 'readonly');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            document.execCommand('copy');
            area.remove();
          }
          setCopiedMsgId(id);
          if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = setTimeout(() => setCopiedMsgId(''), 1600);
        } catch (error) {
          setActionError('复制失败：' + error.message);
        }
      };

      const describeAssignment = (event) => {
        if (!event) return '';
        if (event.change === 'assigned') return '新指派给你';
        if (event.change === 'status') return '状态变为 ' + (event.statusText || '已更新');
        return '已移出我的列表';
      };

      const assignmentKindLabel = (event) =>
        event && event.kind === 'task' ? '任务' : event && event.kind === 'story' ? '需求' : 'BUG';

      // Assignment events carry the ZenTao detail URL. Keep a deterministic
      // fallback for older saved notifications that predate the URL field.
      const assignmentUrl = (event) => {
        const saved = String((event && event.url) || '').trim();
        if (/^https?:\/\//i.test(saved)) return saved;
        if (saved) return baseUrl + (saved.startsWith('/') ? saved : '/' + saved);
        const id = Number(event && event.itemId) || 0;
        if (!id) return '';
        if (event.kind === 'task') return baseUrl + `/task-view-${id}.html`;
        return baseUrl + (event.kind === 'story' ? `/story-view-${id}.html` : `/bug-view-${id}.html`);
      };

      const openAssignment = (event) => {
        markAssignmentsRead([event.id]);
        setAssignToast(null);
        setAssignMenuOpen(false);
      };

      useEffect(() => {
        if (!assignMenuOpen) return undefined;
        const onPointerDown = (event) => {
          const target = event.target;
          if (assignMenuRef.current && assignMenuRef.current.contains(target)) return;
          if (assignBellRef.current && assignBellRef.current.contains(target)) return;
          setAssignMenuOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setAssignMenuOpen(false);
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [assignMenuOpen]);

      useEffect(() => {
        if (!updateState.text) return undefined;
        const onPointerDown = (event) => {
          const target = event.target;
          if (updatePopRef.current && updatePopRef.current.contains(target)) return;
          if (updateBtnRef.current && updateBtnRef.current.contains(target)) return;
          setUpdateState((prev) => (prev.text ? Object.assign({}, prev, { text: '', available: '' }) : prev));
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setUpdateState((prev) => (prev.text ? Object.assign({}, prev, { text: '', available: '' }) : prev));
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [updateState.text]);

      const renderAssignMenu = () => {
        const list = assignEvents.events.slice(0, 40);
        return [
          h('div', { key: 'backdrop', className: 'zt-menu-backdrop', onClick: () => setAssignMenuOpen(false) }),
          h(
            'div',
            { key: 'menu', className: 'zt-assign-menu', ref: assignMenuRef },
            h(
              'div',
              { className: 'zt-assign-head' },
              h('span', null, '指派提醒' + (assignEvents.unread ? ' · ' + assignEvents.unread : '')),
              assignEvents.unread
                ? h('button', { className: 'zt-assign-text-btn', type: 'button', onClick: () => markAssignmentsRead(null) }, '全部已读')
                : null,
            ),
            h(
              'div',
              { className: 'zt-assign-list' },
              list.length
                ? list.map((event) =>
                    h(
                      'div',
                      { key: event.id, className: 'zt-assign-item' + (event.read ? ' zt-assign-item-read' : '') },
                      event.read ? null : h('span', { className: 'zt-assign-unread-dot' }),
                      h(
                        'a',
                        {
                          className: 'zt-assign-item-main',
                          href: assignmentUrl(event) || undefined,
                          target: '_blank',
                          rel: 'noreferrer noopener',
                          title: '在浏览器中打开禅道详情',
                          onClick: () => openAssignment(event),
                        },
                        h('span', { className: 'zt-assign-item-title' }, event.title || '（无标题）'),
                        h(
                          'span',
                          { className: 'zt-assign-item-meta' },
                          assignmentKindLabel(event) +
                            ' #' +
                            event.itemId +
                            ' · ' +
                            describeAssignment(event) +
                            (event.product ? ' · ' + event.product : ''),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'zt-assign-actions' },
                        h(
                          'button',
                          {
                            className: 'zt-icon-btn',
                            type: 'button',
                            title: '删除提醒',
                            'aria-label': '删除提醒',
                            onClick: () => dismissAssignments([event.id]),
                          },
                          h(GlyphIcon, { name: 'close', size: 16 }),
                        ),
                      ),
                    ),
                  )
                : h('div', { className: 'zt-assign-empty' }, '暂无指派提醒'),
            ),
            h(
              'div',
              { className: 'zt-assign-footer' },
              h('span', null, '新指派 / 状态变化'),
              h(
                'button',
                {
                  className: 'zt-switch' + (assignToastOn ? ' zt-switch-on' : ''),
                  type: 'button',
                  role: 'switch',
                  'aria-checked': assignToastOn ? 'true' : 'false',
                  title: assignToastOn ? '关闭弹窗提示' : '开启弹窗提示',
                  onClick: () => {
                    const next = !assignToastOn;
                    setAssignToastOn(next);
                    setAssignToastEnabled(next);
                  },
                },
                h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
              ),
            ),
          ),
        ];
      };

      const toggleTreeSort = (key) => {
        setTreeSort((prev) => (prev.key === key ? { key, dir: prev.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
      };

      useEffect(() => {
        if (searchOpen && searchInputRef.current) searchInputRef.current.focus();
      }, [searchOpen]);

      const closeSearch = () => {
        setSearchOpen(false);
        setFilter('');
      };

      const toggleOnlyMine = () => {
        setOnlyMine((prev) => {
          const next = !prev;
          try {
            localStorage.setItem('dsh-zentao-only-mine-v1', next ? '1' : '0');
          } catch (error) {
            /* storage unavailable */
          }
          return next;
        });
      };

      // When the DSH sidebar is collapsed the panel starts under the macOS
      // traffic lights; reserve that space in whichever header lands on the left.
      useEffect(() => {
        const el = rootRef.current;
        if (!el) return undefined;
        const update = () => {
          const rect = el.getBoundingClientRect();
          setLightsPad(isMac ? Math.max(0, 76 - rect.left) : 0);
          // DSH's AppFrame exposes data-sidebar-collapsed while the left
          // sidebar is collapsed; fall back to the panel position elsewhere.
          const shell = document.querySelector('[data-sidebar-collapsed]');
          setDshLeftCollapsed(shell ? true : isMac ? rect.left < 76 : rect.left < 8);
        };
        update();
        let observer = null;
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(update);
          observer.observe(el);
        }
        let mutation = null;
        if (typeof MutationObserver === 'function') {
          mutation = new MutationObserver(update);
          mutation.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-sidebar-collapsed'] });
        }
        window.addEventListener('resize', update);
        return () => {
          if (observer) observer.disconnect();
          if (mutation) mutation.disconnect();
          window.removeEventListener('resize', update);
        };
      }, [isMac]);

      const loadTree = useCallback(async (fresh = false) => {
        try {
          const data = await api('/zentao/api/tree' + (fresh ? '?fresh=1' : ''));
          const list = data.projects || [];
          setProjects(list);
          // Keep pinned labels in sync when a project is renamed.
          if (list.length) {
            const names = new Map(list.map((project) => [project.id, project.name]));
            setPinned((prev) => {
              let changed = false;
              const next = prev.map((item) => {
                const name = names.get(item.projectId);
                if (name && name !== item.projectName) {
                  changed = true;
                  return Object.assign({}, item, { projectName: name });
                }
                return item;
              });
              if (changed) savePinned(next);
              return changed ? next : prev;
            });
          }
          if (data.baseUrl) setBaseUrl(data.baseUrl);
          setTreeError('');
          const preferred = list.find((p) => p.name && p.name.indexOf('DSH') >= 0) || list[0];
          if (preferred) {
            setOpenProjects((prev) => (Object.keys(prev).length ? prev : { [preferred.id]: true }));
            setExecs((prev) => {
              if (prev[preferred.id]) return prev;
              api('/zentao/api/executions?projectId=' + preferred.id + (fresh ? '&fresh=1' : ''))
                .then((res) => setExecs((state) => Object.assign({}, state, { [preferred.id]: res.executions || [] })))
                .catch(() => setExecs((state) => Object.assign({}, state, { [preferred.id]: [] })));
              return prev;
            });
          }
        } catch (error) {
          setTreeError(error.message);
        }
      }, []);

      useEffect(() => {
        loadTree();
      }, [loadTree]);

      // 'native' hides the plugin's own chat column; the DeepSeek conversation
      // drives ZenTao through tools instead. Old hosts without /config keep the
      // previous three-pane behaviour.
      useEffect(() => {
        let alive = true;
        api('/zentao/api/config')
          .then((data) => {
            if (!alive) return;
            setChatMode(data && data.chatMode === 'custom' ? 'custom' : 'native');
            setMe({
              account: String((data && data.account) || ''),
              realname: String((data && data.realname) || ''),
            });
            const version = normalizePluginVersion(data && data.version);
            if (version) setPluginVersion(version);
          })
          .catch(() => {
            if (alive) setChatMode('custom');
          });
        return () => {
          alive = false;
        };
      }, []);

      const loadExecs = useCallback(async (projectId, fresh = false) => {
        setExecs((prev) => Object.assign({}, prev, { [projectId]: prev[projectId] || [] }));
        try {
          const data = await api('/zentao/api/executions?projectId=' + projectId + (fresh ? '&fresh=1' : ''));
          const executions = data.executions || [];
          setExecs((prev) => Object.assign({}, prev, { [projectId]: executions }));
          // Pinned iterations keep only a snapshot; refresh it after renames.
          if (executions.length) {
            const names = new Map(executions.map((execution) => [execution.id, execution.name]));
            setPinned((prev) => {
              let changed = false;
              const next = prev.map((item) => {
                if (item.projectId !== projectId) return item;
                const name = names.get(item.executionId);
                if (name && name !== item.executionName) {
                  changed = true;
                  return Object.assign({}, item, { executionName: name });
                }
                return item;
              });
              if (changed) savePinned(next);
              return changed ? next : prev;
            });
          }
        } catch (error) {
          setExecs((prev) => Object.assign({}, prev, { [projectId]: [] }));
        }
      }, []);

      // 只先拉「当前 tab」那一种，其余四种在后台补齐：
      // 22.x 单个接口 0.2–1s，原来一次并发 5 个再等全部完成，首屏自然慢。
      const loadItems = useCallback(async (executionId, fresh = false, focusType = '') => {
        if (itemsAbortRef.current) {
          itemsAbortRef.current.abort();
          itemsAbortRef.current = null;
        }
        if (!executionId) {
          itemsLoadSeqRef.current += 1;
          setItems({ story: [], bug: [], task: [], testtask: [], report: [] });
          setLoading(false);
          setListError('');
          return;
        }
        const seq = ++itemsLoadSeqRef.current;
        const controller = new AbortController();
        itemsAbortRef.current = controller;
        const types = ['story', 'bug', 'task', 'testtask', 'report'];
        const focus = types.includes(focusType) ? focusType : '';
        const suffix = '&executionId=' + executionId + (fresh ? '&fresh=1' : '');
        const isCurrent = () => seq === itemsLoadSeqRef.current;
        const fetchType = (type) => api('/zentao/api/items?type=' + type + suffix, { signal: controller.signal });
        setLoading(true);
        setListError('');
        try {
          if (focus) {
            const first = await fetchType(focus);
            if (!isCurrent()) return;
            const focusRows = (first && first.items) || [];
            setItems((prev) => Object.assign({}, prev, { [focus]: focusRows }));
            setLoading(false);
            const rest = types.filter((type) => type !== focus);
            Promise.all(rest.map((type) => fetchType(type).catch(() => null)))
              .then((results) => {
                if (!isCurrent()) return;
                const patch = {};
                rest.forEach((type, index) => {
                  const rows = results[index] && results[index].items;
                  if (Array.isArray(rows)) patch[type] = rows;
                });
                if (Object.keys(patch).length) setItems((prev) => Object.assign({}, prev, patch));
              })
              .catch(() => null);
            return;
          }
          const res = await Promise.all(types.map(fetchType));
          if (!isCurrent()) return;
          const next = { story: [], bug: [], task: [], testtask: [], report: [] };
          types.forEach((type, index) => {
            next[type] = (res[index] && res[index].items) || [];
          });
          setItems(next);
        } catch (error) {
          if (!isCurrent()) return;
          setListError(error.message);
        } finally {
          if (itemsAbortRef.current === controller) itemsAbortRef.current = null;
          if (isCurrent()) setLoading(false);
        }
      }, []);

      // 切 tab 时如果这一种还没拉过，就单独补拉（不再整批重取）。
      const itemsExecRef = useRef(0);
      const itemsLoadedRef = useRef({});
      useEffect(() => {
        const execId = Number(selection.executionId) || 0;
        if (!execId) return;
        if (itemsExecRef.current !== execId) {
          itemsExecRef.current = execId;
          itemsLoadedRef.current = {};
        }
        if (itemsLoadedRef.current[tab]) return;
        itemsLoadedRef.current[tab] = true;
        loadItems(execId, false, tab);
      }, [tab, selection.executionId, loadItems]);

      const loadDashboard = useCallback(async (fresh = false) => {
        if (dashboardBusyRef.current) return;
        if (fresh && Date.now() - dashboardFreshAtRef.current < 3000) return;
        if (fresh) dashboardFreshAtRef.current = Date.now();
        const seq = ++dashboardSeqRef.current;
        dashboardBusyRef.current = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45000);
        setDashboard((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const res = await api('/zentao/api/dashboard' + (fresh ? '?fresh=1' : '') + (fresh ? '' : '?t=' + Date.now()), {
            signal: controller.signal,
          });
          if (seq !== dashboardSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取仪表盘失败');
          setDashboard({ loading: false, error: '', data: res.dashboard });
          try {
            localStorage.setItem('dsh-zentao-dashboard-v1', JSON.stringify(res.dashboard));
          } catch (error) {
            /* ignore quota errors */
          }
        } catch (error) {
          if (seq === dashboardSeqRef.current) {
            const message = error && error.name === 'AbortError' ? '刷新超时，请检查禅道连接' : error.message;
            setDashboard((prev) => Object.assign({}, prev, { loading: false, error: message }));
          }
        } finally {
          clearTimeout(timer);
          if (seq === dashboardSeqRef.current) dashboardBusyRef.current = false;
        }
      }, []);

      // 高层管理才需要的团队概况：后端不是高层管理会直接回 isTop:false，成本极低。
      const loadBurn = useCallback(async (from, to) => {
        if (burnBusyRef.current) return;
        burnBusyRef.current = true;
        setBurnRange((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const res = await api('/zentao/api/burn?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
          if (!res || res.ok === false) throw new Error((res && res.error) || '读取趋势数据失败');
          setBurnRange((prev) => Object.assign({}, prev, { loading: false, error: '', data: res }));
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          setBurnRange((prev) =>
            Object.assign({}, prev, {
              loading: false,
              error: message,
            }),
          );
        } finally {
          burnBusyRef.current = false;
        }
      }, []);

      const loadTeamBrief = useCallback(async (fresh = false) => {
        if (briefBusyRef.current) return;
        const seq = ++briefSeqRef.current;
        briefBusyRef.current = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        setTeamBrief((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const res = await api('/zentao/api/team-brief' + (fresh ? '?fresh=1' : '?t=' + Date.now()), {
            signal: controller.signal,
          });
          if (seq !== briefSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取团队概况失败');
          const payload = Object.assign({}, res);
          delete payload.ok;
          delete payload.cached;
          // 旧宿主没有 todayDone（需要重启才带上）：这里用三份已有接口在本地补算今天的关闭/完成量
          if (payload.isTop && !payload.todayDone && payload.today) {
            const todayKey = payload.today;
            const stamp = '?t=' + Date.now();
            const [storyRes, bugRes, taskRes] = await Promise.all([
              api('/zentao/api/team-stories' + stamp).catch(() => null),
              api('/zentao/api/team-bugs' + stamp).catch(() => null),
              // 任务接口是分页的：只要「未关闭 + 已完成」，今天完成的都在这里
              api('/zentao/api/team-tasks?tab=open&status=__done__&page=1&pageSize=200' + '&t=' + Date.now()).catch(() => null),
            ]);
            const pick = (res2, key) => (res2 && res2.ok && Array.isArray(res2[key]) ? res2[key] : null);
            const stories = pick(storyRes, 'stories');
            const bugs = pick(bugRes, 'bugs');
            const tasks = pick(taskRes, 'rows');
            if (stories && bugs && tasks) {
              payload.todayDone = {
                from: todayKey,
                to: todayKey,
                storiesClosed: stories.filter((row) => (row.type || 'story') !== 'requirement' && row.closedDate === todayKey).length,
                bugsClosed: bugs.filter((row) => String(row.closedDate || row.resolvedDate || '') === todayKey).length,
                tasksDone: tasks.filter((row) => row.status === 'done' && row.resolvedDate === todayKey).length,
                created: {
                  stories: stories.filter((row) => (row.type || 'story') !== 'requirement' && row.openedDate === todayKey).length,
                  bugs: bugs.filter((row) => row.openedDate === todayKey).length,
                  tasks: tasks.filter((row) => row.openedDate === todayKey).length,
                },
                derived: true,
              };
            }
          }
          setTeamBrief({ loading: false, error: '', data: payload });
          try {
            localStorage.setItem('dsh-zentao-team-brief-v1', JSON.stringify(payload));
          } catch (error) {
            /* ignore quota errors */
          }
        } catch (error) {
          if (seq === briefSeqRef.current) {
            const message = error && error.name === 'AbortError' ? '超时，请检查禅道连接' : error.message;
            // 宿主还是旧版本（没重启）时没有这个接口，直接当作没有助理，别把报错摆到仪表盘上。
            if (/unknown endpoint|not found|404/i.test(String(message || ''))) {
              setTeamBrief({ loading: false, error: '', data: { isTop: false } });
            } else {
              setTeamBrief((prev) => Object.assign({}, prev, { loading: false, error: message }));
            }
          }
        } finally {
          clearTimeout(timer);
          if (seq === briefSeqRef.current) briefBusyRef.current = false;
        }
      }, []);

      const loadMyTasks = useCallback(async (fresh = false) => {
        const seq = myTasksSeqRef.current + 1;
        myTasksSeqRef.current = seq;
        setMyTasks((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          // 时间戳同时绕过浏览器 HTTP 缓存；fresh=1 让宿主跳过 60 秒缓存
          const res = await api('/zentao/api/my-tasks?fresh=' + (fresh ? '1' : '0') + '&t=' + Date.now());
          if (!res || !res.ok) throw new Error((res && res.error) || '读取我的任务失败');
          const tasks = decodeRowTitles(res.tasks || [], 'title')
            .filter((task) => !deletedTaskIdsRef.current.has(String(task.id)))
            .map((task) => {
            const override = taskOverridesRef.current.get(String(task.id));
            if (!override) return task;
            if (override.until < Date.now()) {
              taskOverridesRef.current.delete(String(task.id));
              return task;
            }
            return Object.assign({}, task, override.patch);
          });
          if (createdTaskRowsRef.current.size) {
            const present = new Set(tasks.map((task) => String(task.id)));
            for (const [id, row] of [...createdTaskRowsRef.current]) {
              if (present.has(id)) {
                createdTaskRowsRef.current.delete(id);
              } else if (deletedTaskIdsRef.current.has(id)) {
                createdTaskRowsRef.current.delete(id);
              } else {
                tasks.unshift(row);
              }
            }
          }
          if (seq !== myTasksSeqRef.current) return;
          setMyTasks({ loading: false, error: '', tasks });
          try {
            localStorage.setItem('dsh-zentao-my-tasks-v1', JSON.stringify({ at: Date.now(), tasks }));
          } catch (error) {
            /* 配额满就跳过快照 */
          }
        } catch (error) {
          if (seq !== myTasksSeqRef.current) return;
          setMyTasks((prev) => Object.assign({}, prev, { loading: false, error: error.message }));
        }
      }, []);

      useEffect(() => {
        // 进入插件就预热仪表盘和日历任务，即使用户先落在列表/全员任务页。
        if (!dashboard.data && !dashboard.loading) loadDashboard(false);
        if (!myTasks.loading && !myTasks.tasks.length) loadMyTasks(false);
        // 每次进入都拉一次：即使本地快照还是旧的 isTop:false，也能自己纠正回来。
        if (!briefPokedRef.current) {
          briefPokedRef.current = true;
          loadTeamBrief(false);
        }
      }, [dashboard.data, dashboard.loading, myTasks.loading, myTasks.tasks.length, loadDashboard, loadMyTasks, loadTeamBrief]);

      useEffect(() => {
        // 首页本周趋势图：进入首页且确认是管理层后加载一次。
        if (view !== 'dashboard') return;
        if (!teamBrief.data || teamBrief.data.isTop !== true) return;
        if (burnRange.data || burnRange.loading || burnRange.error) return;
        loadBurn(burnRange.from, burnRange.to);
      }, [view, teamBrief.data, burnRange.data, burnRange.loading, burnRange.error, burnRange.from, burnRange.to, loadBurn]);

      useEffect(() => {
        // 进入日历视图时缓存迭代列表，供「添加待办」按任务名称自动匹配
        if (view !== 'calendar' || quickIterations.length) return undefined;
        let alive = true;
        api('/zentao/api/iterations')
          .then((res) => {
            if (!alive || !res || !res.ok || !Array.isArray(res.iterations)) return;
            setQuickIterations(res.iterations);
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [view, quickIterations.length]);

      useEffect(() => {
        if (chatMode !== 'custom') return undefined;
        let alive = true;
        api('/zentao/api/models')
          .then((res) => {
            if (!alive || !res || !res.ok) return;
            setModelInfo({ models: Array.isArray(res.models) ? res.models : [], current: res.current || '' });
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [chatMode]);

      useEffect(() => {
        if (chatMode !== 'custom') return undefined;
        let alive = true;
        api('/zentao/api/update/check')
          .then((res) => {
            if (!alive || !res || !res.ok || !res.update) return;
            const info = res.update;
            if (!info.hasUpdate) return;
            setUpdateState((prev) =>
              Object.assign({}, prev, {
                checking: false,
                text: '发现新版本 v' + info.latest + '，可点击「检查更新」升级',
                tone: 'info',
                available: info.latest,
                latest: info.latest || '',
                current: info.current || '',
                notes: info.notes || '',
              }),
            );
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [chatMode]);

      const onImportUpdateSelected = (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;
        if (!/\.zip$/i.test(file.name || '')) {
          setUpdateState({ checking: false, text: '请选择 .zip 格式的更新包', tone: 'error', available: '' });
          return;
        }
        if (file.size > 30 * 1024 * 1024) {
          setUpdateState({ checking: false, text: '更新包不能超过 30MB', tone: 'error', available: '' });
          return;
        }
        setUpdateState({ checking: true, text: '正在导入 ' + file.name + '…', tone: '', available: '' });
        const reader = new FileReader();
        reader.onload = async () => {
          try {
            const result = String(reader.result || '');
            const comma = result.indexOf(',');
            const data = comma >= 0 ? result.slice(comma + 1) : result;
            const res = await api('/zentao/api/update/import', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ name: file.name, data }),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '导入更新包失败');
            setUpdateState({
              checking: false,
              text: '已更新到 v' + (res.version || '') + '，请重启 DeepSeek Harness 生效',
              tone: 'ok',
              available: '',
            });
          } catch (error) {
            setUpdateState({ checking: false, text: error.message, tone: 'error', available: '' });
          }
        };
        reader.onerror = () => setUpdateState({ checking: false, text: '读取更新包失败', tone: 'error', available: '' });
        reader.readAsDataURL(file);
      };

      const refreshModels = async () => {
        try {
          const res = await api('/zentao/api/models');
          if (res && res.ok) {
            setModelInfo({ models: Array.isArray(res.models) ? res.models : [], current: res.current || '' });
          }
        } catch (error) {
          /* selector is optional */
        }
      };

      const setChatModel = async (value) => {
        const previous = modelInfo.current;
        if (!value || value === previous) return;
        setModelInfo((prev) => Object.assign({}, prev, { current: value }));
        try {
          const res = await api('/zentao/api/settings', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ deepseekModel: value }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '切换模型失败');
        } catch (error) {
          setModelInfo((prev) => Object.assign({}, prev, { current: previous }));
          setActionError(error.message);
        }
      };

      const openSettings = async () => {
        setSyncSection('overview');
        setSettingsOpen(true);
        setSettingsTab('zentao');
        setSettingsError('');
        setSettingsLoading(true);
        try {
          const [res, models, caldavRes, feedRes] = await Promise.all([
            api('/zentao/api/settings'),
            api('/zentao/api/models').catch(() => null),
            api('/zentao/api/caldav-status').catch(() => null),
            api('/zentao/api/calendar-feed').catch(() => null),
          ]);
          if (!res || !res.ok) throw new Error((res && res.error) || '读取设置失败');
          const data = res.settings || {};
          setSettingsForm({
            baseUrl: data.baseUrl || '',
            account: data.account || '',
            password: '',
            deepseekApiKey: '',
            deepseekBaseUrl: data.deepseekBaseUrl || 'https://api.deepseek.com',
            deepseekModel: data.deepseekModel || 'deepseek-chat',
            defaultView: loadDefaultView(),
            calendarMode: loadCalendarMode(),
            assignmentWatch: data.assignmentWatch !== false,
            hasPassword: Boolean(data.hasPassword),
            hasDeepseekKey: Boolean(data.hasDeepseekKey),
            caldavSource: data.caldavSource === 'mac' ? 'mac' : 'caldav',
            localCalendars: (() => {
              const raw = data.localCalendars;
              if (Array.isArray(raw)) return JSON.stringify(raw);
              return typeof raw === 'string' ? raw : '[]';
            })(),
            caldavUrl: data.caldavUrl || '',
            caldavUser: data.caldavUser || '',
            caldavPassword: '',
            hasCaldavPassword: Boolean(data.hasCaldavPassword),
            caldavAuto: data.caldavAuto !== false,
            caldavDays: Number(data.caldavDays) || 14,
            caldavExecution: data.caldavExecution || '其他_001',
            caldavAccounts: data.caldavAccounts || '[]',
          });
          if (caldavRes && caldavRes.ok) setCaldavStatus(caldavRes);
          if (feedRes && feedRes.ok) setCalendarFeed(feedRes);
          if (models && models.ok) {
            setModelInfo({ models: Array.isArray(models.models) ? models.models : [], current: models.current || data.deepseekModel || '' });
          }
        } catch (error) {
          setSettingsError(error.message);
        } finally {
          setSettingsLoading(false);
        }
      };

      const saveSettingsForm = async () => {
        if (settingsSaving) return;
        setSettingsError('');
        if (!String(settingsForm.baseUrl || '').trim()) {
          setSettingsError('请填写禅道地址');
          return;
        }
        setSettingsSaving(true);
        try {
          const payload = {
            baseUrl: String(settingsForm.baseUrl || '').trim(),
            account: String(settingsForm.account || '').trim(),
            deepseekBaseUrl: String(settingsForm.deepseekBaseUrl || '').trim(),
            deepseekModel: String(settingsForm.deepseekModel || '').trim(),
          };
          payload.assignmentWatch = settingsForm.assignmentWatch !== false;
          payload.caldavSource = settingsForm.caldavSource === 'mac' ? 'mac' : 'caldav';
          payload.localCalendars = String(settingsForm.localCalendars || '[]');
          payload.caldavUrl = String(settingsForm.caldavUrl || '').trim();
          payload.caldavUser = String(settingsForm.caldavUser || '').trim();
          payload.caldavAuto = settingsForm.caldavAuto !== false;
          payload.caldavDays = Number(settingsForm.caldavDays) || 14;
          payload.caldavExecution = String(settingsForm.caldavExecution || '其他_001').trim();
          payload.caldavAccounts = String(settingsForm.caldavAccounts || '[]');
          if (settingsForm.caldavPassword) payload.caldavPassword = settingsForm.caldavPassword;
          if (settingsForm.password) payload.password = settingsForm.password;
          if (settingsForm.deepseekApiKey) payload.deepseekApiKey = settingsForm.deepseekApiKey;
          const res = await api('/zentao/api/settings', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify(payload),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '保存设置失败');
          saveDefaultView(settingsForm.defaultView || 'dashboard');
          saveCalendarMode(settingsForm.calendarMode || 'week');
          setSettingsOpen(false);
          await refreshModels();
          loadTree();
          if (selection.projectId) loadExecs(selection.projectId);
          if (selection.executionId) loadItems(selection.executionId, false, tab);
          loadDashboard(true);
          loadMyTasks(true);
        } catch (error) {
          setSettingsError(error.message);
        } finally {
          setSettingsSaving(false);
        }
      };

      const runCaldavTest = async () => {
        if (caldavBusy) return;
        setCaldavBusy('test');
        setCaldavMessage(null);
        try {
          const res = await api('/zentao/api/caldav-test', { method: 'POST' });
          if (!res || !res.ok) throw new Error((res && res.error) || '连接失败');
          setCaldavMessage({
            tone: 'ok',
            text: '连接成功：日历「' + (res.calendar || '') + '」，未来 7 天有 ' + res.upcoming + ' 条日程' + (res.sample && res.sample.length ? '（' + res.sample.join('；') + '）' : ''),
          });
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: error.message });
        } finally {
          setCaldavBusy('');
        }
      };

      const runCaldavAccountTest = async (account, accountId) => {
        if (caldavBusy) return;
        setCaldavBusy('test');
        setCaldavMessage(null);
        try {
          const res = await api('/zentao/api/caldav-test', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            // 顺带把表单里的账户一起发过去：没保存也能测。
            body: JSON.stringify({ accountId, account: account || null }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '连接失败');
          setCaldavMessage({
            tone: 'ok',
            text: '连接成功：日历「' + (res.calendar || '') + '」，未来 7 天有 ' + (res.upcoming || 0) + ' 条日程',
          });
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: '连接失败：' + (error && error.message ? error.message : error) });
        } finally {
          setCaldavBusy('');
        }
      };
      const runCaldavSync = async () => {
        if (caldavBusy) return;
        setCaldavBusy('sync');
        setCaldavMessage(null);
        try {
          const res = await api('/zentao/api/caldav-sync', { method: 'POST' });
          if (!res || !res.ok) throw new Error((res && res.error) || '同步失败');
          setCaldavMessage({
            tone: res.failed && res.failed.length ? 'error' : 'ok',
            text:
              '同步完成：新建 ' + res.created + ' 个任务，更新 ' + res.updated + ' 个，跳过 ' + res.skipped + ' 个' +
              (res.failed && res.failed.length ? '；失败 ' + res.failed.length + ' 个：' + res.failed.slice(0, 3).join('；') : ''),
          });
          const status = await api('/zentao/api/caldav-status').catch(() => null);
          if (status && status.ok) setCaldavStatus(status);
          loadMyTasks(true);
          loadDashboard(true);
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: error.message });
        } finally {
          setCaldavBusy('');
        }
      };

      const loadLocalCalendars = async () => {
        if (localCalBusy) return;
        setLocalCalBusy(true);
        setCaldavMessage(null);
        try {
          const res = await api('/zentao/api/local-calendars');
          if (!res || !res.ok) throw new Error((res && res.error) || '读取本机日历失败');
          const list = Array.isArray(res.calendars) ? res.calendars : [];
          setLocalCalendars(list);
          setCaldavMessage({ tone: 'ok', text: '读到 ' + list.length + ' 个本机日历，勾选要同步的那些。' });
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: error.message });
        } finally {
          setLocalCalBusy(false);
        }
      };

      const copyCalendarFeed = async () => {
        const url = calendarFeed && calendarFeed.webcalUrl;
        if (!url) return;
        try {
          await navigator.clipboard.writeText(url);
          setCaldavMessage({ tone: 'ok', text: '订阅地址已复制，去系统日历里「文件 → 新建日历订阅」粘贴。' });
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: '复制失败，请手动选中地址复制。' });
        }
      };

      const regenerateCalendarFeed = async () => {
        try {
          const res = await api('/zentao/api/calendar-feed/regenerate', { method: 'POST' });
          if (res && res.ok) {
            setCalendarFeed(res);
            setCaldavMessage({ tone: 'ok', text: '已生成新的订阅地址，旧地址立即失效。' });
          }
        } catch (error) {
          setCaldavMessage({ tone: 'error', text: error.message });
        }
      };

      useEffect(() => {
        const dialog = settingsDialogRef.current;
        if (!dialog) return;
        if (settingsOpen && !dialog.open) {
          try {
            dialog.showModal();
          } catch (error) {
            /* already open */
          }
        }
        if (!settingsOpen && dialog.open) dialog.close();
      }, [settingsOpen]);

      // 真正执行下载 + 覆盖安装（用户手动触发）
      const applyLatestUpdate = async (info) => {
        setUpdateState({
          checking: false,
          text: '正在下载并安装 v' + (info.latest || '') + '…',
          tone: 'info',
          available: info.latest || '',
          latest: info.latest || '',
          current: info.current || '',
          notes: info.notes || '',
          applying: true,
          ready: '',
        });
        try {
          const applied = await api('/zentao/api/update/apply', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: '{}',
          });
          if (!applied || !applied.ok) throw new Error((applied && applied.error) || '自动更新失败');
          if (applied.upToDate) {
            setUpdateState({ checking: false, text: '当前已是最新版本', tone: 'ok', available: '', latest: '', current: '', notes: '', applying: false, ready: '' });
            return;
          }
          setUpdateState({
            checking: false,
            text: '已更新到 v' + (applied.version || info.latest) + '，请重启 DeepSeek Harness 生效',
            tone: 'ok',
            available: '',
              latest: applied.version || info.latest || '',
            current: info.current || '',
            notes: info.notes || '',
            applying: false,
            ready: applied.version || info.latest || '',
          });
        } catch (error) {
          setUpdateState({
            checking: false,
            text: error.message || '更新失败',
            tone: 'error',
            available: info.latest || '',
              latest: info.latest || '',
            current: info.current || '',
            notes: info.notes || '',
            applying: false,
            ready: '',
          });
        }
      };

      const checkForUpdates = async () => {
        if (updateState.checking || updateState.applying) return;
        setUpdateState({ checking: true, text: '正在检查更新…', tone: '', available: '', latest: '', current: '', notes: '', applying: false, ready: '' });
        try {
          const res = await api('/zentao/api/update/check');
          if (!res || !res.ok) throw new Error((res && res.error) || '检查更新失败');
          const info = res.update || {};
          if (!info.hasUpdate) {
            setUpdateState({ checking: false, text: '当前已是最新版本 v' + (info.current || ''), tone: 'ok', available: '', latest: '', current: '', notes: '', applying: false, ready: '' });
            return;
          }
          setUpdateState({ checking: false, text: '发现新版本 v' + info.latest + '，正在自动更新…', tone: 'info', available: info.latest, latest: info.latest || '', current: info.current || '', notes: info.notes || '', applying: true, ready: '' });
          await applyLatestUpdate(info);
        } catch (error) {
          setUpdateState({ checking: false, text: error.message, tone: 'error', available: '', latest: '', current: '', notes: '', applying: false, ready: '' });
        }
      };

      useEffect(() => {
        if (!taskModal) return undefined;
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
          document.body.style.overflow = previous;
        };
      }, [taskModal]);

      useEffect(() => {
        const dialog = modalDialogRef.current;
        if (!dialog) return;
        if (taskModal && !dialog.open) {
          try {
            dialog.showModal();
          } catch (error) {
            /* already open */
          }
        }
        if (!taskModal && dialog.open) dialog.close();
      }, [taskModal]);

      const taskOverridesRef = useRef(new Map());
      const patchLocalTask = (taskId, patch) => {
        // 记录本地覆盖：服务端缓存可能还是旧值，60 秒内不覆盖回去。
        taskOverridesRef.current.set(String(taskId), { patch, until: Date.now() + 60 * 1000 });
        setMyTasks((prev) => {
          const tasks = (prev.tasks || []).map((item) =>
            String(item.id) === String(taskId) ? Object.assign({}, item, patch) : item,
          );
          // 同步写回本地快照：刷新页面后勾选状态也不会回退。
          try {
            localStorage.setItem('dsh-zentao-my-tasks-v1', JSON.stringify({ at: Date.now(), tasks }));
          } catch (error) {
            /* 配额满就跳过快照 */
          }
          return Object.assign({}, prev, { tasks });
        });
      };

      const completeTask = async (task) => {
        if (!task || task.done || completingTasks.includes(task.id)) return;
        // 乐观更新：先把界面标记成完成（日历/列表立刻变），再等禅道回执；
        // 失败再回滚。原先要等接口 + 全量刷新，才有「点完好久不刷新」。
        patchLocalTask(task.id, { done: true, status: 'done', statusText: '已完成' });
        setCompletingTasks((prev) => prev.concat([task.id]));
        try {
          const res = await api('/zentao/api/task-status', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: task.id, statusKey: 'done' }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '完成任务失败');
          loadMyTasks(false);
          loadDashboard(false);
          if (selection.executionId) loadItems(selection.executionId, false, tab);
          if (dayTaskId && String(dayTaskId) === String(task.id)) refreshDayTaskDetail(task.id);
        } catch (error) {
          patchLocalTask(task.id, { done: false, status: task.status || 'wait', statusText: task.statusText || '未开始' });
          setActionError(error.message);
        } finally {
          setCompletingTasks((prev) => prev.filter((id) => id !== task.id));
        }
      };

      const commitDayTaskTitle = async () => {
        const edit = dayTitleEdit;
        if (!edit || edit.saving) return;
        const nextName = String(edit.value || '').trim();
        const task = (myTasks.tasks || []).find((item) => String(item.id) === String(edit.id));
        if (!nextName || (task && nextName === String(task.title || ''))) {
          setDayTitleEdit(null);
          return;
        }
        setDayTitleEdit(Object.assign({}, edit, { saving: true }));
        const res = await api('/zentao/api/task-rename', {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify({ id: edit.id, name: nextName }),
        }).catch((error) => ({ ok: false, error: error.message }));
        if (!res || !res.ok) {
          setActionError((res && res.error) || '修改任务名称失败');
          setDayTitleEdit(null);
          loadMyTasks(true);
          return;
        }
        setMyTasks((prev) =>
          Object.assign({}, prev, {
            tasks: (prev.tasks || []).map((item) => (String(item.id) === String(edit.id) ? Object.assign({}, item, { title: nextName }) : item)),
          }),
        );
        setDayTitleEdit(null);
        loadMyTasks(true);
        loadDashboard(true);
        if (selection.executionId) loadItems(selection.executionId, true);
        if (dayTaskId && String(dayTaskId) === String(edit.id)) refreshDayTaskDetail(edit.id);
      };

      // 已完成的任务点前面的复选框 → 回到「进行中」
      const reopenTask = async (task) => {
        if (!task || completingTasks.includes(task.id)) return;
        patchLocalTask(task.id, { done: false, status: 'doing', statusText: '进行中' });
        setCompletingTasks((prev) => prev.concat([task.id]));
        try {
          const res = await api('/zentao/api/task-status', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: task.id, statusKey: 'doing' }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '修改任务状态失败');
          loadMyTasks(false);
          loadDashboard(false);
          if (selection.executionId) loadItems(selection.executionId, false, tab);
          if (dayTaskId && String(dayTaskId) === String(task.id)) refreshDayTaskDetail(task.id);
        } catch (error) {
          patchLocalTask(task.id, { done: true, status: 'done', statusText: '已完成' });
          setActionError(error.message);
        } finally {
          setCompletingTasks((prev) => prev.filter((id) => id !== task.id));
        }
      };

      const calendarStatusOptions = [
        { value: 'wait', label: '未开始' },
        { value: 'doing', label: '进行中' },
        { value: 'done', label: '已完成' },
        { value: 'pause', label: '已暂停' },
        { value: 'cancel', label: '已取消' },
        { value: 'closed', label: '已关闭' },
      ];
      const openTaskIterPicker = (task) => {
        if (!task) return;
        setTaskIterPicker({ task, loading: true, error: '', keyword: '', rows: [], busy: false });
        api('/zentao/api/execution-picker')
          .then((data) => {
            if (!data || !data.ok) throw new Error((data && data.error) || '读取迭代列表失败');
            setTaskIterPicker((prev) =>
              prev && prev.task && String(prev.task.id) === String(task.id)
                ? Object.assign({}, prev, { rows: data.executions || [], loading: false })
                : prev,
            );
          })
          .catch((error) => {
            // 宿主还没重启时没有 execution-picker，退回原有的候选接口
            if (!/404|not found/i.test(error && error.message ? error.message : '')) {
              setTaskIterPicker((prev) => (prev ? Object.assign({}, prev, { loading: false, error: error.message }) : prev));
              return;
            }
            api('/zentao/api/task-execution-options?id=' + task.id)
              .then((data) => {
                if (!data || !data.ok) throw new Error((data && data.error) || '读取迭代列表失败');
                const rows = (data.options || []).map((option) => ({
                  id: Number(option.value != null ? option.value : option.id),
                  name: option.label || '',
                  status: '',
                  statusText: '',
                  projectName: '',
                }));
                setTaskIterPicker((prev) =>
                  prev && prev.task && String(prev.task.id) === String(task.id)
                    ? Object.assign({}, prev, { rows, loading: false })
                    : prev,
                );
              })
              .catch((fallbackError) => {
                setTaskIterPicker((prev) => (prev ? Object.assign({}, prev, { loading: false, error: fallbackError.message }) : prev));
              });
          });
      };

      const applyTaskIterPicker = async (row) => {
        const picker = taskIterPicker;
        if (!picker || picker.busy || !row) return;
        setTaskIterPicker(Object.assign({}, picker, { busy: true, error: '' }));
        try {
          const result = await api('/zentao/api/task-execution', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: picker.task.id, executionId: Number(row.id) }),
          });
          if (!result || !result.ok) throw new Error((result && result.error) || '调整迭代失败');
          setTaskIterPicker(null);
          setCalendarTaskMenu(null);
          setActionError('已把「' + (picker.task.title || '') + '」改到 ' + (row.name || ''));
          loadMyTasks(true);
          loadDashboard(true);
          if (dayTaskId && String(dayTaskId) === String(picker.task.id)) refreshDayTaskDetail(picker.task.id);
        } catch (error) {
          setTaskIterPicker((prev) => (prev ? Object.assign({}, prev, { busy: false, error: error.message }) : prev));
        }
      };

      const calendarSubmenuTitle = (kind) => {
        if (kind === 'assignee') return '修改指派人';
        if (kind === 'execution') return '修改迭代';
        return '修改任务状态';
      };

      const openCalendarSubmenu = (kind, event, task, dateKey) => {
        if (!task) return;
        event.preventDefault();
        event.stopPropagation();
        const width = 220;
        const height = 330;
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        // 作为「修改任务状态」的右侧子菜单：贴着菜单项右缘展开，右侧放不下就翻到左侧
        const target = event.currentTarget;
        const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
        const gap = 6;
        let x = rect ? rect.right + gap : event.clientX;
        if (rect && x + width > viewportW - 8) x = Math.max(8, rect.left - width - gap);
        let y = rect ? rect.top - 6 : event.clientY;
        if (rect && y + height > viewportH - 8) y = Math.max(8, viewportH - height - 8);
        const currentOf = (() => {
          if (kind === 'assignee') return task.assignedToAccount || task.assignedTo || '';
          if (kind === 'execution') return String(task.execution || task.executionId || '');
          return task.status;
        })();
        setCalendarStatusMenu({
          kind,
          task,
          dateKey,
          submenu: Boolean(rect),
          x: Math.min(Math.max(8, x), Math.max(8, viewportW - width - 8)),
          y: Math.min(Math.max(8, y), Math.max(8, viewportH - height - 8)),
          options: [],
          current: currentOf,
          loading: true,
          busy: false,
          error: '',
        });
        const loadOptions = () => {
          if (kind === 'assignee') {
            return api('/zentao/api/task-assign-options?id=' + task.id).then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取可选指派人失败');
              const users = Array.isArray(data.users) ? data.users : [];
              return {
                options: users.map((user) => ({ value: user.value != null ? user.value : user.account, label: user.label || user.value || user.account })),
                current: task.assignedToAccount || '',
              };
            });
          }
          if (kind === 'execution') {
            return api('/zentao/api/task-execution-options?id=' + task.id).then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取可选迭代失败');
              const options = Array.isArray(data.options) ? data.options : [];
              return {
                options: options.map((option) => ({
                  value: String(option.value != null ? option.value : option.id),
                  label: option.label || String(option.value != null ? option.value : ''),
                })),
                current: String(data.current != null ? data.current : task.execution || task.executionId || ''),
              };
            });
          }
          return api('/zentao/api/task-status-options?id=' + task.id).then((data) => {
            if (!data || !data.ok) throw new Error((data && data.error) || '读取任务状态失败');
            const options = Array.isArray(data.options) && data.options.length ? data.options : calendarStatusOptions;
            return { options: options.map((option) => ({ value: option.key, label: option.label })), current: data.current || task.status };
          });
        };
        loadOptions()
          .then((data) => {
            setCalendarStatusMenu((prev) =>
              prev && String(prev.task.id) === String(task.id) && prev.kind === kind
                ? Object.assign({}, prev, { options: data.options, current: data.current, loading: false })
                : prev,
            );
          })
          .catch((error) => {
            setCalendarStatusMenu((prev) =>
              prev && String(prev.task.id) === String(task.id) && prev.kind === kind
                ? Object.assign({}, prev, {
                    options: kind === 'status' ? calendarStatusOptions : [],
                    loading: false,
                    error: error.message,
                  })
                : prev,
            );
          });
      };

      const openCalendarTaskMenu = (event, task, dateKey) => {
        if (!task) return;
        event.preventDefault();
        event.stopPropagation();
        setCellEditor(null);
        setCalendarStatusMenu(null);
        const width = 210;
        const height = 248;
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        setCalendarTaskMenu({
          task,
          dateKey,
          x: Math.min(event.clientX, Math.max(8, viewportW - width - 8)),
          y: Math.min(event.clientY, Math.max(8, viewportH - height - 8)),
        });
      };

      const openCalendarTaskAction = (action, event) => {
        const menu = calendarTaskMenu;
        if (!menu) return;
        event.preventDefault();
        event.stopPropagation();
        setCalendarTaskMenu(null);
        const rect = { left: menu.x, top: menu.y - 6, right: menu.x + 200, bottom: menu.y };
        const anchorEvent = {
          clientX: menu.x,
          clientY: menu.y,
          preventDefault() {},
          stopPropagation() {},
          currentTarget: { getBoundingClientRect: () => rect },
        };
        if (action === 'execution') {
          setCalendarTaskMenu(null);
          openTaskIterPicker(menu.task);
          return;
        }
        if (['status', 'assignee'].indexOf(action) >= 0) {
          openCalendarSubmenu(action, anchorEvent, menu.task, menu.dateKey);
          return;
        }
        if (action === 'delete') {
          setCalendarTaskMenu(null);
          setCalendarStatusMenu(null);
          setTaskDeleteConfirm({ task: menu.task, busy: false, error: '' });
          return;
        }
        const field = action === 'deadline' ? 'deadline' : action === 'assignee' ? 'assignee' : 'execution';
        openCellEditor(
          Object.assign({ type: 'task' }, menu.task, {
            assignedTo: menu.task.assignedTo || '',
            executionName: menu.task.executionName || '',
          }),
          field,
          anchorEvent,
        );
      };

      const confirmTaskDelete = async () => {
        const pending = taskDeleteConfirm;
        if (!pending || pending.busy) return;
        setTaskDeleteConfirm(Object.assign({}, pending, { busy: true, error: '' }));
        try {
          const result = await apiCreate('/zentao/api/task-delete', { id: pending.task.id });
          if (!result || !result.ok) throw new Error((result && result.error) || '任务删除失败');
          setTaskDeleteConfirm(null);
          deletedTaskIdsRef.current.add(String(pending.task.id));
          setActionError('已删除任务「' + (pending.task.title || '') + '」');
          setMyTasks((prev) =>
            prev ? Object.assign({}, prev, { tasks: (prev.tasks || []).filter((item) => String(item.id) !== String(pending.task.id)) }) : prev,
          );
          if (dayTaskId && String(dayTaskId) === String(pending.task.id)) setDayTaskId(null);
          await loadMyTasks(true);
          if (view === 'team') {
            teamFreshAtRef.current = 0;
            await loadTeamTasks(true, { tab: teamTab, filters: teamFilters, sort: teamSort, page: teamPage, pageSize: teamPageSize });
          }
        } catch (error) {
          const raw = error && error.message ? error.message : '任务删除失败';
          const message = /abort/i.test(raw)
            ? '请求被中断（禅道响应慢或连接被重置），已自动重试仍失败；请再点一次「删除」'
            : raw;
          setTaskDeleteConfirm(Object.assign({}, pending, { busy: false, error: message }));
        }
      };

      const applyCalendarSubmenuOption = async (option) => {
        const menu = calendarStatusMenu;
        if (!menu || menu.busy) return;
        const kind = menu.kind || 'status';
        setCalendarStatusMenu(Object.assign({}, menu, { busy: true, error: '' }));
        try {
          if (kind === 'assignee') {
            const result = await api('/zentao/api/task-assignee', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: menu.task.id, assignedTo: option.value }),
            });
            if (!result || !result.ok) throw new Error((result && result.error) || '调整指派人失败');
            setMyTasks((prev) =>
              Object.assign({}, prev, {
                tasks: (prev.tasks || []).map((item) =>
                  String(item.id) === String(menu.task.id)
                    ? Object.assign({}, item, { assignedTo: option.label, assignedToAccount: option.value })
                    : item,
                ),
              }),
            );
            setCalendarStatusMenu(null);
            setCalendarTaskMenu(null);
            loadMyTasks(true);
            loadDashboard(true);
            if (dayTaskId && String(dayTaskId) === String(menu.task.id)) refreshDayTaskDetail(menu.task.id);
            return;
          }
          if (kind === 'execution') {
            const result = await api('/zentao/api/task-execution', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: menu.task.id, executionId: Number(option.value) }),
            });
            if (!result || !result.ok) throw new Error((result && result.error) || '调整迭代失败');
            setCalendarStatusMenu(null);
            setCalendarTaskMenu(null);
            loadMyTasks(true);
            loadDashboard(true);
            if (dayTaskId && String(dayTaskId) === String(menu.task.id)) refreshDayTaskDetail(menu.task.id);
            return;
          }
          const result = await api('/zentao/api/task-status', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: menu.task.id, statusKey: option.value }),
          });
          if (!result || !result.ok) throw new Error((result && result.error) || '任务状态修改失败');
          const nextStatus = option.value;
          const nextStatusText = option.label || nextStatus;
          setMyTasks((prev) =>
            Object.assign({}, prev, {
              tasks: (prev.tasks || []).map((item) =>
                String(item.id) === String(menu.task.id)
                  ? Object.assign({}, item, {
                      status: nextStatus,
                      statusText: nextStatusText,
                      done: nextStatus === 'done',
                    })
                  : item,
              ),
            }),
          );
          setCalendarStatusMenu(null);
          setCalendarTaskMenu(null);
          loadMyTasks(true);
          loadDashboard(true);
          if (selection.executionId) loadItems(selection.executionId, true);
          if (dayTaskId && String(dayTaskId) === String(menu.task.id)) refreshDayTaskDetail(menu.task.id);
        } catch (error) {
          setCalendarStatusMenu((prev) =>
            prev && String(prev.task.id) === String(menu.task.id)
              ? Object.assign({}, prev, { busy: false, error: error.message })
              : prev,
          );
        }
      };

      const fetchDayTaskPayload = async (taskId) => {
        const [detailRes, assignRes, executionRes, subtaskRes] = await Promise.all([
          api('/zentao/api/task-detail?id=' + taskId),
          api('/zentao/api/task-assign-options?id=' + taskId).catch(() => null),
          api('/zentao/api/task-execution-options?id=' + taskId).catch(() => null),
          api('/zentao/api/task-subtasks?id=' + taskId).catch(() => null),
        ]);
        if (!detailRes || !detailRes.ok) throw new Error((detailRes && detailRes.error) || '读取任务详情失败');
        const task = detailRes.task || {};
        return {
          task,
          users: (assignRes && assignRes.ok && Array.isArray(assignRes.users)) ? assignRes.users : [],
          iterations: (executionRes && executionRes.ok && Array.isArray(executionRes.options)) ? executionRes.options : [],
          subtasks: (subtaskRes && subtaskRes.ok && Array.isArray(subtaskRes.tasks)) ? subtaskRes.tasks : [],
        };
      };

      // 同一任务短时间内重复点开直接用上次结果（悬浮预取也塞这里）
      const dayDetailCacheRef = useRef(new Map());
      const rememberDayPayload = (taskId, payload) => {
        dayDetailCacheRef.current.set(String(taskId), { at: Date.now(), payload });
      };
      const cachedDayPayload = (taskId) => {
        const hit = dayDetailCacheRef.current.get(String(taskId));
        return hit && Date.now() - hit.at < 120000 ? hit.payload : null;
      };

      const loadDayTaskDetail = async (taskId, seedTask, options = {}) => {
        if (!taskId) {
          setDayTaskId(null);
          setDayDetail(null);
          return;
        }
        setDayTaskId(taskId);
        const cached = options.prefetched || cachedDayPayload(taskId);
        setDayDetail((prev) => {
          if (cached) {
            return {
              loading: false,
              error: '',
              busy: '',
              message: '',
              task: cached.task,
              users: cached.users,
              iterations: cached.iterations,
              descDraft: cached.task.descText || '',
              subtasks: cached.subtasks,
              subtaskDraft: '',
              subtaskError: '',
            };
          }
          if (prev && prev.task && String(prev.task.id) === String(taskId)) {
            return Object.assign({}, prev, { loading: false });
          }
          return {
            loading: true,
            error: '',
            busy: '',
            message: '',
            task: seedTask || null,
            users: [],
            iterations: [],
            descDraft: '',
            subtasks: [],
            subtaskDraft: '',
            subtaskError: '',
          };
        });
        try {
          const payload = await fetchDayTaskPayload(taskId);
          rememberDayPayload(taskId, payload);
          setDayDetail((prev) => {
            if (!prev) return prev;
            if (prev.task && prev.task.id && String(prev.task.id) !== String(taskId)) return prev;
            // 背景刷新不要覆盖用户正在编辑的输入
            const keepDraft = prev.loading === false && prev.descDraft !== (prev.task && prev.task.descText) ? prev.descDraft : payload.task.descText || '';
            return {
              loading: false,
              error: '',
              busy: '',
              message: '',
              task: payload.task,
              users: payload.users,
              iterations: payload.iterations,
              descDraft: keepDraft,
              subtasks: payload.subtasks,
              subtaskDraft: '',
              subtaskError: '',
            };
          });
        } catch (error) {
          setDayDetail((prev) =>
            prev ? Object.assign({}, prev, { loading: false, error: error.message }) : prev,
          );
        }
      };

      // 悬浮预取：鼠标停在任务块上就先把详情取回来，点开时几乎无等待
      const prefetchDayDetail = (taskId) => {
        if (!taskId || cachedDayPayload(taskId)) return;
        fetchDayTaskPayload(taskId)
          .then((payload) => rememberDayPayload(taskId, payload))
          .catch(() => null);
      };

      const reloadDaySubtasks = async (taskId) => {
        const res = await api('/zentao/api/task-subtasks?id=' + taskId).catch(() => null);
        if (res && res.ok) {
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtasks: Array.isArray(res.tasks) ? res.tasks : [] }) : prev));
        }
      };

      const addDaySubtask = async () => {
        if (!dayDetail || !dayDetail.task) return;
        const name = String(dayDetail.subtaskDraft || '').trim();
        if (!name) {
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtaskError: '先输入子任务名称' }) : prev));
          return;
        }
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'subtask', subtaskError: '' }) : prev));
        const res = await api('/zentao/api/subtask-create', {
          method: 'POST',
          body: JSON.stringify({ taskId: dayDetail.task.id, name }),
        }).catch((error) => ({ ok: false, error: error.message }));
        if (!res || !res.ok) {
          setDayDetail((prev) =>
            prev ? Object.assign({}, prev, { busy: '', subtaskError: (res && res.error) || '添加子任务失败' }) : prev,
          );
          return;
        }
        await reloadDaySubtasks(dayDetail.task.id);
        if (res.standalone) {
          // 父任务已有消耗/已完成时禅道不允许挂子任务，宿主已建成同迭代独立任务：提示并刷新日历
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', subtaskDraft: '', subtaskError: '', subtaskNote: res.note || '' }) : prev));
          loadMyTasks(true).catch(() => null);
          return;
        }
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', subtaskDraft: '', subtaskError: '', subtaskNote: '' }) : prev));
      };

      const startDaySubtaskEdit = (subtask) => {
        setDayDetail((prev) =>
          prev
            ? Object.assign({}, prev, { subtaskEditing: subtask.id, subtaskEditValue: subtask.name || '', subtaskError: '' })
            : prev,
        );
      };

      const cancelDaySubtaskEdit = () => {
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtaskEditing: 0, subtaskEditValue: '' }) : prev));
      };

      const commitDaySubtask = async (subtask) => {
        if (!dayDetail || !dayDetail.task) return;
        if (dayDetail.subtaskEditing !== subtask.id) return;
        const name = String(dayDetail.subtaskEditValue || '').trim();
        if (!name || name === subtask.name) {
          cancelDaySubtaskEdit();
          return;
        }
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'subtask', subtaskError: '' }) : prev));
        const res = await api('/zentao/api/subtask-update', {
          method: 'POST',
          body: JSON.stringify({ id: subtask.id, name }),
        }).catch((error) => ({ ok: false, error: error.message }));
        if (!res || !res.ok) {
          setDayDetail((prev) =>
            prev
              ? Object.assign({}, prev, { busy: '', subtaskError: (res && res.error) || '修改子任务失败' })
              : prev,
          );
          return;
        }
        await reloadDaySubtasks(dayDetail.task.id);
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', subtaskEditing: 0, subtaskEditValue: '' }) : prev));
      };

      const toggleDaySubtask = async (subtask) => {
        if (!dayDetail) return;
        if (dayDetail.subtaskBusyId === subtask.id) return;
        const parentTaskId = (dayDetail.task && dayDetail.task.id) || dayTaskId;
        const wasDone = subtask.status === 'done' || subtask.status === 'closed';
        const nextDone = !wasDone;
        const patchRow = (prev, status, statusText) =>
          Object.assign({}, prev, {
            subtasks: (prev.subtasks || []).map((item) =>
              item.id === subtask.id ? Object.assign({}, item, { status, statusText }) : item,
            ),
          });
        // 乐观更新：先勾上/取消，接口失败再回滚并把错误显示出来
        setDayDetail((prev) =>
          prev ? Object.assign(patchRow(prev, nextDone ? 'done' : 'wait', nextDone ? '已完成' : '未开始'), { subtaskBusyId: subtask.id, subtaskError: '' }) : prev,
        );
        const res = await api('/zentao/api/subtask-done', {
          method: 'POST',
          body: JSON.stringify({ id: subtask.id, done: nextDone, estimate: subtask.estimate }),
        }).catch((error) => ({ ok: false, error: error.message }));
        if (!res || !res.ok) {
          setDayDetail((prev) =>
            prev
              ? Object.assign(patchRow(prev, wasDone ? 'done' : 'wait', wasDone ? '已完成' : '未开始'), {
                  subtaskBusyId: 0,
                  subtaskError: (res && res.error) || '更新子任务状态失败',
                })
              : prev,
          );
          return;
        }
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtaskBusyId: 0 }) : prev));
        await reloadDaySubtasks(parentTaskId);
      };

      const deleteDaySubtask = async (subtask) => {
        if (!dayDetail || !dayDetail.task) return;
        if (!window.confirm('删除子任务「' + (subtask.name || '') + '」？')) return;
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'subtask', subtaskError: '' }) : prev));
        const res = await apiCreate('/zentao/api/subtask-delete', { id: subtask.id }).catch((error) => ({ ok: false, error: error.message }));
        if (!res || !res.ok) {
          setDayDetail((prev) =>
            prev ? Object.assign({}, prev, { busy: '', subtaskError: (res && res.error) || '删除子任务失败' }) : prev,
          );
          return;
        }
        await reloadDaySubtasks(dayDetail.task.id);
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '' }) : prev));
      };

      const refreshDayTaskDetail = async (taskId) => {
        if (!taskId) return;
        const res = await api('/zentao/api/task-detail?id=' + taskId).catch(() => null);
        if (res && res.ok && res.task) {
          setDayDetail((prev) =>
            prev && String(prev.task?.id) === String(taskId)
              ? Object.assign({}, prev, { task: res.task, descDraft: prev.descDraft || res.task.descText || '' })
              : prev,
          );
        }
        loadMyTasks(true);
      };

      const updateDayAssignee = async (account) => {
        if (!dayDetail || !dayDetail.task || !account || dayDetail.busy) return;
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'assignee', error: '', message: '' }) : prev));
        try {
          const res = await api('/zentao/api/task-assignee', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: dayDetail.task.id, assignedTo: account }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '修改指派人失败');
          setDayDetail((prev) => (prev ? Object.assign({}, prev, {
            busy: '',
            message: '指派人已更新',
            task: Object.assign({}, prev.task, {
              assignedTo: account,
              assignedToRealName: (prev.users.find((user) => user.value === account) || {}).label || account,
            }),
          }) : prev));
          loadMyTasks(true);
          loadDashboard(true);
        } catch (error) {
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', error: error.message }) : prev));
        }
      };

      const updateDayExecution = async (executionId) => {
        if (!dayDetail || !dayDetail.task || !executionId || dayDetail.busy) return;
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'execution', error: '', message: '' }) : prev));
        try {
          const res = await api('/zentao/api/task-execution', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: dayDetail.task.id, executionId: Number(executionId) }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '修改所属迭代失败');
          const option = (dayDetail.iterations || []).find((item) => String(item.value) === String(executionId));
          setDayDetail((prev) => (prev ? Object.assign({}, prev, {
            busy: '',
            message: '所属迭代已更新',
            task: Object.assign({}, prev.task, {
              execution: Number(executionId),
              executionName: option ? option.label : prev.task.executionName,
            }),
          }) : prev));
          loadMyTasks(true);
          loadDashboard(true);
          if (selection.executionId) loadItems(selection.executionId, true);
        } catch (error) {
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', error: error.message }) : prev));
        }
      };

      const saveDayDescription = async () => {
        if (!dayDetail || !dayDetail.task || dayDetail.busy) return;
        setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: 'desc', error: '', message: '' }) : prev));
        try {
          const res = await api('/zentao/api/task-desc', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: dayDetail.task.id, description: String(dayDetail.descDraft || '') }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '保存任务详情失败');
          setDayDetail((prev) => (prev ? Object.assign({}, prev, {
            busy: '',
            message: '任务详情已保存',
            task: Object.assign({}, prev.task, { descText: String(prev.descDraft || '') }),
          }) : prev));
        } catch (error) {
          setDayDetail((prev) => (prev ? Object.assign({}, prev, { busy: '', error: error.message }) : prev));
        }
      };

      const moveTaskDeadline = async (task, date) => {
        if (!task || !date || task.deadline === date) return;
        setMyTasks((prev) => Object.assign({}, prev, {
          tasks: prev.tasks.map((item) => {
            if (item.id !== task.id) return item;
            const patch = { deadline: date };
            if (item.estStarted && item.estStarted > date) patch.estStarted = date;
            return Object.assign({}, item, patch);
          }),
        }));
        try {
          const res = await api('/zentao/api/task-deadline', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: task.id, deadline: date }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '修改截止日期失败');
          loadMyTasks(true);
          loadDashboard(true);
        } catch (error) {
          setActionError(error.message);
          loadMyTasks(true);
        }
      };

      const uploadStoryImage = (file) => {
        if (!file || !/^image\//i.test(file.type || '')) {
          setItemModal((prev) => (prev ? Object.assign({}, prev, { error: '请选择图片文件' }) : prev));
          return;
        }
        if (file.size > 10 * 1024 * 1024) {
          setItemModal((prev) => (prev ? Object.assign({}, prev, { error: '图片不能超过 10MB' }) : prev));
          return;
        }
        setItemModal((prev) => (prev ? Object.assign({}, prev, { uploadingImage: true, error: '' }) : prev));
        const reader = new FileReader();
        reader.onload = async () => {
          try {
            const raw = String(reader.result || '');
            const comma = raw.indexOf(',');
            const data = comma >= 0 ? raw.slice(comma + 1) : raw;
            const res = await api('/zentao/api/story-image', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ data, mimeType: file.type, name: file.name }),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '上传图片失败');
            const alt = String(file.name || 'image').replace(/"/g, '&quot;');
            setItemModal((prev) =>
              prev
                ? Object.assign({}, prev, {
                    uploadingImage: false,
                    description: (prev.description || '') + '<p><img src="' + res.url + '" alt="' + alt + '"></p>',
                  })
                : prev,
            );
          } catch (error) {
            setItemModal((prev) => (prev ? Object.assign({}, prev, { uploadingImage: false, error: error.message }) : prev));
          }
        };
        reader.onerror = () =>
          setItemModal((prev) => (prev ? Object.assign({}, prev, { uploadingImage: false, error: '读取图片失败' }) : prev));
        reader.readAsDataURL(file);
      };

      const loadItemModalIteration = async (execution) => {
        if (!execution) return;
        const requestId = ++itemModalIterationRef.current;
        setItemModal((prev) =>
          prev
            ? Object.assign({}, prev, {
                executionId: Number(execution.id) || 0,
                executionName: execution.name || '',
                projectId: Number(execution.projectId) || 0,
                productId: Number(execution.productId) || 0,
                loading: true,
                error: '',
              })
            : prev,
        );
        try {
          let productId = Number(execution.productId) || 0;
          if (!productId) {
            const product = await api('/zentao/api/execution-product?id=' + execution.id).catch(() => null);
            productId = Number(product && product.ok && product.productId) || 0;
          }
          if (!productId) throw new Error('无法确定当前迭代所属产品');
          const users = await api('/zentao/api/iteration-users?executionId=' + execution.id).catch(() => null);
          if (requestId !== itemModalIterationRef.current) return;
          setItemModal((prev) =>
            prev
              ? Object.assign({}, prev, {
                  productId,
                  users: users && users.ok ? users.users || [] : [],
                  loading: false,
                })
              : prev,
          );
        } catch (error) {
          if (requestId !== itemModalIterationRef.current) return;
          setItemModal((prev) => (prev ? Object.assign({}, prev, { loading: false, error: error.message, productId: 0 }) : prev));
        }
      };

      const changeItemModalIteration = (executionId) => {
        if (!itemModal) return;
        const execution = (itemModal.iterations || []).find((item) => Number(item.id) === Number(executionId));
        if (!execution) return;
        setItemModal((prev) => (prev ? Object.assign({}, prev, { iterationOpen: false, iterationQuery: '' }) : prev));
        loadItemModalIteration(execution);
      };

      const openItemModal = async (kind, options = {}) => {
        const executionId = Number((options && options.executionId) || selection.executionId) || 0;
        const requestId = ++itemModalIterationRef.current;
        setItemModal({
          kind,
          title: '',
          description: '',
          acceptance: '',
          priority: '3',
          assignedTo: '',
          users: [],
          iterations: [],
          iterationOpen: false,
          iterationQuery: '',
          loading: true,
          submitting: false,
          uploadingImage: false,
          error: '',
          executionId,
          executionName: selection.executionName || '',
          projectId: Number(selection.projectId) || 0,
          productId: 0,
        });
        try {
          const iterations = await api('/zentao/api/iterations');
          if (requestId !== itemModalIterationRef.current) return;
          if (!iterations || !iterations.ok) throw new Error((iterations && iterations.error) || '读取迭代信息失败');
          const list = (iterations.iterations || []).filter((item) => ['wait', 'doing'].includes(String(item.status || '')));
          if (!list.length) throw new Error('没有可选择的迭代（仅支持进行中和未开始的迭代）');
          const execution = list.find((item) => Number(item.id) === executionId) || list[0];
          setItemModal((prev) => (prev ? Object.assign({}, prev, { iterations: list }) : prev));
          await loadItemModalIteration(execution);
        } catch (error) {
          if (requestId !== itemModalIterationRef.current) return;
          setItemModal((prev) => (prev ? Object.assign({}, prev, { loading: false, error: error.message }) : prev));
        }
      };

      const submitItemModal = async () => {
        if (!itemModal || itemModal.submitting) return;
        const title = String(itemModal.title || '').trim();
        if (!title) {
          setItemModal((prev) => (prev ? Object.assign({}, prev, { error: '请填写标题' }) : prev));
          return;
        }
        if (!itemModal.productId) {
          setItemModal((prev) => (prev ? Object.assign({}, prev, { error: '无法确定所属产品，请确认迭代信息' }) : prev));
          return;
        }
        setItemModal((prev) => (prev ? Object.assign({}, prev, { submitting: true, error: '' }) : prev));
        try {
          const res = await api('/zentao/api/create', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              kind: itemModal.kind,
              productId: itemModal.productId,
              projectId: itemModal.projectId,
              executionId: itemModal.executionId,
              title,
              description: itemModal.description || '',
              acceptance: itemModal.acceptance || '',
              steps: itemModal.description || '',
              priority: Number(itemModal.priority) || 3,
              assignedTo: itemModal.assignedTo || '',
            }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '创建失败');
          const kind = itemModal.kind;
          setItemModal(null);
          if (view === 'stories') await loadTeamStories(true);
          else if (selection.executionId) await loadItems(selection.executionId, true, kind);
          await loadDashboard(true);
        } catch (error) {
          setItemModal((prev) => (prev ? Object.assign({}, prev, { submitting: false, error: error.message }) : prev));
        }
      };

      const openIterationModal = (project) => {
        const now = new Date();
        const iso = (date) =>
          date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
        const end = new Date(now);
        end.setDate(now.getDate() + 13);
        setTreeMenu(null);
        setIterationModal({
          projectId: project.id,
          projectName: project.name,
          name: '',
          code: '',
          begin: iso(now),
          end: iso(end),
          status: 'wait',
          submitting: false,
          error: '',
        });
      };

      const submitIterationModal = async () => {
        if (!iterationModal || iterationModal.submitting) return;
        const name = String(iterationModal.name || '').trim();
        if (!name) {
          setIterationModal((prev) => (prev ? Object.assign({}, prev, { error: '请填写迭代名称' }) : prev));
          return;
        }
        if (!iterationModal.begin || !iterationModal.end || iterationModal.end < iterationModal.begin) {
          setIterationModal((prev) => (prev ? Object.assign({}, prev, { error: '结束日期需晚于开始日期' }) : prev));
          return;
        }
        setIterationModal((prev) => (prev ? Object.assign({}, prev, { submitting: true, error: '' }) : prev));
        try {
          const res = await api('/zentao/api/execution-create', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              projectId: iterationModal.projectId,
              name,
              code: String(iterationModal.code || '').trim(),
              begin: iterationModal.begin,
              end: iterationModal.end,
              status: iterationModal.status,
            }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '创建迭代失败');
          const projectId = iterationModal.projectId;
          setIterationModal(null);
          setOpenProjects((prev) => Object.assign({}, prev, { [projectId]: true }));
          loadTree();
          loadExecs(projectId);
          loadDashboard(true);
        } catch (error) {
          setIterationModal((prev) => (prev ? Object.assign({}, prev, { submitting: false, error: error.message }) : prev));
        }
      };

      const treeStatusItems = () =>
        ['doing', 'suspended', 'closed'].map((key) =>
          h(
            'button',
            {
              key,
              type: 'button',
              className: 'zt-context-item' + (treeMenu && treeMenu.status === key ? ' zt-context-item-current' : ''),
              role: 'menuitem',
              disabled: Boolean(treeMenu && treeMenu.status === key),
              onClick: () => changeTreeStatus(key),
            },
            h('span', { className: 'zt-status-dot zt-status-dot-' + key }),
            h('span', null, key === 'doing' ? '进行中' : key === 'suspended' ? '已挂起' : '已关闭'),
            treeMenu && treeMenu.status === key ? h('span', { className: 'zt-context-check' }, '当前') : null,
          ),
        );

      const changeTreeStatus = async (key) => {
        if (!treeMenu) return;
        const target = treeMenu;
        setTreeMenu(null);
        try {
          const res = await api('/zentao/api/status', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              targetType: target.type,
              id: target.id,
              statusKey: key,
              current: target.status,
            }),
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '修改状态失败');
          loadTree();
          if (target.type === 'execution') {
            if (selection.projectId) loadExecs(selection.projectId);
            if (selection.executionId === target.id) loadItems(target.id);
          }
        } catch (error) {
          setActionError(error.message);
        }
      };

      useEffect(() => {
        try {
          localStorage.setItem('dsh-zentao-project-emoji-v1', JSON.stringify(projectEmojis));
        } catch (error) {
          /* ignore quota errors */
        }
      }, [projectEmojis]);

      useEffect(() => {
        const dialog = emojiDialogRef.current;
        if (!dialog) return;
        if (emojiModal && !dialog.open) {
          try {
            dialog.showModal();
          } catch (error) {
            /* already open */
          }
        }
        if (!emojiModal && dialog.open) dialog.close();
      }, [emojiModal]);

      useEffect(() => {
        const dialog = iterationDialogRef.current;
        if (!dialog) return;
        if (iterationModal && !dialog.open) {
          try {
            dialog.showModal();
          } catch (error) {
            /* already open */
          }
        }
        if (!iterationModal && dialog.open) dialog.close();
      }, [iterationModal]);

      useEffect(() => {
        const dialog = itemDialogRef.current;
        if (!dialog) return;
        if (itemModal && !dialog.open) {
          try {
            dialog.showModal();
          } catch (error) {
            /* already open */
          }
        }
        if (!itemModal && dialog.open) dialog.close();
      }, [itemModal]);

      const openTaskModal = async (date, presetExecutionId, options) => {
        const fallbackDate = (() => {
          const now = new Date();
          return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        })();
        setTaskModal({
          date: date || fallbackDate,
          tab: 'single',
          title: '',
          description: '',
          batchText: '',
          batchAnalyzedText: '',
          batchRows: [],
          batchUsers: {},
          batchAnalyzing: false,
          batchProgress: '',
          deadline: date || fallbackDate,
          startTime: options && Number.isFinite(Number(options.startTime)) ? Number(options.startTime) : null,
          dayView: Boolean(options && options.dayView),
          priority: '3',
          executionId: presetExecutionId ? String(presetExecutionId) : '',
          // 用户手动选过迭代后，就不再按标题自动匹配
          iterationPicked: Boolean(presetExecutionId),
          projectId: 0,
          assignedTo: me.account || '',
          iterationOpen: false,
          iterationQuery: '',
          assigneeOpen: false,
          storyOpen: false,
          storyQuery: '',
          storyId: '',
          stories: [],
          loadingStories: false,
          users: [],
          iterations: [],
          loading: true,
          loadingUsers: false,
          submitting: false,
          error: '',
        });
        try {
          const res = await api('/zentao/api/iterations');
          if (!res || !res.ok) throw new Error((res && res.error) || '读取迭代列表失败');
          const iterations = res.iterations || [];
          const preset = presetExecutionId
            ? iterations.find((item) => Number(item.id) === Number(presetExecutionId))
            : null;
          setTaskModal((prev) =>
            prev
              ? Object.assign({}, prev, {
                  iterations,
                  loading: false,
                  executionId: preset ? String(preset.id) : prev.executionId,
                  projectId: preset ? preset.projectId : prev.projectId,
                })
              : prev,
          );
          if (preset) {
            // 指派人：团队任务列表已经带了成员，先用它把下拉填满，避免为了一个下拉再等一次网络。
            const cachedMembers = (teamTasks && Array.isArray(teamTasks.members) ? teamTasks.members : []).map((user) => ({
              value: user.value || user.account || '',
              label: user.label || user.name || user.account || '',
            })).filter((user) => user.value);
            if (cachedMembers.length) {
              setTaskModal((prev) => (prev ? Object.assign({}, prev, { users: cachedMembers, loadingUsers: false }) : prev));
            } else {
              loadTaskModalUsers(preset.id);
            }
            // 关联研发需求不阻塞弹窗：等用户真的展开下拉时再取。
          }
        } catch (error) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { loading: false, error: error.message }) : prev));
        }
      };

      const loadTaskModalUsers = async (executionId) => {
        if (!executionId) return;
        setTaskModal((prev) => (prev ? Object.assign({}, prev, { loadingUsers: true }) : prev));
        try {
          const res = await api('/zentao/api/iteration-users?executionId=' + executionId);
          if (!res || !res.ok) throw new Error((res && res.error) || '读取指派人失败');
          const users = res.users || [];
          setTaskModal((prev) =>
            prev
              ? Object.assign({}, prev, {
                  users,
                  loadingUsers: false,
                  // 默认指派给自己：团队成员里没有自己时也兜底成自己，避免创建出没人认领的任务
                  assignedTo: prev.assignedTo || me.account || '',
                })
              : prev,
          );
        } catch (error) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { loadingUsers: false, error: error.message }) : prev));
        }
      };

      const loadTaskModalStories = async (executionId) => {
        if (!executionId) return;
        setTaskModal((prev) => (prev ? Object.assign({}, prev, { loadingStories: true, stories: [] }) : prev));
        try {
          const res = await api('/zentao/api/items?type=story&executionId=' + executionId);
          if (!res || !res.ok) throw new Error((res && res.error) || '读取迭代需求失败');
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { stories: res.items || [], loadingStories: false }) : prev));
        } catch (error) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { loadingStories: false, error: error.message }) : prev));
        }
      };

      const submitTaskModal = async () => {
        if (!taskModal || taskModal.submitting) return;
        const title = String(taskModal.title || '').trim();
        if (!title) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请填写任务标题' }) : prev));
          return;
        }
        const iteration = (taskModal.iterations || []).find((item) => item.id === Number(taskModal.executionId));
        if (!iteration) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请选择迭代' }) : prev));
          return;
        }
        if (!taskModal.assignedTo) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请选择指派人' }) : prev));
          return;
        }
        if (!taskModal.deadline) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请选择截止日期' }) : prev));
          return;
        }
        setTaskModal((prev) => (prev ? Object.assign({}, prev, { submitting: true, error: '' }) : prev));
        try {
          const res = await apiCreate('/zentao/api/task-create', {
              title,
              description: String(taskModal.description || '').trim(),
              assignedTo: taskModal.assignedTo,
              priority: Number(taskModal.priority) || 3,
              deadline: taskModal.deadline || taskModal.date,
              estStarted: taskModal.deadline || taskModal.date,
              executionId: iteration.id,
              projectId: iteration.projectId,
              storyId: Number(taskModal.storyId) || 0,
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '创建任务失败');
          const created = res.result || {};
          if (taskModal.dayView && taskModal.startTime !== null && created.id) {
            setCalendarDayTimes((prev) => Object.assign({}, prev, { [String(created.id)]: taskModal.startTime }));
          }
          if (created.id) {
            const assignee = (taskModal.users || []).find(
              (user) => String(user.value || user.account || '') === String(taskModal.assignedTo || ''),
            );
            const newRow = {
              id: created.id,
              type: 'task',
              title,
              status: 'wait',
              statusText: '未开始',
              deadline: taskModal.deadline || taskModal.date,
              estStarted: taskModal.deadline || taskModal.date,
              estimate: 0,
              assignedTo: (assignee && (assignee.label || assignee.name || assignee.value || assignee.account)) || taskModal.assignedTo,
              assignedToAccount: taskModal.assignedTo,
              execution: Number(iteration.id) || 0,
              project: Number(iteration.projectId) || 0,
              executionId: iteration.id,
              executionName: iteration.name,
              projectId: iteration.projectId,
              projectName: iteration.projectName || '',
              assignedDate: '',
              parent: 0,
              done: false,
              url: `/task-view-${created.id}.html`,
            };
            createdTaskRowsRef.current.set(String(created.id), newRow);
            myTasksSeqRef.current += 1;
            setMyTasks((prev) => {
              const tasks = (prev.tasks || []).filter((item) => String(item.id) !== String(created.id));
              return Object.assign({}, prev, { loading: false, tasks: [newRow].concat(tasks) });
            });
          }
          setTaskModal(null);
          setActionError('已创建任务「' + title + '」');
          loadMyTasks(true);
          // 团队视图/详情面板的重算放到 2.5 秒后，避免刚提交完就和后台刷新抢带宽（禅道单请求 1–3 秒）
          setTimeout(() => {
            loadDashboard(false);
            if (view === 'team') loadTeamTasks(false);
            if (selection.executionId === iteration.id) loadItems(selection.executionId, false);
          }, 2500);
        } catch (error) {
          const raw = error && error.message ? error.message : String(error);
          const message = /abort/i.test(raw)
            ? '请求被中断（禅道响应太慢或连接被重置），已自动重试一次仍失败，请稍后再点「确定」'
            : /503|502|504|no available server|服务不可用/i.test(raw)
              ? '禅道服务暂时不可用：' + raw
              : raw;
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { submitting: false, error: message }) : prev));
        }
      };

      const batchUsersFor = async (executionIds) => {
        const result = {};
        await Promise.all(
          [...new Set((executionIds || []).map(String).filter(Boolean))].map(async (executionId) => {
            try {
              const res = await api('/zentao/api/iteration-users?executionId=' + executionId);
              result[executionId] = (res && res.users) || [];
            } catch (error) {
              result[executionId] = [];
            }
          }),
        );
        return result;
      };

      const analyzeBatchTasks = async () => {
        if (!taskModal || taskModal.batchAnalyzing) return;
        const text = String(taskModal.batchText || '');
        const lines = parseBatchTaskLines(text);
        if (!lines.length) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请先粘贴任务标题，一行一个任务' }) : prev));
          return;
        }
        if (lines.length > 100) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '一次最多识别 100 条任务' }) : prev));
          return;
        }
        const iterations = taskModal.iterations || [];
        if (!iterations.length) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '暂无可用迭代，请先刷新迭代列表' }) : prev));
          return;
        }
        const fallbackId = taskModal.executionId || selection.executionId || '';
        setTaskModal((prev) => (prev ? Object.assign({}, prev, { batchAnalyzing: true, error: '', batchRows: [], batchProgress: '' }) : prev));
        const rows = lines.map((title) => {
          const match = matchBatchIteration(title, iterations, fallbackId);
          return {
            key: uid('batch'),
            title,
            executionId: match.iteration ? String(match.iteration.id) : '',
            projectId: match.iteration ? match.iteration.projectId : 0,
            assignedTo: me.account || '',
            deadline: taskModal.deadline || taskModal.date,
            matched: match.matched,
          };
        });
        const executionIds = rows.map((row) => row.executionId).filter(Boolean);
        const users = await batchUsersFor(executionIds);
        setTaskModal((prev) =>
          prev
            ? Object.assign({}, prev, {
                batchAnalyzing: false,
                batchAnalyzedText: text,
                batchRows: rows,
                batchUsers: Object.assign({}, prev.batchUsers, users),
                error: rows.some((row) => !row.executionId) ? '部分任务没有可用迭代，请在下方选择迭代' : '',
              })
            : prev,
        );
      };

      const updateBatchRow = (key, patch) =>
        setTaskModal((prev) =>
          prev
            ? Object.assign({}, prev, {
                batchRows: (prev.batchRows || []).map((row) => (row.key === key ? Object.assign({}, row, patch) : row)),
                error: '',
              })
            : prev,
        );

      const changeBatchRowIteration = async (key, executionId) => {
        const iteration = (taskModal.iterations || []).find((item) => String(item.id) === String(executionId));
        updateBatchRow(key, {
          executionId: String(executionId),
          projectId: iteration ? iteration.projectId : 0,
          assignedTo: me.account || '',
          matched: false,
          manual: true,
        });
        if (!executionId || (taskModal.batchUsers || {})[executionId]) return;
        const users = await batchUsersFor([executionId]);
        setTaskModal((prev) =>
          prev
            ? Object.assign({}, prev, { batchUsers: Object.assign({}, prev.batchUsers, users) })
            : prev,
        );
      };

      const removeBatchRow = (key) =>
        setTaskModal((prev) =>
          prev ? Object.assign({}, prev, { batchRows: (prev.batchRows || []).filter((row) => row.key !== key) }) : prev,
        );

      const submitBatchTasks = async () => {
        if (!taskModal || taskModal.submitting || taskModal.batchAnalyzing) return;
        const rows = taskModal.batchRows || [];
        if (!rows.length) {
          setTaskModal((prev) => (prev ? Object.assign({}, prev, { error: '请先点击「识别」生成任务预览' }) : prev));
          return;
        }
        const invalid = rows.find(
          (row) => !String(row.title || '').trim() || !row.executionId || !row.assignedTo || !row.deadline,
        );
        if (invalid) {
          setTaskModal((prev) =>
            prev
              ? Object.assign({}, prev, {
                  error: '请补全每条任务的标题、迭代、指派人和截止日期' + (invalid.title ? '：' + invalid.title : ''),
                })
              : prev,
          );
          return;
        }
        const total = rows.length;
        let done = 0;
        let cursor = 0;
        const failures = [];
        const createdRows = [];
        setTaskModal((prev) =>
          prev ? Object.assign({}, prev, { submitting: true, batchProgress: '0/' + total, error: '' }) : prev,
        );
        const worker = async () => {
          while (cursor < rows.length) {
            const row = rows[cursor++];
            try {
              const iteration = (taskModal.iterations || []).find((item) => String(item.id) === String(row.executionId));
              const res = await api('/zentao/api/task-create', {
                method: 'POST',
                headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
                body: JSON.stringify({
                  title: String(row.title || '').trim(),
                  description: '',
                  assignedTo: row.assignedTo,
                  priority: Number(taskModal.priority) || 3,
                  deadline: row.deadline,
                  estStarted: row.deadline,
                  executionId: Number(row.executionId),
                  projectId: iteration ? iteration.projectId : Number(row.projectId) || 0,
                  storyId: 0,
                }),
              });
              if (!res || !res.ok) throw new Error((res && res.error) || '创建任务失败');
              const item = (res && res.result) || {};
              if (item.id != null) {
                const userList = (taskModal.batchUsers || {})[String(row.executionId)] || [];
                const assignee = userList.find(
                  (user) => String(user.value || user.account || '') === String(row.assignedTo || ''),
                );
                const projectId = iteration ? iteration.projectId : Number(row.projectId) || 0;
                const newRow = {
                  id: item.id,
                  type: 'task',
                  title: String(row.title || '').trim(),
                  status: 'wait',
                  statusText: '未开始',
                  deadline: row.deadline,
                  estStarted: row.deadline,
                  estimate: 0,
                  assignedTo:
                    (assignee && (assignee.label || assignee.name || assignee.value || assignee.account)) ||
                    row.assignedTo,
                  assignedToAccount: row.assignedTo,
                  execution: Number(row.executionId) || 0,
                  project: Number(projectId) || 0,
                  executionId: Number(row.executionId) || 0,
                  executionName: iteration ? iteration.name || '' : '',
                  projectId: Number(projectId) || 0,
                  projectName: iteration ? iteration.projectName || '' : '',
                  assignedDate: '',
                  parent: 0,
                  done: false,
                  url: `/task-view-${item.id}.html`,
                };
                createdRows.push(newRow);
                createdTaskRowsRef.current.set(String(item.id), newRow);
              }
            } catch (error) {
              failures.push(Object.assign({}, row, { error: error.message }));
            } finally {
              done += 1;
              setTaskModal((prev) =>
                prev ? Object.assign({}, prev, { batchProgress: done + '/' + total }) : prev,
              );
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, total) }, () => worker()));
        if (createdRows.length) {
          myTasksSeqRef.current += 1;
          setMyTasks((prev) => {
            const existing = new Set((prev.tasks || []).map((task) => String(task.id)));
            const add = createdRows.filter((task) => !existing.has(String(task.id)));
            return Object.assign({}, prev, { loading: false, tasks: add.concat(prev.tasks || []) });
          });
          loadMyTasks(true);
          loadDashboard(false);
        }
        if (!failures.length) {
          setTaskModal(null);
          if (view === 'team') loadTeamTasks(true, { force: true });
          if (selection.executionId && rows.some((row) => String(row.executionId) === String(selection.executionId))) {
            loadItems(selection.executionId, true);
          }
          return;
        }
        const failedText = failures.map((row) => row.title).join('\n');
        setTaskModal((prev) =>
          prev
            ? Object.assign({}, prev, {
                submitting: false,
                batchProgress: '',
                batchRows: failures,
                batchText: failedText,
                batchAnalyzedText: failedText,
                error:
                  '已创建 ' +
                  (total - failures.length) +
                  ' 条，失败 ' +
                  failures.length +
                  ' 条：' +
                  failures[0].error +
                  '（仅保留失败条目，可直接再次确认重试）',
              })
            : prev,
        );
      };

      const loadTeamTasks = async (fresh = false, options = {}) => {
        const tab = options.tab || teamTab;
        const filters = options.filters || (tab === 'closed' ? closedFilters : teamFilters);
        const sort = options.sort || (tab === 'closed' ? closedSort : teamSort);
        const page = options.page !== undefined ? options.page : tab === 'closed' ? closedPage : teamPage;
        const pageSize = options.pageSize !== undefined ? options.pageSize : tab === 'closed' ? closedPageSize : teamPageSize;
        if (teamBusyRef.current) {
          if (!options.force) {
            // Keep the latest requested filter/page instead of silently dropping it
            // while the previous request is still in flight.
            teamPendingRef.current = { fresh, options };
            return;
          }
          if (teamAbortRef.current) teamAbortRef.current.abort();
          teamPendingRef.current = null;
        }
        if (fresh && !options.force && Date.now() - teamFreshAtRef.current < 3000) return;
        if (fresh) teamFreshAtRef.current = Date.now();
        const seq = ++teamSeqRef.current;
        teamBusyRef.current = true;
        setTeamSelected([]);
        const controller = new AbortController();
        teamAbortRef.current = controller;
        const timer = setTimeout(() => controller.abort(), 20000);
        setTeamTasks((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const params = new URLSearchParams({
            tab,
            page: String(page || 1),
            pageSize: String(pageSize || 20),
            start: filters.start || '',
            end: filters.end || '',
            q: filters.q || '',
            sort: sort.key,
            dir: String(sort.dir),
          });
          for (const [key, values] of [
            ['member', filters.member],
            ['execution', filters.execution],
            ['status', filters.status],
          ]) {
            for (const value of Array.isArray(values) ? values : values ? [values] : []) params.append(key, String(value));
          }
          if (fresh) params.set('fresh', '1');
          else params.set('t', String(Date.now()));
          const res = await api('/zentao/api/team-tasks?' + params.toString(), { signal: controller.signal });
          if (seq !== teamSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取任务失败');
          setTeamTasks({
            loading: false,
            error: '',
            rows: decodeRowTitles(res.rows || [], 'title'),
            cards: res.cards || [],
            members: res.members || [],
            executions: res.executions || [],
            total: res.total || 0,
            tabCounts: res.tabCounts || { open: 0, closed: 0 },
            page: res.page || 1,
            pageCount: res.pageCount || 1,
            loaded: true,
          });
          writeSnapshotState('dsh-zentao-team-tasks-v1', {
            rows: decodeRowTitles(res.rows || [], 'title'),
            cards: res.cards || [],
            members: res.members || [],
            executions: res.executions || [],
            total: res.total || 0,
            tabCounts: res.tabCounts || { open: 0, closed: 0 },
            page: res.page || 1,
            pageCount: res.pageCount || 1,
          });
        } catch (error) {
          if (seq === teamSeqRef.current) {
            const message = error && error.name === 'AbortError' ? '加载超时，请检查禅道连接' : error.message;
            setTeamTasks((prev) => Object.assign({}, prev, { loading: false, error: message, loaded: true }));
          }
        } finally {
          clearTimeout(timer);
          if (teamAbortRef.current === controller) teamAbortRef.current = null;
          if (seq === teamSeqRef.current) {
            teamBusyRef.current = false;
            const pending = teamPendingRef.current;
            teamPendingRef.current = null;
            if (pending) loadTeamTasks(pending.fresh, pending.options);
          }
        }
      };

      const loadTeamBugs = async (fresh = false, force = false) => {
        const seq = ++bugSeqRef.current;
        if (bugAbortRef.current) bugAbortRef.current.abort();
        const controller = new AbortController();
        bugAbortRef.current = controller;
        const timer = setTimeout(() => controller.abort(), 60000);
        setTeamBugs((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const suffix = fresh ? '?fresh=1' + (force ? '&force=1' : '') : '?t=' + Date.now();
          const res = await api('/zentao/api/team-bugs' + suffix, { signal: controller.signal });
          if (seq !== bugSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取 BUG 失败');
          const bugs = decodeRowTitles(res.bugs || [], 'title');
          setTeamBugs({ loading: false, error: '', bugs, members: res.members || [], loaded: true });
          writeSnapshotState('dsh-zentao-team-bugs-v1', { bugs, members: res.members || [] });
        } catch (error) {
          if (seq !== bugSeqRef.current) return;
          const message = error && error.name === 'AbortError'
            ? '刷新超时，请检查禅道连接'
            : (error && error.message) || '读取 BUG 失败';
          setTeamBugs((prev) => Object.assign({}, prev, { loading: false, error: message }));
        } finally {
          clearTimeout(timer);
          if (bugAbortRef.current === controller) bugAbortRef.current = null;
        }
      };

      const loadTeamStories = async (fresh = false) => {
        if (reqBusyRef.current) return;
        const seq = ++reqSeqRef.current;
        reqBusyRef.current = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        setTeamStories((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const suffix = fresh ? '?fresh=1' : '?t=' + Date.now();
          const res = await api('/zentao/api/team-stories' + suffix, { signal: controller.signal });
          if (seq !== reqSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取需求失败');
          setTeamStories({
            loading: false,
            error: '',
            stories: decodeRowTitles(res.stories || [], 'title'),
            members: res.members || [],
            iterations: (res.iterations || []).map((row) => (row && row.name ? Object.assign({}, row, { name: decodeEntities(row.name) }) : row)),
            loaded: true,
          });
          writeSnapshotState('dsh-zentao-team-stories-v1', {
            stories: decodeRowTitles(res.stories || [], 'title'),
            members: res.members || [],
            iterations: res.iterations || [],
          });
          setReqPage(1);
          setReqSelected([]);
        } catch (error) {
          if (seq === reqSeqRef.current) {
            const message = error && error.name === 'AbortError' ? '加载超时，请检查禅道连接' : error.message;
            setTeamStories((prev) => Object.assign({}, prev, { loading: false, error: message, loaded: true }));
          }
        } finally {
          clearTimeout(timer);
          if (seq === reqSeqRef.current) reqBusyRef.current = false;
        }
      };

      const loadTeamIterations = async (fresh = false, options = {}) => {
        const force = options.force === true;
        if (iterBusyRef.current && !force) return;
        if (force && iterAbortRef.current) iterAbortRef.current.abort();
        const quick = options.quick === true;
        const seq = ++iterSeqRef.current;
        iterBusyRef.current = true;
        const controller = new AbortController();
        iterAbortRef.current = controller;
        const timer = setTimeout(() => controller.abort(), quick ? 15000 : 30000);
        // 快速模式不显示 loading 遮罩：数据来自 3 个请求，几百毫秒就回
        if (!quick && !options.quiet) setTeamIterations((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const suffix = quick ? '?quick=1' : fresh ? '?fresh=1' : '?t=' + Date.now();
          const res = await api('/zentao/api/team-iterations' + suffix, { signal: controller.signal });
          if (seq !== iterSeqRef.current) return;
          if (!res || !res.ok) throw new Error((res && res.error) || '读取迭代失败');
          const incoming = (res.iterations || []).map((row) => (row && row.name ? Object.assign({}, row, { name: decodeEntities(row.name) }) : row));
          if (!quick) writeSnapshotState('dsh-zentao-team-iterations-v1', { iterations: incoming });
          setTeamIterations((prev) => {
            const oldById = new Map((prev.iterations || []).map((row) => [row.id, row]));
            const merged = incoming.map((row) => {
              if (!row) return row;
              const old = oldById.get(row.id);
              if (!old) return row;
              const next = Object.assign({}, row);
              // quick/后台刷新还没算出来的计数（null）沿用旧值，避免刷新时数字闪成「—」
              for (const field of ['storyCount', 'bugCount', 'taskCount', 'buildCount', 'testtaskCount', 'testreportCount']) {
                if (next[field] === null || next[field] === undefined) {
                  if (old[field] !== null && old[field] !== undefined) next[field] = old[field];
                }
              }
              return next;
            });
            return { loading: false, error: '', iterations: merged, loaded: true };
          });
          setIterPage(1);
          setIterSelected([]);
          // 服务端还在后台算完整计数时，隔一会儿再取一次；取到后 refreshing 变 false 自动停
          if (res.refreshing) {
            if ((iterPollRef.current || 0) < 40) {
              iterPollRef.current = (iterPollRef.current || 0) + 1;
              setTimeout(() => {
                if (!iterBusyRef.current) loadTeamIterations(false, { quiet: true }).catch(() => null);
              }, 1500);
            }
          } else {
            iterPollRef.current = 0;
          }
        } catch (error) {
          if (seq === iterSeqRef.current) {
            const message = error && error.name === 'AbortError' ? '加载超时，请检查禅道连接' : error.message;
            setTeamIterations((prev) => Object.assign({}, prev, { loading: false, error: message }));
          }
        } finally {
          clearTimeout(timer);
          if (iterAbortRef.current === controller) iterAbortRef.current = null;
          if (seq === iterSeqRef.current) iterBusyRef.current = false;
        }
      };

      // 两段式加载：quick=1 只拉迭代基本信息（约 0.3–1s），渲染后再补计数，
      // 避免 4×N 个计数请求把首屏拖到 20s+。
      const loadTeamIterationsFast = async () => {
        // 视图 effect 与 switchView 可能同时触发，1 秒内只跑一次
        const now = Date.now();
        if (now - (iterFastAtRef.current || 0) < 1000) return;
        iterFastAtRef.current = now;
        await loadTeamIterations(false, { quick: true });
        setTimeout(() => {
          loadTeamIterations(false, { quiet: true }).catch(() => null);
        }, 400);
      };

      const toggleTeamSelect = (id, checked) =>
        setTeamSelected((prev) => (checked ? (prev.includes(id) ? prev : prev.concat([id])) : prev.filter((value) => value !== id)));
      const toggleTeamPageSelect = (ids, checked) =>
        setTeamSelected((prev) => (checked ? [...new Set(prev.concat(ids))] : prev.filter((value) => !ids.includes(value))));

      const applyTeamBulk = async (patch) => {
        const targets = Array.isArray(patch && patch.ids) && patch.ids.length ? patch.ids : teamSelected;
        if (!targets.length || teamBulkBusy) return;
        setTeamBulkBusy(true);
        setActionError('');
        try {
          let res;
          try {
            res = await api('/zentao/api/team-tasks/batch', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify(Object.assign({ ids: targets }, Object.assign({}, patch, { ids: targets }))),
            });
          } catch (batchError) {
            // Keep working on a host that has not picked up the batch route yet.
            if (!/HTTP\s*404|not found/i.test(batchError.message)) throw batchError;
            const failed = [];
            let updated = 0;
            let cursor = 0;
            const worker = async () => {
              while (cursor < targets.length) {
                const id = targets[cursor];
                cursor += 1;
                try {
                  if (patch.executionId) {
                    await api('/zentao/api/task-execution', {
                      method: 'POST',
                      headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
                      body: JSON.stringify({ id, executionId: patch.executionId }),
                    });
                  }
                  if (patch.statusKey) {
                    await api('/zentao/api/task-status', {
                      method: 'POST',
                      headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
                      body: JSON.stringify({ id, statusKey: patch.statusKey }),
                    });
                  }
                  if (patch.assignedTo) {
                    await api('/zentao/api/task-assignee', {
                      method: 'POST',
                      headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
                      body: JSON.stringify({ id, assignedTo: patch.assignedTo }),
                    });
                  }
                  if (patch.deadline) {
                    await api('/zentao/api/task-deadline', {
                      method: 'POST',
                      headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
                      body: JSON.stringify({ id, deadline: patch.deadline }),
                    });
                  }
                  if (patch.delete) {
                    await apiCreate('/zentao/api/task-delete', { id });
                  }
                  updated += 1;
                } catch (error) {
                  failed.push({ id, error: error.message });
                }
              }
            };
            await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()));
            res = { ok: true, updated, failed };
          }
          if (!res || !res.ok) throw new Error((res && res.error) || '批量修改失败');
          const failed = Array.isArray(res.failed) ? res.failed : [];
          if (failed.length) {
            setActionError('已更新 ' + res.updated + ' 个任务，' + failed.length + ' 个失败：' + failed[0].error);
          } else {
            setTeamSelected([]);
            if (patch.delete) setActionError('已删除 ' + res.updated + ' 个任务');
          }
          await loadTeamTasks(true, {
            tab: teamTab,
            filters: teamTab === 'closed' ? closedFilters : teamFilters,
            page: teamTab === 'closed' ? closedPage : teamPage,
            sort: teamTab === 'closed' ? closedSort : teamSort,
            pageSize: teamTab === 'closed' ? closedPageSize : teamPageSize,
            force: true,
          });
        } catch (error) {
          setActionError(error.message);
        } finally {
          setTeamBulkBusy(false);
        }
      };

      const renderTeamBulkBar = () => {
        if (!teamSelected.length) return null;
        const bulkSelect = (placeholder, field, options) =>
          h(
            'select',
            {
              className: 'zt-team-input zt-team-select zt-team-bulk-select',
              value: '',
              disabled: teamBulkBusy,
              onChange: (event) => {
                const value = event.target.value;
                if (value) applyTeamBulk({ [field]: value });
              },
            },
            h('option', { value: '' }, placeholder),
            options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
          );
        return h(
          'div',
          { className: 'zt-team-bulk' },
          h('span', { className: 'zt-team-bulk-count' }, '已选 ' + teamSelected.length + ' 项'),
          bulkSelect(
            '批量修改迭代',
            'executionId',
            (teamTasks.executions || []).map((execution) => ({ value: execution.id, label: execution.label })),
          ),
          bulkSelect('批量修改状态', 'statusKey', [
            { value: 'wait', label: '未开始' },
            { value: 'doing', label: '进行中' },
            { value: 'done', label: '已完成' },
            { value: 'pause', label: '已暂停' },
            { value: 'cancel', label: '已取消' },
            { value: 'closed', label: '已关闭' },
          ]),
          bulkSelect(
            '批量修改指派人',
            'assignedTo',
            (teamTasks.members || []).map((member) => ({
              value: member.account || member.label,
              label: member.label,
            })),
          ),
          h(
            'label',
            { className: 'zt-team-bulk-date', title: '批量修改截止日期' },
            h('span', null, '截止日期'),
            h('input', {
              type: 'date',
              className: 'zt-team-input',
              disabled: teamBulkBusy,
              onChange: (event) => {
                if (event.target.value) applyTeamBulk({ deadline: event.target.value });
              },
            }),
          ),
          h(
            'button',
            {
              className: 'zt-chip-btn zt-chip-btn-danger zt-team-bulk-delete',
              type: 'button',
              disabled: teamBulkBusy,
              title: '批量删除选中的任务',
              onClick: () => setTeamBulkDelete(teamSelected.slice()),
            },
            h(GlyphIcon, { name: 'trash', size: 14 }),
            h('span', null, '批量删除'),
          ),
          h(
            'button',
            {
              className: 'zt-chip-btn',
              type: 'button',
              disabled: teamBulkBusy,
              onClick: () => setTeamSelected([]),
            },
            '清空选择',
          ),
        );
      };

      useEffect(() => {
        if (view === 'team' && !teamTasks.loaded && !teamTasks.loading) loadTeamTasks(false);
        if (view === 'stories' && !teamStories.loaded && !teamStories.loading && !teamStories.error) loadTeamStories(false);
        if (view === 'bugs' && !teamBugs.loaded && !teamBugs.loading && !teamBugs.error) loadTeamBugs(false);
        if (view === 'iterations' && !teamIterations.loaded && !teamIterations.loading && !teamIterations.error) loadTeamIterationsFast();
      }, [view, teamTasks.loaded, teamTasks.loading, loadTeamTasks, teamStories.loaded, teamStories.loading, teamStories.error, loadTeamStories, teamIterations.loaded, teamIterations.loading, teamIterations.error, loadTeamIterations]);

      useEffect(() => {
        if (!teamBlankMenu) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') setTeamBlankMenu(null);
        };
        const onScroll = () => setTeamBlankMenu(null);
        document.addEventListener('keydown', onKey);
        window.addEventListener('scroll', onScroll, true);
        return () => {
          document.removeEventListener('keydown', onKey);
          window.removeEventListener('scroll', onScroll, true);
        };
      }, [teamBlankMenu]);

      useEffect(() => {
        if (!reqCell) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') setReqCell(null);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [reqCell]);

      const switchView = (next) => {
        jumpReturnRef.current = '';
        setView(next);
        if (next === 'dashboard') {
          loadDashboard(true);
          loadMyTasks(true);
        }
        // 进日历先用缓存秒开（宿主会在后台补新数据），手动刷新按钮才强制。
        if (next === 'calendar') loadMyTasks(false);

        if (next === 'iterations') loadTeamIterationsFast();
        // 需求列表走服务端缓存（stale-while-revalidate），进视图先秒开，需要新数据用刷新按钮
        if (next === 'stories' && !teamStories.loaded) loadTeamStories(false);
        if (next === 'bugs') loadTeamBugs(true);
      };

      // 从助手跳视图：switchView 会清掉来源标记，所以跳完再写回来源。
      const goToView = (target) => {
        const origin = view;
        switchView(target);
        if (origin && origin !== target) jumpReturnRef.current = origin;
      };

      const refreshAll = useCallback(async () => {
        setTreeBusy(true);
        try {
          await loadTree(true);
          // Include pinned projects even when the tree node is collapsed.
          const ids = [...new Set([...Object.keys(execs), ...pinned.map((item) => String(item.projectId))])];
          await Promise.all(ids.map((pid) => loadExecs(Number(pid), true)));
          if (selection.executionId) await loadItems(selection.executionId, true);
        } finally {
          setTreeBusy(false);
        }
      }, [execs, pinned, selection.executionId, loadTree, loadExecs, loadItems]);

      // Refresh the tree when the page becomes visible again (auto refresh).
      useEffect(() => {
        let last = 0;
        const onVisible = () => {
          if (document.visibilityState !== 'visible') return;
          if (Date.now() - last < 30000) return;
          last = Date.now();
          refreshAll();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
      }, [refreshAll]);

      // While filtering by iteration name, make sure every project's iterations
      // are loaded so matches are not missed.
      useEffect(() => {
        if (!filter.trim()) return;
        for (const p of projects) {
          if (!execs[p.id]) loadExecs(p.id);
        }
      }, [filter, projects, execs, loadExecs]);

      const toggleShowActiveOnly = () => {
        const next = !showActiveOnly;
        setShowActiveOnly(next);
        try {
          localStorage.setItem(SHOW_ACTIVE_KEY, next ? '1' : '0');
        } catch (error) {
          /* storage unavailable */
        }
        // Turning the filter on hides non-active items: drop a stale selection.
        if (next) {
          const project = projects.find((p) => p.id === selection.projectId);
          const execution = (execs[selection.projectId] || []).find((e) => e.id === selection.executionId);
          const hidden =
            (project && project.status !== 'doing') || (execution && execution.status !== 'doing');
          if (selection.executionId && hidden) {
            setSelection({ projectId: 0, projectName: '', executionId: 0, executionName: '' });
            setItems({ story: [], bug: [], task: [], testtask: [], report: [] });
          }
        }
      };

      const toggleAllProjects = () => {
        const ids = visibleProjects.map(({ project }) => project.id);
        if (!ids.length) return;
        const allOpen = ids.every((id) => !!openProjects[id]);
        if (allOpen) {
          setOpenProjects({});
          return;
        }
        const next = Object.assign({}, openProjects);
        ids.forEach((id) => {
          next[id] = true;
          if (!execs[id]) loadExecs(Number(id));
        });
        setOpenProjects(next);
      };

      const toggleProject = (project) => {
        const open = !!openProjects[project.id];
        setOpenProjects((prev) => Object.assign({}, prev, { [project.id]: !open }));
        if (!open && !execs[project.id]) loadExecs(project.id);
      };

      const togglePinned = (project, execution) => {
        setPinned((prev) => {
          const exists = prev.some((item) => item.executionId === execution.id);
          const next = exists
            ? prev.filter((item) => item.executionId !== execution.id)
            : prev.concat({
                projectId: project.id,
                projectName: project.name,
                executionId: execution.id,
                executionName: execution.name,
              });
          savePinned(next);
          return next;
        });
      };

      const unpinExecution = (executionId) => {
        setPinned((prev) => {
          const next = prev.filter((item) => item.executionId !== executionId);
          savePinned(next);
          return next;
        });
      };

      const selectExecution = (project, execution, tabKey) => {
        setSelection({
          projectId: project.id,
          projectName: project.name,
          executionId: execution.id,
          executionName: execution.name,
        });
        // 在仪表盘页点击左侧迭代：直接切到该迭代的列表页
        setView('list');
        // 点迭代默认先看研发需求（用户习惯：迭代里先看需求再看任务）
        setTab(tabKey || 'story');
        loadItems(execution.id);
      };

      // 迭代视图点击迭代名称：进入项目视图，展开所属项目并落到该迭代的研发需求列表
      const openIterationInProject = (iteration) => {
        const executionId = Number(iteration && iteration.id) || 0;
        if (!executionId) return;
        const matchedProject = projects.find((item) => item.name && item.name === iteration.projectName);
        const projectId = Number(iteration.projectId) || (matchedProject && matchedProject.id) || 0;
        if (projectId) {
          // 左侧项目树可能还没加载该项目的迭代，也可能处于折叠状态
          if (!execs[projectId]) loadExecs(projectId);
          setOpenProjects((prev) => (prev[projectId] ? prev : Object.assign({}, prev, { [projectId]: true })));
        }
        // 从别的视图点进来时记住来源，列表页顶部就会出现「返回」
        if (view !== 'list') jumpReturnRef.current = view;
        selectExecution(
          { id: projectId, name: iteration.projectName || '' },
          { id: executionId, name: iteration.name || '' },
          'story',
        );
      };

      const addContext = useCallback(async (obj) => {
        const key = obj.type + ':' + obj.id;
        if (contexts.some((c) => c.type + ':' + c.id === key)) return;
        let description = obj.description || '';
        if (!description && (obj.type === 'story' || obj.type === 'bug')) {
          try {
            const data = await api('/zentao/api/detail?type=' + obj.type + '&id=' + obj.id);
            description = (data.detail && data.detail.description) || '';
          } catch (error) {
            description = '';
          }
        }
        if (!description) {
          description = CONTEXT_LABEL[obj.type] + ' #' + obj.id + ' ' + obj.title;
        }
        setContexts((prev) => {
          if (prev.some((c) => c.type + ':' + c.id === key)) return prev;
          return prev.concat([
            {
              type: obj.type,
              id: obj.id,
              title: obj.title,
              description,
              projectId: Number(obj.projectId || 0) || undefined,
              projectName: obj.projectName || undefined,
            },
          ]);
        });
      }, [contexts]);

      const removeContext = (item) => {
        setContexts((prev) => prev.filter((c) => !(c.type === item.type && c.id === item.id)));
      };

      const startNewConversation = () => {
        pendingEditRef.current = null;
        const conv = newConversation();
        convId.current = conv.id;
        setConversations((prev) => {
          const next = [conv].concat(prev);
          saveChatStore(next, conv.id);
          return next;
        });
        setActiveId(conv.id);
        setMessages([]);
        setInput('');
        flowStartRef.current = null;
        flowActiveRef.current = false;
      };

      const switchConversation = (id) => {
        if (!id || id === convId.current) return;
        pendingEditRef.current = null;
        convId.current = id;
        setActiveId(id);
        saveChatStore(conversations, id);
        const target = conversations.find((c) => c.id === id);
        setMessages(target && Array.isArray(target.messages) ? target.messages : []);
        flowStartRef.current = null;
        flowActiveRef.current = false;
      };

      const startRenameConversation = (conversation) => {
        setEditingConvId(conversation.id);
        setEditingTitle(conversation.title || '');
      };

      const saveConversationTitle = (id, value) => {
        const title = String(value || '').trim();
        setEditingConvId('');
        if (!title) return;
        const next = conversations.map((c) =>
          c.id === id ? Object.assign({}, c, { title, titleEdited: true, updatedAt: Date.now() }) : c,
        );
        setConversations(next);
        saveChatStore(next, activeId);
      };

      const deleteConversation = (id) => {
        const remaining = conversations.filter((c) => c.id !== id);
        if (!remaining.length) {
          const conv = newConversation();
          convId.current = conv.id;
          setConversations([conv]);
          setActiveId(conv.id);
          setMessages([]);
          saveChatStore([conv], conv.id);
          return;
        }
        if (id === convId.current) {
          const pick = remaining.find((c) => !c.archived) || remaining[0];
          convId.current = pick.id;
          setActiveId(pick.id);
          setMessages(Array.isArray(pick.messages) ? pick.messages : []);
        }
        setConversations(remaining);
        saveChatStore(remaining, convId.current);
      };

      const toggleConversationArchived = (id) => {
        const next = conversations.map((c) => (c.id === id ? Object.assign({}, c, { archived: !c.archived }) : c));
        setConversations(next);
        saveChatStore(next, activeId);
      };

      const clearConversation = () => {
        pendingEditRef.current = null;
        const id = convId.current;
        setMessages([]);
        flowStartRef.current = null;
        flowActiveRef.current = false;
        // Drop the host-side wizard state for this conversation id.
        fetch('/zentao/api/chat', {
          method: 'POST',
          headers: Object.assign({ 'content-type': 'application/json' }, HEADERS),
          body: JSON.stringify({ conversationId: id, action: { type: 'reset' } }),
        }).catch(() => {});
      };

      const onDrop = async (event) => {
        event.preventDefault();
        setDropActive(false);
        const raw = event.dataTransfer.getData('application/x-zentao');
        if (!raw) return;
        try {
          await addContext(JSON.parse(raw));
        } catch (error) {
          /* ignore malformed drags */
        }
      };

      const onDragStart = (event, obj) => {
        event.dataTransfer.setData('application/x-zentao', JSON.stringify(obj));
        event.dataTransfer.effectAllowed = 'copy';
      };

      const handleCardEdit = (messageId, cardIndex, edit) => {
        if (!edit) return;
        pendingEditRef.current = edit;
        setMessages((prev) =>
          prev.map((message) => {
            if (message.id !== messageId) return message;
            const cards = message.cards.map((card, index) =>
              index === cardIndex
                ? Object.assign({}, card, { data: Object.assign({}, card.data, edit.values) })
                : card,
            );
            return Object.assign({}, message, { cards });
          }),
        );
      };

      const send = useCallback(
        async (text, action) => {
          if (busyRef.current) return;
          const trimmed = String(text || '').trim();
          const imagesToSend = pendingImages.map((image) => ({
            name: image.name,
            mimeType: image.mimeType,
            data: image.data,
          }));
          if (!trimmed && !action && !imagesToSend.length) return;
          const userText = trimmed || (imagesToSend.length ? '（图片）' : actionLabel(action));
          const assistantId = uid('msg');
          const quickFlow =
            action &&
            action.type === 'quick' &&
            (action.value === 'story' || action.value === 'bug' || action.value === 'testcase' || action.value === 'execution');
          if (quickFlow || (!action && !flowActiveRef.current && detectChatIntent(trimmed))) {
            flowStartRef.current = messages.length;
            flowActiveRef.current = true;
          }
          const pendingCancel =
            flowActiveRef.current &&
            ((action && action.type === 'choice' && action.value === 'cancel') || (!action && /^取消$/.test(trimmed)));
          setMessages((prev) =>
            prev.concat([
              {
                id: uid('msg'),
                role: 'user',
                text: userText,
                cards: [],
                images: imagesToSend.map((image) => ({ name: image.name })),
                at: Date.now(),
              },
              { id: assistantId, role: 'assistant', text: '', cards: [], at: Date.now() },
            ]),
          );
          setInput('');
          if (imagesToSend.length) setPendingImages([]);
          setBusy(true);
          setStatusText('');
          const pendingEdit = pendingEditRef.current;
          pendingEditRef.current = null;
          const payload = {
            conversationId: convId.current,
            text: trimmed,
            action: action && action.type === 'quick' && action.value === 'doc' ? { type: 'quick', value: 'doc' } : action || null,
            edit: pendingEdit,
            images: imagesToSend,
            contexts,
            selection: Object.assign({}, selection, { contexts }),
            ...(action && action.type === 'quick' && action.value === 'doc'
              ? { docItems: Array.isArray(action.docItems) ? action.docItems : [], docName: String(action.docName || '') }
              : {}),
          };
          let createdSomething = false;
          let taskCreated = false;
          let adopted = null;
          try {
            const res = await fetch('/zentao/api/chat', {
              method: 'POST',
              headers: Object.assign({ 'content-type': 'application/json' }, HEADERS),
              body: JSON.stringify(payload),
            });
            if (!res.ok || !res.body) throw new Error('会话接口不可用（HTTP ' + res.status + '）');
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            const handleEvent = (event) => {
              if (event.type === 'delta') {
                setMessages((prev) => prev.map((m) => (m.id === assistantId ? Object.assign({}, m, { text: m.text + event.text }) : m)));
                setStatusText('');
              } else if (event.type === 'card') {
                if (event.card && event.card.kind === 'result' && event.card.data && event.card.data.ok) createdSomething = true;
                if (event.card && event.card.kind === 'task-result') taskCreated = true;
                const createdExecution =
                  event.card && event.card.kind === 'result' && event.card.data ? event.card.data.executionCreated : null;
                if (createdExecution && createdExecution.projectId) {
                  // The new iteration becomes the active one; the post-stream refresh
                  // below reloads the tree and the item list from the host.
                  setOpenProjects((prev) => Object.assign({}, prev, { [createdExecution.projectId]: true }));
                  adopted = {
                    projectId: createdExecution.projectId,
                    projectName: createdExecution.projectName,
                    executionId: createdExecution.executionId,
                    executionName: createdExecution.executionName,
                  };
                  if (createdExecution.executionId) {
                    setSelection({
                      projectId: createdExecution.projectId,
                      projectName: createdExecution.projectName,
                      executionId: createdExecution.executionId,
                      executionName: createdExecution.executionName,
                    });
                  }
                }
                const statusChanged =
                  event.card && event.card.kind === 'result' && event.card.data ? event.card.data.statusChanged : null;
                if (statusChanged && (statusChanged.type === 'execution' || statusChanged.type === 'project')) {
                  const projectId = Number(
                    statusChanged.type === 'project' ? statusChanged.id : statusChanged.projectId || 0,
                  );
                  if (projectId) {
                    setOpenProjects((prev) => Object.assign({}, prev, { [projectId]: true }));
                    adopted = {
                      projectId,
                      projectName: '',
                      executionId: selection.executionId,
                      executionName: selection.executionName,
                    };
                  }
                }
                const createdTarget = event.card && event.card.kind === 'result' && event.card.data ? event.card.data.target : null;
                if (createdTarget && createdTarget.executionId) {
                  adopted = createdTarget;
                  setSelection({
                    projectId: createdTarget.projectId,
                    projectName: createdTarget.projectName,
                    executionId: createdTarget.executionId,
                    executionName: createdTarget.executionName,
                  });
                  setOpenProjects((prev) => Object.assign({}, prev, { [createdTarget.projectId]: true }));
                }
                setMessages((prev) => prev.map((m) => (m.id === assistantId ? Object.assign({}, m, { cards: m.cards.concat([event.card]) }) : m)));
              } else if (event.type === 'status') {
                setStatusText(event.text || '');
              } else if (event.type === 'error') {
                setMessages((prev) => prev.map((m) => (m.id === assistantId ? Object.assign({}, m, { text: m.text + '\n[错误] ' + event.message }) : m)));
              }
            };
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buffer += decoder.decode(chunk.value, { stream: true });
              let idx = buffer.indexOf('\n\n');
              while (idx >= 0) {
                const block = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                const line = block.split('\n').find((l) => l.indexOf('data: ') === 0);
                if (line) {
                  try {
                    handleEvent(JSON.parse(line.slice(6)));
                  } catch (error) {
                    /* ignore malformed event */
                  }
                }
                idx = buffer.indexOf('\n\n');
              }
            }
          } catch (error) {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? Object.assign({}, m, { text: m.text + '\n[错误] ' + error.message }) : m)),
            );
          } finally {
            setBusy(false);
            setStatusText('');
            if (pendingCancel) {
              const start = flowStartRef.current;
              if (typeof start === 'number') {
                // Close the whole generated block: drop the flow's user inputs and
                // card messages, keeping only the final "cancelled" reply.
                setMessages((prev) => {
                  const last = prev[prev.length - 1];
                  const keep = last && last.role === 'assistant' ? last : null;
                  return prev.slice(0, Math.min(start, prev.length)).concat(keep ? [keep] : []);
                });
              }
              flowStartRef.current = null;
              flowActiveRef.current = false;
            }
            if (createdSomething) {
              flowStartRef.current = null;
              flowActiveRef.current = false;
              loadTree();
              const projectId = adopted ? adopted.projectId : selection.projectId;
              const executionId = adopted ? adopted.executionId : selection.executionId;
              if (projectId) loadExecs(projectId);
              if (executionId) loadItems(executionId);
            }
            if (taskCreated) {
              loadMyTasks(true);
              loadDashboard(true);
            }
          }
        },
        [contexts, selection, messages, pendingImages, loadTree, loadExecs, loadItems, loadMyTasks, loadDashboard],
      );

      // 浮动小助手每次展开都定位到最新一条问答（面板 display:none 时高度为 0，滚动位置会失效）
      useEffect(() => {
        if (!floatChat || !floatChatOpen) return undefined;
        const jump = () => {
          const el = scrollRef.current;
          if (el) el.scrollTop = el.scrollHeight;
        };
        jump();
        const raf = requestAnimationFrame(jump);
        const timer = setTimeout(jump, 120);
        return () => {
          cancelAnimationFrame(raf);
          clearTimeout(timer);
        };
      }, [floatChat, floatChatOpen]);

      useEffect(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }, [messages, statusText]);

      useEffect(() => {
        if (!cellEditor) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') setCellEditor(null);
        };
        const close = () => setCellEditor(null);
        window.addEventListener('keydown', onKey);
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        return () => {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('scroll', close, true);
          window.removeEventListener('resize', close);
        };
      }, [cellEditor]);

      useEffect(() => {
        if (!calendarStatusMenu) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') setCalendarStatusMenu(null);
        };
        const close = () => setCalendarStatusMenu(null);
        window.addEventListener('keydown', onKey);
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        return () => {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('scroll', close, true);
          window.removeEventListener('resize', close);
        };
      }, [calendarStatusMenu]);

      useEffect(() => {
        if (!calendarTaskMenu) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') setCalendarTaskMenu(null);
        };
        const close = () => setCalendarTaskMenu(null);
        window.addEventListener('keydown', onKey);
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        return () => {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('scroll', close, true);
          window.removeEventListener('resize', close);
        };
      }, [calendarTaskMenu]);

      useEffect(() => {
        if (!listMenu) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') {
            setListMenu(null);
            setTreeMenu(null);
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [listMenu]);

      useEffect(() => {
        if (!assignToast) return undefined;
        const timer = setTimeout(() => setAssignToast(null), 6000);
        return () => clearTimeout(timer);
      }, [assignToast]);

      useEffect(() => {
        if (!actionError) return undefined;
        const timer = setTimeout(() => setActionError(''), 5000);
        return () => clearTimeout(timer);
      }, [actionError]);

      const startDrag = (side, event) => {
        event.preventDefault();
        const startX = event.clientX;
        const startW = side === 'left' ? layout.leftW : layout.rightW;
        const el = rootRef.current;
        const width = (el && el.clientWidth) || window.innerWidth || 1200;
        const move = (ev) => {
          const dx = ev.clientX - startX;
          const next = side === 'left' ? startW + dx : startW - dx;
          setLayout((prev) => {
            const other = side === 'left' ? (prev.rightOpen ? prev.rightW : 40) : prev.leftOpen ? prev.leftW : 40;
            // 中间列保底 560px：列表/仪表盘不会被拖拽挤没
            const splitters = 16; // 左右两条拖拽分隔条
            const limit = Math.max(side === 'left' ? 200 : 260, width - other - 560 - splitters);
            // 上限再小也不能低于下限，否则 clamp 会把左侧压到 200px 这类更窄的宽度
            if (side === 'left') {
              const upper = Math.max(LEFT_MIN_WIDTH, Math.min(560, limit));
              return Object.assign({}, prev, { leftW: clamp(next, LEFT_MIN_WIDTH, upper) });
            }
            return Object.assign({}, prev, { rightW: clamp(next, 260, Math.max(260, Math.min(640, limit))) });
          });
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
        };
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };

      // Column resize: the first drag snapshots every rendered width, then only
      // the dragged column changes; the result is stored per browser.
      const startColResize = (event, column) => {
        event.preventDefault();
        event.stopPropagation();
        const table = event.currentTarget.closest('table');
        const headers = table ? Array.from(table.querySelectorAll('thead th')) : [];
        const snapshot = Object.assign({}, colWidths || {});
        headers.forEach((th) => {
          const key = th.getAttribute('data-col');
          const def = ACTIVE_COLUMNS.find((item) => item.key === key);
          const width = Math.round(th.getBoundingClientRect().width);
          if (def && width > 0) snapshot[def.key] = width;
        });
        const startWidth = Math.round(event.currentTarget.parentElement.getBoundingClientRect().width) || snapshot[column.key] || COL_WIDTH_LIMITS.min;
        const minWidth = COLUMN_MIN_WIDTHS[column.className] || COL_WIDTH_LIMITS.min;
        const startX = event.clientX;
        let latest = snapshot;
        setColWidths(snapshot);
        const move = (ev) => {
          const next = clamp(Math.round(startWidth + (ev.clientX - startX)), minWidth, COL_WIDTH_LIMITS.max);
          latest = Object.assign({}, latest, { [column.key]: next });
          setColWidths(latest);
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          saveColWidths(latest);
        };
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };

      // Double-click any drag handle restores both the default widths and the
      // default column order.
      const resetColWidths = () => {
        setColWidths(null);
        saveColWidths(null);
        setColOrder(null);
        saveColOrder(null);
      };

      const startInputResize = (event) => {
        event.preventDefault();
        const startY = event.clientY;
        const startH = inputH;
        const paneHeight = (rootRef.current && rootRef.current.clientHeight) || 600;
        const maxH = Math.max(120, Math.min(420, paneHeight - 240));
        const move = (ev) => {
          const next = startH + (startY - ev.clientY);
          setInputH(clamp(next, 72, maxH));
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
        };
        document.body.style.cursor = 'ns-resize';
        document.body.style.userSelect = 'none';
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };

      const mineLabels = [me.account, me.realname]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean);
      const isMine = (item) => {
        const assignee = String((item && item.assignedTo) || '').trim().toLowerCase();
        return Boolean(assignee) && mineLabels.includes(assignee);
      };
      // 「只看我」只作用于有指派人的列表；测试单/测试报告没有指派人概念。
      const visibleList = (type) =>
        onlyMine && (type === 'story' || type === 'bug' || type === 'task') ? items[type].filter(isMine) : items[type];
      const visibleStories = visibleList('story');
      const visibleBugs = visibleList('bug');
      const visibleTask = visibleList('task');
      const visibleTesttask = visibleList('testtask');
      const visibleReport = visibleList('report');
      const list = visibleList(tab);

      // Sortable columns mirror the table headers; values are what the user sees.
      const CORE_COLUMNS = [
        { key: 'id', label: 'ID', className: 'zt-col-id', type: 'number', value: (i) => Number(i.id) || 0 },
        { key: 'title', label: '标题', className: 'zt-col-title', type: 'text', value: (i) => i.title || '' },
        { key: 'module', label: '模块', className: 'zt-col-module', type: 'text', value: (i) => i.moduleName || '' },
        { key: 'priority', label: '优先级', className: 'zt-col-priority', type: 'number', value: (i) => (i.priority ? Number(i.priority) : null) },
        { key: 'assignee', label: '指派人', className: 'zt-col-assignee', type: 'text', value: (i) => i.assignedTo || '' },
        {
          key: 'status',
          label: tab === 'bug' ? '解决方案' : '阶段',
          className: 'zt-col-state',
          type: 'text',
          value: (i) => (i.type === 'story' ? i.stageText || i.stage || i.statusText : i.type === 'bug' ? i.resolution : i.statusText) || '',
        },
        // BUG-only 状态 column: actual ZenTao BUG status, before 解决方案.
        {
          key: 'bugStatus',
          label: '状态',
          className: 'zt-col-bugstatus',
          type: 'text',
          virtual: true,
          value: (i) => i.statusText || i.status || '',
        },
        // Story-only 状态 column (the actual ZenTao story status), rendered
        // before 阶段. Virtual: follows the 阶段 column and stays out of the
        // persisted column order/widths.
        {
          key: 'storyState',
          label: '状态',
          className: 'zt-col-storystate',
          type: 'text',
          virtual: true,
          value: (i) => i.statusText || '',
        },
      ];

      const TASK_COLUMNS = [
        { key: 'id', label: 'ID', className: 'zt-col-id', type: 'number', value: (i) => Number(i.id) || 0 },
        { key: 'title', label: '任务名称', className: 'zt-col-title', type: 'text', value: (i) => i.title || '' },
        { key: 'module', label: '所属模块', className: 'zt-col-module', type: 'text', value: (i) => i.moduleName || '' },
        { key: 'priority', label: '优先级', className: 'zt-col-priority', type: 'number', value: (i) => (i.priority ? Number(i.priority) : null) },
        { key: 'status', label: '状态', className: 'zt-col-state', type: 'text', value: (i) => i.statusText || '' },
        { key: 'assignee', label: '指派给', className: 'zt-col-assignee', type: 'text', value: (i) => i.assignedTo || '' },
        { key: 'deadline', label: '截止', className: 'zt-col-deadline', type: 'text', value: (i) => i.deadline || '' },
      ];

      const TESTTASK_COLUMNS = [
        { key: 'id', label: 'ID', className: 'zt-col-id', type: 'number', value: (i) => Number(i.id) || 0 },
        { key: 'title', label: '测试单名称', className: 'zt-col-title', type: 'text', value: (i) => i.title || '' },
        { key: 'status', label: '状态', className: 'zt-col-state', type: 'text', value: (i) => i.statusText || '' },
        { key: 'owner', label: '负责人', className: 'zt-col-owner', type: 'text', value: (i) => i.owner || '' },
        { key: 'begin', label: '开始', className: 'zt-col-date', type: 'text', value: (i) => i.begin || '' },
        { key: 'end', label: '结束', className: 'zt-col-date', type: 'text', value: (i) => i.end || '' },
      ];

      const REPORT_COLUMNS = [
        { key: 'id', label: 'ID', className: 'zt-col-id', type: 'number', value: (i) => Number(i.id) || 0 },
        { key: 'title', label: '测试报告名称', className: 'zt-col-title', type: 'text', value: (i) => i.title || '' },
        { key: 'testtaskName', label: '关联测试单', className: 'zt-col-testtask', type: 'text', value: (i) => i.testtaskName || '' },
        { key: 'date', label: '日期', className: 'zt-col-date', type: 'text', value: (i) => i.date || '' },
      ];

      const TAB_LABELS = { story: '研发需求', bug: 'BUG', task: '任务', testtask: '测试单', report: '测试报告' };
      const TEAM_COLUMNS = [
        { key: 'title', label: '任务名称', width: 17, min: 160 },
        { key: 'creator', label: '创建人', width: 11, min: 96 },
        { key: 'assignee', label: '指派人', width: 12, min: 112 },
        { key: 'status', label: '状态', width: 8, min: 74 },
        { key: 'deadline', label: '截止日期', width: 11, min: 96 },
        { key: 'resolvedDate', label: '解决日期', width: 10, min: 96 },
        { key: 'overdue', label: '是否延期', width: 9.5, min: 70 },
        { key: 'overdueDays', label: '延期天数', width: 9.5, min: 80 },
        { key: 'execution', label: '所属迭代', width: 21.5, min: 160 },
      ];
      const CLOSED_COLUMNS = [
        { key: 'title', label: '任务名称', width: 30, min: 176 },
        { key: 'creator', label: '创建人', width: 11, min: 96 },
        { key: 'resolver', label: '解决人', width: 12, min: 112 },
        { key: 'resolvedDate', label: '解决日期', width: 15, min: 104 },
        { key: 'status', label: '任务状态', width: 11, min: 90 },
        { key: 'execution', label: '所属迭代', width: 27, min: 170 },
      ];
      const TAB_COUNTS = {
        story: visibleStories.length,
        bug: visibleBugs.length,
        task: visibleTask.length,
        testtask: visibleTesttask.length,
        report: visibleReport.length,
      };
      const isCoreTab = tab === 'story' || tab === 'bug';
      const ACTIVE_COLUMNS =
        tab === 'task' ? TASK_COLUMNS : tab === 'testtask' ? TESTTASK_COLUMNS : tab === 'report' ? REPORT_COLUMNS : CORE_COLUMNS;

      // Column order/width is user-controlled for the story/bug tables only.
      const columnOrder = colOrder && colOrder.length === COLUMN_KEYS.length ? colOrder : COLUMN_KEYS;
      const orderedColumns = columnOrder
        .map((key) => CORE_COLUMNS.find((column) => column.key === key))
        .filter(Boolean);
      const storyStateColumn = CORE_COLUMNS.find((column) => column.key === 'storyState');
      const bugStatusColumn = CORE_COLUMNS.find((column) => column.key === 'bugStatus');
      const visibleColumns = !isCoreTab
        ? ACTIVE_COLUMNS
        : tab === 'story'
          ? (() => {
              // 22.x 拿不到模块名（详情页全部 302），研发需求表不再显示「模块」列。
              const storyColumns = orderedColumns.filter((column) => column.key !== 'module');
              const index = storyColumns.findIndex((column) => column.key === 'status');
              if (index < 0) return storyColumns.concat([storyStateColumn]);
              return storyColumns.slice(0, index).concat([storyStateColumn], storyColumns.slice(index));
            })()
          : tab === 'bug'
            ? (() => {
                // BUG 列表不显示「模块」列。
                const bugColumns = orderedColumns.filter((column) => column.key !== 'module');
                const index = bugColumns.findIndex((column) => column.key === 'status');
                if (index < 0) return bugColumns.concat([bugStatusColumn]);
                return bugColumns.slice(0, index).concat([bugStatusColumn], bugColumns.slice(index));
              })()
            : orderedColumns;

      const statusLabel = (item) =>
        (item.type === 'story'
          ? item.stageText || item.stage || item.statusText
          : item.type === 'task' || item.type === 'testtask'
            ? item.statusText
            : item.resolution || '—') || '—';
      const renderCell = (item, key) => {
        if (key === 'id') return h('td', { key, className: 'zt-mono' }, item.id);
        if (key === 'title') {
          const nowTitle = new Date();
          const todayTitle = `${nowTitle.getFullYear()}-${String(nowTitle.getMonth() + 1).padStart(2, '0')}-${String(nowTitle.getDate()).padStart(2, '0')}`;
          const overdueTitle =
            item.type === 'task' &&
            !item.done &&
            !['done', 'closed', 'cancel'].includes(item.status) &&
            /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || '')) &&
            item.deadline < todayTitle;
          return h(
            'td',
            { key, className: 'zt-title-cell' + (overdueTitle ? ' zt-title-overdue' : '') },
            h(
              'a',
              {
                href: baseUrl + item.url,
                target: '_blank',
                rel: 'noreferrer noopener',
                title: '在新标签页打开禅道',
              },
              item.title,
            ),
          );
        }
        if (key === 'module') {
          if (item.type === 'task' || item.type === 'story') {
            return h(
              'td',
              { key, className: 'zt-col-module' },
              h(
                'button',
                {
                  className: 'zt-cell-action',
                  type: 'button',
                  title: '点击修改所属模块',
                  onClick: (event) => openCellEditor(item, 'module', event),
                },
                h('span', { className: 'zt-cell-text' }, item.moduleName || '未指定模块'),
              ),
            );
          }
          if (item.type !== 'bug') return h('td', { key, className: 'zt-col-module' }, item.moduleName || '—');
          return h(
            'td',
            { key, className: 'zt-col-module' },
            h(
              'button',
              {
                className: 'zt-cell-action',
                type: 'button',
                title: '点击修改模块',
                onClick: (event) => openCellEditor(item, 'module', event),
              },
              h('span', { className: 'zt-cell-text' }, item.moduleName || '未指定模块'),
            ),
          );
        }
        if (key === 'bugStatus') {
          return h(
            'td',
            { key, className: 'zt-col-bugstatus' },
            h(
              'button',
              {
                className: 'zt-cell-action',
                type: 'button',
                title: '点击修改 BUG 状态',
                onClick: (event) => openCellEditor(item, 'bugStatus', event),
              },
              h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, item.statusText || item.status || '—'),
            ),
          );
        }
        if (key === 'storyState') {
          return h(
            'td',
            { key, className: 'zt-col-storystate' },
            h(
              'button',
              {
                className: 'zt-cell-action',
                type: 'button',
                title: '点击修改状态',
                onClick: (event) => openCellEditor(item, 'storyStatus', event),
              },
              h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, item.statusText || '—'),
            ),
          );
        }
        if (key === 'priority') {
          const tag = item.priority
            ? h('span', { className: 'zt-tag zt-tag-' + priorityTone(item.priority) }, 'P' + item.priority)
            : '—';
          if (item.type === 'task' || item.type === 'bug') {
            return h(
              'td',
              { key, className: 'zt-col-priority' },
              h(
                'button',
                {
                  className: 'zt-cell-action',
                  type: 'button',
                  title: '点击修改优先级',
                  onClick: (event) => openCellEditor(item, 'priority', event),
                },
                tag,
              ),
            );
          }
          return h('td', { key, className: 'zt-col-priority' }, tag);
        }
        if (key === 'assignee') {
          return h(
            'td',
            { key, className: 'zt-col-assignee' },
            h(
              'button',
              {
                className: 'zt-cell-action',
                type: 'button',
                title: '点击重新指派',
                onClick: (event) => openCellEditor(item, 'assignee', event),
              },
              h('span', { className: 'zt-cell-text' + (isMine(item) ? ' zt-cell-me' : '') }, item.assignedTo || '未指派'),
            ),
          );
        }
        if (key === 'deadline') {
          const now = new Date();
          const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          const overdue =
            item.type === 'task' &&
            !item.done &&
            !['done', 'closed', 'cancel'].includes(item.status) &&
            /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || '')) &&
            item.deadline < todayKey;
          return h(
            'td',
            { key, className: 'zt-col-deadline' },
            h(
              'button',
              {
                className: 'zt-cell-action' + (overdue ? ' zt-overdue-date' : ''),
                type: 'button',
                title: overdue ? '已延期，点击修改截止日期' : '点击修改截止日期',
                onClick: (event) => openCellEditor(item, 'deadline', event),
              },
              h('span', { className: 'zt-cell-text' }, item.deadline ? shortListDate(item.deadline) : '—'),
            ),
          );
        }
        if (key === 'owner' || key === 'begin' || key === 'end' || key === 'testtaskName' || key === 'date') {
          const text =
            key === 'owner'
              ? item.owner || '—'
              : key === 'testtaskName'
                ? item.testtaskName || '—'
                : key === 'date'
                  ? item.date
                    ? shortListDate(item.date)
                    : '—'
                  : item[key]
                    ? shortListDate(item[key])
                    : '—';
          return h('td', { key }, h('span', { className: 'zt-cell-text' }, text));
        }
        if (item.type !== 'story' && item.type !== 'bug' && item.type !== 'task') {
          return h('td', { key }, h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, statusLabel(item)));
        }
        return h(
          'td',
          { key },
          h(
            'button',
            {
              className: 'zt-cell-action',
              type: 'button',
              title: '点击修改' + (item.type === 'bug' ? '解决方案' : '状态'),
              onClick: (event) => openCellEditor(item, 'status', event),
            },
            h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, statusLabel(item)),
          ),
        );
      };

      const QUICK_ACTIONS = [
        { key: 'story', label: '录入需求', icon: 'plus' },
        { key: 'bug', label: '录入 BUG', icon: 'plus' },
        { key: 'testcase', label: '生成测试用例', icon: null },
        { key: 'execution', label: '新增迭代', icon: 'plus' },
        { key: 'status', label: '修改状态', icon: null },
      ];

      const quickButtonNodes = (className) =>
        QUICK_ACTIONS.map((action) =>
          h(
            'button',
            {
              key: action.key,
              className: className,
              type: 'button',
              onClick: () =>
                action.key === 'execution' ? startExecutionFlow() : send('', { type: 'quick', value: action.key }),
            },
            action.icon ? h(GlyphIcon, { name: action.icon, size: 16 }) : null,
            action.label,
          ),
        );

      const renderComposerMenu = () => {
        if (!composerMenu) return null;
        const type = composerMenu.type;
        const query = String(composerMenu.query || '').trim().toLowerCase();
        const head =
          type === 'commands'
            ? query
              ? '功能：' + composerMenu.query
              : '更多功能'
            : type === 'at'
              ? query
                ? '迭代：@' + composerMenu.query
                : '选择迭代作为上下文'
              : '选择模型';
        let body = null;
        if (type === 'commands') {
          const list = QUICK_ACTIONS.filter((action) => !query || action.label.toLowerCase().includes(query));
          body = list.length
            ? list.map((action) =>
                h(
                  'button',
                  { key: action.key, className: 'zt-menu-item', type: 'button', onClick: () => runQuickFromMenu(action) },
                  action.icon ? h(GlyphIcon, { name: action.icon, size: 16 }) : h('span', { className: 'zt-menu-icon-placeholder' }),
                  h('span', { className: 'zt-menu-item-main' }, action.label),
                ),
              )
            : h('div', { className: 'zt-menu-empty' }, '没有匹配的功能');
        } else if (type === 'at') {
          const list = (iterationOptions || []).filter(
            (option) =>
              !query ||
              option.name.toLowerCase().includes(query) ||
              option.projectName.toLowerCase().includes(query),
          );
          body = iterationLoading && !iterationOptions
            ? h('div', { className: 'zt-menu-empty' }, '正在读取迭代列表…')
            : list.length
              ? list.slice(0, 60).map((option) =>
                  h(
                    'button',
                    {
                      key: option.projectId + ':' + option.id,
                      className: 'zt-menu-item',
                      type: 'button',
                      onClick: () => selectIterationForContext(option),
                    },
                    h('span', { className: 'zt-menu-item-main' }, option.name),
                    h('span', { className: 'zt-menu-item-meta' }, option.projectName + (option.statusText ? ' · ' + option.statusText : '')),
                  ),
                )
              : h('div', { className: 'zt-menu-empty' }, '没有匹配的迭代');
        } else if (type === 'models') {
          const state = modelState;
          body = !state
            ? h('div', { className: 'zt-menu-empty' }, '正在读取模型列表…')
            : state.groups && state.groups.length
              ? state.groups.map((group) =>
                  h(
                    'div',
                    { key: group.provider, className: 'zt-menu-group' },
                    h('div', { className: 'zt-menu-group-label' }, group.label || group.provider),
                    group.models.map((model) =>
                      h(
                        'button',
                        {
                          key: group.provider + ':' + model.id,
                          className:
                            'zt-menu-item' +
                            (state.current && state.current.provider === group.provider && state.current.model === model.id
                              ? ' zt-menu-item-active'
                              : ''),
                          type: 'button',
                          onClick: () => selectModel(group, model),
                        },
                        h('span', { className: 'zt-menu-item-main' }, model.name || model.id),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'zt-menu-empty' }, '没有可用的模型');
        }
        return [
          h('div', { key: 'backdrop', className: 'zt-menu-backdrop', onClick: closeComposerMenu }),
          h(
            'div',
            { key: 'menu', className: 'zt-composer-menu' + (type === 'models' ? ' zt-composer-menu-right' : '') },
            h('div', { className: 'zt-menu-head' }, head),
            h('div', { className: 'zt-menu-body' }, body),
          ),
        ];
      };

      const renderHistoryMenu = () => {
        const active = conversations.filter((c) => !c.archived);
        const archived = conversations.filter((c) => c.archived);
        const row = (c) =>
          h(
            'div',
            {
              key: c.id,
              className:
                'zt-history-item' +
                (c.id === activeId ? ' zt-history-item-active' : '') +
                (c.id === editingConvId ? ' zt-history-item-editing' : ''),
            },
            editingConvId === c.id
              ? h(
                  'div',
                  { className: 'zt-history-edit', key: 'edit' },
                  h('input', {
                    className: 'zt-history-input',
                    value: editingTitle,
                    autoFocus: true,
                    maxLength: 80,
                    'aria-label': '修改会话标题',
                    onChange: (e) => setEditingTitle(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        saveConversationTitle(c.id, editingTitle);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingConvId('');
                      }
                    },
                    onBlur: () => {
                      if (editingConvId === c.id) saveConversationTitle(c.id, editingTitle);
                    },
                  }),
                )
              : h(
                  'button',
                  {
                    className: 'zt-history-main',
                    type: 'button',
                    title: c.title || '新会话',
                    onClick: () => {
                      switchConversation(c.id);
                      setHistoryOpen(false);
                    },
                  },
                  h('span', { className: 'zt-history-title' }, c.title || '新会话'),
                  h('span', { className: 'zt-history-time' }, formatChatTime(c.updatedAt)),
                ),
            editingConvId === c.id
              ? null
              : h(
                  'button',
                  {
                    className: 'zt-history-action',
                    type: 'button',
                    title: '重命名会话',
                    'aria-label': '重命名会话',
                    onClick: (e) => {
                      e.stopPropagation();
                      startRenameConversation(c);
                    },
                  },
                  h(GlyphIcon, { name: 'edit', size: 16 }),
                ),
            h(
              'button',
              {
                className: 'zt-history-action',
                type: 'button',
                title: c.archived ? '移出归档' : '归档会话',
                'aria-label': c.archived ? '移出归档' : '归档会话',
                onClick: (e) => {
                  e.stopPropagation();
                  toggleConversationArchived(c.id);
                },
              },
              h(GlyphIcon, { name: c.archived ? 'folder-open' : 'archive', size: 16 }),
            ),
            h(
              'button',
              {
                className: 'zt-history-action',
                type: 'button',
                title: '删除会话',
                'aria-label': '删除会话',
                onClick: (e) => {
                  e.stopPropagation();
                  deleteConversation(c.id);
                },
              },
              h(GlyphIcon, { name: 'trash', size: 16 }),
            ),
          );
        return [
          h('div', { key: 'backdrop', className: 'zt-menu-backdrop', onClick: () => setHistoryOpen(false) }),
          h(
            'div',
            { key: 'menu', className: 'zt-history-menu' },
            h('div', { className: 'zt-history-head' }, '历史会话'),
            h(
              'div',
              { className: 'zt-history-list' },
              active.length ? active.map(row) : h('div', { className: 'zt-history-empty' }, '暂无会话'),
              archived.length
                ? h(
                    'button',
                    {
                      className: 'zt-history-archived-toggle',
                      type: 'button',
                      onClick: () => setShowArchived((v) => !v),
                    },
                    h('span', null, '已归档会话 (' + archived.length + ')'),
                    h(GlyphIcon, { name: showArchived ? 'chevron-down' : 'chevron-right', size: 16 }),
                  )
                : null,
              showArchived ? archived.map(row) : null,
            ),
          ),
        ];
      };

      const startExecutionFlow = async () => {
        try {
          await api('/zentao/api/status-options');
        } catch (error) {
          setActionError('插件宿主端还是旧版本（缺少新增迭代相关接口），请重启 DeepSeek Harness 后再试。');
          return;
        }
        send('', { type: 'quick', value: 'execution' });
      };

      const stripTriggerToken = (value, marker) => {
        const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return value.replace(new RegExp('(^|\\s)' + escaped + '[^\\s' + escaped + ']*$'), '$1').replace(/\s+$/, '');
      };

      const closeComposerMenu = () => setComposerMenu(null);

      const runQuickFromMenu = (action) => {
        setComposerMenu(null);
        const stripped = stripTriggerToken(input, '/');
        if (stripped !== input) setInput(stripped);
        if (action.key === 'execution') startExecutionFlow();
        else send('', { type: 'quick', value: action.key });
      };

      const ensureIterations = async () => {
        if (iterationOptions || iterationLoading) return;
        setIterationLoading(true);
        try {
          const tree = await api('/zentao/api/tree');
          const list = (tree && tree.projects) || [];
          const groups = await Promise.all(
            list.map(async (project) => {
              try {
                const data = await api('/zentao/api/executions?projectId=' + project.id);
                return (data.executions || []).map((exec) => ({
                  projectId: Number(project.id),
                  projectName: project.name,
                  id: Number(exec.id),
                  name: exec.name,
                  status: exec.status,
                  statusText: exec.statusText || '',
                }));
              } catch (error) {
                return [];
              }
            }),
          );
          setIterationOptions(groups.flat());
        } catch (error) {
          setActionError('读取迭代列表失败：' + error.message);
        } finally {
          setIterationLoading(false);
        }
      };

      const selectIterationForContext = (option) => {
        setComposerMenu(null);
        const stripped = stripTriggerToken(input, '@');
        if (stripped !== input) setInput(stripped);
        addContext({
          type: 'execution',
          id: option.id,
          title: option.name,
          projectId: option.projectId,
          projectName: option.projectName,
        });
      };

      const analyzeComposerInput = (value) => {
        const slash = value.match(/(^|\s)\/([^\s/]*)$/);
        if (slash) {
          setComposerMenu({ type: 'commands', query: slash[2] });
          return;
        }
        const at = value.match(/(^|\s)@([^\s@]*)$/);
        if (at) {
          setComposerMenu({ type: 'at', query: at[2] });
          ensureIterations();
          return;
        }
        setComposerMenu((prev) => (prev && (prev.type === 'commands' || prev.type === 'at') ? null : prev));
      };

      const toggleCommandsMenu = () => {
        setComposerMenu((prev) => (prev && prev.type === 'commands' ? null : { type: 'commands', query: '' }));
      };

      const openModelMenu = async () => {
        setComposerMenu((prev) => (prev && prev.type === 'models' ? null : { type: 'models' }));
        if (modelState) return;
        try {
          const data = await api('/zentao/api/models');
          if (!data.ok) throw new Error(data.error || '读取模型失败');
          setModelState(data);
        } catch (error) {
          setComposerMenu(null);
          setActionError('模型选择不可用：' + error.message);
        }
      };

      const selectModel = async (group, model) => {
        try {
          const data = await api('/zentao/api/model', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ provider: group.provider, model: model.id }),
          });
          if (!data.ok) throw new Error(data.error || '切换失败');
          setModelState((prev) =>
            Object.assign({}, prev || {}, {
              current: { provider: group.provider, model: model.id },
              currentName: model.name,
            }),
          );
          setComposerMenu(null);
        } catch (error) {
          setActionError('切换模型失败：' + error.message);
        }
      };

      const transcribeRecorder = async (rec, session) => {
        const merged = mergeFloat32(rec.chunks);
        if (!merged.length) return '';
        const wav = encodeWavPcm16(resampleLinear(merged, rec.audioCtx.sampleRate, 16000), 16000);
        const data = await api('/zentao/api/transcribe', {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify({ audioBase64: bytesToBase64(wav) }),
        });
        if (voiceSessionRef.current !== session) return '';
        if (!data.ok) throw new Error(data.error || '识别失败');
        return String(data.text || '').trim();
      };

      const startRecording = async () => {
        if (recording || transcribing || voiceStartingRef.current) return;
        voiceStartingRef.current = true;
        setVoiceStarting(true);
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const AudioCtor = window.AudioContext || window.webkitAudioContext;
          const audioCtx = new AudioCtor({ sampleRate: 16000 });
          const source = audioCtx.createMediaStreamSource(stream);
          const processor = audioCtx.createScriptProcessor(4096, 1, 1);
          const chunks = [];
          processor.onaudioprocess = (event) => chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
          source.connect(processor);
          processor.connect(audioCtx.destination);
          recorderRef.current = { stream, audioCtx, source, processor, chunks };
          voiceBaseRef.current = input;
          voiceSessionRef.current += 1;
          const session = voiceSessionRef.current;
          setRecording(true);
          // 边说边识别：每 2.5 秒把已有录音送去识别，实时替换输入框里的转写，
          // 停下时再完整识别一次以拿到最终文本。
          voicePartialTimerRef.current = setInterval(async () => {
            const current = recorderRef.current;
            if (!current || voicePartialBusyRef.current || voiceSessionRef.current !== session) return;
            voicePartialBusyRef.current = true;
            try {
              const text = await transcribeRecorder(current, session);
              if (text && voiceSessionRef.current === session) {
                const base = voiceBaseRef.current.replace(/\s+$/, '');
                setInput((base ? base + ' ' : '') + text);
              }
            } catch (error) {
              /* keep recording; the final pass reports errors */
            } finally {
              voicePartialBusyRef.current = false;
            }
          }, 2500);
        } catch (error) {
          setActionError('无法访问麦克风：' + error.message);
        } finally {
          voiceStartingRef.current = false;
          setVoiceStarting(false);
        }
      };

      const stopRecording = async () => {
        const rec = recorderRef.current;
        if (!rec) return;
        if (voicePartialTimerRef.current) {
          clearInterval(voicePartialTimerRef.current);
          voicePartialTimerRef.current = null;
        }
        recorderRef.current = null;
        setRecording(false);
        setTranscribing(true);
        voiceSessionRef.current += 1;
        const session = voiceSessionRef.current;
        try {
          if (rec.processor) rec.processor.disconnect();
          if (rec.source) rec.source.disconnect();
          rec.stream.getTracks().forEach((track) => track.stop());
          await rec.audioCtx.close();
          const text = await transcribeRecorder(rec, session);
          if (text) {
            const base = String(voiceBaseRef.current || '').replace(/\s+$/, '');
            setInput((base ? base + ' ' : '') + text);
          } else {
            setActionError('没有识别出内容，请重试');
          }
        } catch (error) {
          if (error && error.name === 'AbortError') setActionError('语音识别超时，请重试');
          else setActionError('语音识别失败：' + error.message);
        } finally {
          setTranscribing(false);
        }
      };

      const cellCurrentText = (editor) => {
        if (!editor) return '';
        if (editor.field === 'assignee') {
          return String(editor.item.assignedTo || '').replace(/^[A-Za-z]:/, '').trim();
        }
        if (editor.field === 'module') return String(editor.item.moduleName || '未指定模块');
        if (editor.field === 'priority') return editor.item.priority ? 'P' + editor.item.priority : '';
        if (editor.field === 'execution') return String(editor.item.executionName || '');
        if (editor.field === 'bugStatus') return String(editor.item.statusText || editor.item.status || '');
        return editor.item.type === 'bug'
          ? editor.item.resolution || editor.item.statusText
          : editor.item.stage || editor.item.statusText;
      };

      const openCellEditor = (item, field, event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setActionError('');
        setCellEditor({ item, field, x: rect.left, y: rect.bottom + 6, options: [], loading: true, busy: false });
        const fail = (message) => {
          setCellEditor(null);
          setActionError(message);
        };
        if (item.type === 'bug' && field === 'priority') {
          setCellEditor({
            item,
            field,
            x: rect.left,
            y: rect.bottom + 6,
            options: [
              { value: '1', label: 'P1' },
              { value: '2', label: 'P2' },
              { value: '3', label: 'P3' },
              { value: '4', label: 'P4' },
            ],
            loading: false,
            busy: false,
          });
          return;
        }
        if (item.type === 'task' && field === 'priority') {
          setCellEditor({
            item,
            field,
            x: rect.left,
            y: rect.bottom + 6,
            options: [
              { value: '1', label: 'P1' },
              { value: '2', label: 'P2' },
              { value: '3', label: 'P3' },
            ],
            loading: false,
            busy: false,
          });
          return;
        }
        if ((item.type === 'task' || item.type === 'story') && field === 'module') {
          api('/zentao/api/' + (item.type === 'task' ? 'task' : 'story') + '-module-options?id=' + item.id)
            .then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取模块失败');
              const modules = data.modules || [];
              if (!modules.length) throw new Error('没有可用的模块');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: modules.map((module) => ({ value: module.value, label: module.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (item.type === 'bug' && field === 'bugStatus') {
          api('/zentao/api/bug-status-options?id=' + item.id)
            .then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取 BUG 状态失败');
              const options = data.options || [];
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: options.map((option) => ({ value: option.key, label: option.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (item.type === 'task' && field === 'status') {
          api('/zentao/api/task-status-options?id=' + item.id)
            .then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取任务状态失败');
              const options = data.options || [];
              if (!options.length) throw new Error('当前账号没有可执行的任务状态操作');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: options.map((option) => ({ value: option.key, label: option.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (item.type === 'task' && field === 'execution') {
          api('/zentao/api/task-execution-options?id=' + item.id)
            .then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取所属迭代失败');
              const options = data.options || [];
              if (!options.length) throw new Error('没有可移动的迭代');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: options.map((option) => ({ value: option.value, label: option.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (item.type === 'task' && field === 'assignee') {
          api('/zentao/api/task-assign-options?id=' + item.id)
            .then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || '读取可指派成员失败');
              const users = data.users || [];
              if (!users.length) throw new Error('没有可指派的成员');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: users.map((user) => ({ value: user.value, label: user.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (field === 'deadline' && item.type === 'task') {
          const today = new Date().toISOString().slice(0, 10);
          setCellEditor({
            item,
            field,
            x: rect.left,
            y: rect.bottom + 6,
            options: [],
            loading: false,
            busy: false,
            dateMode: true,
            dateValue: item.deadline && /^\d{4}-\d{2}-\d{2}$/.test(item.deadline) ? item.deadline : today,
          });
          return;
        }
        if (field === 'status') {
          const load = statusMenu ? Promise.resolve({ ok: true, options: statusMenu }) : api('/zentao/api/status-options');
          load
            .then((data) => {
              const all = (data && data.options) || {};
              if (!statusMenu) setStatusMenu(all);
              const list = (item.type === 'bug' ? all.bug : all.story) || [];
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, {
                      options: list.map((option) => ({ value: option.key, label: option.label })),
                      loading: false,
                    })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (field === 'storyStatus') {
          api('/zentao/api/story-status-options?id=' + item.id)
            .then((data) => {
              const options = (data && data.options) || [];
              if (!options.length) throw new Error('当前账号没有可执行的状态操作');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, { options: options.map((option) => ({ value: option.key, label: option.label })), loading: false })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        if (field === 'module') {
          api('/zentao/api/bug-module-options?id=' + item.id)
            .then((data) => {
              const modules = (data && data.modules) || [];
              if (!modules.length) throw new Error('当前账号没有修改该 BUG 模块的权限');
              setCellEditor((prev) =>
                prev && prev.item === item && prev.field === field
                  ? Object.assign({}, prev, { options: modules.map((module) => ({ value: module.value, label: module.label })), loading: false })
                  : prev,
              );
            })
            .catch((error) => fail(error.message));
          return;
        }
        const executionId = Number(item.executionId || (selection && selection.executionId)) || 0;
        api('/zentao/api/assign-options?type=' + item.type + '&id=' + item.id + (executionId ? '&executionId=' + executionId : ''))
          .then((data) => {
            if (!data || !data.ok) throw new Error((data && data.error) || '读取可指派成员失败');
            const users = data.users || [];
            if (!users.length) throw new Error('没有可指派的成员');
            setCellEditor((prev) =>
              prev && prev.item === item && prev.field === field
                ? Object.assign({}, prev, {
                    options: users.map((user) => ({ value: user.value, label: user.label })),
                    loading: false,
                  })
                : prev,
            );
          })
          .catch((error) => fail(error.message));
      };

      const closeCellEditor = () => setCellEditor(null);

      const applyCellOption = async (option) => {
        const editor = cellEditor;
        if (!editor || editor.busy) return;
        setCellEditor(Object.assign({}, editor, { busy: true }));
        try {
          let result;
          if (editor.field === 'priority' && editor.item.type === 'bug') {
            result = await api('/zentao/api/bug-priority', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, priority: Number(option.value) }),
            });
            if (!result.ok) throw new Error(result.error || '优先级修改失败');
          } else if (editor.field === 'priority' && editor.item.type === 'task') {
            result = await api('/zentao/api/task-priority', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, priority: Number(option.value) }),
            });
            if (!result.ok) throw new Error(result.error || '优先级修改失败');
          } else if (editor.field === 'module' && (editor.item.type === 'task' || editor.item.type === 'story')) {
            result = await api('/zentao/api/' + (editor.item.type === 'task' ? 'task-module' : 'story-module'), {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, moduleId: Number(option.value) }),
            });
            if (!result.ok) throw new Error(result.error || '模块修改失败');
          } else if (editor.field === 'status' && editor.item.type === 'task') {
            result = await api('/zentao/api/task-status', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, statusKey: option.value }),
            });
            if (!result.ok) throw new Error(result.error || '任务状态修改失败');
          } else if (editor.field === 'bugStatus' && editor.item.type === 'bug') {
            result = await api('/zentao/api/bug-status', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({
                id: editor.item.id,
                statusKey: option.value,
                executionId: Number(editor.item.executionId) || 0,
              }),
            });
            if (!result.ok) throw new Error(result.error || 'BUG 状态修改失败');
          } else if (editor.field === 'execution' && editor.item.type === 'task') {
            result = await api('/zentao/api/task-execution', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, executionId: Number(option.value) }),
            });
            if (!result.ok) throw new Error(result.error || '所属迭代修改失败');
          } else if (editor.field === 'assignee' && editor.item.type === 'task') {
            result = await api('/zentao/api/task-assignee', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, assignedTo: option.value }),
            });
            if (!result.ok) throw new Error(result.error || '任务指派失败');
          } else if (editor.field === 'status' || editor.field === 'storyStatus') {
            result = await api('/zentao/api/status', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ targetType: editor.field === 'storyStatus' ? 'storyStatus' : editor.item.type, id: editor.item.id, statusKey: option.value }),
            });
            if (!result.ok) throw new Error(result.error || '状态修改失败');
          } else if (editor.field === 'module') {
            result = await api('/zentao/api/bug-module', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id: editor.item.id, moduleId: option.value }),
            });
            if (!result.ok) throw new Error(result.error || '模块修改失败');
          } else {
            result = await api('/zentao/api/assignee', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ type: editor.item.type, id: editor.item.id, assignedTo: option.value }),
            });
            if (!result.ok) throw new Error(result.error || '指派失败');
          }
          setCellEditor(null);
          // 优先级先在本地生效，避免等待整表刷新前看起来「没改成」
          if (editor.field === 'priority' && editor.item.type === 'bug') {
            const nextPriority = Number(option.value);
            setItems((prev) =>
              Object.assign({}, prev, {
                bug: (prev.bug || []).map((row) =>
                  String(row.id) === String(editor.item.id) ? Object.assign({}, row, { priority: nextPriority }) : row,
                ),
              }),
            );
          }
          const fastTaskStatus = editor.field === 'status' && editor.item.type === 'task';
          if (fastTaskStatus) {
            // 任务状态先在本地生效，界面立刻变；整表刷新放到后台静默对齐。
            const nextStatus = String(option.value || '');
            const nextText = String(option.label || nextStatus || '');
            const patchRow = (row) =>
              String(row.id) === String(editor.item.id)
                ? Object.assign({}, row, {
                    status: nextStatus,
                    statusText: nextText,
                    done: nextStatus === 'done' || nextStatus === 'closed',
                  })
                : row;
            setItems((prev) => Object.assign({}, prev, { task: (prev.task || []).map(patchRow) }));
            setTeamTasks((prev) => Object.assign({}, prev, { rows: (prev.rows || []).map(patchRow) }));
            if (selection.executionId) loadItems(selection.executionId, true, 'task').catch(() => {});
            if (view === 'team') {
              teamFreshAtRef.current = 0;
              loadTeamTasks(true, { tab: 'open', filters: teamFilters, sort: teamSort, page: teamPage, pageSize: teamPageSize, force: true }).catch(() => {});
            }
          } else {
            if (selection.executionId) {
              if (view === 'bugs') {
                // BUG 视图先刷新 BUG 聚合；项目列表在后台同步，别挡着当前列表。
                loadItems(selection.executionId, true, 'bug').catch(() => {});
              } else {
                await loadItems(selection.executionId, true, tab);
              }
            }
            if (view === 'team') {
              teamFreshAtRef.current = 0;
              await loadTeamTasks(true, { tab: 'open', filters: teamFilters, sort: teamSort, page: teamPage, pageSize: teamPageSize });
            }
          }
          if (view === 'bugs') {
            await loadTeamBugs(true);
          }
          // 已有数据就先复用（切视图不重算），只有没数据时才去取；后台由 SWR 补新。
          if (view === 'dashboard' || view === 'calendar') {
            if (!myTasksRef.current.tasks.length) await loadMyTasks(false);
          }
        } catch (error) {
          setCellEditor(null);
          setActionError(error.message);
        }
      };

      const submitTaskDeadline = async () => {
        const editor = cellEditor;
        if (!editor || editor.field !== 'deadline' || editor.busy) return;
        const value = String(editor.dateValue || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          setActionError('请选择截止日期');
          return;
        }
        setCellEditor(Object.assign({}, editor, { busy: true }));
        try {
          const result = await api('/zentao/api/task-deadline', {
            method: 'POST',
            headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
            body: JSON.stringify({ id: editor.item.id, deadline: value }),
          });
          if (!result.ok) throw new Error(result.error || '截止日期修改失败');
          setCellEditor(null);
          if (selection.executionId) await loadItems(selection.executionId, true);
          if (view === 'team') {
            teamFreshAtRef.current = 0;
            await loadTeamTasks(true, { tab: 'open', filters: teamFilters, sort: teamSort, page: teamPage, pageSize: teamPageSize });
          }
          // 已有数据就先复用（切视图不重算），只有没数据时才去取；后台由 SWR 补新。
          if (view === 'dashboard' || view === 'calendar') {
            if (!myTasksRef.current.tasks.length) await loadMyTasks(false);
          }
        } catch (error) {
          setCellEditor(null);
          setActionError(error.message);
        }
      };

      const moveColumn = (fromKey, toKey, side) => {
        if (!fromKey || !toKey || fromKey === toKey) return;
        const order = orderedColumns.map((column) => column.key).filter((key) => key !== fromKey);
        let index = order.indexOf(toKey);
        if (index < 0) return;
        if (side === 'after') index += 1;
        order.splice(index, 0, fromKey);
        setColOrder(order);
        saveColOrder(order);
      };

      const toggleSort = (key) => {
        setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
      };

      // Empty cells always sink to the bottom, in both directions.
      const sortedList = (() => {
        if (!sort.key) return list;
        const column = ACTIVE_COLUMNS.find((c) => c.key === sort.key);
        if (!column) return list;
        const direction = sort.dir === 'desc' ? -1 : 1;
        const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
        return list.slice().sort((a, b) => {
          const va = column.value(a);
          const vb = column.value(b);
          const emptyA = va === null || va === '' || va === undefined;
          const emptyB = vb === null || vb === '' || vb === undefined;
          if (emptyA && emptyB) return 0;
          if (emptyA) return 1;
          if (emptyB) return -1;
          if (column.type === 'number') return (va - vb) * direction;
          return collator.compare(String(va), String(vb)) * direction;
        });
      })();

      // Client-side auto filter over the tree: project matches keep all their
      // iterations; iteration matches narrow the children list.
      const query = filter.trim().toLowerCase();
      const hit = (id, name) =>
        !query || String(name || '').toLowerCase().indexOf(query) >= 0 || String(id).indexOf(query) >= 0;
      // "显示进行中": only items whose status is doing; off shows everything.
      const showProject = (project) => !showActiveOnly || project.status === 'doing';
      const showExecution = (execution) => !showActiveOnly || execution.status === 'doing';
      const visibleProjects = projects
        .filter(showProject)
        .map((project) => {
          const projectHit = hit(project.id, project.name);
          const all = (execs[project.id] || []).filter(showExecution);
          const execHits = query ? all.filter((e) => hit(e.id, e.name)) : all;
          const show = !query || projectHit || execHits.length > 0;
          return { project, show, projectHit, execs: query && !projectHit ? execHits : all };
        })
        .filter((item) => item.show)
        .sort((a, b) => {
          if (!treeSort.key) return 0;
          const direction = treeSort.dir === 1 ? 1 : -1;
          if (treeSort.key === 'name') {
            const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
            return collator.compare(a.project.name, b.project.name) * direction;
          }
          if (treeSort.key === 'status') {
            const rankA = projectStatusRank(a.project.status);
            const rankB = projectStatusRank(b.project.status);
            if (rankA !== rankB) return (rankA - rankB) * direction;
            return a.project.name.localeCompare(b.project.name, 'zh-Hans-CN');
          }
          return 0;
        });

      const nativeMode = chatMode === 'native';
      if (chatMode === null) {
        return h(
          'div',
          { className: 'zt-root zt-boot' + (isMac ? ' zt-mac' : '') },
          h('div', { className: 'zt-boot-hint' }, '正在加载禅道工作台…'),
        );
      }

      // 按任务标题猜最可能的迭代：迭代名/项目名整词命中优先，其次按二元组相似度打分
      const matchIterationByTitle = (title, iterations) => {
        const normalize = (value) =>
          String(value || '')
            .toLowerCase()
            .replace(/[\s\u3000]+/g, '')
            .replace(/[（）()【】\[\]「」『』<>《》,，.。:：;；!！?？'"`~!@#$%^&*_+=|\\/-]+/g, '');
        const bigrams = (value) => {
          const out = new Set();
          const text = String(value || '');
          for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
          return out;
        };
        const name = normalize(title);
        if (!name || !Array.isArray(iterations) || !iterations.length) return null;
        const nameSet = bigrams(name);
        let best = null;
        for (const item of iterations) {
          const iterName = normalize(item.name);
          const projectName = normalize(item.projectName);
          if (!iterName && !projectName) continue;
          let score = 0;
          // 迭代名整词出现在标题里（去掉版本号后缀再比一次）
          const bare = iterName.replace(/v?\d+([._]\d+)*$/g, '');
          if (iterName.length >= 2 && name.includes(iterName)) score = 1;
          else if (bare.length >= 2 && name.includes(bare)) score = 0.85;
          else if (iterName.includes(name) && name.length >= 2) score = 0.7;
          // 二元组重合度
          const iterSet = bigrams(iterName + projectName);
          let shared = 0;
          for (const gram of nameSet) if (iterSet.has(gram)) shared += 1;
          const overlap = shared / Math.max(1, Math.min(nameSet.size, iterSet.size));
          score = Math.max(score, overlap * 0.9);
          if (projectName && projectName.length >= 2 && name.includes(projectName)) score = Math.max(score, 0.75);
          const better =
            !best ||
            score > best.score ||
            (Math.abs(score - best.score) < 1e-6 &&
              ((item.status === 'doing' && best.item.status !== 'doing') ||
                (item.status === best.item.status && String(item.begin || '') > String(best.item.begin || ''))));
          if (better) best = { item, score };
        }
        return best && best.score >= 0.34 ? best.item : null;
      };

      const submitQuickAdd = async (event) => {
        if (event) {
          event.preventDefault();
          if (event.stopPropagation) event.stopPropagation();
        }
        if (quickAddBusy) return;
        const raws = quickAddText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        if (!raws.length) return;
        if (!me.account) {
          setQuickAddMessage({ tone: 'error', text: '当前账号未加载，无法指派给自己' });
          return;
        }
        setQuickAddBusy(true);
        setQuickAddMessage(null);
        const today = naturalTodayKey();
        let created = 0;
        let lastError = '';
        const createdRows = [];
        const failed = [];
        try {
          // 进日历页时已经预取过迭代列表，这里直接复用，否则每添加一次都要等一次网络。
          let iterations = quickIterations;
          if (!iterations.length) {
            const iterationRes = await api('/zentao/api/iterations');
            if (!iterationRes || !iterationRes.ok) {
              throw new Error((iterationRes && iterationRes.error) || '读取迭代失败');
            }
            iterations = iterationRes.iterations || [];
          }
          setQuickIterations(iterations);
          // 每行按标题自动匹配最可能的迭代；匹配不到再落到「其他_001」
          const fallback = iterations.find((item) => String(item.name || '').trim() === '其他_001');
          const usedIterations = [];
          // 多行时并发 3 个创建请求（22.x 单请求 1–3 秒，串行会线性变慢）
          const runOne = async (raw) => {
            try {
              const lineText = raw.replace(BATCH_LINE_PREFIX, '');
              const parsed = parseNaturalTask(lineText, today);
              const title = String(parsed.title || raw).trim();
              if (!title) throw new Error('任务标题为空');
              // 既没写日期也没写时间：落到今天，但要排在「当前时间」之后，
              // 避免自动排到已经过去的时间段里。
              const dateOnly = parseNaturalDate(lineText, today);
              const hadDate = String(dateOnly.title || '').trim() !== String(lineText).trim();
              const hadTime = parseNaturalTime(dateOnly.title).startTime != null;
              const autoStart = (() => {
                if (hadDate || hadTime) return null;
                const nowDate = new Date();
                const minutes = nowDate.getHours() * 60 + nowDate.getMinutes();
                const step = 15;
                const next = Math.ceil((minutes + 5) / step) * step;
                return Math.min(next, 23 * 60 + 45);
              })();
              const target = matchIterationByTitle(title, iterations) || fallback;
              if (!target) throw new Error('未找到可用的迭代');
              const deadline = parsed.date || today;
              const payload = {
                title,
                description: '',
                assignedTo: me.account,
                priority: 3,
                deadline,
                estStarted: deadline,
                estimate:
                  parsed.startTime != null && parsed.endTime != null
                    ? Math.max(0.25, Math.round(((parsed.endTime - parsed.startTime) / 60) * 4) / 4)
                    : parsed.startTime != null
                      ? 0.5
                      : 0,
                executionId: target.id,
                projectId: target.projectId,
                storyId: 0,
              };
              // 禅道网关偶发 503 no available server；这种是临时的，自动重试两次。
              let res = null;
              for (let attempt = 0; attempt < 3; attempt += 1) {
                res = await apiCreate('/zentao/api/task-create', payload);
                if (res && res.ok) break;
                const msg = String((res && res.error) || '');
                const transient = /503|502|504|no available server|bad gateway|服务不可用|请求被中断/i.test(msg);
                if (!transient || attempt === 2) break;
                setQuickAddMessage({ tone: '', text: '禅道服务暂时不可用，正在重试（' + (attempt + 2) + '/3）…' });
                await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 2000 : 5000));
              }
              if (!res || !res.ok) throw new Error((res && res.error) || '创建任务失败');
              if (usedIterations.indexOf(target.name) < 0) usedIterations.push(target.name);
              const item = res.result || {};
              const startAt = parsed.startTime != null ? Number(parsed.startTime) : autoStart;
              if (startAt != null && item.id != null) {
                setCalendarDayTimes((prev) => Object.assign({}, prev, { [String(item.id)]: startAt }));
              }
              if (parsed.startTime != null && parsed.endTime != null && item.id != null) {
                const span = Math.max(15, Number(parsed.endTime) - Number(parsed.startTime));
                setCalendarDayDurations((prev) => Object.assign({}, prev, { [String(item.id)]: span }));
              }
              created += 1;
              const estimate =
                parsed.startTime != null && parsed.endTime != null
                  ? Math.max(0.25, Math.round(((parsed.endTime - parsed.startTime) / 60) * 4) / 4)
                  : parsed.startTime != null
                    ? 0.5
                    : 0;
              const newRow = {
                id: item.id,
                type: 'task',
                title,
                status: 'wait',
                statusText: '未开始',
                deadline,
                estStarted: deadline,
                estimate,
                assignedTo: me.realname || me.account,
                assignedToAccount: me.account,
                execution: Number(target.id) || 0,
                project: Number(target.projectId) || 0,
                executionId: target.id,
                executionName: target.name,
                projectId: target.projectId,
                projectName: target.projectName || '',
                assignedDate: '',
                parent: 0,
                done: false,
                url: item.id != null ? `/task-view-${item.id}.html` : '',
              };
              createdRows.push(newRow);
              if (item.id != null) createdTaskRowsRef.current.set(String(item.id), newRow);
            } catch (error) {
              failed.push(raw);
              const message = error && error.message ? error.message : String(error);
              lastError = /abort|aborted|Failed to fetch|network error/i.test(message)
                ? '请求被中断（服务端响应慢或连接被重置）'
                : message;
            }
          };
          const workers = new Array(Math.min(3, raws.length)).fill(0);
          const cursor = { index: 0 };
          await Promise.all(workers.map(async () => {
            while (cursor.index < raws.length) {
              const raw = raws[cursor.index];
              cursor.index += 1;
              await runOne(raw);
            }
          }));
          if (created) {
            // 先把新任务插到本地列表里（日历立刻能看到），再让宿主在后台刷新；
            // 不再 await 全量刷新，否则添加待办要等几十秒。
            if (createdRows.length) {
              myTasksSeqRef.current += 1;
              setMyTasks((prev) => {
                const existing = new Set((prev.tasks || []).map((row) => String(row.id)));
                const add = createdRows.filter((row) => !existing.has(String(row.id)));
                return Object.assign({}, prev, { loading: false, tasks: add.concat(prev.tasks || []) });
              });
            }
            // 新任务已经乐观插入列表，界面至此就算完成；后台刷新延后 1.2 秒再做，
            // 免得她一点「添加」就看到列表在转圈等网络。
            setTimeout(() => {
              loadMyTasks(false);
              loadDashboard(false);
            }, 1200);
          }
          if (failed.length) {
            setQuickAddText(failed.join('\n'));
            setQuickAddMessage({
              tone: 'error',
              text:
                '已添加 ' + created + ' 条，失败 ' + failed.length + ' 条' +
                (lastError ? '：' + lastError : '，可再次提交重试'),
            });
          } else {
            setQuickAddText('');
            setQuickAddMessage({
              tone: 'success',
              text:
                '已添加 ' + created + ' 条待办' +
                (usedIterations.length === 1
                  ? '（迭代「' + usedIterations[0] + '」）'
                  : usedIterations.length > 1
                    ? '（分布在 ' + usedIterations.length + ' 个迭代）'
                    : ''),
            });
          }
        } catch (error) {
          setQuickAddMessage({ tone: 'error', text: error && error.message ? error.message : String(error) });
        } finally {
          setQuickAddBusy(false);
        }
      };

      const renderQuickAdd = () =>
        h(
          'section',
          { className: 'zt-quick-add', 'aria-label': '添加待办' },
          h(
            'div',
            { className: 'zt-quick-add-head' },
            dashPanelHandle('quickAdd'),
            h('div', { className: 'zt-quick-add-title' }, '添加待办'),
            h('span', { className: 'zt-quick-add-hint' }, '支持日期、时间；多行会拆成多条'),
          ),
          h(
            'div',
            { className: 'zt-quick-add-row' },
            h('span', { className: 'zt-quick-add-icon', 'aria-hidden': true }, h(GlyphIcon, { name: 'plus', size: 16 })),
            h('textarea', {
              className: 'zt-quick-add-input',
              rows: 2,
              value: quickAddText,
              disabled: quickAddBusy,
              spellCheck: false,
              placeholder: '例如：今天上午九点做什么\n明天下午7点做什么',
              'aria-label': '一句话添加待办，可写日期和时间',
              onChange: (event) => {
                setQuickAddText(event.target.value);
                if (quickAddMessage) setQuickAddMessage(null);
              },
              onKeyDown: (event) => {
                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing) return;
                event.preventDefault();
                submitQuickAdd(event);
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'zt-btn zt-btn-primary zt-quick-add-btn',
                disabled: quickAddBusy || !quickAddText.trim(),
                onClick: submitQuickAdd,
              },
              quickAddBusy ? '添加中…' : '添加',
            ),
          ),
          h(
            'div',
            { className: 'zt-quick-add-meta' },
            '默认指派给自己 · ',
            (() => {
              const firstLine = String(quickAddText || '')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)[0];
              const guessed = firstLine ? matchIterationByTitle(firstLine, quickIterations) : null;
              if (guessed) {
                return h(
                  'span',
                  { className: 'zt-quick-add-iter is-guessed', title: '根据任务名称自动匹配，可在禅道里改' },
                  '迭代：' + (guessed.name || '未命名迭代'),
                );
              }
              return h('span', { className: 'zt-quick-add-iter' }, '迭代：「其他_001」');
            })(),
            ' · 优先级 P3 · 重复词按单次创建 · Enter 添加，Shift+Enter 换行',
          ),
          quickAddMessage
            ? h(
                'div',
                { className: 'zt-quick-add-msg' + (quickAddMessage.tone === 'error' ? ' is-error' : ' is-success'), role: 'status' },
                quickAddMessage.text,
              )
            : null,
        );

      const renderCalendar = () => {
        const isWeek = calendarMode === 'week';
        const isDay = calendarMode === 'day';
        const pad = (value) => String(value).padStart(2, '0');
        const dateKeyOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        const today = new Date();
        const todayKey = dateKeyOf(today);
        const byDate = new Map();
        // 子任务只在父任务的详情里展示，日历上不单独占块
        const visibleTasks = (myTasks.tasks || []).filter((task) => !(Number(task.parent) > 0));
        const calendarTasks = showDoneTasks ? visibleTasks : visibleTasks.filter((task) => !task.done);
        for (const task of calendarTasks || []) {
          if (!task.deadline) continue;
          if (!byDate.has(task.deadline)) byDate.set(task.deadline, []);
          byDate.get(task.deadline).push(task);
        }
        const reorderTasksFor = (dateKey, sourceId, targetId, before) => {
          const tasks = byDate.get(dateKey) || [];
          const ids = orderedTasksFor(tasks, dateKey, { doneLast: isWeek }).map((task) => String(task.id));
          const source = String(sourceId);
          const target = String(targetId);
          if (source === target || ids.indexOf(source) < 0 || ids.indexOf(target) < 0) return;
          const withoutSource = ids.filter((id) => id !== source);
          const targetIndex = withoutSource.indexOf(target);
          if (targetIndex < 0) return;
          withoutSource.splice(before ? targetIndex : targetIndex + 1, 0, source);
          setCalendarTaskOrder((prev) => Object.assign({}, prev, { [dateKey]: withoutSource }));
        };
        const setCalendarDropTarget = (dateKey, taskId, before) => {
          setCalDragTarget((prev) =>
            prev && prev.date === dateKey && prev.taskId === taskId && prev.before === before
              ? prev
              : { date: dateKey, taskId, before },
          );
        };
        const beginCalendarTaskDrag = (event, task, dateKey) => {
          dragTaskRef.current = task;
          setCalDragSource({ date: dateKey, taskId: String(task.id) });
          setCalDragTarget(null);
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            try {
              event.dataTransfer.setData('text/plain', String(task.id));
            } catch (error) {
              /* ignore */
            }
          }
        };
        const overCalendarTask = (event, task, dateKey) => {
          if (!dragTaskRef.current) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          const rect = event.currentTarget.getBoundingClientRect();
          setCalendarDropTarget(
            dateKey,
            String(task.id),
            event.clientY < rect.top + rect.height / 2,
          );
        };
        const dropCalendarTask = (event, task, dateKey) => {
          event.preventDefault();
          event.stopPropagation();
          const source = dragTaskRef.current;
          const rect = event.currentTarget.getBoundingClientRect();
          const before = event.clientY < rect.top + rect.height / 2;
          dragTaskRef.current = null;
          setCalDragTarget(null);
          setCalDragSource(null);
          if (!source) return;
          if (source.deadline === dateKey) {
            reorderTasksFor(dateKey, source.id, task.id, before);
          } else {
            moveTaskDeadline(source, dateKey);
          }
        };
        const endCalendarTaskDrag = () => {
          dragTaskRef.current = null;
          setCalDragTarget(null);
          setCalDragSource(null);
        };
        const weekNames = ['一', '二', '三', '四', '五', '六', '日'];
        const buildCell = (date, colIndex, colTotal) => {
          const key = dateKeyOf(date);
          const weekend = cnIsWeekendDay(date) && !cnIsMakeupWorkday(date);
          return h(
            'div',
            {
              key,
              'data-cal-date': key,
              className:
                'zt-cal-cell' +
                (weekend ? ' zt-cal-weekend' : '') +
                (key === todayKey ? ' zt-cal-today' : '') +
                (key === selectedDate ? ' zt-cal-selected' : '') +
                (colTotal && colIndex === colTotal - 1 ? ' zt-cal-col-last' : ''),
              onClick: () => setSelectedDate(key),
              onDoubleClick: () => openTaskModal(key),
              onDragOver: (event) => {
                event.preventDefault();
                if (calDragTarget) setCalDragTarget(null);
              },
              onDrop: (event) => {
                event.preventDefault();
                const task = dragTaskRef.current;
                dragTaskRef.current = null;
                setCalDragTarget(null);
                setCalDragSource(null);
                if (task && task.deadline !== key) moveTaskDeadline(task, key);
              },
            },
            (() => {
              const calLabel = lunarLabelOf(date);
              return h(
                'div',
                { className: 'zt-cal-day' },
                h(
                  'span',
                  { className: 'zt-cal-day-left' },
                  h('span', { className: 'zt-cal-day-num' }, date.getDate()),
                  CN_DAY_TAGS[key]
                    ? h(
                        'span',
                        {
                          className:
                            'zt-cal-holiday ' + (CN_DAY_TAGS[key] === '休' ? 'zt-cal-holiday-rest' : 'zt-cal-holiday-work'),
                        },
                        CN_DAY_TAGS[key],
                      )
                    : null,
                ),
                calLabel
                  ? h(
                      'span',
                      { className: 'zt-cal-lunar zt-cal-lunar-' + calLabel.type },
                      calLabel.text,
                    )
                  : null,
              );
            })(),
            h(
              'div',
              { className: 'zt-cal-tasks' + (isWeek ? '' : ' zt-cal-tasks-month') },
              orderedTasksFor(byDate.get(key) || [], key, { doneLast: true })
                .slice(0, isWeek ? undefined : 3)
                .map((task) => {
                  const isDragSource =
                    isWeek &&
                    calDragSource &&
                    calDragSource.date === key &&
                    calDragSource.taskId === String(task.id);
                  const isDropTarget =
                    isWeek &&
                    calDragTarget &&
                    calDragTarget.date === key &&
                    calDragTarget.taskId === String(task.id);
                  const isInactive = !task.done && (task.status === 'pause' || task.status === 'cancel');
                  const chipClass =
                    'zt-cal-task' +
                    (isWeek ? ' zt-cal-task-week' : ' zt-cal-task-month') +
                    (task.done ? ' zt-cal-task-done' : '') +
                    (isInactive ? ' zt-cal-task-inactive zt-cal-task-' + task.status : '') +
                    (isDragSource ? ' zt-cal-task-dragging' : '') +
                    (isDropTarget
                      ? calDragTarget.before
                        ? ' zt-cal-task-drop-before'
                        : ' zt-cal-task-drop-after'
                      : '');
                  const link = h(
                    'span',
                    {
                      className: 'zt-cal-task-link',
                      style: { '--zt-task-accent': iterAccentOf(task) },
                      title: task.title + (isInactive ? '（' + (task.statusText || '') + '）' : ''),
                      draggable: isWeek,
                      onDragStart: isWeek
                        ? (event) => beginCalendarTaskDrag(event, task, key)
                        : undefined,
                      onDragEnd: isWeek ? endCalendarTaskDrag : undefined,
                      onClick: (event) => {
                        // 日历里的任务只在本插件内打开详情，不再跳浏览器到禅道
                        event.stopPropagation();
                        setSelectedDate(key);
                        loadDayTaskDetail(task.id, task);
                      },
                      onDoubleClick: (event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        setActionError('');
                        setDayTitleEdit({ id: task.id, value: task.title || '', saving: false });
                      },
                    },
                    // 行内改名：跟在当前视图里直接编辑标题
                    dayTitleEdit && String(dayTitleEdit.id) === String(task.id)
                      ? h('input', {
                          className: 'zt-cal-task-title-input',
                          value: dayTitleEdit.value,
                          autoFocus: true,
                          onClick: (event) => event.stopPropagation(),
                          onDoubleClick: (event) => event.stopPropagation(),
                          onPointerDown: (event) => event.stopPropagation(),
                          onChange: (event) => setDayTitleEdit((prev) => (prev ? Object.assign({}, prev, { value: event.target.value }) : prev)),
                          onBlur: () => commitDayTaskTitle(),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              event.currentTarget.blur();
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              setDayTitleEdit(null);
                            }
                          },
                        })
                      : task.title,
                  );
                  if (isWeek) {
                    return h(
                      'div',
                      {
                        key: task.id,
                        className: chipClass,
                        style: { '--zt-task-accent': iterAccentOf(task) },
                        'data-cal-date': key,
                        'data-task-id': String(task.id),
                        draggable: true,
                        onDragStart: (event) => beginCalendarTaskDrag(event, task, key),
                        onDragEnd: endCalendarTaskDrag,
                        onDragOver: (event) => overCalendarTask(event, task, key),
                        onDrop: (event) => dropCalendarTask(event, task, key),
                        onDoubleClick: (event) => {
                          // 双击就在当前视图（周/月）里改名，不切视图
                          event.stopPropagation();
                          event.preventDefault();
                          setActionError('');
                          setDayTitleEdit({ id: task.id, value: task.title || '', saving: false });
                        },
                        onContextMenu: (event) => openCalendarTaskMenu(event, task, key),
                      },
                      isInactive
                        ? h(
                            'span',
                            {
                              className: 'zt-cal-task-mark',
                              title: task.statusText || '非活动任务',
                              'aria-label': task.statusText || '非活动任务',
                            },
                            '❌',
                          )
                        : h('input', {
                            type: 'checkbox',
                            className: 'zt-cal-task-check',
                            checked: Boolean(task.done),
                            disabled: completingTasks.includes(task.id),
                            title: task.done ? '点击改回「进行中」' : '标记完成',
                            'aria-label': (task.done ? '改回进行中：' : '标记完成：') + task.title,
                            onClick: (event) => event.stopPropagation(),
                            onDoubleClick: (event) => event.stopPropagation(),
                            onChange: () => (task.done ? reopenTask(task) : completeTask(task)),
                          }),
                      link,
                    );
                  }
                  return h(
                    'div',
                    {
                      key: task.id,
                      className: chipClass,
                      style: { '--zt-task-accent': iterAccentOf(task) },
                      title: task.title + (isInactive ? '（' + (task.statusText || '') + '）' : ''),
                      'data-cal-date': key,
                      'data-task-id': String(task.id),
                      draggable: !task.done,
                      onClick: (event) => {
                        event.stopPropagation();
                        setSelectedDate(key);
                        loadDayTaskDetail(task.id, task);
                      },
                      onContextMenu: (event) => openCalendarTaskMenu(event, task, key),
                      onDragStart: task.done
                        ? undefined
                        : () => {
                            dragTaskRef.current = task;
                          },
                      onDragEnd: () => {
                        dragTaskRef.current = null;
                      },
                      onDoubleClick: (event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        setActionError('');
                        setDayTitleEdit({ id: task.id, value: task.title || '', saving: false });
                      },
                    },
                    isInactive
                      ? h(
                          'span',
                          {
                            className: 'zt-cal-task-mark',
                            title: task.statusText || '非活动任务',
                            'aria-label': task.statusText || '非活动任务',
                          },
                          '❌',
                        )
                      : h('input', {
                          type: 'checkbox',
                          className: 'zt-cal-task-check',
                          checked: Boolean(task.done),
                          disabled: completingTasks.includes(task.id),
                          title: task.done ? '点击改回「进行中」' : '标记完成',
                          'aria-label': (task.done ? '改回进行中：' : '标记完成：') + task.title,
                          onClick: (event) => event.stopPropagation(),
                          onDoubleClick: (event) => event.stopPropagation(),
                          onChange: () => (task.done ? reopenTask(task) : completeTask(task)),
                        }),
                    dayTitleEdit && String(dayTitleEdit.id) === String(task.id)
                      ? h('input', {
                          className: 'zt-cal-task-title-input',
                          value: dayTitleEdit.value,
                          autoFocus: true,
                          onClick: (event) => event.stopPropagation(),
                          onDoubleClick: (event) => event.stopPropagation(),
                          onPointerDown: (event) => event.stopPropagation(),
                          onChange: (event) => setDayTitleEdit((prev) => (prev ? Object.assign({}, prev, { value: event.target.value }) : prev)),
                          onBlur: () => commitDayTaskTitle(),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              event.currentTarget.blur();
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              setDayTitleEdit(null);
                            }
                          },
                        })
                      : h('span', { className: 'zt-cal-task-title' }, task.title),
                  );
                }),
            ),
          );
        };
        let cells = [];
        let titleText = '';
        let weekDays = [];
        let weekMonday = null;
        let weekSunday = null;
        if (isWeek) {
          const anchor = weekAnchor ? new Date(weekAnchor + 'T00:00:00') : today;
          weekMonday = new Date(anchor);
          weekMonday.setDate(anchor.getDate() - ((anchor.getDay() + 6) % 7));
          weekSunday = new Date(weekMonday);
          weekSunday.setDate(weekMonday.getDate() + 6);
          for (let i = 0; i < 7; i += 1) {
            const date = new Date(weekMonday);
            date.setDate(weekMonday.getDate() + i);
            weekDays.push(date);
          }
        }
        const visibleWeekDays = isWeek && !showNonWorkdays ? weekDays.filter((date) => !cnIsNonWorkday(date)) : weekDays;
        const allNonWorking = isWeek && !showNonWorkdays && weekDays.length > 0 && visibleWeekDays.length === 0;
        const displayedWeekDays = allNonWorking ? weekDays : visibleWeekDays;
        const weekColumnCount = isWeek ? displayedWeekDays.length : 7;
        if (!isWeek && !isDay) {
          const year = calendarMonth.year;
          const month = calendarMonth.month;
          const first = new Date(year, month - 1, 1);
          const startOffset = (first.getDay() + 6) % 7;
          const days = new Date(year, month, 0).getDate();
          for (let i = 0; i < startOffset; i += 1) {
            cells.push(h('div', { key: 'blank-' + i, className: 'zt-cal-cell zt-cal-blank' }));
          }
          for (let day = 1; day <= days; day += 1) {
            cells.push(buildCell(new Date(year, month - 1, day)));
          }
          while (cells.length < 42) cells.push(h('div', { key: 'tail-' + cells.length, className: 'zt-cal-cell zt-cal-blank' }));
          titleText = year + ' / ' + String(month).padStart(2, '0');
        } else if (isDay) {
          const dayDate = new Date(selectedDate + 'T00:00:00');
          titleText =
            dayDate.getFullYear() +
            ' / ' +
            String(dayDate.getMonth() + 1).padStart(2, '0') +
            ' / ' +
            String(dayDate.getDate()).padStart(2, '0') +
            ' 周' +
            '日一二三四五六'[dayDate.getDay()];
        } else {
          for (let i = 0; i < displayedWeekDays.length; i += 1) {
            cells.push(buildCell(displayedWeekDays[i], i, displayedWeekDays.length));
          }
          titleText =
            weekMonday.getFullYear() +
            ' / ' +
            String(weekMonday.getMonth() + 1).padStart(2, '0') +
            ' / ' +
            String(weekMonday.getDate()).padStart(2, '0') +
            ' - ' +
            (weekSunday.getFullYear() !== weekMonday.getFullYear() ? weekSunday.getFullYear() + ' / ' : '') +
            String(weekSunday.getMonth() + 1).padStart(2, '0') +
            ' / ' +
            String(weekSunday.getDate()).padStart(2, '0');
        }
        const shift = (delta) => {
          if (isWeek) {
            const anchor = weekAnchor ? new Date(weekAnchor + 'T00:00:00') : new Date(today);
            anchor.setDate(anchor.getDate() + delta * 7);
            setWeekAnchor(dateKeyOf(anchor));
            setCalendarMonth({ year: anchor.getFullYear(), month: anchor.getMonth() + 1 });
          } else if (isDay) {
            const anchor = selectedDate ? new Date(selectedDate + 'T00:00:00') : new Date(today);
            anchor.setDate(anchor.getDate() + delta);
            setSelectedDate(dateKeyOf(anchor));
            setCalendarMonth({ year: anchor.getFullYear(), month: anchor.getMonth() + 1 });
          } else {
            setCalendarMonth((prev) => {
              const next = new Date(prev.year, prev.month - 1 + delta, 1);
              return { year: next.getFullYear(), month: next.getMonth() + 1 };
            });
          }
        };
        const goToday = () => {
          const now = new Date();
          setCalendarMonth({ year: now.getFullYear(), month: now.getMonth() + 1 });
          setSelectedDate(dateKeyOf(now));
          setWeekAnchor(dateKeyOf(now));
        };
        const commitDaySchedule = async (task, start, end) => {
          if (!task || !selectedDate) return;
          const duration = Math.max(DAY_SNAP_MIN, Math.min(DAY_END_MIN - DAY_START_MIN, Math.round((end - start) / DAY_SNAP_MIN) * DAY_SNAP_MIN));
          const startMin = Math.max(DAY_START_MIN, Math.min(DAY_END_MIN - duration, Math.round(start / DAY_SNAP_MIN) * DAY_SNAP_MIN));
          const hours = Math.round((duration / 60) * 100) / 100;
          const timeKey = String(task.id);
          const previousStart = calendarDayTimes[timeKey];
          const previousDuration = calendarDayDurations[timeKey];
          setCalendarDayTimes((prev) => Object.assign({}, prev, { [timeKey]: startMin }));
          // 父任务（parent === -1）在禅道里预计工时来自子任务合计，改 estimate 会被忽略，
          // 这里只写日期，块高度用本地记忆，避免拖完又弹回原大小。
          const isParentTask = Number(task.parent) < 0;
          if (isParentTask) {
            setCalendarDayDurations((prev) => Object.assign({}, prev, { [timeKey]: duration }));
          } else {
            setCalendarDayDurations((prev) => {
              if (!(timeKey in prev)) return prev;
              const next = Object.assign({}, prev);
              delete next[timeKey];
              return next;
            });
            setMyTasks((prev) => Object.assign({}, prev, {
              tasks: (prev.tasks || []).map((item) =>
                String(item.id) === String(task.id) ? Object.assign({}, item, { estimate: hours }) : item,
              ),
            }));
          }
          try {
            const payload = {
              id: task.id,
              estStarted: selectedDate,
              deadline: selectedDate,
            };
            if (!isParentTask) payload.estimate = hours;
            const res = await api('/zentao/api/task-schedule', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify(payload),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '同步任务时间失败');
            loadMyTasks(true);
            if (dayTaskId && String(dayTaskId) === String(task.id)) refreshDayTaskDetail(task.id);
          } catch (error) {
            setCalendarDayTimes((prev) => {
              const next = Object.assign({}, prev);
              if (previousStart === undefined) delete next[timeKey];
              else next[timeKey] = previousStart;
              return next;
            });
            setCalendarDayDurations((prev) => {
              if (previousDuration === undefined) {
                if (!(timeKey in prev)) return prev;
                const next = Object.assign({}, prev);
                delete next[timeKey];
                return next;
              }
              return Object.assign({}, prev, { [timeKey]: previousDuration });
            });
            setActionError('同步任务时间失败：' + (error.message || ''));
            loadMyTasks(true);
          }
        };

        const copyDayTask = async (task, start, end, dateKey) => {
          if (!task) return;
          const minutes = Math.max(15, end - start);
          const estimate = Math.max(0.25, Math.round((minutes / 60) * 4) / 4);
          try {
            const res = await api('/zentao/api/task-create', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({
                title: task.title || '',
                description: '',
                assignedTo: task.assignedToAccount || (me && me.account) || '',
                priority: 3,
                deadline: dateKey,
                estStarted: dateKey,
                estimate,
                executionId: Number(task.execution) || Number(selection.executionId) || 0,
                projectId: Number(task.project) || Number(selection.projectId) || 0,
                storyId: 0,
              }),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '复制任务失败');
            const newId = res.result && res.result.id ? res.result.id : 0;
            if (newId) {
              setCalendarDayDurations((prev) => {
                const next = Object.assign({}, prev, { [String(newId)]: estimate });
                try {
                  localStorage.setItem(CAL_DAY_DURATIONS_KEY, JSON.stringify(next));
                } catch (error) {
                  /* ignore */
                }
                return next;
              });
              setCalendarDayTimes((prev) => {
                const next = Object.assign({}, prev, { [String(newId)]: start });
                try {
                  localStorage.setItem(CAL_DAY_TIMES_KEY, JSON.stringify(next));
                } catch (error) {
                  /* ignore */
                }
                return next;
              });
            }
            setActionError('已复制任务「' + (task.title || '') + '」到 ' + clockText(start) + '–' + clockText(end));
            loadMyTasks(true);
          } catch (error) {
            setActionError('复制任务失败：' + (error && error.message ? error.message : String(error)));
          }
        };

        const beginDayResize = (event, block, mode) => {
          if (!block || !block.task) return;
          event.preventDefault();
          event.stopPropagation();
          const startY = event.clientY;
          let latest = { start: block.start, end: block.end };
          const onMove = (moveEvent) => {
            const delta = Math.round((moveEvent.clientY - startY) / DAY_PX_PER_MIN / DAY_SNAP_MIN) * DAY_SNAP_MIN;
            if (mode === 'start') {
              const nextStart = Math.max(DAY_START_MIN, Math.min(block.end - DAY_SNAP_MIN, block.start + delta));
              latest = { start: nextStart, end: block.end };
            } else {
              const nextEnd = Math.max(block.start + DAY_SNAP_MIN, Math.min(DAY_END_MIN, block.end + delta));
              latest = { start: block.start, end: nextEnd };
            }
            setDayResize({
              id: String(block.task.id),
              mode,
              start: latest.start,
              end: latest.end,
            });
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            setDayResize(null);
            if (latest.start !== block.start || latest.end !== block.end) {
              dayClickBlockedRef.current = Date.now() + 250;
              commitDaySchedule(block.task, latest.start, latest.end);
            }
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        };

        const beginDayMove = (event, block) => {
          if (!block || !block.task || event.button !== 0) return;
          if (event.target.closest('.zt-day-event-check, .zt-day-resize')) return;
          event.preventDefault();
          event.stopPropagation();
          const startY = event.clientY;
          const duration = block.end - block.start;
          let latest = { start: block.start, end: block.end };
          let moved = false;
          // 按住 Shift 拖动 = 复制一份，原任务留在原地
          let copyMode = Boolean(event.shiftKey);
          const onMove = (moveEvent) => {
            copyMode = Boolean(moveEvent.shiftKey);
            if (!moved && Math.abs(moveEvent.clientY - startY) < 3) return;
            moved = true;
            const delta = Math.round((moveEvent.clientY - startY) / DAY_PX_PER_MIN / DAY_SNAP_MIN) * DAY_SNAP_MIN;
            const nextStart = Math.max(DAY_START_MIN, Math.min(DAY_END_MIN - duration, block.start + delta));
            latest = { start: nextStart, end: nextStart + duration };
            setDayResize({ id: String(block.task.id), mode: 'move', start: latest.start, end: latest.end, copy: copyMode });
          };
          const cleanup = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            setDayResize(null);
          };
          const onUp = () => {
            const changed = latest.start !== block.start || latest.end !== block.end;
            cleanup();
            if (moved) dayClickBlockedRef.current = Date.now() + 250;
            if (!changed) return;
            if (copyMode) {
              copyDayTask(block.task, latest.start, latest.end, selectedDate);
              return;
            }
            commitDaySchedule(block.task, latest.start, latest.end);
          };
          const onCancel = () => cleanup();
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onCancel);
        };

        const renderDayTask = (block) => {
          const task = block.task;
          const preview = dayResize && String(dayResize.id) === String(task.id) ? dayResize : block;
          const top = (preview.start - DAY_START_MIN) * DAY_PX_PER_MIN;
          const height = Math.max(22, (preview.end - preview.start) * DAY_PX_PER_MIN);
          const isInactive = !task.done && (task.status === 'pause' || task.status === 'cancel');
          const laneCount = block.laneCount || 1;
          const lane = block.lane || 0;
          const left = lane * (100 / laneCount) + 1;
          const width = Math.max(18, 100 / laneCount - 2);
          return h(
            'div',
            {
              key: task.id,
              className:
                'zt-day-event' +
                (task.done ? ' zt-day-event-done' : '') +
                (isInactive ? ' zt-day-event-inactive zt-day-event-' + task.status : '') +
                (dayResize && dayResize.mode === 'move' && String(dayResize.id) === String(task.id)
                  ? dayResize.copy
                    ? ' zt-day-event-dragging zt-day-event-copying'
                    : ' zt-day-event-dragging'
                  : '') +
                (dayTaskId && String(dayTaskId) === String(task.id) ? ' zt-day-event-selected' : '') +
                (height < 42 ? ' zt-day-event-short' : ''),
              style: { top: top + 'px', left: left + '%', width: width + '%', height: height + 'px', '--zt-task-accent': iterAccentOf(task) },
              title: task.title,
              'data-task-id': String(task.id),
              onClick: (event) => {
                if (event.target.closest('.zt-day-event-check, .zt-day-resize')) return;
                if (Date.now() < dayClickBlockedRef.current) return;
                loadDayTaskDetail(task.id, task);
              },
              onPointerEnter: () => prefetchDayDetail(task.id),
              onPointerDown: (event) => beginDayMove(event, block),
              onDoubleClick: (event) => {
                event.stopPropagation();
                event.preventDefault();
                setActionError('');
                setDayTitleEdit({ id: task.id, value: task.title || '', saving: false });
              },
              onContextMenu: (event) => openCalendarTaskMenu(event, task, selectedDate),
            },
            h(
              'span',
              { className: 'zt-day-event-head' },
              isInactive
                ? h('span', { className: 'zt-day-event-mark' }, '❌')
                : h('input', {
                    type: 'checkbox',
                    className: 'zt-day-event-check',
                    checked: Boolean(task.done),
                    disabled: completingTasks.includes(task.id),
                    title: task.done ? '点击改回「进行中」' : '标记完成',
                    'aria-label': (task.done ? '改回进行中：' : '标记完成：') + task.title,
                    onClick: (event) => event.stopPropagation(),
                    onChange: () => (task.done ? reopenTask(task) : completeTask(task)),
                  }),
              dayTitleEdit && String(dayTitleEdit.id) === String(task.id)
                ? h('input', {
                    className: 'zt-day-event-title-input',
                    type: 'text',
                    value: dayTitleEdit.value,
                    autoFocus: true,
                    disabled: Boolean(dayTitleEdit.saving),
                    'aria-label': '修改任务名称',
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: (event) => event.stopPropagation(),
                    onDoubleClick: (event) => event.stopPropagation(),
                    onChange: (event) => {
                      const value = event.target.value;
                      setDayTitleEdit((prev) => (prev ? Object.assign({}, prev, { value }) : prev));
                    },
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        commitDayTaskTitle();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setDayTitleEdit(null);
                      }
                    },
                    onBlur: () => commitDayTaskTitle(),
                  })
                : h('span', { className: 'zt-day-event-title', title: '双击改名称' }, task.title),
            ),
            h(
              'span',
              { className: 'zt-day-event-time' },
              clockText(preview.start) + '–' + clockText(preview.end),
              dayResize && dayResize.mode === 'move' && dayResize.copy && String(dayResize.id) === String(task.id)
                ? h('span', { className: 'zt-day-event-copy-tag' }, '复制')
                : null,
            ),
            h(
              'span',
              {
                className: 'zt-day-resize zt-day-resize-top',
                title: '拖动调整开始时间',
                onPointerDown: (event) => beginDayResize(event, block, 'start'),
              },
            ),
            h(
              'span',
              {
                className: 'zt-day-resize zt-day-resize-bottom',
                title: '拖动调整结束时间',
                onPointerDown: (event) => beginDayResize(event, block, 'end'),
              },
            ),
          );
        };

        const renderDayDetail = (block) => {
          if (!dayTaskId) {
            return h(
              'aside',
              { className: 'zt-day-detail zt-day-detail-empty' },
              h('div', { className: 'zt-day-detail-empty-title' }, '任务详情'),
              h('p', null, '点击左侧时间轴上的任务，查看和编辑任务信息。'),
            );
          }
          if (!dayDetail || dayDetail.loading) {
            return h(
              'aside',
              { className: 'zt-day-detail' },
              h('div', { className: 'zt-day-detail-loading' }, '加载任务详情…'),
            );
          }
          if (dayDetail.error && !dayDetail.task) {
            return h(
              'aside',
              { className: 'zt-day-detail' },
              h('div', { className: 'zt-day-detail-error' }, dayDetail.error),
            );
          }
          const task = dayDetail.task || {};
          const users = dayDetail.users || [];
          const iterations = dayDetail.iterations || [];
          const assigned = task.assignedTo || '';
          const hasAssigned = users.some((user) => user.value === assigned);
          const statusText = task.statusText || task.status || '未开始';
          return h(
            'aside',
            { className: 'zt-day-detail' },
            h(
              'div',
              { className: 'zt-day-detail-head' },
              h('div', { className: 'zt-day-detail-title', title: task.title }, task.title || '任务 #' + task.id),
              h(
                'a',
                {
                  className: 'zt-day-detail-open',
                  href: baseUrl + (task.url || '/task-view-' + task.id + '.html'),
                  target: '_blank',
                  rel: 'noreferrer noopener',
                  title: '在禅道中打开',
                },
                '打开',
              ),
            ),
            h('div', { className: 'zt-day-detail-meta' }, h('span', { className: 'zt-tag zt-tag-' + statusTone(task.status) }, statusText)),
            block
              ? h('div', { className: 'zt-day-detail-time' }, clockText(block.start) + ' – ' + clockText(block.end), h('span', null, Math.round((block.end - block.start) / 60 * 100) / 100 + ' 小时'))
              : null,
            h(
              'div',
              { className: 'zt-day-field' },
              h('label', { className: 'zt-day-field-label' }, '指派人'),
              h(
                'select',
                {
                  className: 'zt-day-select',
                  value: assigned,
                  disabled: !!dayDetail.busy,
                  onChange: (event) => updateDayAssignee(event.target.value),
                },
                hasAssigned
                  ? null
                  : h('option', { value: assigned }, task.assignedToRealName || assigned || '未指派'),
                users.map((user) => h('option', { key: user.value, value: user.value }, user.label || user.value)),
              ),
            ),
            h(
              'div',
              { className: 'zt-day-field' },
              h('label', { className: 'zt-day-field-label' }, '所属迭代'),
              h(
                'select',
                {
                  className: 'zt-day-select',
                  value: String(task.execution || ''),
                  disabled: !!dayDetail.busy,
                  onChange: (event) => updateDayExecution(event.target.value),
                },
                iterations.some((item) => String(item.value) === String(task.execution))
                  ? null
                  : h('option', { value: String(task.execution || '') }, task.executionName || '未选择迭代'),
                iterations.map((item) => h('option', { key: item.value, value: item.value }, item.label || item.value)),
              ),
            ),
            h(
              'div',
              { className: 'zt-day-detail-grid' },
              h('span', null, '预计开始', h('b', null, task.estStarted || '—')),
              h('span', null, '截止日期', h('b', null, task.deadline || '—')),
              h('span', null, '预计工时', h('b', null, task.estimate ? task.estimate + ' 小时' : '未设置')),
              h('span', null, '所属项目', h('b', null, task.project ? '#' + task.project : '—')),
            ),
            h(
              'div',
              { className: 'zt-day-field zt-day-subtask-field' },
              h(
                'label',
                { className: 'zt-day-field-label zt-day-field-label-strong' },
                '子任务',
                h('span', { className: 'zt-day-subtask-count' }, '共 ' + ((dayDetail.subtasks || []).length) + ' 个'),
              ),
              dayDetail.subtaskNote ? h('div', { className: 'zt-day-subtask-note' }, dayDetail.subtaskNote) : null,
              (dayDetail.subtasks || []).length
                ? h(
                    'ul',
                    { className: 'zt-day-subtask-list' },
                    (dayDetail.subtasks || []).map((subtask) =>
                      h(
                        'li',
                        { className: 'zt-day-subtask' + (subtask.status === 'done' || subtask.status === 'closed' ? ' zt-day-subtask-done' : ''), key: subtask.id },
                        h(
                          'label',
                          {
                            className: 'zt-day-subtask-checkbox',
                            title: subtask.status === 'done' || subtask.status === 'closed' ? '取消完成' : '勾选表示已完成',
                          },
                          h('input', {
                            type: 'checkbox',
                            className: 'zt-day-subtask-check',
                            checked: subtask.status === 'done' || subtask.status === 'closed',
                            onChange: () => toggleDaySubtask(subtask),
                          }),
                        ),
                        dayDetail.subtaskEditing === subtask.id
                          ? h('input', {
                              className: 'zt-day-input zt-day-subtask-edit',
                              type: 'text',
                              autoFocus: true,
                              value: dayDetail.subtaskEditValue || '',
                              disabled: dayDetail.busy === 'subtask',
                              onKeyDown: (event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault();
                                  commitDaySubtask(subtask);
                                } else if (event.key === 'Escape') {
                                  event.preventDefault();
                                  cancelDaySubtaskEdit();
                                }
                              },
                              onBlur: () => commitDaySubtask(subtask),
                              onChange: (event) => {
                                const value = event.target.value;
                                setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtaskEditValue: value }) : prev));
                              },
                            })
                          : h(
                              'button',
                              {
                                type: 'button',
                                className: 'zt-day-subtask-name',
                                title: '单击修改名称',
                                onClick: () => startDaySubtaskEdit(subtask),
                              },
                              subtask.name || '（未命名）',
                            ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'zt-day-subtask-del',
                            title: '删除子任务',
                            'aria-label': '删除子任务',
                            disabled: dayDetail.busy === 'subtask',
                            onClick: () => deleteDaySubtask(subtask),
                          },
                          h(GlyphIcon, { name: 'trash', size: 14 }),
                        ),
                      ),
                    ),
                  )
                : h('p', { className: 'zt-day-subtask-empty' }, '还没有子任务，输入名称后回车即可添加。'),
              h(
                'div',
                { className: 'zt-day-subtask-add' },
                h('input', {
                  className: 'zt-day-input',
                  type: 'text',
                  value: dayDetail.subtaskDraft || '',
                  placeholder: '输入子任务，回车添加',
                  disabled: dayDetail.busy === 'subtask',
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      addDaySubtask();
                    }
                  },
                  onChange: (event) => {
                    const value = event.target.value;
                    setDayDetail((prev) => (prev ? Object.assign({}, prev, { subtaskDraft: value, subtaskError: '' }) : prev));
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'zt-btn zt-btn-primary zt-btn-sm',
                    disabled: dayDetail.busy === 'subtask',
                    onClick: addDaySubtask,
                  },
                  dayDetail.busy === 'subtask' ? '处理中…' : '添加',
                ),
              ),
              dayDetail.subtaskError ? h('div', { className: 'zt-day-detail-error' }, dayDetail.subtaskError) : null,
            ),
            h(
              'div',
              { className: 'zt-day-field zt-day-desc-field' },
              h('label', { className: 'zt-day-field-label zt-day-field-label-strong' }, '任务详情'),
              h('textarea', {
                className: 'zt-day-desc',
                value: dayDetail.descDraft || '',
                placeholder: '补充任务背景或验收点',
                disabled: !!dayDetail.busy,
                onChange: (event) => {
                  const value = event.target.value;
                  setDayDetail((prev) => (prev ? Object.assign({}, prev, { descDraft: value }) : prev));
                },
              }),
              h(
                'div',
                { className: 'zt-day-desc-foot' },
                h('span', { className: dayDetail.error ? 'zt-day-detail-error' : 'zt-day-detail-message' }, dayDetail.error || dayDetail.message || ''),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'zt-btn zt-btn-primary zt-btn-sm',
                    disabled: dayDetail.busy === 'desc',
                    onClick: saveDayDescription,
                  },
                  dayDetail.busy === 'desc' ? '保存中…' : '保存详情',
                ),
              ),
            ),
          );
        };

        const renderDayView = () => {
          const dayKey = selectedDate;
          const dayDate = new Date(dayKey + 'T00:00:00');
          const dayTasks = orderedTasksFor(byDate.get(dayKey) || [], dayKey);
          let cursor = DAY_START_MIN;
          const scheduled = dayTasks.map((task) => {
            const customStart = Number(calendarDayTimes[String(task.id)]);
            const hasCustomStart = Number.isFinite(customStart) && customStart > 0;
            const duration = dayDurationOf(task);
            const start = Math.max(DAY_START_MIN, Math.min(DAY_END_MIN - DAY_SNAP_MIN, hasCustomStart ? customStart : Math.max(cursor, DAY_START_MIN)));
            const end = Math.min(DAY_END_MIN, start + duration);
            cursor = Math.max(cursor, Math.ceil(end / DAY_SNAP_MIN) * DAY_SNAP_MIN);
            return { task, start, end };
          });
          const groups = [];
          let currentGroup = [];
          let currentEnd = -1;
          scheduled
            .slice()
            .sort((a, b) => a.start - b.start || a.end - b.end)
            .forEach((block) => {
              if (!currentGroup.length || block.start < currentEnd) {
                currentGroup.push(block);
                currentEnd = Math.max(currentEnd, block.end);
              } else {
                groups.push(currentGroup);
                currentGroup = [block];
                currentEnd = block.end;
              }
            });
          if (currentGroup.length) groups.push(currentGroup);
          for (const group of groups) {
            const laneEnds = [];
            for (const block of group) {
              let lane = laneEnds.findIndex((end) => end <= block.start);
              if (lane < 0) lane = laneEnds.length;
              laneEnds[lane] = block.end;
              block.lane = lane;
            }
            for (const block of group) block.laneCount = laneEnds.length;
          }
          const dayHeight = (DAY_END_MIN - DAY_START_MIN) * DAY_PX_PER_MIN;
          const nowMinutes = dayNow.getHours() * 60 + dayNow.getMinutes();
          const showNow = dayKey === todayKey && nowMinutes >= DAY_START_MIN && nowMinutes <= DAY_END_MIN;
          const slots = [];
          for (let minute = DAY_START_MIN; minute < DAY_END_MIN; minute += DAY_SLOT_MIN) {
            slots.push(minute);
          }
          const selectedBlock = scheduled.find((block) => String(block.task.id) === String(dayTaskId)) || null;
          return h(
            'div',
            { className: 'zt-day-view' },
            h(
              'div',
              { className: 'zt-day-axis', style: { height: dayHeight + 'px' } },
              slots.map((minute, index) =>
                h(
                  'div',
                  { key: 'slot-' + minute, className: 'zt-day-slot', style: { height: DAY_SLOT_MIN * DAY_PX_PER_MIN + 'px' } },
                  index === 0 || minute % 60 === 0 ? h('span', null, clockText(minute)) : null,
                ),
              ),
            ),
            h(
              'div',
              {
                className: 'zt-day-lane',
                style: { height: dayHeight + 'px' },
                onDoubleClick: (event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const minutes = DAY_START_MIN + Math.round(((event.clientY - rect.top) / DAY_PX_PER_MIN) / DAY_SLOT_MIN) * DAY_SLOT_MIN;
                  const startTime = Math.max(DAY_START_MIN, Math.min(DAY_END_MIN - 30, minutes));
                  openTaskModal(dayKey, null, { startTime, dayView: true });
                },
              },
              showNow
                ? h('div', { className: 'zt-day-now-label', style: { top: (nowMinutes - DAY_START_MIN) * DAY_PX_PER_MIN + 'px' } }, clockText(nowMinutes))
                : null,
              showNow
                ? h('div', {
                    className: 'zt-day-now-line',
                    style: { top: (nowMinutes - DAY_START_MIN) * DAY_PX_PER_MIN + 'px' },
                  })
                : null,
              !scheduled.length
                ? h('div', { className: 'zt-day-empty' }, '当天暂无任务，双击空白处新建')
                : null,
              scheduled.map(renderDayTask),
            ),
            renderDayDetail(selectedBlock),
          );
        };

        return h(
          'section',
          { className: 'zt-cal', 'aria-label': '任务日历' },
          h(
            'div',
            { className: 'zt-cal-head' },
            dashPanelHandle('calendar'),
            h(
              'div',
              { className: 'zt-cal-title-wrap' },
              h(
                'div',
                { className: 'zt-cal-title-line' },
                h('div', { className: 'zt-cal-title' }, '任务日历'),
                h(
                  'label',
                  { className: 'zt-cal-done-toggle', title: '在日历上显示/隐藏已完成任务' },
                  h('input', {
                    type: 'checkbox',
                    checked: showDoneTasks,
                    onChange: (event) => setShowDoneTasks(event.target.checked),
                  }),
                  h('span', null, '显示已完成'),
                ),
                isWeek
                  ? h(
                      'label',
                      {
                        className: 'zt-cal-done-toggle zt-cal-nonwork-toggle',
                        title: '显示法定节假日（周末、调休放假日）；调休上班日即使为周末仍显示',
                      },
                      h('input', {
                        type: 'checkbox',
                        checked: showNonWorkdays,
                        onChange: (event) => setShowNonWorkdays(event.target.checked),
                      }),
                      h('span', null, '显示节假日'),
                    )
                  : null,
              ),
              h(
                'div',
                { className: 'zt-cal-sub' },
                isDay
                  ? '双击空白新建；拖动改时间，拖上下边缘改时长；按住 Shift 拖动复制；右键改状态'
                  : '双击日期新建任务；拖动改截止日期，拖到同日任务可排序',
              ),
            ),
            h(
              'div',
              { className: 'zt-cal-actions' },
                h(
                  'div',
                  { className: 'zt-cal-mode', role: 'tablist', 'aria-label': '日历视图' },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      className: 'zt-cal-mode-btn' + (isWeek ? ' zt-cal-mode-btn-active' : ''),
                      title: '周视图',
                      'aria-selected': isWeek ? 'true' : 'false',
                      onClick: () => {
                        setWeekAnchor(selectedDate || dateKeyOf(today));
                        setCalendarMode('week');
                      },
                    },
                    '周视图',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      className: 'zt-cal-mode-btn' + (calendarMode === 'month' ? ' zt-cal-mode-btn-active' : ''),
                      title: '月视图',
                      'aria-selected': calendarMode === 'month' ? 'true' : 'false',
                      onClick: () => setCalendarMode('month'),
                    },
                    '月视图',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      className: 'zt-cal-mode-btn' + (isDay ? ' zt-cal-mode-btn-active' : ''),
                      title: '日视图',
                      'aria-selected': isDay ? 'true' : 'false',
                      onClick: () => {
                        const anchor = selectedDate ? new Date(selectedDate + 'T00:00:00') : new Date();
                        setCalendarMonth({ year: anchor.getFullYear(), month: anchor.getMonth() + 1 });
                        setCalendarMode('day');
                        setDayTaskId(null);
                        setDayDetail(null);
                      },
                    },
                    '日视图',
                  ),
                ),
              h(
                'button',
                {
                  className: 'zt-icon-btn',
                  type: 'button',
                  title: isWeek ? '上一周' : isDay ? '前一天' : '上个月',
                  'aria-label': isWeek ? '上一周' : isDay ? '前一天' : '上个月',
                  onClick: () => shift(-1),
                },
                h(GlyphIcon, { name: 'chevron-left', size: 16 }),
              ),
              h('span', { className: 'zt-cal-month' }, titleText),
              h(
                'button',
                {
                  className: 'zt-icon-btn',
                  type: 'button',
                  title: isWeek ? '下一周' : isDay ? '后一天' : '下个月',
                  'aria-label': isWeek ? '下一周' : isDay ? '后一天' : '下个月',
                  onClick: () => shift(1),
                },
                h(GlyphIcon, { name: 'chevron-right', size: 16 }),
              ),
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (myTasks.loading ? ' zt-spinning' : ''),
                  type: 'button',
                  title: myTasks.loading ? '刷新中…' : '刷新日历任务',
                  'aria-label': '刷新日历任务',
                  disabled: myTasks.loading,
                  onClick: () => loadMyTasks(true),
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
              h('button', { className: 'zt-cal-today-btn', type: 'button', onClick: goToday }, '今天'),
            ),
          ),
          myTasks.error
            ? h('div', { className: 'zt-cal-error' }, '刷新任务失败：' + myTasks.error)
            : null,
          allNonWorking
            ? h('div', { className: 'zt-cal-filter-note' }, '本周均为法定节假日，暂时显示全部日期')
            : null,
          isDay
            ? renderDayView()
            : h(
            'div',
            {
              className: 'zt-cal-grid' + (isWeek ? ' zt-cal-grid-week' : ''),
              style: { gridTemplateColumns: 'repeat(' + weekColumnCount + ',minmax(0,1fr))' },
            },
            isWeek
              ? displayedWeekDays.map((date, index) =>
                  h(
                    'div',
                    {
                      key: 'week-' + dateKeyOf(date),
                      className:
                        'zt-cal-week' +
                        (cnIsWeekendDay(date) && !cnIsMakeupWorkday(date) ? ' zt-cal-week-weekend' : '') +
                        (index === displayedWeekDays.length - 1 ? ' zt-cal-col-last' : ''),
                    },
                    '周' + '日一二三四五六'[date.getDay()],
                  ),
                )
              : weekNames.map((label, index) =>
                  h(
                    'div',
                    {
                      key: label,
                      className:
                        'zt-cal-week' +
                        (label === '六' || label === '日' ? ' zt-cal-week-weekend' : '') +
                        (index === weekNames.length - 1 ? ' zt-cal-col-last' : ''),
                    },
                    '周' + label,
                  ),
                ),
            cells,
          ),
        );
      };

      const modelLabel = (id) =>
        String(id || '')
          .split(/[-_]/)
          .filter(Boolean)
          .map((part) => (part.toLowerCase() === 'deepseek' ? 'DeepSeek' : part.charAt(0).toUpperCase() + part.slice(1)))
          .join('-');

      const fieldLabel = (text, required) =>
        h(
          'span',
          { className: 'zt-field-label' },
          required ? h('span', { className: 'zt-field-required', 'aria-hidden': true }, '*') : null,
          h('span', { className: 'zt-field-label-text' }, text),
        );

      const renderTaskModal = () => {
        if (!taskModal) return null;
        const iterations = taskModal.iterations || [];
        const users = taskModal.users || [];
        const selectedIteration = iterations.find((item) => item.id === Number(taskModal.executionId));
        const selectedUser = users.find((user) => user.value === taskModal.assignedTo);
        const stories = taskModal.stories || [];
        const selectedStory = stories.find((item) => item.id === Number(taskModal.storyId));
        const storyQuery = String(taskModal.storyQuery || '').trim().toLowerCase();
        const filteredStories = stories.filter(
          (item) => !storyQuery || ('#' + item.id + ' ' + item.title).toLowerCase().includes(storyQuery),
        );
        const query = String(taskModal.iterationQuery || '').trim().toLowerCase();
        const matchIteration = (item) =>
          !query || ((item.projectName || '') + ' / ' + (item.name || '')).toLowerCase().includes(query);
        const doingIterations = iterations.filter((item) => item.status === 'doing' && matchIteration(item));
        const waitIterations = iterations.filter((item) => item.status === 'wait' && matchIteration(item));
        const closeDropdowns = () =>
          setTaskModal((prev) =>
            prev ? Object.assign({}, prev, { iterationOpen: false, assigneeOpen: false, storyOpen: false }) : prev,
          );
        const statusPill = (status) =>
          h(
            'span',
            { className: 'zt-option-status' },
            h('span', { className: 'zt-status-dot zt-status-dot-' + (status === 'doing' ? 'doing' : 'wait') }),
            h('span', { className: 'zt-option-status-text' }, status === 'doing' ? '进行中' : '未开始'),
          );
        const renderIterationGroup = (label, items) =>
          items.length
            ? [
                h('div', { key: 'group-' + label, className: 'zt-select-group' }, label),
                ...items.map((item) =>
                  h(
                    'button',
                    {
                      key: 'iter-' + item.id,
                      type: 'button',
                      className:
                        'zt-select-option' + (Number(taskModal.executionId) === item.id ? ' zt-select-option-active' : ''),
                      onClick: (event) => {
                        event.stopPropagation();
                        const executionId = item.id;
                        setTaskModal((prev) =>
                          prev
                            ? Object.assign({}, prev, {
                                executionId: String(executionId),
                                projectId: item.projectId,
                                iterationPicked: true,
                                assignedTo: '',
                                users: [],
                                storyId: '',
                                storyQuery: '',
                                stories: [],
                                storyOpen: false,
                                iterationOpen: false,
                                iterationQuery: '',
                                error: '',
                              })
                            : prev,
                        );
                        // 手动选过之后，标题匹配不再覆盖，并记住这次已加载过候选的迭代
                        if (taskTitleMatchTimerRef.current) clearTimeout(taskTitleMatchTimerRef.current);
                        taskMatchedExecRef.current = String(executionId);
                        loadTaskModalUsers(executionId);
                      },
                    },
                    h('span', { className: 'zt-select-option-label' }, (item.projectName ? item.projectName + ' / ' : '') + item.name),
                    statusPill(item.status),
                  ),
                ),
              ]
            : [];
        const renderBatchTaskBody = () => {
          const rows = taskModal.batchRows || [];
          const lineCount = parseBatchTaskLines(taskModal.batchText).length;
          return h(
            React.Fragment,
            null,
            h(
              'label',
              { className: 'zt-field' },
              fieldLabel('任务标题（一行一个）', true),
              h('textarea', {
                className: 'zt-textarea zt-batch-textarea',
                rows: 7,
                value: taskModal.batchText || '',
                placeholder: '粘贴多条任务，一行一个任务标题\n例如：\n登录页增加短信验证码\n优化支付回调日志\n补充用户导出权限校验',
                onChange: (event) =>
                  setTaskModal((prev) =>
                    prev
                      ? Object.assign({}, prev, {
                          batchText: event.target.value,
                          batchAnalyzedText: '',
                          batchRows: [],
                          error: '',
                        })
                      : prev,
                  ),
              }),
            ),
            h(
              'div',
              { className: 'zt-batch-toolbar' },
              h(
                'span',
                { className: 'zt-batch-count' },
                lineCount ? '共 ' + lineCount + ' 行' : '每行一个任务',
                rows.length ? ' · 已识别 ' + rows.length + ' 条' : '',
              ),
              h(
                'button',
                {
                  className: 'zt-btn zt-btn-primary zt-batch-identify',
                  type: 'button',
                  disabled: taskModal.batchAnalyzing || !lineCount,
                  onClick: analyzeBatchTasks,
                },
                taskModal.batchAnalyzing ? '识别中…' : '识别',
              ),
            ),
            h(
              'div',
              { className: 'zt-batch-hint' },
              '识别后会按标题中的项目/迭代关键词匹配进行中的迭代；识别结果可逐条修改迭代、指派人和截止日期。',
            ),
            taskModal.error ? h('div', { className: 'zt-field-error' }, taskModal.error) : null,
            rows.length
              ? h(
                  'div',
                  { className: 'zt-batch-result' },
                  h(
                    'div',
                    { className: 'zt-batch-result-head' },
                    h('span', { className: 'zt-batch-result-title' }, '待确认任务'),
                    h(
                      'span',
                      { className: 'zt-batch-result-sub' },
                      rows.filter((row) => row.matched).length + ' 条关键词匹配 · ' + rows.length + ' 条待创建',
                    ),
                  ),
                  h(
                    'div',
                    { className: 'zt-batch-list' },
                    rows.map((row, index) => {
                      const users = (taskModal.batchUsers || {})[row.executionId] || [];
                      const options = users.slice();
                      if (row.assignedTo && !options.some((user) => user.value === row.assignedTo)) {
                        options.push({
                          value: row.assignedTo,
                          label: row.assignedTo === me.account ? me.realname || row.assignedTo : row.assignedTo,
                        });
                      }
                      return h(
                        'div',
                        { key: row.key, className: 'zt-batch-row' },
                        h(
                          'div',
                          { className: 'zt-batch-row-head' },
                          h('span', { className: 'zt-batch-index' }, String(index + 1).padStart(2, '0')),
                          h('span', { className: 'zt-batch-title', title: row.title }, row.title),
                          h(
                            'span',
                            { className: 'zt-batch-match' + (row.matched ? ' zt-batch-match-hit' : '') },
                            row.matched ? '已匹配' : row.manual ? '手动调整' : '默认迭代',
                          ),
                          h(
                            'button',
                            {
                              className: 'zt-batch-remove',
                              type: 'button',
                              title: '移除这条任务',
                              'aria-label': '移除这条任务',
                              onClick: () => removeBatchRow(row.key),
                            },
                            h(GlyphIcon, { name: 'close', size: 14 }),
                          ),
                        ),
                        h(
                          'div',
                          { className: 'zt-batch-controls' },
                          h(
                            'label',
                            { className: 'zt-batch-control' },
                            h('span', null, '迭代'),
                            h(
                              'select',
                              {
                                className: 'zt-input zt-batch-select',
                                value: row.executionId,
                                onChange: (event) => changeBatchRowIteration(row.key, event.target.value),
                              },
                              (taskModal.iterations || []).map((item) =>
                                h(
                                  'option',
                                  { key: 'batch-iter-' + item.id, value: String(item.id) },
                                  (item.projectName ? item.projectName + ' / ' : '') + item.name,
                                ),
                              ),
                            ),
                          ),
                          h(
                            'label',
                            { className: 'zt-batch-control' },
                            h('span', null, '指派人'),
                            h(
                              'select',
                              {
                                className: 'zt-input zt-batch-select',
                                value: row.assignedTo || '',
                                onChange: (event) => updateBatchRow(row.key, { assignedTo: event.target.value }),
                              },
                              h('option', { value: '' }, '请选择'),
                              options.map((user) =>
                                h('option', { key: 'batch-user-' + row.key + '-' + user.value, value: user.value }, user.label),
                              ),
                            ),
                          ),
                          h(
                            'label',
                            { className: 'zt-batch-control zt-batch-control-date' },
                            h('span', null, '截止日期'),
                            h('input', {
                              className: 'zt-input',
                              type: 'date',
                              value: row.deadline || '',
                              onChange: (event) => updateBatchRow(row.key, { deadline: event.target.value }),
                            }),
                          ),
                        ),
                      );
                    }),
                  ),
                )
              : null,
          );
        };
        return h(
          'dialog',
          {
            className: 'zt-modal-dialog',
            ref: modalDialogRef,
            'aria-label': '新建任务',
            onCancel: (event) => {
              event.preventDefault();
              setTaskModal(null);
            },
          },
          h(
            'div',
            {
              className: 'zt-modal' + (taskModal.tab === 'batch' ? ' zt-modal-batch' : ''),
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '新建任务',
              onClick: (event) => event.stopPropagation(),
            },
            h(
              'div',
              { className: 'zt-modal-head' },
              h('span', { className: 'zt-modal-title' }, '新建任务'),
              h(
                'button',
                { className: 'zt-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: () => setTaskModal(null) },
                h(GlyphIcon, { name: 'close', size: 16 }),
              ),
            ),
            h(
              'div',
              { className: 'zt-task-modal-tabs', role: 'tablist', 'aria-label': '新建任务方式' },
              h(
                'button',
                {
                  className: 'zt-task-modal-tab' + (taskModal.tab !== 'batch' ? ' zt-task-modal-tab-active' : ''),
                  type: 'button',
                  role: 'tab',
                  'aria-selected': taskModal.tab !== 'batch',
                  onClick: () =>
                    setTaskModal((prev) => (prev ? Object.assign({}, prev, { tab: 'single', error: '' }) : prev)),
                },
                '单任务',
              ),
              h(
                'button',
                {
                  className: 'zt-task-modal-tab' + (taskModal.tab === 'batch' ? ' zt-task-modal-tab-active' : ''),
                  type: 'button',
                  role: 'tab',
                  'aria-selected': taskModal.tab === 'batch',
                  onClick: () =>
                    setTaskModal((prev) => (prev ? Object.assign({}, prev, { tab: 'batch', error: '' }) : prev)),
                },
                '批量任务',
              ),
            ),
            h(
              'div',
              { className: 'zt-modal-body' + (taskModal.tab === 'batch' ? ' zt-modal-body-batch' : ''), onClick: closeDropdowns },
              taskModal.tab === 'batch'
                ? renderBatchTaskBody()
                : h(
                    React.Fragment,
                    null,
              h(
                'label',
                { className: 'zt-field' },
                fieldLabel('任务标题', true),
                h('input', {
                  className: 'zt-input',
                  type: 'text',
                  value: taskModal.title,
                  placeholder: '请输入任务标题',
                  autoFocus: true,
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter' || event.isComposing || event.nativeEvent?.isComposing) return;
                    event.preventDefault();
                    submitTaskModal();
                  },
                  onChange: (event) => {
                    const value = event.target.value;
                    // 标题先实时更新，避免输入卡顿
                    setTaskModal((prev) => (prev ? Object.assign({}, prev, { title: value, error: '' }) : prev));
                    // 自动匹配做防抖，并且只在「匹配到的迭代变了」时才重建候选，否则每敲一个字指派人下拉都会闪一下
                    if (taskTitleMatchTimerRef.current) clearTimeout(taskTitleMatchTimerRef.current);
                    taskTitleMatchTimerRef.current = setTimeout(() => {
                      const current = taskModal;
                      if (!current || current.iterationPicked || !value.trim()) return;
                      const iterationsNow = current.iterations || [];
                      // 匹配不到就统一落到「其他」迭代（名称里带「其他」的那个，例如 其他_001 / 其他项目）
                      const fallbackIteration = iterationsNow.find((item) => String(item.name || '').indexOf('其他') === 0 || /其他/.test(String(item.name || '')));
                      const matched = matchIterationByTitle(value, iterationsNow) || fallbackIteration;
                      if (!matched) return;
                      const nextExecutionId = String(matched.id);
                      if (nextExecutionId === String(current.executionId || '') && taskMatchedExecRef.current === nextExecutionId) return;
                      taskMatchedExecRef.current = nextExecutionId;
                      setTaskModal((prev) => {
                        if (!prev || prev.iterationPicked) return prev;
                        return Object.assign({}, prev, {
                          executionId: nextExecutionId,
                          projectId: matched.projectId,
                          storyId: '',
                          storyQuery: '',
                          stories: [],
                          storyOpen: false,
                        });
                      });
                      loadTaskModalUsers(matched.id);
                    }, 320);
                  },
                }),
              ),
              h(
                'div',
                {
                  className: 'zt-field',
                  onClick: (event) => event.stopPropagation(),
                },
                fieldLabel('迭代', true),
                h(
                  'div',
                  { className: 'zt-select-field' + (taskModal.iterationOpen ? ' zt-select-field-open' : '') },
                  h(
                    'button',
                    {
                      className: 'zt-select-trigger' + (taskModal.loading ? ' zt-select-trigger-disabled' : ''),
                      type: 'button',
                      disabled: taskModal.loading,
                      'aria-haspopup': 'listbox',
                      'aria-expanded': taskModal.iterationOpen ? 'true' : 'false',
                      onClick: () =>
                        setTaskModal((prev) =>
                          prev
                            ? Object.assign({}, prev, {
                                iterationOpen: !prev.iterationOpen,
                                iterationQuery: '',
                                assigneeOpen: false,
                              })
                            : prev,
                        ),
                    },
                    selectedIteration
                      ? h(
                          'span',
                          { className: 'zt-select-value' },
                          (selectedIteration.projectName ? selectedIteration.projectName + ' / ' : '') + selectedIteration.name,
                        )
                      : h('span', { className: 'zt-select-placeholder' }, taskModal.loading ? '正在读取迭代…' : '请选择迭代'),
                    h('span', { className: 'zt-select-arrow' }, h(GlyphIcon, { name: 'chevron-down', size: 16 })),
                  ),
                  taskModal.iterationOpen
                    ? h(
                        'div',
                        { className: 'zt-select-popup', role: 'listbox' },
                        h('div', { className: 'zt-select-search-wrap', onClick: (event) => event.stopPropagation() },
                          h('input', {
                            className: 'zt-select-search',
                            type: 'search',
                            placeholder: '输入关键词筛选迭代…',
                            value: taskModal.iterationQuery || '',
                            autoFocus: true,
                            onChange: (event) =>
                              setTaskModal((prev) => (prev ? Object.assign({}, prev, { iterationQuery: event.target.value }) : prev)),
                            onKeyDown: (event) => {
                              if (event.key === 'Escape') {
                                event.stopPropagation();
                                setTaskModal((prev) => (prev ? Object.assign({}, prev, { iterationOpen: false }) : prev));
                              }
                            },
                          }),
                        ),
                        doingIterations.length || waitIterations.length
                          ? [
                              ...renderIterationGroup('进行中', doingIterations),
                              ...renderIterationGroup('未开始', waitIterations),
                            ]
                          : h('div', { className: 'zt-select-empty' }, query ? '没有匹配的迭代' : '暂无可用迭代'),
                      )
                    : null,
                ),
              ),
              h(
                'div',
                { className: 'zt-field', onClick: (event) => event.stopPropagation() },
                fieldLabel('关联研发需求', false),
                h(
                  'div',
                  { className: 'zt-select-field' + (taskModal.storyOpen ? ' zt-select-field-open' : '') },
                  h(
                    'button',
                    {
                      className:
                        'zt-select-trigger' +
                        (!taskModal.executionId || taskModal.loadingStories ? ' zt-select-trigger-disabled' : ''),
                      type: 'button',
                      disabled: !taskModal.executionId || taskModal.loadingStories,
                      'aria-haspopup': 'listbox',
                      'aria-expanded': taskModal.storyOpen ? 'true' : 'false',
                      onClick: () => {
                        // 需求列表延迟到真正展开下拉时再取（弹窗打开时不额外发请求）。
                        const needLoad = !taskModal.stories.length && !taskModal.loadingStories;
                        setTaskModal((prev) =>
                          prev
                            ? Object.assign({}, prev, {
                                storyOpen: !prev.storyOpen,
                                storyQuery: '',
                                iterationOpen: false,
                                assigneeOpen: false,
                              })
                            : prev,
                        );
                        if (!taskModal.storyOpen && needLoad) loadTaskModalStories(taskModal.executionId);
                      },
                    },
                    selectedStory
                      ? h(
                          'span',
                          { className: 'zt-select-value' },
                          '#' + selectedStory.id + ' ' + selectedStory.title,
                        )
                      : h(
                          'span',
                          { className: 'zt-select-placeholder' },
                          !taskModal.executionId
                            ? '请先选择迭代'
                            : taskModal.loadingStories
                              ? '正在读取需求…'
                              : '选填，可关联该迭代下的研发需求',
                        ),
                    h('span', { className: 'zt-select-arrow' }, h(GlyphIcon, { name: 'chevron-down', size: 16 })),
                  ),
                  taskModal.storyOpen
                    ? h(
                        'div',
                        { className: 'zt-select-popup', role: 'listbox' },
                        h(
                          'div',
                          { className: 'zt-select-search-wrap', onClick: (event) => event.stopPropagation() },
                          h('input', {
                            className: 'zt-select-search',
                            type: 'search',
                            placeholder: '输入关键词筛选研发需求…',
                            value: taskModal.storyQuery || '',
                            autoFocus: true,
                            onChange: (event) =>
                              setTaskModal((prev) => (prev ? Object.assign({}, prev, { storyQuery: event.target.value }) : prev)),
                          }),
                        ),
                        filteredStories.length
                          ? filteredStories.map((item) =>
                              h(
                                'button',
                                {
                                  key: 'story-' + item.id,
                                  type: 'button',
                                  className:
                                    'zt-select-option' + (Number(taskModal.storyId) === item.id ? ' zt-select-option-active' : ''),
                                  onClick: (event) => {
                                    event.stopPropagation();
                                    setTaskModal((prev) =>
                                      prev
                                        ? Object.assign({}, prev, {
                                            storyId: String(item.id),
                                            storyOpen: false,
                                            storyQuery: '',
                                          })
                                        : prev,
                                    );
                                  },
                                },
                                h('span', { className: 'zt-select-option-label' }, '#' + item.id + ' ' + item.title),
                              ),
                            )
                          : h(
                              'div',
                              { className: 'zt-select-empty' },
                              storyQuery ? '没有匹配的研发需求' : '该迭代下暂无研发需求',
                            ),
                      )
                    : null,
                ),
              ),
              h(
                'label',
                { className: 'zt-field' },
                fieldLabel('优先级', false),
                h(
                  'select',
                  {
                    className: 'zt-input',
                    value: taskModal.priority || '3',
                    onChange: (event) =>
                      setTaskModal((prev) => (prev ? Object.assign({}, prev, { priority: event.target.value }) : prev)),
                  },
                  h('option', { value: '1' }, 'P1'),
                  h('option', { value: '2' }, 'P2'),
                  h('option', { value: '3' }, 'P3'),
                ),
              ),
              h(
                'div',
                { className: 'zt-field', onClick: (event) => event.stopPropagation() },
                fieldLabel('指派给', true),
                h(
                  'div',
                  { className: 'zt-select-field' + (taskModal.assigneeOpen ? ' zt-select-field-open' : '') },
                  h(
                    'button',
                    {
                      className:
                        'zt-select-trigger' +
                        (!taskModal.executionId || taskModal.loadingUsers ? ' zt-select-trigger-disabled' : ''),
                      type: 'button',
                      disabled: !taskModal.executionId || taskModal.loadingUsers,
                      'aria-haspopup': 'listbox',
                      'aria-expanded': taskModal.assigneeOpen ? 'true' : 'false',
                      onClick: () =>
                        setTaskModal((prev) =>
                          prev
                            ? Object.assign({}, prev, { assigneeOpen: !prev.assigneeOpen, iterationOpen: false })
                            : prev,
                        ),
                    },
                    selectedUser
                      ? h('span', { className: 'zt-select-value' }, selectedUser.label)
                      : h(
                          'span',
                          { className: 'zt-select-placeholder' },
                          !taskModal.executionId ? '请先选择迭代' : taskModal.loadingUsers ? '正在读取成员…' : '请选择指派人',
                        ),
                    h('span', { className: 'zt-select-arrow' }, h(GlyphIcon, { name: 'chevron-down', size: 16 })),
                  ),
                  taskModal.assigneeOpen
                    ? h(
                        'div',
                        { className: 'zt-select-popup', role: 'listbox' },
                        users.length
                          ? users.map((user) =>
                              h(
                                'button',
                                {
                                  key: 'user-' + user.value,
                                  type: 'button',
                                  className:
                                    'zt-select-option' + (taskModal.assignedTo === user.value ? ' zt-select-option-active' : ''),
                                  onClick: (event) => {
                                    event.stopPropagation();
                                    setTaskModal((prev) => (prev ? Object.assign({}, prev, { assignedTo: user.value, assigneeOpen: false }) : prev));
                                  },
                                },
                                h('span', { className: 'zt-select-option-label' }, user.label),
                              ),
                            )
                          : h('div', { className: 'zt-select-empty' }, '这个迭代暂无可选成员，可以先创建任务，再在「任务详情」里指派'),
                      )
                    : null,
                ),
              ),
              h(
                'label',
                { className: 'zt-field' },
                fieldLabel('截止日期', true),
                h('input', {
                  className: 'zt-input',
                  type: 'date',
                  value: taskModal.deadline,
                  onChange: (event) => setTaskModal((prev) => (prev ? Object.assign({}, prev, { deadline: event.target.value }) : prev)),
                }),
              ),
              h(
                'label',
                { className: 'zt-field' },
                fieldLabel('任务描述', false),
                h('textarea', {
                  className: 'zt-textarea',
                  rows: 3,
                  value: taskModal.description || '',
                  placeholder: '选填，补充任务背景或验收点',
                  onChange: (event) =>
                    setTaskModal((prev) => (prev ? Object.assign({}, prev, { description: event.target.value }) : prev)),
                }),
              ),
              taskModal.error ? h('div', { className: 'zt-field-error' }, taskModal.error) : null,
                  ),
            ),
            h(
              'div',
              { className: 'zt-modal-foot' },
              h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: () => setTaskModal(null) }, '取消'),
              taskModal.tab === 'batch'
                ? h(
                    'button',
                    {
                      className: 'zt-btn zt-btn-primary',
                      type: 'button',
                      disabled: taskModal.submitting || taskModal.batchAnalyzing || !(taskModal.batchRows || []).length,
                      onClick: submitBatchTasks,
                    },
                    taskModal.submitting
                      ? '创建中 ' + (taskModal.batchProgress || '') + '…'
                      : '确认创建' + ((taskModal.batchRows || []).length ? '（' + taskModal.batchRows.length + ' 条）' : ''),
                  )
                : h(
                    'button',
                    { className: 'zt-btn zt-btn-primary', type: 'button', disabled: taskModal.submitting, onClick: submitTaskModal },
                    taskModal.submitting ? '创建中…' : '确定',
                  ),
            ),
          ),
        );
      };

      // 仪表盘顶部的「小助理」：高层管理才展示，左气泡右形象，形象跟着场景变。
      const ASSISTANT_FACES = ['nod', 'happy', 'excited', 'sorry', 'confused', 'thinking',
        'idea', 'working', 'thumbs', 'love', 'surprised', 'resting', 'celebrate'];
      // 点一下助手换个说法；语料偏「情绪价值」，不重复上一次。
      const MOOD_LINES = [
        { face: 'resting', text: '今天能推到这一步已经很稳了，剩下的明天再说也不迟。' },
        { face: 'love', text: '延期的数字只是提醒排期，不代表你和团队做得不好。' },
        { face: 'celebrate', text: '上个季度卡了那么久的坑，你们最后不也都填上了。' },
        { face: 'thinking', text: '先喝口水，再看一眼清单——事情没有想象中那么多。' },
        { face: 'thumbs', text: '别的部门不一定看得见，但你清楚团队这周比上周更顺。' },
        { face: 'surprised', text: '忙到一直在救火的时候，你已经在替团队扛掉了最难的那部分。' },
        { face: 'idea', text: '慢慢来比较快：一次只推一件，比同时抓五件稳。' },
        { face: 'resting', text: '该收工就收工，饼不会因为今晚不加班就跑掉。' },
        { face: 'love', text: '有几个人这个月一直很拼，值得在周会上被点名夸一句。' },
        { face: 'happy', text: '要是有人拖了后腿，先别急着上火，问一句原因往往更快。' },
      ];
      // 第一次随机，之后按顺序轮换：十句各不相同，表情也跟着挨个换。
      const nextMoodIndex = (current) => {
        if (MOOD_LINES.length <= 1) return 0;
        if (current === null || current === undefined) return Math.floor(Math.random() * MOOD_LINES.length);
        return (current + 1) % MOOD_LINES.length;
      };
      const assistantFaceUrl = (name) =>
        '/zentao/asset/assistant/' + (ASSISTANT_FACES.indexOf(name) >= 0 ? name : 'nod') + '.webp';

      const buildBriefView = (data) => {
        const now = new Date();
        const hour = now.getHours();
        const week = data.week || {};
        const day = data.day || {};
        const me = day.me || {};
        // 服务端按当地时间算好 mode；旧缓存没有时用本地时间兜底。
        const fallbackMode = (() => {
          const key = (date) =>
            date.getFullYear() +
            '-' +
            String(date.getMonth() + 1).padStart(2, '0') +
            '-' +
            String(date.getDate()).padStart(2, '0');
          const isWorkday = (date) => date.getDay() !== 0 && date.getDay() !== 6;
          const first = new Date(now.getFullYear(), now.getMonth(), 1);
          while (!isWorkday(first)) first.setDate(first.getDate() + 1);
          const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
          while (!isWorkday(last)) last.setDate(last.getDate() - 1);
          const todayKeyOfNow = key(now);
          if (todayKeyOfNow === key(last)) return 'month';
          if (todayKeyOfNow === key(first)) return 'last-month';
          if (now.getDay() === 1) return 'week-last';
          if (now.getDay() === 0) return 'week-this';
          return 'day';
        })();
        const mode = data.mode || (data.weekly === true ? 'week-last' : fallbackMode);
        const owners = (week.delayedOwners || []).filter((item) => (item.count || 0) > 0).slice(0, 3);
        const timeGreeting = (hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好') + '！';
        const isTop = data.isTop === true;
        const greeting = (isTop ? '老板，' : '') + timeGreeting;
        const lines = [];
        const chips = [];
        const numSeg = (value, go, tone) => ({ text: String(value || 0), go, tone: tone || '' });
        // 「新增」按创建时间统计；视图暂无创建时间筛选，所以先做成纯文本。
        const pushCreatedLine = (period, label) => {
          const created = (period && period.created) || {};
          const sCount = created.stories || 0;
          const bCount = created.bugs || 0;
          const tCount = created.tasks || 0;
          if (!sCount && !bCount && !tCount) return;
          lines.push(label + '团队新增 ' + sCount + ' 个研发需求、' + bCount + ' 个 BUG、' + tCount + ' 个任务。');
        };
        const pushDelayLine = () => {
          if ((week.iterationsDelayed || 0) + (week.tasksDelayed || 0) > 0) {
            const line = ['⚠️ 目前有 '];
            line.push(
              numSeg(week.iterationsDelayed || 0, { kind: 'iterations', delayed: 'yes' }, week.iterationsDelayed ? 'alert' : ''),
            );
            line.push(' 个迭代、');
            line.push(numSeg(week.tasksDelayed || 0, { kind: 'tasks-open', status: '__overdue__' }, week.tasksDelayed ? 'alert' : ''));
            line.push(' 个任务在延期');
            if (owners.length) {
              line.push('，延期任务集中在：');
              owners.forEach((owner, index) => {
                if (index) line.push('、');
                line.push({
                  text: owner.name + ' ' + owner.count + ' 个',
                  go: owner.account ? { kind: 'tasks-open', member: owner.account, status: '__overdue__' } : undefined,
                });
              });
            }
            line.push('。');
            lines.push(line);
          } else {
            lines.push('目前没有延期项，节奏很稳。');
          }
        };
        // 普通成员：只有他个人的数字（不展示团队口径与图表）。
        if (!isTop) {
          const mine = data.personal || {};
          const account = String(mine.account || '');
          const yesterday = String(mine.yesterday || '');
          const solved = mine.solvedYesterday || 0;
          const closedStories = mine.closedStoriesYesterday || 0;
          const closedBugs = mine.closedBugsYesterday || 0;
          const pending = mine.pending || 0;
          const dueToday = mine.dueToday || 0;
          const overdue = mine.overdue || 0;
          const doneGo = { kind: 'tasks-open', member: account, status: '__done__', from: yesterday, to: yesterday };
          const storiesGo = { kind: 'stories-closed', member: account, from: yesterday, to: yesterday };
          // 禅道里「解决」和「关闭」是两个状态，这里只按「由谁解决」的时间筛，不限状态。
          const bugsGo = { kind: 'bugs', member: account, from: yesterday, to: yesterday };
          lines.push([
            '昨天完成了 ',
            numSeg(solved, doneGo),
            ' 个任务，关闭了 ',
            numSeg(closedStories, storiesGo),
            ' 个研发需求、',
            numSeg(closedBugs, bugsGo),
            ' 个 BUG。',
          ]);
          const todayLine = ['你现在有 '];
          todayLine.push(numSeg(pending, { kind: 'tasks-open', member: account, status: '__todo__' }, pending ? 'alert' : ''));
          todayLine.push(' 个待办（未开始 / 进行中）');
          if (dueToday) {
            todayLine.push('，其中 ');
            todayLine.push(numSeg(dueToday, { kind: 'tasks-open', member: account, status: '__today__' }, 'alert'));
            todayLine.push(' 个今天到期');
          }
          if (overdue) {
            todayLine.push('，');
            todayLine.push(numSeg(overdue, { kind: 'tasks-open', member: account, status: '__overdue__' }, 'alert'));
            todayLine.push(' 个已过期');
          }
          todayLine.push('。');
          lines.push(todayLine);
          chips.push(
            { label: '我的待办', value: pending, alert: pending > 0, go: { kind: 'tasks-open', member: account, status: '__todo__' } },
            { label: '今天到期', value: dueToday, alert: dueToday > 0, go: { kind: 'tasks-open', member: account, status: '__today__' } },
            { label: '已过期', value: overdue, alert: overdue > 0, go: { kind: 'tasks-open', member: account, status: '__overdue__' } },
            { label: '昨天完成任务', value: solved, go: doneGo },
            { label: '昨天关需求', value: closedStories, go: storiesGo },
            { label: '昨天关 BUG', value: closedBugs, go: bugsGo },
          );
          const personalName = String(mine.realname || account || '');
          return {
            greeting: personalName ? personalName + '，' + timeGreeting : timeGreeting,
            lines,
            chips,
            face: overdue > 0 ? 'sorry' : solved > 0 ? 'thumbs' : closedStories + closedBugs > 0 ? 'happy' : 'nod',
            mode: 'personal',
          };
        }

        let face = 'nod';
        const pushDivider = () => {
          if (!lines.length) return;
          lines.push({ divider: true });
        };

        // ① 月度：只有月末最后一个工作日（看本月）/ 月初第一个工作日（看上月）才展示，其他日子不统计月度
        const monthEdgeMode = mode === 'month' || mode === 'last-month';
        const monthPeriod = mode === 'last-month' ? data.lastMonth || {} : data.thisMonth || {};
        const monthPrefix = mode === 'last-month' ? '上月（' + (monthPeriod.label || '') + '）团队关闭了 ' : '本月团队关闭了 ';
        if (monthEdgeMode) lines.push([
          monthPrefix,
          numSeg(monthPeriod.storiesClosed, { kind: 'stories-closed', from: monthPeriod.from, to: monthPeriod.to }),
          ' 个研发需求、',
          numSeg(monthPeriod.bugsClosed, { kind: 'bugs', from: monthPeriod.from, to: monthPeriod.to }),
          ' 个 BUG，完成 ',
          numSeg(monthPeriod.tasksDone, { kind: 'tasks-closed', from: monthPeriod.from, to: monthPeriod.to }),
          ' 个任务。',
        ]);
        if (monthEdgeMode) {
          pushCreatedLine(monthPeriod, mode === 'last-month' ? '上月' : '本月');
          chips.push(
            { label: mode === 'last-month' ? '上月需求' : '本月需求', value: monthPeriod.storiesClosed || 0, go: { kind: 'stories-closed', from: monthPeriod.from, to: monthPeriod.to } },
            { label: mode === 'last-month' ? '上月 BUG' : '本月 BUG', value: monthPeriod.bugsClosed || 0, go: { kind: 'bugs', from: monthPeriod.from, to: monthPeriod.to } },
            { label: mode === 'last-month' ? '上月任务' : '本月任务', value: monthPeriod.tasksDone || 0, go: { kind: 'tasks-closed', from: monthPeriod.from, to: monthPeriod.to } },
          );
        }

        // ② 周：周一补充上周、周日补充本周
        const weekday = now.getDay();
        const todayKeyText = String(data.today || '');
        const isMonthEdge = monthEdgeMode;
        if (!isMonthEdge && (weekday === 1 || weekday === 0)) {
          const weekPeriod = weekday === 1 ? week : data.thisWeek || {};
          const weekPrefix = weekday === 1 ? '上周团队关闭了 ' : '本周团队已经关闭了 ';
          pushDivider();
          lines.push([
            weekPrefix,
            numSeg(weekPeriod.storiesClosed, { kind: 'stories-closed', from: weekPeriod.from, to: weekPeriod.to }),
            ' 个研发需求、',
            numSeg(weekPeriod.bugsClosed, { kind: 'bugs', from: weekPeriod.from, to: weekPeriod.to }),
            ' 个 BUG，完成 ',
            numSeg(weekPeriod.tasksDone, { kind: 'tasks-closed', from: weekPeriod.from, to: weekPeriod.to }),
            ' 个任务。',
          ]);
          pushCreatedLine(weekPeriod, weekday === 1 ? '上周' : '本周');
        }

        // ③ 昨天团队 + 今天还没完成的量 + 延期
        const teamToday = data.teamToday || {};
        pushDivider();
        lines.push([
          '昨天团队关闭了 ',
          numSeg(day.storiesClosed, { kind: 'stories-closed', from: day.from, to: day.from }),
          ' 个研发需求、',
          numSeg(day.bugsClosed, { kind: 'bugs', from: day.from, to: day.from }),
          ' 个 BUG，完成 ',
          numSeg(day.tasksDone, { kind: 'tasks-closed', from: day.from, to: day.from }),
          ' 个任务。',
        ]);
        pushCreatedLine(day, '昨天');
        // 今天团队已经完成的部分（关闭需求 / 关闭 BUG / 完成任务）
        if (data.todayDone) {
          const todayDone = data.todayDone;
          lines.push([
            '今天团队关闭了 ',
            numSeg(todayDone.storiesClosed, { kind: 'stories-closed', from: todayDone.from, to: todayDone.to }),
            ' 个研发需求、',
            numSeg(todayDone.bugsClosed, { kind: 'bugs', from: todayDone.from, to: todayDone.to }),
            ' 个 BUG，完成了 ',
            numSeg(todayDone.tasksDone, { kind: 'tasks-closed', from: todayDone.from, to: todayDone.to }),
            ' 个任务。',
          ]);
        }
        lines.push([
          '今天团队还有 ',
          numSeg(teamToday.openStories || 0, { kind: 'stories-open' }),
          ' 个研发需求、',
          numSeg(teamToday.openBugs || 0, { kind: 'bugs', status: 'active' }),
          ' 个 BUG、',
          numSeg(teamToday.openTasks || 0, { kind: 'tasks-open', status: '__todo__' }),
          ' 个任务没完成。',
        ]);
        pushDelayLine();
        chips.push(
          { label: '延期迭代', value: week.iterationsDelayed || 0, alert: (week.iterationsDelayed || 0) > 0, go: { kind: 'iterations', delayed: 'yes' } },
          { label: '延期任务', value: week.tasksDelayed || 0, alert: (week.tasksDelayed || 0) > 0, go: { kind: 'tasks-open', status: '__overdue__' } },
        );

        const delays = (week.iterationsDelayed || 0) + (week.tasksDelayed || 0);
        const mine = data.personal || {};
        if ((mine.overdue || 0) > 0 || delays > 0) face = 'sorry';
        else if ((day.tasksDone || 0) > 0) face = 'thumbs';
        else if ((monthPeriod.tasksDone || 0) > 0) face = 'celebrate';
        else face = 'nod';
        return { greeting, lines, chips, face, mode };
      };

      const renderBriefChart = (title, hint, groups, kind, onPick) => {
        const series = [
          { key: 'stories', label: '研发需求', className: 'zt-ai-bar-story' },
          { key: 'bugs', label: 'BUG', className: 'zt-ai-bar-bug' },
          { key: 'tasks', label: '任务', className: 'zt-ai-bar-task' },
        ];
        const max = Math.max(
          1,
          ...groups.reduce((all, group) => all.concat(series.map((item) => Number(group[item.key]) || 0)), []),
        );
        return h(
          'section',
          { className: 'zt-ai-chart' },
          h(
            'div',
            { className: 'zt-ai-chart-head' },
            h(
              'div',
              null,
              h('h4', { className: 'zt-ai-chart-title' }, title),
              h('span', { className: 'zt-ai-chart-hint' }, hint),
            ),
            h(
              'div',
              { className: 'zt-ai-legend' },
              series.map((item) =>
                h(
                  'span',
                  { className: 'zt-ai-legend-item', key: item.key },
                  h('i', { className: 'zt-ai-legend-dot ' + item.className }),
                  item.label,
                ),
              ),
            ),
          ),
          groups.length
            ? h(
                'div',
                { className: 'zt-ai-bars' },
                groups.map((group, index) =>
                  h(
                    'div',
                    {
                      className: 'zt-ai-group',
                      key: 'group-' + index,
                      title: (group.label || group.name || '') + (group.projectName ? '（' + group.projectName + '）' : ''),
                    },
                    h(
                      'div',
                      { className: 'zt-ai-group-bars' },
                      series.map((item) => {
                        const value = Number(group[item.key]) || 0;
                        return h(
                          'div',
                          { className: 'zt-ai-bar-slot', key: item.key, title: item.label + ' ' + value },
                          value ? h('span', { className: 'zt-ai-bar-num' }, String(value)) : null,
                          value && onPick
                            ? h('button', {
                                type: 'button',
                                className: 'zt-ai-bar ' + item.className + ' zt-ai-bar-clickable',
                                style: { height: Math.max(2, Math.round((value / max) * 100)) + '%' },
                                title: '查看「' + (group.label || group.name || '') + '」的' + (item.key === 'stories' ? '未关闭研发需求' : item.key === 'bugs' ? '未关闭 BUG' : '未开始/进行中任务') + '（' + value + '）',
                                onClick: () => onPick(group, item.key),
                              })
                            : h('div', {
                                className: 'zt-ai-bar ' + item.className + (value ? '' : ' zt-ai-bar-empty'),
                                style: { height: Math.max(2, Math.round((value / max) * 100)) + '%' },
                              }),
                        );
                      }),
                    ),
                    h('span', { className: 'zt-ai-group-label' }, group.label || group.name || '（未命名）'),
                  ),
                ),
              )
            : h('p', { className: 'zt-ai-chart-empty' }, kind === 'iter' ? '暂无进行中的迭代' : '暂无未完成事项'),
        );
      };

      // 助手卡片上的数字：跳到对应视图，并带上对应的筛选条件
      const jumpFromBrief = (go) => {
        if (!go) return;
        if (go.kind === 'brief-bar') {
          // 「未指派」不在成员列表里，无法按账号筛选，点击不跳转
          if (go.scope === 'member' && !go.member) return;
          const execution = go.executionId ? String(go.executionId) : '';
          const member = go.member || '';
          if (go.key === 'stories') {
            setReqFilters({ execution: execution ? [execution] : [], member: member ? [member] : [], status: ['active'], stage: [], q: '', closedFrom: '', closedTo: '' });
            setReqPage(1);
            setReqSelected([]);
            goToView('stories');
            return;
          }
          if (go.key === 'bugs') {
            setBugFilters({ status: [], member: member ? [member] : [], execution: execution ? [execution] : [], resolvedFrom: '', resolvedTo: '', q: '' });
            setBugPage(1);
            goToView('bugs');
            return;
          }
          const next = { member: member ? [member] : [], execution: execution ? [execution] : [], status: ['__todo__'], start: '', end: '', q: '' };
          if (view !== 'team') jumpReturnRef.current = view;
          setTeamFilters(next);
          setTeamTab('open');
          setTeamPage(1);
          setTeamSort({ key: 'deadline', dir: 1 });
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort: { key: 'deadline', dir: 1 }, pageSize: teamPageSize });
          setView('team');
          return;
        }
        if (go.kind === 'stories-closed') {
          const from = go.from || '';
          const to = go.to || from;
          setReqFilters({ execution: [], member: go.member ? [go.member] : [], status: ['closed'], stage: [], q: '', closedFrom: from, closedTo: to });
          setReqPage(1);
          setReqSelected([]);
          goToView('stories');
          return;
        }
        if (go.kind === 'tasks-closed') {
          // 完成任务 = 状态「已完成」+ 解决时间在区间内（不是「已关闭」）。
          const from = go.from || '';
          const to = go.to || from;
          const next = { member: [], execution: [], status: ['__done__'], start: from, end: to, q: '' };
          const sort = { key: 'resolvedDate', dir: -1 };
          if (view !== 'team') jumpReturnRef.current = view;
          setTeamFilters(next);
          setTeamTab('open');
          setTeamPage(1);
          setTeamSort(sort);
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort, pageSize: teamPageSize });
          // 直接切视图：switchView('team') 会用旧的（空）筛选再拉一次，把这次结果覆盖掉
          setView('team');
          return;
        }
        if (go.kind === 'tasks-done-by') {
          const from = go.from || '';
          const to = go.to || from;
          const next = { member: go.member ? [go.member] : [], execution: [], status: ['__done__'], start: from, end: to, q: '' };
          const sort = { key: 'resolvedDate', dir: -1 };
          if (view !== 'team') jumpReturnRef.current = view;
          setTeamFilters(next);
          setTeamTab('open');
          setTeamPage(1);
          setTeamSort(sort);
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort, pageSize: teamPageSize });
          setView('team');
          return;
        }
        if (go.kind === 'tasks-closed-by') {
          const from = go.from || '';
          const to = go.to || from;
          const next = { member: go.member ? [go.member] : [], execution: [], start: from, end: to, q: '' };
          const sort = { key: 'resolvedDate', dir: -1 };
          if (view !== 'team') jumpReturnRef.current = view;
          setClosedFilters(next);
          setTeamTab('closed');
          setClosedPage(1);
          setClosedSort(sort);
          loadTeamTasks(false, { tab: 'closed', filters: next, page: 1, sort, pageSize: teamPageSize });
          setView('team');
          return;
        }
        if (go.kind === 'tasks-open') {
          const next = { member: go.member ? [go.member] : [], execution: [], status: go.status ? [go.status] : [], start: '', end: '', q: '' };
          if (view !== 'team') jumpReturnRef.current = view;
          setTeamFilters(next);
          setTeamTab('open');
          setTeamPage(1);
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort: teamSort, pageSize: teamPageSize });
          setView('team');
          return;
        }
        if (go.kind === 'bugs') {
          const from = go.from || '';
          setBugFilters({
            status: go.status ? [go.status] : [],
            member: go.member ? [go.member] : [],
            execution: [],
            resolvedFrom: from,
            resolvedTo: go.to || from,
            q: '',
          });
          setBugPage(1);
          goToView('bugs');
          return;
        }
        if (go.kind === 'stories-open') {
          setReqFilters({
            execution: [],
            member: go.member ? [go.member] : [],
            status: ['active'],
            stage: [],
            q: '',
            closedFrom: '',
            closedTo: '',
          });
          setReqPage(1);
          setReqSelected([]);
          goToView('stories');
          return;
        }
        if (go.kind === 'iterations') {
          setIterFilters({ project: [], status: go.status ? [go.status] : [], delayed: go.delayed ? [go.delayed] : [], q: '' });
          goToView('iterations');
        }
      };

      // 按上下班时间点给当前登录人的提醒（工作日 11:30 / 13:30 / 18:30 前后）。
      const buildTimeReminder = (data, moodOn) => {
        if (moodOn || !data) return null;
        const now = new Date();
        const weekday = now.getDay();
        if (weekday === 0 || weekday === 6) return null;
        const minutes = now.getHours() * 60 + now.getMinutes();
        const me = data.isTop ? (data.day && data.day.me) || {} : data.personal || {};
        const todayKey = (() => {
          const key = (value) => String(value).padStart(2, '0');
          return now.getFullYear() + '-' + key(now.getMonth() + 1) + '-' + key(now.getDate());
        })();
        const doneToday = me.solvedToday || 0;
        // 只提醒今天要做的（截止日期 <= 今天），不提醒截止日期在未来的任务
        const dueTasks = Number(me.dueToday || 0) + Number(me.overdue || 0);
        const link = (value, go) => ({ text: String(value || 0), go });
        if (minutes >= 11 * 60 + 30 && minutes < 12 * 60) {
          return { face: 'resting', lines: [
            '快 12 点了，今天你已经完成 ',
            link(doneToday, { kind: 'tasks-done-by', member: me.account, from: todayKey, to: todayKey }),
            ' 个任务，先吃饭休息一下吧。',
          ] };
        }
        if (minutes >= 13 * 60 + 30 && minutes <= 14 * 60 + 10) {
          return { face: 'working', lines: [
            '下午还有 ',
            link(dueTasks, { kind: 'tasks-open', member: me.account, status: '__due__' }),
            ' 个任务、',
            link(me.openBugs, { kind: 'bugs', member: me.account, status: 'active' }),
            ' 个 BUG、',
            link(me.openStories, { kind: 'stories-open', member: me.account }),
            ' 个需求没完成，加油。',
          ] };
        }
        if (minutes >= 18 * 60 + 30 && minutes < 19 * 60) {
          return { face: 'celebrate', lines: [
            '快 7 点了，今天完成了 ',
            link(doneToday, { kind: 'tasks-done-by', member: me.account, from: todayKey, to: todayKey }),
            ' 个任务；整理一下，记得把明天的待办填上。',
          ] };
        }
        return null;
      };

      const renderAssistantHero = () => {
        const data = teamBrief.data;
        if (!data && !teamBrief.loading && !teamBrief.error) return null;
        // 高层管理看团队口径，其他成员看个人口径（都在同一个气泡里）。
        const view = data ? buildBriefView(data) : null;
        const chipIndex = view ? Math.max(0, view.lines.findIndex((line) => line && line.divider)) : 0;
        const chipPos = view ? (view.lines.some((line) => line && line.divider) ? chipIndex : view.lines.length) : 0;
        const renderBriefLine = (line, index) =>
          line && line.divider
            ? h('div', { className: 'zt-ai-divider', key: 'divider-' + index, 'aria-hidden': true })
            : h('p', { className: 'zt-ai-bubble-line', key: 'line-' + index }, renderSegments(line, 'line-' + index));
        const chipsNode =
          view && view.chips.length
            ? h(
                'div',
                { className: 'zt-ai-bubble-chips', key: 'chips' },
                view.chips.map((chip) =>
                  chip.go
                    ? h(
                        'button',
                        {
                          className: 'zt-ai-chip zt-ai-chip-link',
                          key: chip.label,
                          type: 'button',
                          title: '跳到' + chip.label + '的列表',
                          onClick: () => jumpFromBrief(chip.go),
                        },
                        h('span', { className: 'zt-ai-chip-label' }, chip.label),
                        h('span', { className: 'zt-ai-chip-value' + (chip.alert ? ' zt-ai-chip-alert' : '') }, String(chip.value)),
                      )
                    : h(
                        'span',
                        { className: 'zt-ai-chip', key: chip.label },
                        h('span', { className: 'zt-ai-chip-label' }, chip.label),
                        h('span', { className: 'zt-ai-chip-value' + (chip.alert ? ' zt-ai-chip-alert' : '') }, String(chip.value)),
                      ),
                ),
              )
            : null;
        const mood = briefMood !== null && data ? MOOD_LINES[briefMood] || MOOD_LINES[0] : null;
        const pokeAssistant = () => {
          setBriefMood((current) => nextMoodIndex(current));
        };
        const reminderInfo = buildTimeReminder(data, false);
        const reminder = reminderInfo ? reminderInfo.lines : null;
        const face = teamBrief.error
          ? 'confused'
          : mood
            ? mood.face
            : reminderInfo
              ? reminderInfo.face
              : view
                ? view.face
                : 'thinking';
        const renderSegments = (line, keyPrefix) =>
          Array.isArray(line)
            ? line.map((segment, segIndex) => {
                if (typeof segment === 'string') return segment;
                if (segment.go) {
                  return h(
                    'button',
                    {
                      className: 'zt-ai-inline-link' + (segment.tone ? ' zt-ai-tone-' + segment.tone : ''),
                      key: keyPrefix + '-' + segIndex,
                      type: 'button',
                      title: '点击查看对应的列表',
                      onClick: () => jumpFromBrief(segment.go),
                    },
                    segment.text,
                  );
                }
                return h(
                  'span',
                  { className: segment.tone ? 'zt-ai-tone-' + segment.tone : undefined, key: keyPrefix + '-' + segIndex },
                  segment.text,
                );
              })
            : line;
        return h(
          'section',
          { className: 'zt-ai-hero' },
          h(
            'div',
            { className: 'zt-ai-bubbles' },
            h(
              'div',
              { className: 'zt-ai-bubble' },
              teamBrief.error
                ? h('p', { className: 'zt-ai-bubble-line' }, '团队概况暂时没读到：' + teamBrief.error)
                : !view
                  ? h('p', { className: 'zt-ai-bubble-line' }, '正在汇总数据…')
                  : [
                      h(
                        'div',
                        { className: 'zt-ai-greet-row', key: 'greeting' },
                        h('p', { className: 'zt-ai-bubble-line zt-ai-bubble-strong' }, view.greeting),
                        h(
                          'span',
                          { className: 'zt-ai-mood-inline' + (mood ? ' zt-ai-mood-inline-on' : ''), title: mood ? mood.text : '' },
                          mood ? mood.text : '',
                        ),
                      ),
                      reminder
                        ? h(
                            'p',
                            { className: 'zt-ai-reminder', key: 'reminder' },
                            h(GlyphIcon, { name: 'clock', size: 14 }),
                            h('span', { className: 'zt-ai-reminder-text' }, renderSegments(reminder, 'reminder')),
                          )
                        : null,
                      ...view.lines.slice(0, chipPos).map((line, index) => renderBriefLine(line, index)),
                      chipsNode,
                      ...view.lines.slice(chipPos).map((line, index) => renderBriefLine(line, chipPos + index)),
                    ],
              null,
            ),
          ),
          h(
            'div',
            {
              className: 'zt-ai-face',
              role: 'button',
              tabIndex: 0,
              title: '点我和小助理聊两句',
              'aria-label': '点我和小助理聊两句',
              onClick: pokeAssistant,
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  pokeAssistant();
                }
              },
            },
            h('img', { className: 'zt-ai-face-img', src: assistantFaceUrl(face), alt: '数字探索小助理', draggable: false }),
          ),
        );
      };

      const renderBriefCharts = () => {
        const data = teamBrief.data;
        if (!data || data.isTop !== true) return [];
        const iterations = Array.isArray(data.iterationBars) ? data.iterationBars : [];
        const members = Array.isArray(data.memberBars) ? data.memberBars : [];
        const widgets = [];
        if (iterations.length) {
          widgets.push({
            key: 'briefIterations',
            node: renderBriefChart('进行中迭代', '未关闭需求 / BUG / 未完成任务的分布', iterations, 'iter', (group, key) =>
              jumpFromBrief({ kind: 'brief-bar', scope: 'iter', key, executionId: group.id, member: '', label: group.name }),
            ),
          });
        }
        if (members.length) {
          widgets.push({
            key: 'briefMembers',
            node: renderBriefChart('团队成员', '指派给每个成员的未完成事项', members, 'member', (group, key) =>
              jumpFromBrief({ kind: 'brief-bar', scope: 'member', key, member: group.account || '', label: group.name }),
            ),
          });
        }
        return widgets;
      };

      // 团队投入时间：每人一张图（按项目汇总已消耗工时），可切换成表格
      const renderWorkload = () => {
        const data = teamBrief.data;
        if (!data || data.isTop !== true) return null;
        const workload = data.workload || {};
        const members = Array.isArray(workload.members) ? workload.members : [];
        if (!members.length) return null;
        const total = Number(workload.totalHours) || members.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
        const maxHours = Math.max(1, ...members.map((item) => Math.max(...(item.items || []).map((row) => Number(row.hours) || 0), 0)));
        const fmt = (value) => {
          const number = Number(value) || 0;
          return (Math.round(number * 100) / 100).toString();
        };
        return h(
          'div',
          { className: 'zt-wl' },
          h(
            'div',
            { className: 'zt-wl-head' },
            h(
              'div',
              { className: 'zt-wl-title-wrap' },
              h('h3', { className: 'zt-wl-title' }, '团队投入时间'),
              h('p', { className: 'zt-wl-hint' }, '按指派人、按项目统计已消耗工时，共 ' + fmt(total) + ' 小时'),
            ),
            h(
              'div',
              { className: 'zt-wl-tabs', role: 'tablist' },
              [
                { key: 'chart', label: '图表' },
                { key: 'table', label: '表格' },
              ].map((item) =>
                h(
                  'button',
                  {
                    key: item.key,
                    type: 'button',
                    className: 'zt-wl-tab' + (workloadView === item.key ? ' zt-wl-tab-active' : ''),
                    role: 'tab',
                    'aria-selected': workloadView === item.key ? 'true' : 'false',
                    onClick: () => setWorkloadViewPersist(item.key),
                  },
                  item.label,
                ),
              ),
            ),
          ),
          workloadView === 'table'
            ? h(
                'div',
                { className: 'zt-wl-table' },
                h(
                  'table',
                  { className: 'zt-table zt-table-wl' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { className: 'zt-team-th' }, '成员'),
                      h('th', { className: 'zt-team-th' }, '项目'),
                      h('th', { className: 'zt-team-th zt-wl-col-num' }, '工时'),
                      h('th', { className: 'zt-team-th zt-wl-col-num' }, '占比'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    members.flatMap((member) =>
                      (member.items || []).map((row, index) =>
                        h(
                          'tr',
                          { key: member.name + '-' + (row.executionId || index) },
                          h('td', { className: 'zt-wl-name' }, index === 0 ? member.name : ''),
                          h('td', { className: 'zt-wl-project', title: row.name }, row.name),
                          h('td', { className: 'zt-wl-col-num' }, fmt(row.hours)),
                          h('td', { className: 'zt-wl-col-num' }, (member.total ? Math.round((row.hours / member.total) * 100) : 0) + '%'),
                        ),
                      ),
                    ),
                  ),
                ),
              )
            : h(
                'div',
                { className: 'zt-wl-grid' },
                members.map((member) =>
                  h(
                    'div',
                    { key: member.name, className: 'zt-wl-card' },
                    h(
                      'div',
                      { className: 'zt-wl-card-head' },
                      h('span', { className: 'zt-wl-card-name' }, member.name),
                      h('span', { className: 'zt-wl-card-total' }, fmt(member.total) + ' h'),
                    ),
                    h(
                      'div',
                      { className: 'zt-wl-rows' },
                      (member.items || []).map((row, index) =>
                        h(
                          'div',
                          { key: member.name + '-' + (row.executionId || index), className: 'zt-wl-row', title: (row.projectName ? row.projectName + ' / ' : '') + row.name + '：' + fmt(row.hours) + ' 小时' },
                          h('span', { className: 'zt-wl-row-label' }, row.name),
                          h(
                            'span',
                            { className: 'zt-wl-bar-track' },
                            h('span', {
                              className: 'zt-wl-bar',
                              style: { width: Math.max(2, Math.round(((Number(row.hours) || 0) / maxHours) * 100)) + '%' },
                            }),
                          ),
                          h('span', { className: 'zt-wl-row-value' }, fmt(row.hours)),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
        );
      };

      const BURN_SERIES = [
        { key: 'bugs', title: '本周关闭 BUG 数量', color: 'var(--zt-ai-c-bug)' },
        { key: 'stories', title: '本周关闭研发需求数量', color: 'var(--zt-ai-c-story)' },
        { key: 'tasks', title: '本周完成任务数量', color: 'var(--zt-ai-c-task)' },
      ];

      const renderBurnChart = (series, days) => {
        const values = days.map((day) => Number(day[series.key]) || 0);
        const peak = Math.max(1, ...values);
        const width = 260;
        const height = 94;
        const padLeft = 8;
        const padRight = 8;
        const padTop = 10;
        const padBottom = 20;
        const innerWidth = width - padLeft - padRight;
        const innerHeight = height - padTop - padBottom;
        const stepX = values.length > 1 ? innerWidth / (values.length - 1) : 0;
        const pointX = (index) => padLeft + stepX * index;
        const pointY = (value) => padTop + innerHeight - (innerHeight * value) / peak;
        const line = values.map((value, index) => pointX(index) + ',' + pointY(value)).join(' ');
        const area =
          padLeft + ',' + (padTop + innerHeight) + ' ' + line + ' ' + pointX(values.length - 1) + ',' + (padTop + innerHeight);
        const axisIndexes = (() => {
          const last = values.length - 1;
          if (last <= 0) return [0];
          if (values.length <= 8) return [0, Math.round(last / 2), last];
          return [...new Set([0, Math.round(last / 3), Math.round((last * 2) / 3), last])];
        })();
        const showDots = values.length <= 14;
        return h(
          'svg',
          { className: 'zt-burn-svg', viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': series.title },
          h('polygon', { className: 'zt-burn-area', points: area, fill: series.color }),
          h('polyline', { className: 'zt-burn-line', points: line, stroke: series.color }),
          showDots
            ? values.map((value, index) =>
                (() => {
                  const day = days[index] || {};
                  const date = String(day.date || '');
                  const openDay = () => {
                    if (!date) return;
                    jumpFromBrief({
                      kind: series.key === 'bugs' ? 'bugs' : series.key === 'stories' ? 'stories-closed' : 'tasks-closed',
                      from: date,
                      to: date,
                    });
                  };
                  return h(
                    'g',
                    {
                      key: 'dot-' + index,
                      className: 'zt-burn-dot-group',
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': date + ' ' + series.title + ' ' + value,
                      onClick: openDay,
                      onKeyDown: (event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        openDay();
                      },
                    },
                    h('title', null, date + ' · ' + value + ' 条，点击查看'),
                    h('circle', {
                      className: 'zt-burn-dot-hit',
                      cx: pointX(index),
                      cy: pointY(value),
                      r: 10,
                    }),
                    h('circle', {
                      className: 'zt-burn-dot',
                      cx: pointX(index),
                      cy: pointY(value),
                      r: 2.8,
                      fill: series.color,
                    }),
                  );
                })(),
              )
            : null,
          values.map((value, index) =>
            h(
              'text',
              {
                key: 'value-' + index,
                className: 'zt-burn-value',
                x: pointX(index),
                y: pointY(value) - 6,
                textAnchor:
                  values.length === 1 ? 'middle' : index === 0 ? 'start' : index === values.length - 1 ? 'end' : 'middle',
              },
              String(value),
            ),
          ),
          axisIndexes.map((index, order) =>
            h(
              'text',
              {
                key: 'axis-' + index,
                className: 'zt-burn-axis',
                x: pointX(index),
                y: height - 5,
                textAnchor: order === 0 ? 'start' : order === axisIndexes.length - 1 ? 'end' : 'middle',
              },
              (days[index] && days[index].label) || '',
            ),
          ),
        );
      };

      const renderBurnDown = () => {
        const data = teamBrief.data;
        if (!data || data.isTop !== true) return [];
        const burn = burnRange.data;
        const days = burn && Array.isArray(burn.days) ? burn.days : [];
        const rangeLabel = burn ? String(burn.from || '').slice(5) + ' ~ ' + String(burn.to || '').slice(5) : '';
        const hint = burnRange.loading ? '正在计算…' : rangeLabel ? '当天数量 · ' + rangeLabel : '当天数量';
        if (!days.length) {
          return [
            {
              key: 'burnBugs',
              node: h(
                'div',
                { className: 'zt-burn-wrap' },
                h('div', { className: 'zt-burn-head' }, h('h4', { className: 'zt-burn-title' }, '本周完成趋势')),
                burnRange.error
                  ? h('div', { className: 'zt-dash-error' }, '趋势图读取失败：' + burnRange.error)
                  : h('div', { className: 'zt-burn-empty' }, burnRange.loading ? '正在计算趋势数据…' : '本周还没有数据'),
              ),
            },
          ];
        }
        return BURN_SERIES.map((series) => {
          const todayValue = Number(days[days.length - 1][series.key]) || 0;
          return {
            key: 'burn' + series.key.charAt(0).toUpperCase() + series.key.slice(1),
            node: h(
              'div',
              { className: 'zt-ai-chart zt-burn-card' },
              h(
                'div',
                { className: 'zt-ai-chart-head' },
                h(
                  'div',
                  {},
                  h('h4', { className: 'zt-ai-chart-title' }, series.title),
                  h('p', { className: 'zt-ai-chart-hint' }, hint),
                ),
                h('span', { className: 'zt-burn-num' }, '今日 ' + todayValue),
              ),
              renderBurnChart(series, days),
            ),
          };
        });
      };

      const renderDoneLeaderboard = () => {
        const data = teamBrief.data;
        if (!data || !Array.isArray(data.doneLeaderboard)) return null;
        const rows = (Array.isArray(data.doneLeaderboard) ? data.doneLeaderboard : [])
          .map((row) => {
            const done =
              row && row.done !== undefined && row.done !== null
                ? Number(row.done) || 0
                : Number(row && row.count) || 0;
            const closed = Number(row && row.closed) || 0;
            return Object.assign({}, row, { done, closed, count: done + closed });
          })
          .sort(
            (a, b) =>
              b.count - a.count ||
              String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'),
          );
        const medals = ['🥇', '🥈', '🥉'];
        const medalLabels = ['金牌', '银牌', '铜牌'];
        const now = new Date();
        const todayText = now.getMonth() + 1 + ' 月 ' + now.getDate() + ' 日';
        const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
          now.getDate(),
        ).padStart(2, '0')}`;
        return h(
          'section',
          { className: 'zt-rank-card', 'aria-label': '今日完成任务排行榜' },
          h(
            'div',
            { className: 'zt-rank-head' },
            h(
              'div',
              { className: 'zt-rank-heading' },
              h('h3', { className: 'zt-rank-title' }, '今日完成任务排行榜'),
              h(
                'p',
                { className: 'zt-rank-hint' },
                todayText + ' · 按已完成 + 已关闭总数排名',
              ),
            ),
            h('span', { className: 'zt-rank-badge' }, '今日榜单'),
          ),
          rows.length
            ? h(
                'div',
                { className: 'zt-rank-list' },
                rows.map((row, index) => {
                  const rank = index + 1;
                  const top = rank <= 3;
                  const name = String(row.name || '未指派');
                  const done = Number(row.done) || 0;
                  const closed = Number(row.closed) || 0;
                  const account = String(row.account || '').trim();
                  const openDoneTasks = () =>
                    jumpFromBrief({
                      kind: 'tasks-done-by',
                      member: account,
                      from: todayKey,
                      to: todayKey,
                    });
                  const openClosedTasks = () =>
                    jumpFromBrief({
                      kind: 'tasks-closed-by',
                      member: account,
                      from: todayKey,
                      to: todayKey,
                    });
                  return h(
                    'div',
                    {
                      key: (row.account || 'name:' + name) + '-' + index,
                      className: 'zt-rank-row' + (top ? ' zt-rank-row-top zt-rank-row-' + rank : ''),
                      title:
                        '第 ' +
                        rank +
                        ' 名 · ' +
                        name +
                        ' · 已完成 ' +
                        done +
                        ' 个 · 已关闭 ' +
                        closed +
                        ' 个',
                      draggable: false,
                    },
                    top
                      ? h(
                          'span',
                          { className: 'zt-rank-medal', role: 'img', 'aria-label': medalLabels[index] },
                          medals[index],
                        )
                      : h('span', { className: 'zt-rank-num', 'aria-label': '第 ' + rank + ' 名' }, String(rank)),
                    h('span', { className: 'zt-rank-name' }, name),
                    h(
                      'span',
                      {
                        className: 'zt-rank-count',
                        title: '已完成 ' + done + ' + 已关闭 ' + closed,
                        'aria-label': '今日完成与关闭合计 ' + (done + closed) + ' 个',
                      },
                      String(done + closed),
                      h('span', { className: 'zt-rank-count-unit' }, '个'),
                    ),
                    h(
                      'span',
                      { className: 'zt-rank-metrics' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'zt-rank-metric zt-rank-metric-done',
                          title: '查看 ' + name + ' 今日已完成任务',
                          'aria-label': '查看 ' + name + ' 今日已完成 ' + done + ' 个任务',
                          onClick: openDoneTasks,
                        },
                        h('span', { className: 'zt-rank-metric-label' }, '已完成'),
                        h('strong', { className: 'zt-rank-metric-value' }, String(done)),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'zt-rank-metric zt-rank-metric-closed',
                          title: '查看 ' + name + ' 今日已关闭任务',
                          'aria-label': '查看 ' + name + ' 今日已关闭 ' + closed + ' 个任务',
                          onClick: openClosedTasks,
                        },
                        h('span', { className: 'zt-rank-metric-label' }, '已关闭'),
                        h('strong', { className: 'zt-rank-metric-value' }, String(closed)),
                      ),
                    ),
                  );
                }),
              )
            : h('div', { className: 'zt-rank-empty' }, teamBrief.loading ? '正在统计今日完成情况…' : '暂无团队成员'),
        );
      };

      const renderDashboard = () => {
        const data = dashboard.data;
        const todayKey = (() => {
          const now = new Date();
          return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        })();
        const isOverdue = (item) =>
          Boolean(item && /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || '')) && item.deadline < todayKey);
        const overdueCount = (key) => ((data && data.lists && data.lists[key]) || []).filter(isOverdue).length;
        const range = data ? data.weekStart + ' ~ ' + data.weekEnd : '';
        const cards = [
          { key: 'story', label: '研发需求' },
          { key: 'bug', label: 'BUG' },
          { key: 'task', label: '任务' },
        ];
        const lists = [
          { key: 'story', label: '本周待完成的研发需求' },
          { key: 'bug', label: '本周待完成的 BUG' },
          { key: 'task', label: '本周待完成的任务' },
        ];
        const myOpenTasks = (myTasks.tasks || []).filter((task) => {
          if ((Number(task.parent) || 0) > 0) return false;
          return task.status === 'wait' || task.status === 'doing';
        });
        const myTodayTasks = myOpenTasks
          .filter((task) => task.deadline === todayKey)
          .sort((a, b) => (a.status === 'doing' ? 0 : 1) - (b.status === 'doing' ? 0 : 1));
        const myOverdueTasks = myOpenTasks
          .filter((task) => /^\d{4}-\d{2}-\d{2}$/.test(String(task.deadline || '')) && task.deadline < todayKey)
          .sort((a, b) => String(a.deadline || '').localeCompare(String(b.deadline || '')));
        const daysOverdue = (deadline) => {
          const parts = String(deadline || '').split('-').map(Number);
          const now = new Date();
          if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return 0;
          return Math.max(
            1,
            Math.round(
              (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
                Date.UTC(parts[0], parts[1] - 1, parts[2])) /
                86400000,
            ),
          );
        };
        const myTasksLoading = myTasks.loading && !(myTasks.tasks || []).length;
        const renderMyTaskRows = (items, emptyText, mode) =>
          items.length
            ? h(
                'div',
                { className: 'zt-mytask-list' },
                items.map((task) =>
                  h(
                    'a',
                    {
                      key: mode + '-' + task.id,
                      className: 'zt-mytask-row',
                      href: baseUrl + task.url,
                      target: '_blank',
                      rel: 'noreferrer noopener',
                      draggable: false,
                      title: (task.title || '') + (task.deadline ? '（截止 ' + task.deadline + '）' : '') + ' · 在禅道打开',
                    },
                    h(
                      'span',
                      { className: 'zt-mytask-status zt-mytask-status-' + (task.status === 'doing' ? 'doing' : 'wait') },
                      task.status === 'doing' ? '进行中' : '未开始',
                    ),
                    h('span', { className: 'zt-mytask-row-title' }, task.title || '（无标题）'),
                    h(
                      'span',
                      { className: 'zt-mytask-row-meta' },
                      mode === 'overdue' ? '延期 ' + daysOverdue(task.deadline) + ' 天' : task.executionName || '',
                    ),
                  ),
                ),
              )
            : h('div', { className: 'zt-mytask-empty' }, emptyText);
        const renderMyTaskCard = (mode, title, items, emptyText) =>
          h(
            'div',
            { className: 'zt-mytask-card zt-mytask-card-' + mode },
            h(
              'div',
              { className: 'zt-mytask-head' },
              h(
                'div',
                {},
                h('div', { className: 'zt-mytask-title' }, title),
              ),
              h('div', { className: 'zt-mytask-count' + (items.length ? '' : ' is-zero') }, String(items.length)),
            ),
            renderMyTaskRows(items, emptyText, mode),
          );
        const renderSummaryCard = (card) => {
          const count = overdueCount(card.key);
          return h(
            'div',
            { className: 'zt-dash-card zt-dash-card-' + card.key },
            h('div', { className: 'zt-dash-card-label' }, card.label),
            count ? h('span', { className: 'zt-dash-overdue-badge' }, '延期 ' + count) : null,
            h('div', { className: 'zt-dash-card-count' }, String((data.totals && data.totals[card.key]) || 0)),
            h('div', { className: 'zt-dash-card-meta' }, '本周待完成'),
          );
        };
        const renderListSection = (section) => {
          const rows = (data.lists && data.lists[section.key]) || [];
          return h(
            'div',
            { className: 'zt-dash-list' },
            h(
              'div',
              { className: 'zt-dash-list-head zt-dash-list-head-' + section.key },
              h('span', { className: 'zt-dash-grip', 'aria-hidden': true }),
              h('span', { className: 'zt-dash-list-label' }, section.label),
              h('span', { className: 'zt-dash-list-count' }, String(rows.length)),
            ),
            h(
              'div',
              { className: 'zt-dash-list-body' },
              rows.length
                ? rows.map((item) =>
                    h(
                      'a',
                      {
                        key: section.key + '-' + item.id,
                        className: 'zt-dash-row',
                        href: baseUrl + item.url,
                        target: '_blank',
                        rel: 'noreferrer noopener',
                        title: '在禅道打开',
                        draggable: false,
                      },
                      h('span', { className: 'zt-dash-row-dot zt-dash-dot-' + section.key, 'aria-hidden': true }),
                      isOverdue(item) ? h('span', { className: 'zt-dash-row-overdue' }, '延期') : null,
                      h('span', { className: 'zt-dash-row-title' }, item.title),
                      h(
                        'span',
                        { className: 'zt-dash-row-date' },
                        (() => {
                          const value = String(item.deadline || '');
                          const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
                          if (!match) return value || '—';
                          return match[1] === String(new Date().getFullYear()) ? match[2] + '-' + match[3] : value;
                        })(),
                      ),
                    ),
                  )
                : h('div', { className: 'zt-dash-empty' }, '暂无'),
            ),
          );
        };
        const widgetNodes = new Map();
        const leaderboardNode = renderDoneLeaderboard();
        if (leaderboardNode) widgetNodes.set('doneRank', leaderboardNode);
        widgetNodes.set(
          'myTasksToday',
          renderMyTaskCard(
            'today',
            '今日任务',
            myTodayTasks,
            myTasksLoading ? '正在读取任务…' : '今天没有到期任务',
          ),
        );
        widgetNodes.set(
          'myTasksOverdue',
          renderMyTaskCard(
            'overdue',
            '延期任务',
            myOverdueTasks,
            myTasksLoading ? '正在读取任务…' : '没有延期任务',
          ),
        );
        renderBriefCharts().forEach((item) => widgetNodes.set(item.key, item.node));
        const workloadNode = renderWorkload();
        if (workloadNode) widgetNodes.set('workload', workloadNode);
        renderBurnDown().forEach((item) => widgetNodes.set(item.key, item.node));
        if (data) {
          cards.forEach((card) => {
            const widgetKey = 'summary' + card.key.charAt(0).toUpperCase() + card.key.slice(1);
            widgetNodes.set(widgetKey, renderSummaryCard(card));
          });
          lists.forEach((section) => {
            const widgetKey = 'list' + section.key.charAt(0).toUpperCase() + section.key.slice(1);
            widgetNodes.set(widgetKey, renderListSection(section));
          });
        }
        const hiddenWidgets = new Set(dashWidgetHidden);
        const visibleWidgets = dashWidgetOrder
          .filter((key) => !hiddenWidgets.has(key))
          .map((key) => ({ key, node: widgetNodes.get(key) }))
          .filter((item) => item.node);
        const widgetFlow = h(
          'div',
          { className: 'zt-dash-flow' },
          visibleWidgets.map((item) => {
            const savedSize = dashWidgetSizes[item.key] || {};
            const widthCols = clampDashCols(savedSize.cols, DASH_WIDGET_SPANS[item.key] || 6);
            const height = Number(savedSize.height) > 0 ? clampDashHeight(savedSize.height, 0) : 0;
            return h(
              'div',
              {
                key: item.key,
                draggable: true,
                title: '拖动调整卡片位置',
                onDragStart: beginDashDrag('widgets', item.key),
                onDragOver: dragOverDash('widgets', item.key),
                onDrop: dropDash('widgets', item.key),
                onDragEnd: endDashDrag,
                onScroll: handleDashWidgetScroll,
                style: { gridColumn: 'span ' + widthCols, height: height ? height + 'px' : undefined },
                className:
                  'zt-dash-widget' +
                  (height ? ' zt-dash-widget-sized' : '') +
                  (dashResizing === item.key ? ' zt-dash-resizing' : '') +
                  (dashDrag && dashDrag.group === 'widgets' && dashDrag.key === item.key ? ' zt-dash-dragging' : '') +
                  dashDropClass('widgets', item.key),
              },
              item.node,
              h('button', {
                type: 'button',
                className: 'zt-dash-resize-handle',
                title: '拖动调整卡片大小（最小 2 栏 / 120px，最大 6 栏 / 900px）',
                'aria-label': '拖动调整卡片大小',
                draggable: false,
                onPointerDown: beginDashResize(item.key),
                onDragStart: (event) => event.preventDefault(),
                onClick: (event) => event.stopPropagation(),
              }),
              renderDashCardMenu(item.key),
            );
          }),
        );
        const settingsButton =
          h(
            'div',
            { className: 'zt-dash-settings-wrap' },
            h(
              'button',
              {
                className: 'zt-icon-btn',
                type: 'button',
                title: '卡片设置',
                'aria-label': '卡片设置',
                'aria-expanded': dashSettingsOpen ? 'true' : 'false',
                onClick: () => setDashSettingsOpen((open) => !open),
              },
              h(GlyphIcon, { name: 'settings', size: 16 }),
            ),
            dashSettingsOpen
              ? h(
                  'div',
                  { className: 'zt-dash-settings-pop', role: 'dialog', 'aria-label': '仪表盘卡片设置' },
                  h('div', { className: 'zt-dash-settings-head' }, '显示卡片'),
                  h(
                    'div',
                    { className: 'zt-dash-settings-list' },
                    DASH_WIDGET_DEFAULTS.map((key) =>
                      h(
                        'label',
                        { key, className: 'zt-dash-settings-item' },
                        h('input', {
                          type: 'checkbox',
                          checked: !hiddenWidgets.has(key),
                          onChange: (event) => toggleDashWidget(key, event.target.checked),
                        }),
                        h('span', {}, DASH_WIDGET_LABELS[key] || key),
                      ),
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'zt-dash-settings-reset',
                      onClick: resetDashLayout,
                    },
                    '恢复默认',
                  )
                )
              : null,
          );
        return h(
          'div',
          { className: 'zt-dash-inner' },
          h('div', { className: 'zt-dash-dragbar', 'aria-hidden': true }),
          h(
            'div',
            { className: 'zt-dash-top' },
            h(
              'div',
              { className: 'zt-dash-title-wrap' },
              h(
                'div',
                { className: 'zt-dash-title' },
                '我的仪表盘',
                range ? h('span', { className: 'zt-dash-range' }, '（本周 ' + range + '）') : null,
              ),
            ),
            h(
              'div',
              { className: 'zt-dash-actions' },
              settingsButton,
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (dashboard.loading ? ' zt-spinning' : ''),
                  type: 'button',
                  title: '刷新仪表盘',
                  'aria-label': '刷新仪表盘',
                  disabled: dashboard.loading,
                  onClick: () => {
                    loadDashboard(true);
                    loadMyTasks(true);
                    loadTeamBrief(true);
                    loadBurn(burnRange.from, burnRange.to);
                  },
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
            ),
          ),
          renderAssistantHero(),
          myTasks.error ? h('div', { className: 'zt-dash-error' }, '任务读取失败：' + myTasks.error) : null,
          visibleWidgets.length
            ? widgetFlow
            : h('div', { className: 'zt-dash-loading' }, '卡片已全部隐藏，可在右上角设置中重新显示'),
          dashboard.error ? h('div', { className: 'zt-dash-error' }, '加载失败：' + dashboard.error) : null,
          !data && dashboard.loading ? h('div', { className: 'zt-dash-loading' }, '正在统计本周待办…') : null,
        );
      };

      // 日历视图：添加待办 + 日历，两块面板可从仪表盘独立出来（沿用同一套拖动排序）。
      const renderCalendarView = () => [
        h(
          'div',
          { className: 'zt-dash-top' },
          h(
            'div',
            { className: 'zt-dash-title-wrap' },
            h('div', { className: 'zt-dash-title' }, '日历'),
          ),
          h(
            'button',
            {
              className: 'zt-icon-btn' + (myTasks.loading ? ' zt-spinning' : ''),
              type: 'button',
              title: '刷新日历',
              'aria-label': '刷新日历',
              onClick: () => loadMyTasks(true),
            },
            h(GlyphIcon, { name: 'refresh', size: 16 }),
          ),
        ),
        myTasks.error ? h('div', { className: 'zt-dash-error' }, '任务读取失败：' + myTasks.error) : null,
        ...dashPanelOrder.map((key) =>
          h(
            'div',
            {
              key,
              className:
                'zt-dash-panel' +
                (dashDrag && dashDrag.group === 'panels' && dashDrag.key === key ? ' zt-dash-dragging' : '') +
                dashDropClass('panels', key),
              onDragOver: dragOverDash('panels', key),
              onDrop: dropDash('panels', key),
            },
            key === 'quickAdd' ? renderQuickAdd() : renderCalendar(),
          ),
        ),
      ];

      const renderTabs = (items, active, onSelect) =>
        h(
          'div',
          { className: 'zt-tabs', role: 'tablist' },
          items.map((item) =>
            h(
              'button',
              {
                key: item.key,
                type: 'button',
                role: 'tab',
                'aria-selected': active === item.key ? 'true' : 'false',
                className: 'zt-tab' + (active === item.key ? ' zt-tab-active' : ''),
                onClick: () => onSelect(item.key),
              },
              item.label,
              item.count === undefined || item.count === null ? null : h('span', { className: 'zt-count' }, String(item.count)),
            ),
          ),
        );

      const buildPageItems = (page, pageCount) => {
        if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
        const wanted = new Set([1, pageCount, page - 1, page, page + 1]);
        if (page <= 3) [2, 3, 4].forEach((n) => wanted.add(n));
        if (page >= pageCount - 2) [pageCount - 1, pageCount - 2, pageCount - 3].forEach((n) => wanted.add(n));
        const sorted = [...wanted].filter((n) => n >= 1 && n <= pageCount).sort((a, b) => a - b);
        const items = [];
        let previous = 0;
        for (const value of sorted) {
          if (previous && value - previous > 1) items.push('...');
          items.push(value);
          previous = value;
        }
        return items;
      };

      const renderTeamPager = ({ total, page, pageCount, pageSize, setPage, setPageSize }) =>
        h(
          'div',
          { className: 'zt-team-pager' },
          h('span', { className: 'zt-team-total' }, '共 ' + total + ' 条数据'),
          h(
            'div',
            { className: 'zt-team-pager-right' },
            h(
              'select',
              {
                className: 'zt-team-input zt-team-page-size',
                value: String(pageSize),
                onChange: (event) => {
                  setPageSize(Number(event.target.value) || 20);
                  setPage(1);
                },
              },
              [10, 20, 50, 100, 200].map((size) => h('option', { key: size, value: String(size) }, size + ' 条/页')),
            ),
            h(
              'button',
              { className: 'zt-page-arrow', type: 'button', 'aria-label': '上一页', disabled: page <= 1, onClick: () => setPage(page - 1) },
              h(GlyphIcon, { name: 'chevron-left', size: 14 }),
            ),
            buildPageItems(page, pageCount).map((item, index) =>
              item === '...'
                ? h('span', { key: 'gap-' + index, className: 'zt-page-ellipsis' }, '…')
                : h(
                    'button',
                    {
                      key: item,
                      type: 'button',
                      className: 'zt-page-btn' + (item === page ? ' zt-page-btn-active' : ''),
                      onClick: () => setPage(item),
                    },
                    String(item),
                  ),
            ),
            h(
              'button',
              { className: 'zt-page-arrow', type: 'button', 'aria-label': '下一页', disabled: page >= pageCount, onClick: () => setPage(page + 1) },
              h(GlyphIcon, { name: 'chevron-right', size: 14 }),
            ),
          ),
        );

      const renderTeamRange = ({ start, end, startRef, endRef, onStart, onEnd, ariaStart, ariaEnd }) =>
        h(
          'div',
          { className: 'zt-team-range' },
          h('input', {
            className: 'zt-team-range-text',
            value: start || '',
            placeholder: '选择时间',
            readOnly: true,
            'aria-label': ariaStart,
            onClick: () => {
              try {
                startRef.current && startRef.current.showPicker();
              } catch (error) {
                startRef.current && startRef.current.focus();
              }
            },
          }),
          h('span', { className: 'zt-team-range-sep' }, '—'),
          h('input', {
            className: 'zt-team-range-text',
            value: end || '',
            placeholder: '选择时间',
            readOnly: true,
            'aria-label': ariaEnd,
            onClick: () => {
              try {
                endRef.current && endRef.current.showPicker();
              } catch (error) {
                endRef.current && endRef.current.focus();
              }
            },
          }),
          h('span', { className: 'zt-team-range-icon' }, h(GlyphIcon, { name: 'clock', size: 14 })),
          h('input', {
            ref: startRef,
            className: 'zt-team-picker',
            type: 'date',
            value: start || '',
            tabIndex: -1,
            'aria-hidden': 'true',
            onChange: (event) => onStart(event.target.value),
          }),
          h('input', {
            ref: endRef,
            className: 'zt-team-picker',
            type: 'date',
            value: end || '',
            tabIndex: -1,
            'aria-hidden': 'true',
            onChange: (event) => onEnd(event.target.value),
          }),
        );

      // 任务/需求卡片上的数字会直接把「指派人 + 状态」等条件写进 filters，用户想退回来
      // 只能逐个下拉框清空。这里统一给一个显眼的「返回」入口：清空全部筛选条件回到默认列表。
      const teamFilterIsActive = (activeTab) => {
        const filters = activeTab === 'closed' ? closedFilters : teamFilters;
        const hasValue = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));
        return !!(
          hasValue(filters.member) ||
          hasValue(filters.execution) ||
          hasValue(filters.status) ||
          filters.start ||
          filters.end ||
          String(filters.q || '').trim()
        );
      };
      const clearTeamFilters = (activeTab) => {
        if (activeTab === 'closed') {
          const next = { member: [], execution: [], start: '', end: '', q: '' };
          setClosedFilters(next);
          setClosedPage(1);
          loadTeamTasks(false, { tab: 'closed', filters: next, page: 1, sort: closedSort, pageSize: closedPageSize });
          return;
        }
        const next = { member: [], execution: [], status: [], start: '', end: '', q: '' };
        setTeamFilters(next);
        setTeamPage(1);
        loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort: teamSort, pageSize: teamPageSize });
      };

      // 从助手卡片点进来时记住来源页，各视图顶部显示蓝色「返回」，点它回到来源页并清掉筛选。
      const backToOrigin = (reset) => {
        const origin = jumpReturnRef.current;
        jumpReturnRef.current = '';
        if (typeof reset === 'function') reset();
        if (origin) switchView(origin);
      };

      const renderJumpBack = (reset) =>
        jumpReturnRef.current
          ? h(
              'button',
              {
                className: 'zt-chip-btn zt-chip-btn-primary zt-team-back',
                type: 'button',
                title: '返回上一页',
                onClick: () => backToOrigin(reset),
              },
              h(GlyphIcon, { name: 'chevron-left', size: 14 }),
              h('span', null, '返回'),
            )
          : null;

      // 任务列表的「返回」：从别的视图跳过来的就回那一页（顺手清掉筛选），
      // 本来就在任务视图里点卡片筛出来的，就只清筛选。
      const backFromTaskList = (activeTab) => {
        if (jumpReturnRef.current) {
          backToOrigin(() => {
            setTeamFilters({ member: [], execution: [], status: [], start: '', end: '', q: '' });
            setClosedFilters({ member: [], execution: [], start: '', end: '', q: '' });
          });
          return;
        }
        clearTeamFilters(activeTab);
      };

      const openCreateTaskForList = (activeTab) => {
        const now = new Date();
        const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const activeFilters = activeTab === 'closed' ? closedFilters : teamFilters;
        const executionId =
          (Array.isArray(activeFilters.execution) ? activeFilters.execution[0] : activeFilters.execution) ||
          (selection && selection.executionId) ||
          '';
        openTaskModal(key, executionId);
      };

      // 列表空白处右键：只在没点到任务行时接管，避免抢掉行内菜单
      const openTeamBlankMenu = (event) => {
        const target = event.target;
        if (target && typeof target.closest === 'function' && target.closest('tbody tr')) return;
        event.preventDefault();
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        setTeamSelected((prev) => prev);
        setTeamBlankMenu({
          x: Math.min(Math.max(8, event.clientX), Math.max(8, viewportW - 196)),
          y: Math.min(Math.max(8, event.clientY), Math.max(8, viewportH - 116)),
        });
      };

      const teamBlankPopup = (() => {
        if (!teamBlankMenu) return null;
        const items = [
          ['refresh', '刷新', 'refresh'],
          ['create', '新建任务', 'plus'],
        ];
        return h(
          'div',
          {
            className: 'zt-popup-layer',
            onClick: () => setTeamBlankMenu(null),
          },
          h(
            'div',
            {
              className: 'zt-popup zt-cal-status-pop',
              style: { left: teamBlankMenu.x + 'px', top: teamBlankMenu.y + 'px', width: '188px' },
              role: 'menu',
              'aria-label': '任务列表操作',
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-popup-head' }, '任务列表'),
            h(
              'div',
              { className: 'zt-popup-list' },
              items.map(([key, label, icon]) =>
                h(
                  'button',
                  {
                    key,
                    type: 'button',
                    role: 'menuitem',
                    className: 'zt-popup-item zt-popup-item-icon',
                    onClick: () => {
                      setTeamBlankMenu(null);
                      if (key === 'refresh') {
                        loadTeamTasks(true, {
                          tab: teamTab,
                          filters: teamTab === 'closed' ? closedFilters : teamFilters,
                          page: teamTab === 'closed' ? closedPage : teamPage,
                          sort: teamTab === 'closed' ? closedSort : teamSort,
                          pageSize: teamTab === 'closed' ? closedPageSize : teamPageSize,
                          force: true,
                        });
                        return;
                      }
                      openCreateTaskForList(teamTab);
                    },
                  },
                  h(GlyphIcon, { name: icon, size: 14 }),
                  h('span', null, label),
                ),
              ),
            ),
          ),
        );
      })();

      const renderTeamHeader = (activeTab, onExport, exporting) => {
        const counts = teamTasks.tabCounts || { open: 0, closed: 0 };
        const openCount = counts.open || 0;
        const closedCount = counts.closed || 0;
        const openCreateTask = () => openCreateTaskForList(activeTab);
        return h(
          'div',
          { className: 'zt-team-head' },
          h(
            'div',
            { className: 'zt-team-title-wrap' },
            renderTabs(
              [
                { key: 'open', label: '未关闭', count: openCount },
                { key: 'closed', label: '已关闭', count: closedCount },
              ],
              activeTab,
              (key) => {
                setTeamTab(key);
                if (key === 'open') setTeamPage(1);
                else setClosedPage(1);
                loadTeamTasks(false, {
                  tab: key,
                  page: 1,
                  filters: key === 'closed' ? closedFilters : teamFilters,
                  sort: key === 'closed' ? closedSort : teamSort,
                  pageSize: key === 'closed' ? closedPageSize : teamPageSize,
                });
              },
            ),
            jumpReturnRef.current || teamFilterIsActive(activeTab)
              ? h(
                  'button',
                  {
                    className: 'zt-chip-btn zt-chip-btn-primary zt-team-back',
                    type: 'button',
                    title: jumpReturnRef.current ? '返回上一页' : '清除筛选条件，返回全部任务',
                    onClick: () => backFromTaskList(activeTab),
                  },
                  h(GlyphIcon, { name: 'chevron-left', size: 14 }),
                  h('span', null, '返回'),
                )
              : null,
          ),
          h(
            'div',
            { className: 'zt-team-actions' },
            h(
              'button',
              {
                className: 'zt-icon-btn' + (teamTasks.loading ? ' zt-spinning' : ''),
                type: 'button',
                title: '刷新',
                onClick: () => loadTeamTasks(true, { force: true }),
              },
              h(GlyphIcon, { name: 'refresh', size: 16 }),
            ),
            h(
              'button',
              { className: 'zt-btn zt-btn-primary zt-team-new', type: 'button', onClick: openCreateTask },
              h(GlyphIcon, { name: 'plus', size: 14 }),
              h('span', null, '新建任务'),
            ),
            h(
              'button',
              { className: 'zt-btn zt-btn-primary zt-team-export', type: 'button', disabled: exporting, onClick: onExport },
              exporting ? '导出中…' : '导出 Excel',
            ),
          ),
        );
      };

      const renderTeamClosed = () => {
        const rows = teamTasks.rows || [];
        const cards = teamTasks.cards || [];
        const total = teamTasks.total || 0;
        const page = teamTasks.page || 1;
        const pageCount = teamTasks.pageCount || 1;
        const pageIds = rows.map((row) => row.id);
        const allPageSelected = pageIds.length > 0 && pageIds.every((id) => teamSelected.includes(id));
        const patchFilters = (patch) => {
          const next = Object.assign({}, closedFilters, patch);
          setClosedFilters(next);
          setClosedPage(1);
          loadTeamTasks(false, { tab: 'closed', filters: next, page: 1, sort: closedSort, pageSize: closedPageSize });
        };
        const toggleSort = (key) => {
          const next = { key, dir: closedSort.key === key ? -closedSort.dir : 1 };
          setClosedSort(next);
          setClosedPage(1);
          loadTeamTasks(false, { tab: 'closed', filters: closedFilters, page: 1, sort: next, pageSize: closedPageSize });
        };
        const closedFractions = () =>
          CLOSED_COLUMNS.map((column) => {
            const value = closedColWidths[column.key];
            return typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
          });
        const startClosedColResize = (event, key) => {
          event.preventDefault();
          event.stopPropagation();
          const table = event.currentTarget.closest('table');
          const tableWidth = table ? table.getBoundingClientRect().width : 1000;
          const startX = event.clientX;
          const startFractions = closedFractions();
          const index = CLOSED_COLUMNS.findIndex((column) => column.key === key);
          if (index < 0) return;
          const move = (ev) => {
            const next = startFractions.slice();
            const min = Math.max(0.05, (CLOSED_COLUMNS[index].min || 56) / Math.max(1, tableWidth));
            const delta = (ev.clientX - startX) / Math.max(1, tableWidth);
            let target = Math.min(0.6, Math.max(min, startFractions[index] + delta));
            const neighbor = index + 1 < next.length ? index + 1 : index - 1;
            if (neighbor < 0) return;
            let rest = next[neighbor] - (target - startFractions[index]);
            if (rest < min) {
              target = startFractions[index] + (next[neighbor] - min);
              rest = min;
            }
            next[index] = target;
            next[neighbor] = rest;
            const result = {};
            CLOSED_COLUMNS.forEach((column, i) => {
              result[column.key] = next[i];
            });
            setClosedColWidths(result);
          };
          const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            setClosedColWidths((prev) => {
              try {
                localStorage.setItem('dsh-zentao-team-closed-col-widths-v1', JSON.stringify(prev));
              } catch (error) {
                /* ignore */
              }
              return prev;
            });
          };
          document.body.style.cursor = 'col-resize';
          document.body.style.userSelect = 'none';
          window.addEventListener('mousemove', move);
          window.addEventListener('mouseup', up);
        };
        const th = (key, label, className, leading) =>
          h(
            'th',
            { key, className: 'zt-team-th' + (className ? ' ' + className : '') + (closedSort.key === key ? ' zt-th-sorted' : '') },
            leading || null,
            h(
              'button',
              { type: 'button', className: 'zt-th-btn', onClick: () => toggleSort(key) },
              h('span', { className: 'zt-th-label' }, label),
              closedSort.key === key
                ? h('span', { className: 'zt-sort', 'aria-hidden': true }, h(GlyphIcon, { name: closedSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                : null,
            ),
            h('span', { className: 'zt-col-resize', onMouseDown: (event) => startClosedColResize(event, key) }),
          );
        const isoDate = (date) =>
          date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
        const weekRange = (() => {
          const now = new Date();
          const monday = new Date(now);
          monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
          const sunday = new Date(monday);
          sunday.setDate(monday.getDate() + 6);
          return { start: isoDate(monday), end: isoDate(sunday) };
        })();
        const monthRange = (() => {
          const now = new Date();
          return { start: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)), end: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 0)) };
        })();
        const isWeekActive = closedFilters.start === weekRange.start && closedFilters.end === weekRange.end;
        const isMonthActive = closedFilters.start === monthRange.start && closedFilters.end === monthRange.end;
        const todayKey = isoDate(new Date());
        const isTodayActive = closedFilters.start === todayKey && closedFilters.end === todayKey;
        const exportRows = async () => {
          if (teamExporting) return;
          setTeamExporting(true);
          try {
            const res = await fetch('/zentao/api/team-tasks/export', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ tab: 'closed', member: closedFilters.member, execution: closedFilters.execution, start: closedFilters.start, end: closedFilters.end, q: closedFilters.q, sort: closedSort.key, dir: closedSort.dir }),
            });
            if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'team-closed-tasks-' + isoDate(new Date()) + '.xlsx';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
          } catch (error) {
            setActionError(error.message);
          } finally {
            setTeamExporting(false);
          }
        };
        return h(
          'div',
          { className: 'zt-team' },
          renderTeamHeader('closed', exportRows, teamExporting),
          h(
            'div',
            { className: 'zt-team-overview' },
            h(
              'div',
              { className: 'zt-team-overview-head' },
              h('span', { className: 'zt-team-overview-title' }, '已关闭任务总览'),
              h('span', { className: 'zt-team-overview-hint' }, '按解决日期 / 迭代 / 解决人筛选'),
            ),
            cards.length
              ? h(
                  'div',
                  { className: 'zt-team-cards zt-team-cards-even' },
                  cards.map((entry, index) =>
                    h(
                      'div',
                      { key: entry.key, className: 'zt-team-card', style: { '--zt-card-accent': teamCardAccent(entry.key, index) } },
                      h('div', { className: 'zt-team-card-name', title: entry.label }, entry.label),
                      h(
                        'button',
                        {
                          className: 'zt-team-card-metric',
                          type: 'button',
                          title: '筛选 ' + entry.label + ' 已关闭的任务',
                          onClick: () => patchFilters({ member: [entry.key] }),
                        },
                        h('span', { className: 'zt-team-card-value zt-team-card-value-done' }, String(entry.count)),
                        h('span', { className: 'zt-team-card-label' }, '已关闭'),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'zt-team-overview-empty' }, '当前时间范围内没有已关闭任务'),
          ),
          h(
            'div',
            { className: 'zt-team-filters' },
            h('span', { className: 'zt-team-filter-label' }, '解决日期'),
            renderTeamRange({
              start: closedFilters.start,
              end: closedFilters.end,
              startRef: closedStartPickerRef,
              endRef: closedEndPickerRef,
              onStart: (value) => patchFilters({ start: value }),
              onEnd: (value) => patchFilters({ end: value }),
              ariaStart: '解决日期开始',
              ariaEnd: '解决日期结束',
            }),
            h('button', { className: 'zt-chip-btn' + (isTodayActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: todayKey, end: todayKey }) }, '今天'),
            h('button', { className: 'zt-chip-btn' + (isWeekActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: weekRange.start, end: weekRange.end }) }, '本周'),
            h('button', { className: 'zt-chip-btn' + (isMonthActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: monthRange.start, end: monthRange.end }) }, '本月'),
            h(MultiFilterSelect, {
              value: closedFilters.execution,
              options: (teamTasks.executions || []).map((execution) => ({ value: String(execution.id), label: execution.label })),
              allLabel: '全部迭代',
              title: '按所属迭代筛选',
              onChange: (value) => patchFilters({ execution: value }),
            }),
            h(MultiFilterSelect, {
              value: closedFilters.member,
              options: cards.map((entry) => ({ value: String(entry.key), label: entry.label })),
              allLabel: '全部解决人',
              title: '按解决人筛选',
              onChange: (value) => patchFilters({ member: value }),
            }),
            h('input', {
              className: 'zt-team-input zt-team-search',
              placeholder: '搜索任务名称',
              value: closedFilters.q,
              onChange: (event) => patchFilters({ q: event.target.value }),
            }),
            h('button', { className: 'zt-chip-btn zt-chip-btn-primary', type: 'button', onClick: () => patchFilters({ member: [], execution: [], start: '', end: '', q: '' }) }, '清除筛选'),
          ),
          renderTeamBulkBar(),
          h(
            'div',
            { className: 'zt-team-body', onContextMenu: openTeamBlankMenu },
            teamTasks.loading && !teamTasks.loaded
              ? h('div', { className: 'zt-team-loading' }, '正在汇总所有迭代任务…')
              : total === 0
                ? h('div', { className: 'zt-team-empty' }, '没有符合条件的已关闭任务')
                : h(
                    'table',
                    { className: 'zt-table zt-table-team' },
                    h(
                      'colgroup',
                      null,
                      h('col', { style: { width: '36px' } }),
                      CLOSED_COLUMNS.map((column) =>
                        h('col', {
                          key: column.key,
                          style: {
                            width:
                              (typeof closedColWidths[column.key] === 'number' && closedColWidths[column.key] > 0 && closedColWidths[column.key] < 1
                                ? closedColWidths[column.key] * 100
                                : column.width) + '%',
                          },
                        }),
                      ),
                    ),
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h(
                          'th',
                          { className: 'zt-team-th zt-team-col-check' },
                          h(
                            'label',
                            { className: 'zt-team-check', title: '全选当前页' },
                            h('input', {
                              type: 'checkbox',
                              checked: allPageSelected,
                              disabled: !rows.length || teamBulkBusy,
                              onChange: (event) => toggleTeamPageSelect(pageIds, event.target.checked),
                            }),
                          ),
                        ),
                        th('title', '任务名称', 'zt-team-col-title'),
                        th('creator', '创建人'),
                        th('resolver', '解决人'),
                        th('resolvedDate', '解决日期'),
                        th('status', '任务状态'),
                        th('execution', '所属迭代'),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      rows.map((item) =>
                        h(
                          'tr',
                          { key: item.id },
                          h(
                            'td',
                            { className: 'zt-team-col-check' },
                            h(
                              'label',
                              { className: 'zt-team-check', title: '选择该任务' },
                              h('input', {
                                type: 'checkbox',
                                checked: teamSelected.includes(item.id),
                                disabled: teamBulkBusy,
                                onChange: (event) => toggleTeamSelect(item.id, event.target.checked),
                              }),
                            ),
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-title' },
                            h('a', { href: baseUrl + item.url, target: '_blank', rel: 'noreferrer noopener' }, item.title || '（无标题）'),
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-creator', title: item.creator ? '创建人：' + item.creator : '' },
                            item.creator || item.creatorAccount || '—',
                          ),
                          h('td', null, item.resolver || '—'),
                          h('td', null, item.resolvedDate ? shortListDate(item.resolvedDate) : '—'),
                          h('td', null, h('span', { className: 'zt-tag zt-tag-default' }, item.statusText || '已关闭')),
                          h('td', { className: 'zt-team-col-exec' }, (item.projectName ? item.projectName + ' / ' : '') + (item.executionName || '—')),
                        ),
                      ),
                    ),
                  ),
          ),
          renderTeamPager({
            total,
            page,
            pageCount,
            pageSize: closedPageSize,
            setPage: (next) => {
              setClosedPage(next);
              loadTeamTasks(false, { tab: 'closed', filters: closedFilters, page: next, sort: closedSort, pageSize: closedPageSize });
            },
            setPageSize: (size) => {
              setClosedPageSize(size);
              setClosedPage(1);
              loadTeamTasks(false, { tab: 'closed', filters: closedFilters, page: 1, sort: closedSort, pageSize: size });
            },
          }),
        );
      };

      const renderTeamTasks = () => {
        if (teamTab === 'closed') return renderTeamClosed();
        const rows = teamTasks.rows || [];
        const cards = teamTasks.cards || [];
        const isEmptyCard = (entry) =>
          !Number(entry.todo || 0) && !Number(entry.overdue || 0) && !Number(entry.today || 0) && !Number(entry.todayDone || 0) && !Number(entry.finished || 0);
        const visibleCards = showEmptyMemberCards ? cards : cards.filter((entry) => !isEmptyCard(entry));
        const total = teamTasks.total || 0;
        const page = teamTasks.page || 1;
        const pageCount = teamTasks.pageCount || 1;
        const pageIds = rows.map((row) => row.id);
        const allPageSelected = pageIds.length > 0 && pageIds.every((id) => teamSelected.includes(id));
        const patchFilters = (patch) => {
          const next = Object.assign({}, teamFilters, patch);
          setTeamFilters(next);
          setTeamPage(1);
          loadTeamTasks(false, { tab: 'open', filters: next, page: 1, sort: teamSort, pageSize: teamPageSize });
        };
        const toggleSort = (key) => {
          const next = { key, dir: teamSort.key === key ? -teamSort.dir : 1 };
          setTeamSort(next);
          setTeamPage(1);
          loadTeamTasks(false, { tab: 'open', filters: teamFilters, page: 1, sort: next, pageSize: teamPageSize });
        };
        const teamFractions = () => {
          const raw = TEAM_COLUMNS.map((column) => {
            const value = teamColWidths[column.key];
            return typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
          });
          const total = raw.reduce((sum, item) => sum + item, 0) || 1;
          return raw.map((item) => item / total);
        };
        const startTeamColResize = (event, key) => {
          event.preventDefault();
          event.stopPropagation();
          const table = event.currentTarget.closest('table');
          const tableWidth = table ? table.getBoundingClientRect().width : 1000;
          const startX = event.clientX;
          const startFractions = teamFractions();
          const index = TEAM_COLUMNS.findIndex((column) => column.key === key);
          if (index < 0) return;
          const move = (ev) => {
            const next = startFractions.slice();
            const min = Math.max(0.05, (TEAM_COLUMNS[index].min || 56) / Math.max(1, tableWidth));
            const delta = (ev.clientX - startX) / Math.max(1, tableWidth);
            let target = Math.min(0.6, Math.max(min, startFractions[index] + delta));
            const neighbor = index + 1 < next.length ? index + 1 : index - 1;
            if (neighbor < 0) return;
            let rest = next[neighbor] - (target - startFractions[index]);
            if (rest < min) {
              target = startFractions[index] + (next[neighbor] - min);
              rest = min;
            }
            next[index] = target;
            next[neighbor] = rest;
            const result = {};
            TEAM_COLUMNS.forEach((column, i) => {
              result[column.key] = next[i];
            });
            setTeamColWidths(result);
          };
          const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            setTeamColWidths((prev) => {
              try {
                localStorage.setItem('dsh-zentao-team-col-widths-v1', JSON.stringify(prev));
              } catch (error) {
                /* ignore */
              }
              return prev;
            });
          };
          document.body.style.cursor = 'col-resize';
          document.body.style.userSelect = 'none';
          window.addEventListener('mousemove', move);
          window.addEventListener('mouseup', up);
        };
        const th = (key, label, className, leading) =>
          h(
            'th',
            { key, className: 'zt-team-th' + (className ? ' ' + className : '') + (teamSort.key === key ? ' zt-th-sorted' : '') },
            leading || null,
            h(
              'button',
              { type: 'button', className: 'zt-th-btn', onClick: () => toggleSort(key) },
              h('span', { className: 'zt-th-label' }, label),
              teamSort.key === key
                ? h('span', { className: 'zt-sort', 'aria-hidden': true }, h(GlyphIcon, { name: teamSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                : null,
            ),
            h('span', { className: 'zt-col-resize', onMouseDown: (event) => startTeamColResize(event, key) }),
          );
        const isoDate = (date) =>
          date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
        const weekRange = (() => {
          const now = new Date();
          const monday = new Date(now);
          monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
          const sunday = new Date(monday);
          sunday.setDate(monday.getDate() + 6);
          return { start: isoDate(monday), end: isoDate(sunday) };
        })();
        const monthRange = (() => {
          const now = new Date();
          return { start: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)), end: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 0)) };
        })();
        const isWeekActive = teamFilters.start === weekRange.start && teamFilters.end === weekRange.end;
        const isMonthActive = teamFilters.start === monthRange.start && teamFilters.end === monthRange.end;
        const todayKey = isoDate(new Date());
        const isTodayActive = teamFilters.start === todayKey && teamFilters.end === todayKey;
        const teamDoneSelected = Array.isArray(teamFilters.status) && teamFilters.status.includes('__done__');
        const teamStatusOptions = [
          { value: '__todo__', label: '待办（未开始/进行中）' },
          { value: '__overdue__', label: '延期（未开始/进行中）' },
          { value: '__today__', label: '今天到期（未开始/进行中）' },
          { value: '__due__', label: '今天要做的（含已过期，未开始/进行中）' },
          { value: '__done__', label: '已完成' },
          { value: '__todayDone__', label: '今天解决（已完成）' },
        ].concat(['wait', 'doing', 'done', 'pause', 'cancel'].map((key) => ({ value: key, label: { wait: '未开始', doing: '进行中', done: '已完成', pause: '已暂停', cancel: '已取消' }[key] })));
        const exportRows = async () => {
          if (teamExporting) return;
          setTeamExporting(true);
          try {
            const res = await fetch('/zentao/api/team-tasks/export', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ tab: 'open', member: teamFilters.member, execution: teamFilters.execution, status: teamFilters.status, start: teamFilters.start, end: teamFilters.end, q: teamFilters.q, sort: teamSort.key, dir: teamSort.dir }),
            });
            if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'team-tasks-' + isoDate(new Date()) + '.xlsx';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
          } catch (error) {
            setActionError(error.message);
          } finally {
            setTeamExporting(false);
          }
        };
        return h(
          'div',
          { className: 'zt-team' },
          renderTeamHeader('open', exportRows, teamExporting),
          h(
            'div',
            { className: 'zt-team-overview' },
            h(
              'div',
              { className: 'zt-team-overview-head zt-team-overview-head-inline' },
              h('span', { className: 'zt-team-overview-title' }, '任务总览'),
              h(
                'span',
                { className: 'zt-team-overview-switch', title: '显示没有待办任务的成员卡片' },
                h(
                  'button',
                  {
                    className: 'zt-switch' + (showEmptyMemberCards ? ' zt-switch-on' : ''),
                    type: 'button',
                    role: 'switch',
                    'aria-checked': showEmptyMemberCards ? 'true' : 'false',
                    'aria-label': '显示无待办卡片',
                    onClick: toggleShowEmptyMemberCards,
                  },
                  h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                ),
                h(
                  'span',
                  { className: 'zt-team-overview-switch-text', onClick: toggleShowEmptyMemberCards, role: 'button', tabIndex: 0 },
                  '显示无待办卡片',
                ),
              ),
            ),
            visibleCards.length
              ? h(
                  'div',
                  { className: 'zt-team-cards zt-team-cards-even' },
                  visibleCards.map((entry, index) =>
                    h(
                      'div',
                      { key: entry.key, className: 'zt-team-card', style: { '--zt-card-accent': teamCardAccent(entry.key, index) } },
                      h('div', { className: 'zt-team-card-name', title: entry.label }, entry.label),
                      h(
                        'div',
                        { className: 'zt-team-card-metrics' },
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 待办的任务',
                            onClick: () => patchFilters({ member: [entry.key], status: ['__todo__'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-todo' + (Number(entry.todo) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.todo)),
                          h('span', { className: 'zt-team-card-label' }, '待办'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 延期的任务',
                            onClick: () => patchFilters({ member: [entry.key], status: ['__overdue__'], start: '', end: '' }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-overdue' + (Number(entry.overdue || 0) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.overdue || 0)),
                          h('span', { className: 'zt-team-card-label' }, '延期'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 今天到期的任务',
                            onClick: () => patchFilters({ member: [entry.key], status: ['__today__'], start: '', end: '' }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-today' + (Number(entry.today || 0) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.today || 0)),
                          h('span', { className: 'zt-team-card-label' }, '今天待办'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 今天完成的任务',
                            onClick: () => patchFilters({ member: [entry.key], status: ['__todayDone__'], start: '', end: '' }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-today-done' + (Number(entry.todayDone || 0) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.todayDone || 0)),
                          h('span', { className: 'zt-team-card-label' }, '今天解决'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 已完成的任务',
                            onClick: () => patchFilters({ member: [entry.key], status: ['__done__'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-done' }, String(entry.finished)),
                          h('span', { className: 'zt-team-card-label' }, '已完成'),
                        ),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'zt-team-overview-empty' }, '当前时间范围内没有任务'),
          ),
          h(
            'div',
            { className: 'zt-team-filters' },
            h('span', { className: 'zt-team-filter-label' }, teamDoneSelected ? '解决日期' : '截止日期'),
            renderTeamRange({
              start: teamFilters.start,
              end: teamFilters.end,
              startRef: teamStartPickerRef,
              endRef: teamEndPickerRef,
              onStart: (value) => patchFilters({ start: value }),
              onEnd: (value) => patchFilters({ end: value }),
              ariaStart: (teamDoneSelected ? '解决日期' : '截止日期') + '开始',
              ariaEnd: (teamDoneSelected ? '解决日期' : '截止日期') + '结束',
            }),
            h('button', { className: 'zt-chip-btn' + (isTodayActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: todayKey, end: todayKey }) }, '今天'),
            h('button', { className: 'zt-chip-btn' + (isWeekActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: weekRange.start, end: weekRange.end }) }, '本周'),
            h('button', { className: 'zt-chip-btn' + (isMonthActive ? ' zt-chip-btn-active' : ''), type: 'button', onClick: () => patchFilters({ start: monthRange.start, end: monthRange.end }) }, '本月'),
            h(MultiFilterSelect, {
              value: teamFilters.execution,
              options: (teamTasks.executions || []).map((execution) => ({ value: String(execution.id), label: execution.label })),
              allLabel: '全部迭代',
              title: '按所属迭代筛选',
              onChange: (value) => patchFilters({ execution: value }),
            }),
            h(MultiFilterSelect, {
              value: teamFilters.member,
              options: (teamTasks.members || []).map((member) => ({ value: String(member.account || member.label), label: member.label })),
              allLabel: '全部成员',
              title: '按成员筛选',
              onChange: (value) => patchFilters({ member: value }),
            }),
            h(MultiFilterSelect, {
              value: teamFilters.status,
              options: teamStatusOptions,
              allLabel: '全部状态',
              title: '按状态筛选',
              onChange: (value) => patchFilters({ status: value }),
            }),
            h('input', {
              className: 'zt-team-input zt-team-search',
              placeholder: '搜索任务名称',
              value: teamFilters.q,
              onChange: (event) => patchFilters({ q: event.target.value }),
            }),
            h('button', { className: 'zt-chip-btn zt-chip-btn-primary', type: 'button', onClick: () => patchFilters({ member: [], execution: [], status: [], start: '', end: '', q: '' }) }, '清除筛选'),
          ),
          renderTeamBulkBar(),
          h(
            'div',
            { className: 'zt-team-body', onContextMenu: openTeamBlankMenu },
            teamTasks.loading && !teamTasks.loaded
              ? h('div', { className: 'zt-team-loading' }, '正在汇总所有迭代任务…')
              : total === 0
                ? h('div', { className: 'zt-team-empty' }, '没有符合条件的任务')
                : h(
                    'table',
                    { className: 'zt-table zt-table-team zt-task-table' },
                    h(
                      'colgroup',
                      null,
                      h('col', { style: { width: '36px' } }),
                      TEAM_COLUMNS.map((column) =>
                        h('col', {
                          key: column.key,
                          style: {
                            width:
                              (typeof teamColWidths[column.key] === 'number' && teamColWidths[column.key] > 0 && teamColWidths[column.key] < 1
                                ? teamColWidths[column.key] * 100
                                : column.width) + '%',
                          },
                        }),
                      ),
                    ),
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h(
                          'th',
                          { className: 'zt-team-th zt-team-col-check' },
                          h(
                            'label',
                            { className: 'zt-team-check', title: '全选当前页' },
                            h('input', {
                              type: 'checkbox',
                              checked: allPageSelected,
                              disabled: !rows.length || teamBulkBusy,
                              onChange: (event) => toggleTeamPageSelect(pageIds, event.target.checked),
                            }),
                          ),
                        ),
                        th('title', '任务名称', 'zt-team-col-title'),
                        th('creator', '创建人'),
                        th('assignee', '指派人'),
                        th('status', '状态'),
                        th('deadline', '截止日期'),
                        th('resolvedDate', '解决日期'),
                        th('overdue', '是否延期'),
                        th('overdueDays', '延期天数'),
                        th('execution', '所属迭代'),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      rows.map((item) => {
                        const now = new Date();
                        const teamToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                        const isOpenTask = item.status === 'wait' || item.status === 'doing';
                        const hasDeadline = /^\d{4}-\d{2}-\d{2}$/.test(String(item.deadline || ''));
                        const overdue = isOpenTask && hasDeadline && item.deadline < teamToday;
                        const dueToday = isOpenTask && hasDeadline && item.deadline === teamToday;
                        // 延期天数：按本地日期算「今天 - 截止日期」，只对未开始/进行中的任务显示
                        const overdueDays = (() => {
                          if (!overdue) return 0;
                          const parse = (text) => {
                            const [y, m, d] = String(text).split('-').map((part) => Number(part));
                            return new Date(y, (m || 1) - 1, d || 1);
                          };
                          const diff = parse(teamToday) - parse(item.deadline);
                          return Math.max(0, Math.round(diff / 86400000));
                        })();
                        return h(
                          'tr',
                          { key: item.id },
                          h(
                            'td',
                            { className: 'zt-team-col-check' },
                            h(
                              'label',
                              { className: 'zt-team-check', title: '选择该任务' },
                              h('input', {
                                type: 'checkbox',
                                checked: teamSelected.includes(item.id),
                                disabled: teamBulkBusy,
                                onChange: (event) => toggleTeamSelect(item.id, event.target.checked),
                              }),
                            ),
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-title' },
                            h('a', { href: baseUrl + item.url, target: '_blank', rel: 'noreferrer noopener' }, item.title || '（无标题）'),
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-creator', title: item.creator ? '创建人：' + item.creator : '' },
                            item.creator || item.creatorAccount || '—',
                          ),
                          h(
                            'td',
                            {
                              className: 'zt-cell-editable zt-team-col-assignee',
                              title: (item.assignedTo || '未指派') + ' · 点击修改指派人',
                              onClick: (event) => openCellEditor(item, 'assignee', event),
                            },
                            item.assignedTo || '—',
                          ),
                          h(
                            'td',
                            { className: 'zt-cell-editable', title: '点击修改状态', onClick: (event) => openCellEditor(item, 'status', event) },
                            h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, item.statusText || item.status || '—'),
                          ),
                          h(
                            'td',
                            { className: 'zt-cell-editable', title: '点击修改截止日期', onClick: (event) => openCellEditor(item, 'deadline', event) },
                            item.deadline ? h('span', { className: 'zt-team-date-value' + (overdue ? ' zt-team-date-overdue' : dueToday ? ' zt-team-date-today' : '') }, shortListDate(item.deadline)) : '—',
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-resolved' },
                            item.status === 'done' && item.resolvedDate ? shortListDate(item.resolvedDate) : '—',
                          ),
                          h('td', null, overdue ? h('span', { className: 'zt-tag zt-tag-error' }, '延期') : '-'),
                          h(
                            'td',
                            { className: 'zt-team-col-overdue-days', title: overdue ? '已延期 ' + overdueDays + ' 天（截止 ' + (item.deadline || '') + '）' : '' },
                            overdue ? h('span', { className: 'zt-team-overdue-days' }, overdueDays + ' 天') : '-',
                          ),
                          h(
                            'td',
                            { className: 'zt-team-col-exec zt-cell-editable', title: '点击修改所属迭代', onClick: (event) => openCellEditor(item, 'execution', event) },
                            (item.projectName ? item.projectName + ' / ' : '') + (item.executionName || '—'),
                          ),
                        );
                      }),
                    ),
                  ),
          ),
          renderTeamPager({
            total,
            page,
            pageCount,
            pageSize: teamPageSize,
            setPage: (next) => {
              setTeamPage(next);
              loadTeamTasks(false, { tab: 'open', filters: teamFilters, page: next, sort: teamSort, pageSize: teamPageSize });
            },
            setPageSize: (size) => {
              setTeamPageSize(size);
              setTeamPage(1);
              loadTeamTasks(false, { tab: 'open', filters: teamFilters, page: 1, sort: teamSort, pageSize: size });
            },
          }),
        );
      };

      const patchReqStory = (id, patch) =>
        setTeamStories((prev) =>
          Object.assign({}, prev, {
            stories: (prev.stories || []).map((item) => (String(item.id) === String(id) ? Object.assign({}, item, patch) : item)),
          }),
        );

      const changeReqStory = async (item, field, value, label) => {
        const id = Number(item.id);
        const url = field === 'assignee' ? '/zentao/api/assignee' : '/zentao/api/status';
        const body =
          field === 'assignee'
            ? { type: 'story', id, assignedTo: value }
            : { targetType: field === 'status' ? 'storyStatus' : 'story', id, statusKey: value };
        const res = await api(url, {
          method: 'POST',
          headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
          body: JSON.stringify(body),
        });
        if (!res || !res.ok) throw new Error((res && res.error) || '修改失败');
        if (field === 'status') patchReqStory(id, { status: value, statusText: label || value });
        else if (field === 'stage') patchReqStory(id, { stage: value, stageText: label || value });
        else patchReqStory(id, { assignedToAccount: value, assignedTo: label || value || '未指派' });
        return res;
      };

      const toggleReqSelect = (id, checked) =>
        setReqSelected((prev) => (checked ? (prev.includes(id) ? prev : prev.concat([id])) : prev.filter((value) => value !== id)));
      const toggleReqPageSelect = (ids, checked) =>
        setReqSelected((prev) => (checked ? [...new Set(prev.concat(ids))] : prev.filter((value) => !ids.includes(value))));

      const openReqCell = (event, item, field) => {
        if (!event || !event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        let options;
        let current;
        if (field === 'iterDates') {
          setReqCell({
            item,
            field,
            x: rect.left,
            y: rect.bottom + 4,
            options: [],
            current: '',
            begin: item.begin || '',
            end: item.end || '',
            busy: false,
            error: '',
          });
          return;
        }
        if (field === 'iterStatus') {
          options = EXEC_STATUS_OPTIONS;
          current = item.status;
        } else if (field === 'status') {
          options = REQ_STATUS_OPTIONS;
          current = item.status;
        } else if (field === 'stage') {
          options = REQ_STAGE_OPTIONS;
          current = item.stage;
        } else {
          const seen = new Set();
          options = (teamStories.members || [])
            .filter((member) => member.account && !seen.has(member.account) && seen.add(member.account))
            .map((member) => ({ value: member.account, label: member.label || member.account }));
          current = item.assignedToAccount;
        }
        setReqCell({ item, field, x: rect.left, y: rect.bottom + 4, options, current, busy: false, error: '' });
      };

      const applyReqCell = async (option) => {
        if (!reqCell || reqCell.busy) return;
        const cell = reqCell;
        setReqCell(Object.assign({}, cell, { busy: true, error: '' }));
        try {
          if (cell.field === 'iterDates') {
            const id = Number(cell.item.id);
            const begin = String(cell.begin || '').trim();
            const end = String(cell.end || '').trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(begin) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
              throw new Error('请选择开始和结束日期');
            }
            if (end < begin) throw new Error('结束日期不能早于开始日期');
            const res = await api('/zentao/api/execution-dates', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id, begin, end }),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '修改失败');
            setTeamIterations((prev) =>
              Object.assign({}, prev, {
                iterations: (prev.iterations || []).map((row) =>
                  Number(row.id) === id ? Object.assign({}, row, { begin, end }) : row,
                ),
              }),
            );
            setReqCell(null);
            await loadTeamIterations(true);
            return;
          }
          if (cell.field === 'iterStatus') {
            const id = Number(cell.item.id);
            const res = await api('/zentao/api/execution-status', {
              method: 'POST',
              headers: Object.assign({}, HEADERS, { 'content-type': 'application/json' }),
              body: JSON.stringify({ id, status: option.value }),
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '修改失败');
            setTeamIterations((prev) =>
              Object.assign({}, prev, {
                iterations: (prev.iterations || []).map((row) =>
                  Number(row.id) === id ? Object.assign({}, row, { status: option.value, statusText: option.label }) : row,
                ),
              }),
            );
            setReqCell(null);
            await loadTeamIterations(true);
            return;
          }
          await changeReqStory(cell.item, cell.field, option.value, option.label);
          setReqCell(null);
          await loadTeamStories(true);
        } catch (error) {
          setReqCell(Object.assign({}, cell, { busy: false, error: error.message || String(error) }));
        }
      };

      const applyReqBulk = async (field, value, label) => {
        if (!reqSelected.length || reqBulkBusy || !value) return;
        const ids = reqSelected.slice();
        setReqBulkBusy(true);
        setActionError('');
        let failed = 0;
        let cursor = 0;
        const worker = async () => {
          while (true) {
            const index = cursor++;
            if (index >= ids.length) return;
            try {
              await changeReqStory({ id: ids[index] }, field, value, label);
            } catch (error) {
              failed += 1;
            }
          }
        };
        try {
          await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
          setReqSelected([]);
          await loadTeamStories(true);
          if (failed) setActionError('已修改 ' + (ids.length - failed) + ' 条需求，失败 ' + failed + ' 条');
        } finally {
          setReqBulkBusy(false);
        }
      };

      const BUG_STATUS_OPTIONS = [
        { value: '', label: '全部状态' },
        { value: 'active', label: '激活' },
        { value: 'resolved', label: '已解决' },
        { value: 'closed', label: '已关闭' },
      ];

      const renderBugs = () => {
        // 列表里只显示「月-日」，完整日期放到 title 里
        const bugShortDate = (value) => {
          const text = String(value || '');
          return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
        };

        const bugs = teamBugs.bugs || [];
        // 禅道把关闭 BUG 的指派账号写成 closed/system，真实归属人是解决人
        const bugOwner = (item) => {
          const acc = String((item && item.assignedToAccount) || '');
          if (acc && acc !== 'closed' && acc !== 'system') return { account: acc, name: item.assignedTo || acc };
          const racc = String((item && item.resolvedByAccount) || '');
          return { account: racc, name: (item && item.resolvedBy) || racc || '' };
        };
        const memberMap = new Map();
        const execMap = new Map();
        bugs.forEach((item) => {
          const owner = bugOwner(item);
          if (!memberMap.has(owner.account)) memberMap.set(owner.account, owner.name || '未指派');
          const execId = String(item.executionId || '');
          if (execId && !execMap.has(execId)) execMap.set(execId, item.executionLabel || execId);
        });
        const members = [...memberMap.entries()]
          .map(([account, label]) => ({ account, label }))
          .sort((a, b) => String(a.label).localeCompare(String(b.label), 'zh-Hans-CN'));
        const executions = [...execMap.entries()]
          .map(([id, label]) => ({ id, label }))
          .sort((a, b) => String(a.label).localeCompare(String(b.label), 'zh-Hans-CN'));
        // 禅道「由谁解决」里的时间就是 resolvedDate，不要再掺 closedDate。
        const resolvedOf = (item) => String(item.resolvedDate || '');
        const needle = String(bugFilters.q || '').trim().toLowerCase();
        const bugStatusFilter = Array.isArray(bugFilters.status) ? bugFilters.status.map(String) : bugFilters.status ? [String(bugFilters.status)] : [];
        const bugMemberFilter = Array.isArray(bugFilters.member) ? bugFilters.member.map(String) : bugFilters.member ? [String(bugFilters.member)] : [];
        const bugExecFilter = Array.isArray(bugFilters.execution) ? bugFilters.execution.map(String) : bugFilters.execution ? [String(bugFilters.execution)] : [];
        const filtered = bugs.filter((item) => {
          if (bugStatusFilter.length && !bugStatusFilter.includes(String(item.status || ''))) return false;
          const ownerAccount = bugOwner(item).account;
          if (bugMemberFilter.length) {
            const hit = bugMemberFilter.includes(ownerAccount) || (bugMemberFilter.includes('__none__') && !ownerAccount);
            if (!hit) return false;
          }
          if (bugExecFilter.length && !bugExecFilter.includes(String(item.executionId || ''))) return false;
          if (bugFilters.resolvedFrom || bugFilters.resolvedTo) {
            const day = resolvedOf(item);
            if (!day) return false;
            if (bugFilters.resolvedFrom && day < bugFilters.resolvedFrom) return false;
            if (bugFilters.resolvedTo && day > bugFilters.resolvedTo) return false;
          }
          if (needle && !String(item.title || '').toLowerCase().includes(needle)) return false;
          return true;
        });
        // 顶部卡片：按指派人汇总 激活 / 已解决 / 已关闭
        const bugCardMap = new Map();
        bugs.forEach((item) => {
          // 关闭的 BUG 在禅道里指派账号是 closed/system，真实归属人是解决人
          const owner = bugOwner(item);
          const key = owner.account;
          const entry = bugCardMap.get(key) || { key, label: owner.name || '未指派', active: 0, resolved: 0, closed: 0 };
          if (item.status === 'active') entry.active += 1;
          else if (item.status === 'resolved') entry.resolved += 1;
          else if (item.status === 'closed') entry.closed += 1;
          bugCardMap.set(key, entry);
        });
        const bugCards = [...bugCardMap.values()].sort((a, b) => {
          if (!a.key) return 1;
          if (!b.key) return -1;
          return String(a.label).localeCompare(String(b.label), 'zh-Hans-CN');
        });
        const dir = bugSort.dir;
        // 状态顺序：激活 → 已解决 → 已关闭（其余状态排在最后），同组内解决时间新的在前。
        const statusRank = (item) => {
          const status = String(item.status || '').toLowerCase();
          if (status === 'active') return 0;
          if (status === 'resolved') return 1;
          if (status === 'closed') return 2;
          return 3;
        };
        const sorted = filtered.slice().sort((a, b) => {
          if (bugSort.key === 'id') return (Number(a.id) - Number(b.id)) * dir;
          if (bugSort.key === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN') * dir;
          if (bugSort.key === 'assignee') return String(a.assignedTo || '').localeCompare(String(b.assignedTo || ''), 'zh-Hans-CN') * dir;
          if (bugSort.key === 'status') {
            const rank = statusRank(a) - statusRank(b);
            if (rank !== 0) return rank * dir;
            return resolvedOf(b).localeCompare(resolvedOf(a));
          }
          if (bugSort.key === 'deadline') return String(a.deadline || '').localeCompare(String(b.deadline || '')) * dir;
          if (bugSort.key === 'execution') return String(a.executionLabel || '').localeCompare(String(b.executionLabel || ''), 'zh-Hans-CN') * dir;
          if (bugSort.key === 'resolver') return String(a.resolvedBy || '').localeCompare(String(b.resolvedBy || ''), 'zh-Hans-CN') * dir;
          return resolvedOf(a).localeCompare(resolvedOf(b)) * dir;
        });
        const total = sorted.length;
        const pageCount = Math.max(1, Math.ceil(total / bugPageSize));
        const page = Math.min(bugPage, pageCount);
        const rows = sorted.slice((page - 1) * bugPageSize, page * bugPageSize);
        const patchFilters = (patch) => {
          setBugPage(1);
          setBugFilters(Object.assign({}, bugFilters, patch));
        };
        const toggleSort = (key) => setBugSort({ key, dir: bugSort.key === key ? -bugSort.dir : 1 });
        const BUG_COLUMNS = [
          { key: 'id', width: 8, min: 64 },
          { key: 'title', width: 21, min: 180 },
          { key: 'assignee', width: 10, min: 84 },
          { key: 'deadline', width: 13, min: 104 },
          { key: 'status', width: 9, min: 76 },
          { key: 'execution', width: 16, min: 120 },
          { key: 'resolver', width: 10, min: 84 },
          { key: 'resolvedDate', width: 13, min: 104 },
        ];
        const bugFractions = () => {
          const out = {};
          for (const column of BUG_COLUMNS) {
            const value = bugColWidths[column.key];
            out[column.key] = typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
          }
          return out;
        };
        const bugTh = (key, label, className) =>
          h(
            'th',
            { className: 'zt-team-th' + (className ? ' ' + className : '') + (bugSort.key === key ? ' zt-th-sorted' : '') },
            h(
              'button',
              { type: 'button', className: 'zt-th-btn', onClick: () => toggleSort(key) },
              h('span', { className: 'zt-th-label' }, label),
              bugSort.key === key
                ? h('span', { className: 'zt-sort', 'aria-hidden': true }, h(GlyphIcon, { name: bugSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                : null,
            ),
            h('span', {
              className: 'zt-col-resize',
              title: '拖动调整列宽，双击恢复默认',
              onMouseDown: (event) =>
                startFractionColResize(event, {
                  key,
                  columns: BUG_COLUMNS,
                  widths: bugColWidths,
                  setWidths: setBugColWidths,
                  storageKey: 'dsh-zentao-bug-col-widths-v1',
                }),
              onDoubleClick: () => setBugColWidths(() => {
                saveColFractions('dsh-zentao-bug-col-widths-v1', {});
                return {};
              }),
            }),
          );
        const hasFilter =
          Boolean(bugStatusFilter.length || bugMemberFilter.length || bugExecFilter.length || bugFilters.resolvedFrom || bugFilters.resolvedTo) ||
          Boolean(String(bugFilters.q || '').trim());
        return h(
          'div',
          { className: 'zt-team zt-bug' },
          h(
            'div',
            { className: 'zt-team-head' },
            h(
              'div',
              { className: 'zt-team-title-wrap' },
              h(
                'div',
                { className: 'zt-req-heading' },
                h('span', { className: 'zt-req-title' }, 'BUG'),
                h('span', { className: 'zt-req-count' }, '共 ' + bugs.length + ' 条 BUG' + (hasFilter ? '（当前 ' + filtered.length + ' 条）' : '')),
              ),
              renderJumpBack(() => {
                setBugFilters({ status: [], member: [], execution: [], resolvedFrom: '', resolvedTo: '', q: '' });
                setBugPage(1);
              }),
            ),
            h(
              'div',
              { className: 'zt-team-actions' },
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (teamBugs.loading ? ' zt-spinning' : ''),
                  type: 'button',
                  title: teamBugs.loading ? '刷新中…' : '刷新 BUG',
                  onClick: () => loadTeamBugs(true, true),
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
            ),
          ),
          h(
            'div',
            { className: 'zt-team-overview' },
            h(
              'div',
              { className: 'zt-team-overview-head' },
              h('span', { className: 'zt-team-overview-title' }, 'BUG 总览'),
              h('span', { className: 'zt-team-overview-hint' }, '按迭代 / 指派人筛选 · 激活 / 已解决 / 已关闭'),
            ),
            bugCards.length
              ? h(
                  'div',
                  { className: 'zt-team-cards' },
                  bugCards.map((entry, index) =>
                    h(
                      'div',
                      { key: entry.key || 'none', className: 'zt-team-card zt-req-card', style: { '--zt-card-accent': teamCardAccent(entry.key || 'none', index) } },
                      h('div', { className: 'zt-team-card-name', title: entry.label }, entry.label),
                      h(
                        'div',
                        { className: 'zt-team-card-metrics' },
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 激活的 BUG',
                            onClick: () => patchFilters({ member: [entry.key], status: ['active'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-todo' + (Number(entry.active) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.active)),
                          h('span', { className: 'zt-team-card-label' }, '激活'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 已解决的 BUG',
                            onClick: () => patchFilters({ member: [entry.key], status: ['resolved'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-today' + (Number(entry.resolved) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.resolved)),
                          h('span', { className: 'zt-team-card-label' }, '已解决'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 已关闭的 BUG',
                            onClick: () => patchFilters({ member: [entry.key], status: ['closed'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-done' + (Number(entry.closed) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.closed)),
                          h('span', { className: 'zt-team-card-label' }, '已关闭'),
                        ),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'zt-team-overview-empty' }, teamBugs.loading ? '正在汇总 BUG…' : '暂无 BUG'),
          ),
          h(
            'div',
            { className: 'zt-team-filters' },
            h(MultiFilterSelect, {
              value: bugFilters.execution,
              options: executions.map((execution) => ({ value: String(execution.id), label: execution.label })),
              allLabel: '全部迭代',
              title: '按所属迭代筛选',
              onChange: (value) => patchFilters({ execution: value }),
            }),
            h(MultiFilterSelect, {
              value: bugFilters.member,
              options: members.map((member) => ({ value: String(member.account || '__none__'), label: member.label })),
              allLabel: '全部成员',
              title: '按指派人筛选',
              onChange: (value) => patchFilters({ member: value }),
            }),
            h(MultiFilterSelect, {
              value: bugFilters.status,
              options: BUG_STATUS_OPTIONS.filter((option) => option.value).map((option) => ({ value: option.value, label: option.label })),
              allLabel: '全部状态',
              title: '按状态筛选',
              onChange: (value) => patchFilters({ status: value }),
            }),
            h('span', { className: 'zt-team-filter-label zt-bug-range-label' }, '解决日期'),
            h('input', {
              className: 'zt-team-input zt-bug-date',
              type: 'date',
              value: bugFilters.resolvedFrom,
              onChange: (event) => patchFilters({ resolvedFrom: event.target.value }),
              title: '解决日期开始',
            }),
            h('span', { className: 'zt-bug-range-sep' }, '—'),
            h('input', {
              className: 'zt-team-input zt-bug-date',
              type: 'date',
              value: bugFilters.resolvedTo,
              onChange: (event) => patchFilters({ resolvedTo: event.target.value }),
              title: '解决日期结束',
            }),
            h('input', {
              className: 'zt-team-input zt-bug-search',
              type: 'text',
              value: bugFilters.q,
              placeholder: '搜索 BUG 标题',
              onChange: (event) => patchFilters({ q: event.target.value }),
            }),
            hasFilter
              ? h(
                  'button',
                  {
                    className: 'zt-chip-btn zt-chip-btn-primary',
                    type: 'button',
                    onClick: () => setBugFilters({ status: [], member: [], execution: [], resolvedFrom: '', resolvedTo: '', q: '' }),
                  },
                  '清除筛选',
                )
              : null,
          ),
          teamBugs.error
            ? h('div', { className: 'zt-team-overview' }, h('div', { className: 'zt-team-overview-empty' }, '读取 BUG 失败：' + teamBugs.error))
            : h(
                'div',
                { className: 'zt-team-body' },
                total === 0
                  ? h('div', { className: 'zt-team-empty' }, teamBugs.loading ? '正在读取 BUG…' : '没有符合条件的 BUG')
                  : h(
                      'table',
                      { className: 'zt-table zt-table-team zt-bug-table' },
                      h(
                        'colgroup',
                        null,
                        BUG_COLUMNS.map((column) => h('col', { key: column.key, style: { width: bugFractions()[column.key] * 100 + '%' } })),
                      ),
                      h(
                        'thead',
                        null,
                        h(
                          'tr',
                          null,
                          bugTh('id', 'ID', 'zt-team-col-id zt-bug-col-id'),
                          bugTh('title', 'BUG 标题', 'zt-team-col-title'),
                          bugTh('assignee', '指派人', 'zt-team-col-assignee'),
                          bugTh('deadline', '截止日期', 'zt-team-col-deadline'),
                          bugTh('status', '状态', 'zt-team-col-status'),
                          bugTh('execution', '所属迭代', 'zt-team-col-execution'),
                          bugTh('resolver', '解决人', 'zt-team-col-resolver'),
                          bugTh('resolvedDate', '解决日期', 'zt-team-col-resolved'),
                        ),
                      ),
                      h(
                        'tbody',
                        null,
                        rows.map((item) =>
                          h(
                            'tr',
                            { key: item.id },
                            h('td', { className: 'zt-team-col-id zt-bug-col-id' }, String(item.id)),
                            h(
                              'td',
                              { className: 'zt-team-col-title', title: item.title },
                              h('a', { href: baseUrl + item.url, target: '_blank', rel: 'noreferrer noopener' }, item.title || '（无标题）'),
                            ),
                            h(
                              'td',
                              { className: 'zt-team-col-assignee' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'zt-cell-action',
                                  title: '点击修改指派人' + (item.assignedTo ? '（当前：' + item.assignedTo + '）' : ''),
                                  onClick: (event) =>
                                    openCellEditor(Object.assign({}, item, { type: 'bug' }), 'assignee', event),
                                },
                                item.assignedTo || item.assignedToAccount || '—',
                              ),
                            ),
                            h('td', { className: 'zt-team-col-deadline', title: item.deadline || '' }, item.deadline ? bugShortDate(item.deadline) : '—'),
                            h(
                              'td',
                              { className: 'zt-team-col-status' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'zt-cell-action',
                                  title: '点击修改 BUG 状态',
                                  onClick: (event) =>
                                    openCellEditor(Object.assign({}, item, { type: 'bug' }), 'bugStatus', event),
                                },
                                h(
                                  'span',
                                  { className: 'zt-tag zt-tag-' + statusTone(item.status) },
                                  item.statusText || item.status || '—',
                                ),
                              ),
                            ),
                            h('td', { className: 'zt-team-col-execution zt-bug-col-exec', title: item.executionLabel || '' }, item.executionLabel || '—'),
                            h('td', { className: 'zt-team-col-resolver' }, item.resolvedBy || '—'),
                            h('td', { className: 'zt-team-col-resolved zt-bug-col-resolved', title: resolvedOf(item) || '' }, resolvedOf(item) ? bugShortDate(resolvedOf(item)) : '—'),
                          ),
                        ),
                      ),
                    ),
              ),
          renderTeamPager({
            total,
            page,
            pageCount,
            pageSize: bugPageSize,
            setPage: setBugPage,
            setPageSize: (size) => {
              setBugPageSize(size);
              setBugPage(1);
            },
          }),
        );
      };

      const renderReqCellPopup = () => {
        if (!reqCell) return null;
                const width = 224;
                const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
                const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
                const options = reqCell.options || [];
                const estimated = Math.min(viewportH - 16, 52 + options.length * 34);
                const left = clamp(reqCell.x, 8, Math.max(8, viewportW - width - 8));
                const top = clamp(reqCell.y, 8, Math.max(8, viewportH - estimated - 8));
                const label =
                  reqCell.field === 'iterDates'
                    ? '修改迭代起止日期'
                    : reqCell.field === 'iterStatus'
                      ? '修改迭代状态'
                      : reqCell.field === 'status'
                        ? '修改需求状态'
                        : reqCell.field === 'stage'
                          ? '修改需求阶段'
                          : '修改指派人';
                return h(
                  'div',
                  { className: 'zt-popup-layer', onClick: () => setReqCell(null) },
                  h(
                    'div',
                    {
                      className: 'zt-popup zt-req-popup',
                      style: { left: left + 'px', top: top + 'px', width: width + 'px' },
                      role: 'menu',
                      'aria-label': label,
                      onClick: (event) => event.stopPropagation(),
                    },
                    h('div', { className: 'zt-popup-head' }, label),
                    reqCell.error ? h('div', { className: 'zt-cal-status-error' }, reqCell.error) : null,
                    reqCell.field === 'iterDates'
                      ? h(
                          'div',
                          { className: 'zt-req-date-form' },
                          h(
                            'label',
                            { className: 'zt-req-date-row' },
                            h('span', { className: 'zt-req-date-label' }, '开始'),
                            h('input', {
                              type: 'date',
                              className: 'zt-req-date-input',
                              value: reqCell.begin || '',
                              disabled: reqCell.busy,
                              onChange: (event) => {
                                const value = event.target.value;
                                setReqCell((prev) => (prev ? Object.assign({}, prev, { begin: value }) : prev));
                              },
                            }),
                          ),
                          h(
                            'label',
                            { className: 'zt-req-date-row' },
                            h('span', { className: 'zt-req-date-label' }, '结束'),
                            h('input', {
                              type: 'date',
                              className: 'zt-req-date-input',
                              value: reqCell.end || '',
                              disabled: reqCell.busy,
                              onChange: (event) => {
                                const value = event.target.value;
                                setReqCell((prev) => (prev ? Object.assign({}, prev, { end: value }) : prev));
                              },
                            }),
                          ),
                          h(
                            'div',
                            { className: 'zt-req-date-actions' },
                            h('button', { type: 'button', className: 'zt-chip-btn', onClick: () => setReqCell(null) }, '取消'),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'zt-chip-btn zt-chip-btn-primary',
                                disabled: reqCell.busy,
                                onClick: () => applyReqCell({ value: 'dates' }),
                              },
                              reqCell.busy ? '保存中…' : '保存',
                            ),
                          ),
                        )
                      : null,
                    reqCell.field === 'iterDates'
                      ? null
                      : reqCell.busy
                      ? h('div', { className: 'zt-popup-loading' }, '保存中…')
                      : reqCell.loading
                      ? h('div', { className: 'zt-popup-loading' }, '读取可指派成员…')
                      : options.length
                        ? h(
                            'div',
                            { className: 'zt-popup-list' },
                            options.map((option) => {
                              const active = String(option.value) === String(reqCell.current);
                              return h(
                                'button',
                                {
                                  key: option.value,
                                  type: 'button',
                                  role: 'menuitemradio',
                                  'aria-checked': active ? 'true' : 'false',
                                  className: 'zt-popup-item' + (active ? ' zt-popup-item-active' : ''),
                                  disabled: active,
                                  onClick: () => applyReqCell(option),
                                },
                                option.label,
                              );
                            }),
                          )
                        : h('div', { className: 'zt-popup-loading' }, '暂无可选项'),
                  ),
                );
      };

      const renderRequirements = () => {
        const stories = teamStories.stories || [];
        const members = (teamStories.members || []).slice();
        if (stories.some((item) => !item.assignedToAccount)) {
          members.push({ account: '', label: '未指派' });
        }
        // 22.x 需求挂在项目维度：这里的「所属迭代」筛选改成「所属项目」
        const projectOf = (item) => {
          const id = Number(item.projectId) || 0;
          const name = String(item.projectName || '').trim() || (item.iterations || []).map((execution) => String(execution.label || '').split(' / ')[0]).find(Boolean) || '';
          return { id, name };
        };
        const projectOptions = (() => {
          const map = new Map();
          for (const item of stories) {
            const { id, name } = projectOf(item);
            if (!name && !id) continue;
            map.set(String(id || name), { id: String(id || ''), name });
          }
          return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
        })();
        const matchProject = (item) => {
          const execFilter = Array.isArray(reqFilters.execution) ? reqFilters.execution.map(String) : reqFilters.execution ? [String(reqFilters.execution)] : [];
          if (!execFilter.length) return true;
          const { id, name } = projectOf(item);
          return execFilter.some((value) => (value.indexOf('name:') === 0 ? name === value.slice(5) : String(id) === value));
        };
        const cardSource = stories.filter((item) => matchProject(item));
        const cardMap = new Map();
        cardSource.forEach((item) => {
          const key = item.assignedToAccount || item.assignedTo || '未指派';
          const entry = cardMap.get(key) || { key, label: item.assignedTo || '未指派', active: 0, closed: 0 };
          if (item.status === 'closed') entry.closed += 1;
          else entry.active += 1;
          cardMap.set(key, entry);
        });
        const cards = [...cardMap.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
        const needle = String(reqFilters.q || '').trim().toLowerCase();
        const reqMemberFilter = Array.isArray(reqFilters.member) ? reqFilters.member.map(String) : reqFilters.member ? [String(reqFilters.member)] : [];
        const reqStatusFilter = Array.isArray(reqFilters.status) ? reqFilters.status.map(String) : reqFilters.status ? [String(reqFilters.status)] : [];
        const reqStageFilter = Array.isArray(reqFilters.stage) ? reqFilters.stage.map(String) : reqFilters.stage ? [String(reqFilters.stage)] : [];
        const filtered = stories.filter((item) => {
          if (!matchProject(item)) return false;
          if (reqMemberFilter.length && !reqMemberFilter.includes(String(item.assignedToAccount || item.assignedTo || '未指派'))) return false;
          if (reqStatusFilter.length) {
            const isClosed = item.status === 'closed';
            const wantsClosed = reqStatusFilter.includes('closed');
            const wantsOpen = reqStatusFilter.includes('active') || reqStatusFilter.includes('open');
            if (!(isClosed ? wantsClosed : wantsOpen)) return false;
          }
          if (reqFilters.closedFrom || reqFilters.closedTo) {
            const closedDay = String(item.closedDate || '');
            if (!closedDay) return false;
            if (reqFilters.closedFrom && closedDay < reqFilters.closedFrom) return false;
            if (reqFilters.closedTo && closedDay > reqFilters.closedTo) return false;
          }
          if (reqStageFilter.length && !reqStageFilter.includes(String(item.stage || ''))) return false;
          if (needle && !String(item.title || '').toLowerCase().includes(needle)) return false;
          return true;
        });
        const sortValue = (item, key) => {
          if (key === 'id') return Number(item.id) || 0;
          if (key === 'title') return String(item.title || '');
          if (key === 'assignee') return String(item.assignedTo || '');
          if (key === 'status') return String(item.statusText || item.status || '');
          if (key === 'stage') return String(item.stageText || item.stage || '');
          return projectOf(item).name;
        };
        const reqStatusRank = (item) => {
          const status = String(item.status || '').toLowerCase();
          if (status === 'active') return 0;
          if (status === 'reviewing' || status === 'changed') return 1;
          if (status === 'draft') return 2;
          if (status === 'closed') return 9;
          return 3;
        };
        // 激活需求的内部顺序：已立项 → 研发中 → 研发完毕 → 测试中 → 测试完毕 → 验证中 → 验证完毕 → 其它
        // 禅道需求的阶段顺序：未开始 → 已立项 → 研发中 → 研发完毕 → 测试中 → 测试完毕 → 验证中 → 验证完毕 → 已发布
        const reqStageOrder = ['wait', 'projected', 'planned', 'developing', 'developed', 'testing', 'tested', 'verifying', 'verified', 'released'];
        const reqStageRank = (item) => {
          const stage = String(item.stage || '').toLowerCase();
          const index = reqStageOrder.indexOf(stage);
          return index >= 0 ? index : 99;
        };
        const sorted = filtered.slice().sort((a, b) => {
          if (reqSort.key === 'status') {
            const rankDiff = (reqStatusRank(a) - reqStatusRank(b)) * reqSort.dir;
            if (rankDiff !== 0) return rankDiff;
            // 同是激活：按阶段固定顺序；同阶段再按 ID 升序
            if (reqStatusRank(a) === 0) {
              const stageDiff = (reqStageRank(a) - reqStageRank(b)) * reqSort.dir;
              if (stageDiff !== 0) return stageDiff;
              return (Number(a.id) - Number(b.id)) * reqSort.dir;
            }
            // 已关闭等：新的在前
            return (Number(b.id) - Number(a.id)) * reqSort.dir;
          }
          const av = sortValue(a, reqSort.key);
          const bv = sortValue(b, reqSort.key);
          if (av === '' && bv !== '') return 1;
          if (bv === '' && av !== '') return -1;
          if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * reqSort.dir;
          return String(av).localeCompare(String(bv), 'zh-Hans-CN') * reqSort.dir;
        });
        const total = sorted.length;
        const pageCount = Math.max(1, Math.ceil(total / reqPageSize));
        const page = Math.min(reqPage, pageCount);
        const rows = sorted.slice((page - 1) * reqPageSize, page * reqPageSize);
        const pageIds = rows.map((item) => item.id);
        const allPageSelected = pageIds.length > 0 && pageIds.every((id) => reqSelected.includes(id));
        const toggleReqSort = (key) =>
          setReqSort((prev) => (prev.key === key ? { key, dir: -prev.dir } : { key, dir: 1 }));
        const patchFilters = (patch) => {
          setReqFilters((prev) => Object.assign({}, prev, patch));
          setReqPage(1);
          setReqSelected([]);
        };
        const clearFilters = () => {
          setReqFilters({ execution: [], member: [], status: [], stage: [], q: '', closedFrom: '', closedTo: '' });
          setReqPage(1);
          setReqSelected([]);
        };
        const REQ_COLUMNS = [
          { key: 'id', width: 7, min: 56 },
          { key: 'title', width: 27, min: 180 },
          { key: 'assignee', width: 13, min: 96 },
          { key: 'status', width: 11, min: 84 },
          { key: 'stage', width: 12, min: 84 },
          { key: 'execution', width: 24, min: 150 },
        ];
        const reqFractions = () => {
          const out = {};
          for (const column of REQ_COLUMNS) {
            const value = reqColWidths[column.key];
            out[column.key] = typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
          }
          return out;
        };
        const reqTh = (key, label, className) =>
          h(
            'th',
            { key, className: 'zt-team-th' + (className ? ' ' + className : '') + (reqSort.key === key ? ' zt-th-sorted' : '') },
            h(
              'button',
              { type: 'button', className: 'zt-th-btn', onClick: () => toggleReqSort(key) },
              h('span', { className: 'zt-th-label' }, label),
              reqSort.key === key
                ? h('span', { className: 'zt-sort', 'aria-hidden': true }, h(GlyphIcon, { name: reqSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                : null,
            ),
            h('span', {
              className: 'zt-col-resize',
              title: '拖动调整列宽，双击恢复默认',
              onMouseDown: (event) =>
                startFractionColResize(event, {
                  key,
                  columns: REQ_COLUMNS,
                  widths: reqColWidths,
                  setWidths: setReqColWidths,
                  storageKey: 'dsh-zentao-req-col-widths-v1',
                }),
              onDoubleClick: () =>
                setReqColWidths(() => {
                  saveColFractions('dsh-zentao-req-col-widths-v1', {});
                  return {};
                }),
            }),
          );
        const reqBulkBar = reqSelected.length
          ? h(
              'div',
              { className: 'zt-team-bulk zt-req-bulk' },
              h('span', { className: 'zt-team-bulk-count' }, '已选 ' + reqSelected.length + ' 项'),
              reqBulkBusy ? h('span', { className: 'zt-team-bulk-busy' }, '正在修改…') : null,
              h(
                'select',
                {
                  className: 'zt-team-input zt-team-select zt-team-bulk-select',
                  value: '',
                  disabled: reqBulkBusy,
                  onChange: (event) => {
                    const option = REQ_STATUS_OPTIONS.find((entry) => entry.value === event.target.value);
                    if (option) applyReqBulk('status', option.value, option.label);
                  },
                },
                h('option', { value: '' }, '修改状态'),
                REQ_STATUS_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
              ),
              h(
                'select',
                {
                  className: 'zt-team-input zt-team-select zt-team-bulk-select',
                  value: '',
                  disabled: reqBulkBusy,
                  onChange: (event) => {
                    const option = REQ_STAGE_OPTIONS.find((entry) => entry.value === event.target.value);
                    if (option) applyReqBulk('stage', option.value, option.label);
                  },
                },
                h('option', { value: '' }, '修改阶段'),
                REQ_STAGE_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
              ),
              h(
                'select',
                {
                  className: 'zt-team-input zt-team-select zt-team-bulk-select',
                  value: '',
                  disabled: reqBulkBusy,
                  onChange: (event) => {
                    const option = (teamStories.members || []).find((member) => member.account === event.target.value);
                    if (option) applyReqBulk('assignee', option.account, option.label);
                  },
                },
                h('option', { value: '' }, '修改指派人'),
                (teamStories.members || [])
                  .filter((member) => member.account)
                  .map((member) => h('option', { key: member.account, value: member.account }, member.label || member.account)),
              ),
              h('button', { className: 'zt-chip-btn', type: 'button', disabled: reqBulkBusy, onClick: () => setReqSelected([]) }, '清空选择'),
            )
          : null;
        return h(
          'div',
          { className: 'zt-team zt-req' },
          h(
            'div',
            { className: 'zt-team-head' },
            h(
              'div',
              { className: 'zt-team-title-wrap' },
              h('div', { className: 'zt-req-heading' },
                h('span', { className: 'zt-req-title' }, '需求'),
                h('span', { className: 'zt-req-count' }, '共 ' + stories.length + ' 条研发需求'),
              ),
              renderJumpBack(() => {
                setReqFilters({ execution: [], member: [], status: [], stage: [], q: '', closedFrom: '', closedTo: '' });
                setReqPage(1);
                setReqSelected([]);
              }),
            ),
            h(
              'div',
              { className: 'zt-team-actions' },
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (teamStories.loading ? ' zt-spinning' : ''),
                  type: 'button',
                  title: '刷新需求',
                  disabled: teamStories.loading,
                  onClick: () => loadTeamStories(true),
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
              h(
                'button',
                { className: 'zt-btn zt-btn-primary zt-team-new', type: 'button', onClick: () => openItemModal('story') },
                h(GlyphIcon, { name: 'plus', size: 14 }),
                h('span', null, '新建研发需求'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'zt-team-overview' },
            h(
              'div',
              { className: 'zt-team-overview-head' },
              h('span', { className: 'zt-team-overview-title' }, '需求总览'),
              h('span', { className: 'zt-team-overview-hint' }, '按项目 / 指派人筛选 · 已激活 / 已关闭'),
            ),
            cards.length
              ? h(
                  'div',
                  { className: 'zt-team-cards' },
                  cards.map((entry, index) =>
                    h(
                      'div',
                      { key: entry.key, className: 'zt-team-card zt-req-card', style: { '--zt-card-accent': teamCardAccent(entry.key, index) } },
                      h('div', { className: 'zt-team-card-name', title: entry.label }, entry.label),
                      h(
                        'div',
                        { className: 'zt-team-card-metrics' },
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 已激活的研发需求',
                            onClick: () => patchFilters({ member: [entry.key], status: ['active'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-todo' + (Number(entry.active) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.active)),
                          h('span', { className: 'zt-team-card-label' }, '已激活'),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-team-card-metric',
                            type: 'button',
                            title: '筛选 ' + entry.label + ' 已关闭的研发需求',
                            onClick: () => patchFilters({ member: [entry.key], status: ['closed'] }),
                          },
                          h('span', { className: 'zt-team-card-value zt-team-card-value-done' + (Number(entry.closed) === 0 ? ' zt-team-card-value-zero' : '') }, String(entry.closed)),
                          h('span', { className: 'zt-team-card-label' }, '已关闭'),
                        ),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'zt-team-overview-empty' }, teamStories.loading ? '正在汇总研发需求…' : '暂无研发需求'),
          ),
          h(
            'div',
            { className: 'zt-team-filters' },
            h(MultiFilterSelect, {
              value: reqFilters.execution,
              options: projectOptions.map((project) => ({ value: project.id || 'name:' + project.name, label: project.name || '（未命名项目）' })),
              allLabel: '全部项目',
              title: '按所属项目筛选',
              onChange: (value) => patchFilters({ execution: value }),
            }),
            h(MultiFilterSelect, {
              value: reqFilters.member,
              options: members.map((member) => ({ value: String(member.account || member.label), label: member.label })),
              allLabel: '全部成员',
              title: '按成员筛选',
              onChange: (value) => patchFilters({ member: value }),
            }),
            h(
              'select',
              {
                className: 'zt-team-input zt-team-select',
                value: (Array.isArray(reqFilters.status) ? reqFilters.status[0] : reqFilters.status) || '',
                onChange: (event) => patchFilters({ status: event.target.value ? [event.target.value] : [] }),
                title: '按状态筛选',
              },
              h('option', { value: '' }, '全部状态'),
              REQ_STATUS_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
            h(MultiFilterSelect, {
              value: reqFilters.stage,
              options: REQ_STAGE_OPTIONS.map((option) => ({ value: option.value, label: option.label })),
              allLabel: '全部阶段',
              title: '按阶段筛选',
              onChange: (value) => patchFilters({ stage: value }),
            }),
            h('input', {
              className: 'zt-team-input zt-team-search',
              placeholder: '搜索需求名称',
              value: reqFilters.q,
              onChange: (event) => patchFilters({ q: event.target.value }),
            }),
            reqFilters.closedFrom || reqFilters.closedTo
              ? h(
                  'button',
                  {
                    className: 'zt-chip-btn zt-chip-btn-active zt-req-closed-chip',
                    type: 'button',
                    title: '当前只显示这段时间关闭的需求，点击取消',
                    onClick: () => patchFilters({ closedFrom: '', closedTo: '' }),
                  },
                  '关闭于 ' +
                    (reqFilters.closedFrom === reqFilters.closedTo
                      ? String(reqFilters.closedFrom || '').slice(5)
                      : String(reqFilters.closedFrom || '').slice(5) + ' ~ ' + String(reqFilters.closedTo || '').slice(5)) +
                    ' ×',
                )
              : null,
            h('button', { className: 'zt-chip-btn zt-chip-btn-primary', type: 'button', onClick: clearFilters }, '清除筛选'),
          ),
          reqBulkBar,
          h(
            'div',
            { className: 'zt-team-body' },
            teamStories.loading && !teamStories.loaded
              ? h('div', { className: 'zt-team-loading' }, '正在汇总所有迭代的需求…')
              : teamStories.error && !teamStories.loaded
                ? h('div', { className: 'zt-team-empty' }, teamStories.error)
                : total === 0
                  ? h('div', { className: 'zt-team-empty' }, '没有符合条件的需求')
                  : h(
                      'table',
                      { className: 'zt-table zt-table-team zt-req-table' },
                      h(
                        'colgroup',
                        null,
                        h('col', { style: { width: '36px' } }),
                        REQ_COLUMNS.map((column) => h('col', { key: column.key, style: { width: reqFractions()[column.key] * 100 + '%' } })),
                      ),
                      h(
                        'thead',
                        null,
                        h(
                          'tr',
                          null,
                          h(
                            'th',
                            { className: 'zt-team-th zt-team-col-check' },
                            h(
                              'label',
                              { className: 'zt-team-check', title: '全选当前页' },
                              h('input', {
                                type: 'checkbox',
                                checked: allPageSelected,
                                disabled: !rows.length || reqBulkBusy,
                                onChange: (event) => toggleReqPageSelect(pageIds, event.target.checked),
                              }),
                            ),
                          ),
                          reqTh('id', 'ID', 'zt-team-col-id zt-req-col-id'),
                          reqTh('title', '需求名称', 'zt-team-col-title zt-req-col-name'),
                          reqTh('assignee', '指派人', 'zt-team-col-assignee zt-req-col-assignee'),
                          reqTh('status', '状态', 'zt-team-col-status zt-req-col-status'),
                          reqTh('stage', '阶段', 'zt-team-col-stage zt-req-col-stage'),
                          reqTh('execution', '所属项目', 'zt-team-col-execution zt-req-col-exec'),
                        ),
                      ),
                      h(
                        'tbody',
                        null,
                        rows.map((item) => {
                          const checked = reqSelected.includes(item.id);
                          return h(
                            'tr',
                            { key: item.id, className: checked ? 'zt-req-row-selected' : undefined },
                            h(
                              'td',
                              { className: 'zt-team-col-check' },
                              h(
                                'label',
                                { className: 'zt-team-check', title: '选择该需求' },
                                h('input', {
                                  type: 'checkbox',
                                  checked,
                                  disabled: reqBulkBusy,
                                  onChange: (event) => toggleReqSelect(item.id, event.target.checked),
                                }),
                              ),
                            ),
                            h('td', { className: 'zt-team-col-id zt-req-col-id' }, String(item.id)),
                            h(
                              'td',
                              { className: 'zt-team-col-title zt-req-col-name', title: item.title },
                              h('a', { href: baseUrl + item.url, target: '_blank', rel: 'noreferrer noopener' }, item.title || '（无标题）'),
                            ),
                            h(
                              'td',
                              { className: 'zt-team-col-assignee zt-req-col-assignee' },
                              h(
                                'button',
                                { className: 'zt-cell-action zt-req-cell-btn', type: 'button', title: '点击修改指派人', onClick: (event) => openReqCell(event, item, 'assignee') },
                                item.assignedTo || '—',
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-team-col-status zt-req-col-status' },
                              h(
                                'button',
                                { className: 'zt-cell-action zt-req-cell-btn', type: 'button', title: '点击修改状态', onClick: (event) => openReqCell(event, item, 'status') },
                                h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, item.statusText || item.status || '—'),
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-team-col-stage zt-req-col-stage' },
                              h(
                                'button',
                                { className: 'zt-cell-action zt-req-cell-btn', type: 'button', title: '点击修改阶段', onClick: (event) => openReqCell(event, item, 'stage') },
                                h('span', { className: 'zt-tag zt-tag-' + stageTone(item.stage) }, item.stageText || item.stage || '—'),
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-team-col-execution zt-req-col-exec' },
                              projectOf(item).name
                                ? h(
                                    'div',
                                    { className: 'zt-req-iters' },
                                    h(
                                      'div',
                                      { className: 'zt-req-iter', title: '所属项目：' + projectOf(item).name },
                                      h('span', { className: 'zt-req-iter-label' }, projectOf(item).name),
                                    ),
                                  )
                                : '—',
                            ),
                          );
                        }),
                      ),
                    ),
          ),
          renderTeamPager({
            total,
            page,
            pageCount,
            pageSize: reqPageSize,
            setPage: (next) => {
              setReqPage(next);
              setReqSelected([]);
            },
            setPageSize: (size) => {
              setReqPageSize(size);
              setReqPage(1);
              setReqSelected([]);
            },
          }),
          renderReqCellPopup(),
        );
      };

      const cellPopup = (() => {
        if (!cellEditor) return null;
        const width = 240;
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        const left = clamp(cellEditor.x, 8, Math.max(8, viewportW - width - 8));
        const estimated = cellEditor.loading
          ? Math.min(120, viewportH - 16)
          : Math.min(viewportH - 16, 52 + cellEditor.options.length * 34);
        const top = clamp(cellEditor.y, 8, Math.max(8, viewportH - estimated - 8));
        const current = cellCurrentText(cellEditor);
        return h(
          'div',
          { className: 'zt-popup-layer', onClick: closeCellEditor },
          h(
            'div',
            {
              className: 'zt-popup',
              style: { left: left + 'px', top: top + 'px', width: width + 'px' },
              role: 'menu',
              onClick: (event) => event.stopPropagation(),
            },
            h(
              'div',
              { className: 'zt-popup-head' },
              cellEditor.field === 'priority'
                ? '修改优先级'
                : cellEditor.field === 'module'
                ? '修改模块'
                : cellEditor.field === 'deadline'
                  ? '修改截止日期'
                  : cellEditor.field === 'execution'
                    ? '修改所属迭代'
                  : cellEditor.field === 'bugStatus'
                    ? '修改 BUG 状态'
                  : cellEditor.field === 'status' || cellEditor.field === 'storyStatus'
                    ? cellEditor.item.type === 'bug'
                      ? '修改解决方案'
                      : cellEditor.item.type === 'task'
                        ? '修改任务状态'
                        : '修改状态'
                    : '指派给',
            ),
            cellEditor.field === 'deadline'
              ? h(
                  'div',
                  { className: 'zt-popup-date' },
                  h('input', {
                    type: 'date',
                    className: 'zt-popup-date-input',
                    value: cellEditor.dateValue || '',
                    disabled: !!cellEditor.busy,
                    onChange: (e) =>
                      setCellEditor((prev) => (prev && prev.field === 'deadline' ? Object.assign({}, prev, { dateValue: e.target.value }) : prev)),
                  }),
                  h(
                    'div',
                    { className: 'zt-popup-date-actions' },
                    h(
                      'button',
                      {
                        className: 'zt-popup-date-btn zt-popup-date-primary',
                        type: 'button',
                        disabled: !!cellEditor.busy,
                        onClick: submitTaskDeadline,
                      },
                      '保存',
                    ),
                    h('button', { className: 'zt-popup-date-btn', type: 'button', onClick: closeCellEditor }, '取消'),
                  ),
                )
              : cellEditor.loading
              ? h('div', { className: 'zt-popup-loading' }, '加载中…')
              : h(
                  'div',
                  { className: 'zt-popup-list' },
                  cellEditor.options.map((option) => {
                    const active = option.label === current;
                    return h(
                      'button',
                      {
                        key: option.value,
                        type: 'button',
                        role: 'menuitemradio',
                        'aria-checked': active ? 'true' : 'false',
                        className: 'zt-popup-item' + (active ? ' zt-popup-item-active' : ''),
                        disabled: !!cellEditor.busy,
                        onClick: () => applyCellOption(option),
                      },
                      option.label,
                    );
                  }),
                ),
          ),
        );
      })();

      const taskDeleteDialog = (() => {
        if (!taskDeleteConfirm) return null;
        return h(
          'div',
          { className: 'zt-modal-dialog zt-confirm-dialog', onClick: () => (!taskDeleteConfirm.busy ? setTaskDeleteConfirm(null) : null) },
          h(
            'div',
            {
              className: 'zt-modal zt-modal-confirm',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '删除任务',
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-modal-head' }, h('span', { className: 'zt-modal-title' }, '删除任务')),
            h(
              'div',
              { className: 'zt-modal-body' },
              h('div', { className: 'zt-confirm-text' }, '确定删除「' + (taskDeleteConfirm.task.title || '') + '」吗？'),
              h('div', { className: 'zt-confirm-hint' }, '删除后可以到禅道的回收站恢复。'),
              taskDeleteConfirm.error ? h('div', { className: 'zt-field-error' }, taskDeleteConfirm.error) : null,
            ),
            h(
              'div',
              { className: 'zt-modal-foot' },
              h(
                'button',
                { className: 'zt-btn zt-btn-ghost', type: 'button', disabled: taskDeleteConfirm.busy, onClick: () => setTaskDeleteConfirm(null) },
                '取消',
              ),
              h(
                'button',
                { className: 'zt-btn zt-btn-danger', type: 'button', disabled: taskDeleteConfirm.busy, onClick: confirmTaskDelete },
                h(GlyphIcon, { name: 'trash', size: 14 }),
                h('span', null, taskDeleteConfirm.busy ? '删除中…' : '删除'),
              ),
            ),
          ),
        );
      })();

      const taskIterPickerDialog = (() => {
        if (!taskIterPicker) return null;
        const keyword = String(taskIterPicker.keyword || '').trim().toLowerCase();
        const rows = (taskIterPicker.rows || []).filter((row) => {
          if (!keyword) return true;
          return String(row.name || '').toLowerCase().indexOf(keyword) >= 0 || String(row.projectName || '').toLowerCase().indexOf(keyword) >= 0;
        });
        const currentId = String(
          (taskIterPicker.task && (taskIterPicker.task.execution || taskIterPicker.task.executionId)) || '',
        );
        return h(
          'div',
          { className: 'zt-modal-dialog zt-confirm-dialog', onClick: () => (!taskIterPicker.busy ? setTaskIterPicker(null) : null) },
          h(
            'div',
            {
              className: 'zt-modal zt-modal-confirm zt-iter-picker',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '修改迭代',
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-modal-head' }, h('span', { className: 'zt-modal-title' }, '修改迭代')),
            h(
              'div',
              { className: 'zt-modal-body' },
              h('div', { className: 'zt-confirm-hint' }, (taskIterPicker.task && taskIterPicker.task.title) || ''),
              h('input', {
                className: 'zt-iter-picker-search',
                type: 'search',
                placeholder: '搜索迭代名称',
                value: taskIterPicker.keyword || '',
                autoFocus: true,
                onChange: (event) =>
                  setTaskIterPicker((prev) => (prev ? Object.assign({}, prev, { keyword: event.target.value }) : prev)),
              }),
              taskIterPicker.error ? h('div', { className: 'zt-field-error' }, taskIterPicker.error) : null,
              taskIterPicker.loading
                ? h('div', { className: 'zt-popup-loading' }, '加载中…')
                : rows.length
                  ? h(
                      'div',
                      { className: 'zt-iter-picker-list' },
                      rows.map((row) =>
                        h(
                          'button',
                          {
                            key: row.id,
                            type: 'button',
                            className: 'zt-iter-picker-item',
                            disabled: taskIterPicker.busy || String(row.id) === currentId,
                            onClick: () => applyTaskIterPicker(row),
                          },
                          h('span', { className: 'zt-iter-picker-name' }, (row.projectName ? row.projectName + ' / ' : '') + row.name),
                          String(row.id) === currentId ? h('span', { className: 'zt-iter-picker-current' }, '当前') : null,
                          h('span', { className: 'zt-iter-picker-status' + (row.status === 'doing' ? ' zt-iter-picker-status-doing' : '') }, row.statusText || ''),
                        ),
                      ),
                    )
                  : h('div', { className: 'zt-iter-picker-empty' }, '没有匹配的进行中 / 未开始迭代'),
            ),
            h(
              'div',
              { className: 'zt-modal-foot' },
              h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', disabled: taskIterPicker.busy, onClick: () => setTaskIterPicker(null) }, '取消'),
            ),
          ),
        );
      })();

      const teamBulkDeleteDialog = (() => {
        if (!teamBulkDelete) return null;
        const count = teamBulkDelete.length;
        return h(
          'div',
          { className: 'zt-modal-dialog zt-confirm-dialog', onClick: () => (!teamBulkBusy ? setTeamBulkDelete(null) : null) },
          h(
            'div',
            {
              className: 'zt-modal zt-modal-confirm',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '批量删除任务',
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-modal-head' }, h('span', { className: 'zt-modal-title' }, '批量删除任务')),
            h(
              'div',
              { className: 'zt-modal-body' },
              h('div', { className: 'zt-confirm-text' }, '确定删除选中的 ' + count + ' 个任务吗？'),
              h('div', { className: 'zt-confirm-hint' }, '删除后可以到禅道的回收站恢复。'),
            ),
            h(
              'div',
              { className: 'zt-modal-foot' },
              h(
                'button',
                { className: 'zt-btn zt-btn-ghost', type: 'button', disabled: teamBulkBusy, onClick: () => setTeamBulkDelete(null) },
                '取消',
              ),
              h(
                'button',
                {
                  className: 'zt-btn zt-btn-danger',
                  type: 'button',
                  disabled: teamBulkBusy,
                  onClick: async () => {
                    const ids = teamBulkDelete;
                    setTeamBulkDelete(null);
                    await applyTeamBulk({ delete: true, ids });
                  },
                },
                h(GlyphIcon, { name: 'trash', size: 14 }),
                h('span', null, teamBulkBusy ? '删除中…' : '删除'),
              ),
            ),
          ),
        );
      })();

      const calendarTaskPopup = (() => {
        if (!calendarTaskMenu) return null;
        const width = 210;
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        const estimated = 236;
        const left = clamp(calendarTaskMenu.x, 8, Math.max(8, viewportW - width - 8));
        const top = clamp(calendarTaskMenu.y, 8, Math.max(8, viewportH - estimated - 8));
        const actions = [
          ['status', '修改任务状态', 'refresh'],
          ['deadline', '修改截止日期', 'calendar'],
          ['assignee', '修改指派人', 'edit'],
          ['execution', '修改迭代', 'folder'],
          ['delete', '删除任务', 'trash'],
        ];
        const submenuKeys = ['status', 'assignee'];
        return h(
          'div',
          {
            className: 'zt-popup-layer',
            onClick: () => {
              setCalendarTaskMenu(null);
              setCalendarStatusMenu(null);
            },
          },
          h(
            'div',
            {
              className: 'zt-popup zt-cal-task-menu',
              style: { left: left + 'px', top: top + 'px', width: width + 'px' },
              role: 'menu',
              'aria-label': '任务操作',
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-popup-head' }, '任务操作'),
            h('div', { className: 'zt-cal-status-task', title: calendarTaskMenu.task.title }, calendarTaskMenu.task.title),
            h(
              'div',
              { className: 'zt-popup-list' },
              actions.map(([key, label, icon]) =>
                h(
                  'button',
                  {
                    key,
                    type: 'button',
                    role: 'menuitem',
                    className:
                      'zt-popup-item zt-popup-item-icon' +
                      (submenuKeys.indexOf(key) >= 0 ? ' zt-popup-item-sub' : '') +
                      (key === 'delete' ? ' zt-popup-item-danger' : ''),
                    onMouseEnter: (event) => {
                      if (submenuKeys.indexOf(key) >= 0) openCalendarSubmenu(key, event, calendarTaskMenu.task, calendarTaskMenu.dateKey);
                      else setCalendarStatusMenu(null);
                    },
                    onFocus: (event) => {
                      if (submenuKeys.indexOf(key) >= 0) openCalendarSubmenu(key, event, calendarTaskMenu.task, calendarTaskMenu.dateKey);
                    },
                    onClick: (event) => openCalendarTaskAction(key, event),
                  },
                  h(GlyphIcon, { name: icon, size: 14 }),
                  h('span', null, label),
                  submenuKeys.indexOf(key) >= 0 ? h('span', { className: 'zt-popup-item-arrow', 'aria-hidden': 'true' }, '›') : null,
                ),
              ),
            ),
          ),
        );
      })();

      const calendarStatusPopup = (() => {
        if (!calendarStatusMenu) return null;
        const width = 220;
        const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
        const estimated = calendarStatusMenu.loading
          ? 110
          : Math.min(380, 84 + calendarStatusMenu.options.length * 34 + (calendarStatusMenu.error ? 28 : 0));
        const left = clamp(calendarStatusMenu.x, 8, Math.max(8, viewportW - width - 8));
        const top = clamp(calendarStatusMenu.y, 8, Math.max(8, viewportH - estimated - 8));
        return h(
          'div',
          {
            className: 'zt-popup-layer zt-popup-layer-sub',
            onClick: () => {
              setCalendarStatusMenu(null);
              setCalendarTaskMenu(null);
            },
          },
          h(
            'div',
            {
              className: 'zt-popup zt-cal-status-pop',
              style: { left: left + 'px', top: top + 'px', width: width + 'px' },
              role: 'menu',
              'aria-label': calendarSubmenuTitle(calendarStatusMenu.kind),
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'zt-popup-head' }, calendarSubmenuTitle(calendarStatusMenu.kind)),
            h('div', { className: 'zt-cal-status-task', title: calendarStatusMenu.task.title }, calendarStatusMenu.task.title),
            calendarStatusMenu.error
              ? h('div', { className: 'zt-cal-status-error' }, calendarStatusMenu.error)
              : null,
            calendarStatusMenu.loading
              ? h('div', { className: 'zt-popup-loading' }, '加载中…')
              : h(
                  'div',
                  { className: 'zt-popup-list' },
                  calendarStatusMenu.options.map((option) => {
                    const active = String(option.value) === String(calendarStatusMenu.current);
                    return h(
                      'button',
                      {
                        key: option.value,
                        type: 'button',
                        role: 'menuitemradio',
                        'aria-checked': active ? 'true' : 'false',
                        className: 'zt-popup-item' + (active ? ' zt-popup-item-active' : ''),
                        disabled: !!calendarStatusMenu.busy || active,
                        onClick: () => applyCalendarSubmenuOption(option),
                      },
                      option.label,
                    );
                  }),
                ),
          ),
        );
      })();

      // 迭代列表里的计数：有数才能点，点击在浏览器里打开禅道该迭代对应的列表页。
      const iterCountCell = (item, count, label, page) => {
        // null = 计数还没算出来（快速模式），显示「—」而不是误导性的 0
        if (count === null || count === undefined) return h('td', { className: 'zt-iter-col-count zt-muted' }, '—');
        const value = Number(count) || 0;
        if (!value) return h('td', { className: 'zt-iter-col-count' }, '0');
        return h(
          'td',
          { className: 'zt-iter-col-count' },
          h(
            'a',
            {
              className: 'zt-iter-count-link',
              href: baseUrl + '/execution-' + page + '-' + item.id + '.html',
              target: '_blank',
              rel: 'noreferrer noopener',
              title: '在禅道中打开该迭代的' + label + '列表',
            },
            String(value),
          ),
        );
      };

      // 每个迭代一个稳定颜色（按迭代 id 哈希到 12 色调色板）
      const ITER_ACCENT_COUNT = 12;
      const iterAccentOf = (task) => {
        const key = String((task && (task.execution || task.executionId || task.executionName)) || '');
        let hash = 0;
        for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
        return 'var(--zt-iter-c' + (hash % ITER_ACCENT_COUNT) + ')';
      };

      // 迭代列表里的日期只显示月-日，年份放在 title 里
      const shortDate = (value) => {
        const text = String(value || '').trim();
        if (!text) return '—';
        return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
      };

      const renderIterations = () => {
        const iterations = teamIterations.iterations || [];
        const projectLabel = (item) => item.projectName || '未归属项目';
        const projects = [...new Set(iterations.map(projectLabel))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
        const patchFilters = (patch) => {
          setIterFilters((prev) => Object.assign({}, prev, patch));
          setIterPage(1);
          setIterSelected([]);
        };
        const clearFilters = () => {
          setIterFilters({ project: [], status: [], delayed: [], q: '' });
          setIterPage(1);
          setIterSelected([]);
        };
        const statuses = Array.isArray(iterFilters.status)
          ? iterFilters.status
          : iterFilters.status
            ? [iterFilters.status]
            : [];
        const projectFilter = Array.isArray(iterFilters.project) ? iterFilters.project.map(String) : iterFilters.project ? [String(iterFilters.project)] : [];
        const delayedFilter = Array.isArray(iterFilters.delayed) ? iterFilters.delayed.map(String) : iterFilters.delayed ? [String(iterFilters.delayed)] : [];
        const scope = iterations.filter((item) => !projectFilter.length || projectFilter.includes(projectLabel(item)));
        const doingCount = scope.filter((item) => item.status === 'doing').length;
        const delayedCount = scope.filter((item) => !!item.delayed).length;
        const doingActive = statuses.length === 1 && statuses[0] === 'doing' && !delayedFilter.length;
        const delayedActive = delayedFilter.includes('yes');
        const clickDoing = () => {
          if (doingActive) patchFilters({ status: [], delayed: [] });
          else patchFilters({ status: ['doing'], delayed: [] });
        };
        const clickDelayed = () => {
          if (delayedActive) patchFilters({ delayed: [] });
          else patchFilters({ status: [], delayed: ['yes'] });
        };
        const needle = String(iterFilters.q || '').trim().toLowerCase();
        const filtered = iterations.filter((item) => {
          if (projectFilter.length && !projectFilter.includes(projectLabel(item))) return false;
          if (statuses.length && !statuses.includes(String(item.status || ''))) return false;
          if (delayedFilter.includes('yes') && !item.delayed) return false;
          if (delayedFilter.includes('no') && item.delayed) return false;
          if (needle) {
            const hay = [item.name, item.code, item.projectName, item.statusText].join(' ').toLowerCase();
            if (!hay.includes(needle)) return false;
          }
          return true;
        });
        const iterPriority = (item) => {
          if (String(item.status || '') === 'closed') return 6;
          if (item.delayed) {
            if (String(item.status || '') === 'doing') return 0;
            if (String(item.status || '') === 'wait') return 1;
            return 2;
          }
          if (String(item.status || '') === 'doing') return 3;
          if (String(item.status || '') === 'wait') return 4;
          return 5;
        };
        const valueOf = (item, key) => {
          if (key === 'priority') return iterPriority(item);
          if (key === 'delayed') return item.delayed ? 1 : 0;
          if (key === 'project') return item.projectName || '未归属项目';
          if (key === 'status') return item.statusText || '';
          return item[key] === undefined || item[key] === null ? '' : item[key];
        };
        const sorted = filtered.slice().sort((a, b) => {
          if (iterSort.key === 'priority') {
            const byPriority = iterPriority(a) - iterPriority(b);
            if (byPriority) return byPriority;
            const byEnd = String(a.end || '').localeCompare(String(b.end || ''), { numeric: true });
            return byEnd || String(a.name || '').localeCompare(String(b.name || ''), { numeric: true, sensitivity: 'base' });
          }
          const av = valueOf(a, iterSort.key);
          const bv = valueOf(b, iterSort.key);
          const emptyA = av === '' || av === undefined;
          const emptyB = bv === '' || bv === undefined;
          if (emptyA && emptyB) return 0;
          if (emptyA) return 1;
          if (emptyB) return -1;
          if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * iterSort.dir;
          return String(av).localeCompare(String(bv), { numeric: true, sensitivity: 'base' }) * iterSort.dir;
        });
        const total = sorted.length;
        const pageCount = Math.max(1, Math.ceil(total / iterPageSize));
        const page = Math.min(iterPage, pageCount);
        const rows = sorted.slice((page - 1) * iterPageSize, page * iterPageSize);
        const pageIds = rows.map((item) => item.id);
        const allPageSelected = pageIds.length > 0 && pageIds.every((id) => iterSelected.includes(id));
        const toggleSort = (key) => {
          setIterSort((prev) => (prev.key === key ? { key, dir: prev.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
        };
        const toggleSelect = (id, checked) =>
          setIterSelected((prev) => (checked ? (prev.includes(id) ? prev : prev.concat([id])) : prev.filter((value) => value !== id)));
        const togglePageSelect = (ids, checked) =>
          setIterSelected((prev) => (checked ? [...new Set(prev.concat(ids))] : prev.filter((value) => !ids.includes(value))));
        const ITER_COLUMNS = [
          { key: 'id', width: 6, min: 56 },
          { key: 'name', width: 18, min: 140 },
          { key: 'status', width: 6, min: 76 },
          { key: 'delayed', width: 6, min: 76 },
          { key: 'begin', width: 9.5, min: 96 },
          { key: 'end', width: 9.5, min: 96 },
          { key: 'project', width: 9, min: 100 },
          { key: 'storyCount', width: 6, min: 62 },
          { key: 'bugCount', width: 6, min: 62 },
          { key: 'taskCount', width: 6, min: 62 },
          { key: 'buildCount', width: 6, min: 62 },
          { key: 'testtaskCount', width: 6, min: 66 },
          { key: 'testreportCount', width: 6, min: 70 },
        ];
        const iterFractions = () => {
          const out = {};
          for (const column of ITER_COLUMNS) {
            const value = iterColWidths[column.key];
            out[column.key] = typeof value === 'number' && value > 0 && value < 1 ? value : column.width / 100;
          }
          return out;
        };
        const iterTh = (key, label, className) =>
          h(
            'th',
            { key, className: 'zt-team-th' + (className ? ' ' + className : '') + (iterSort.key === key ? ' zt-th-sorted' : '') },
            h(
              'button',
              { type: 'button', className: 'zt-th-btn', onClick: () => toggleSort(key) },
              h('span', { className: 'zt-th-label' }, label),
              iterSort.key === key
                ? h('span', { className: 'zt-sort', 'aria-hidden': true }, h(GlyphIcon, { name: iterSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                : null,
            ),
            h('span', {
              className: 'zt-col-resize',
              title: '拖动调整列宽，双击恢复默认',
              onMouseDown: (event) =>
                startFractionColResize(event, {
                  key,
                  columns: ITER_COLUMNS,
                  widths: iterColWidths,
                  setWidths: setIterColWidths,
                  storageKey: 'dsh-zentao-iter-col-widths-v1',
                }),
              onDoubleClick: () =>
                setIterColWidths(() => {
                  saveColFractions('dsh-zentao-iter-col-widths-v1', {});
                  return {};
                }),
            }),
          );
        const bulkBar = iterSelected.length
          ? h(
              'div',
              { className: 'zt-team-bulk zt-iter-bulk' },
              h('span', { className: 'zt-team-bulk-count' }, '已选 ' + iterSelected.length + ' 项'),
              h('button', { className: 'zt-chip-btn', type: 'button', onClick: () => setIterSelected([]) }, '清空选择'),
            )
          : null;
        return h(
          'div',
          { className: 'zt-team zt-iter' },
          h(
            'div',
            { className: 'zt-team-head' },
            h(
              'div',
              { className: 'zt-team-title-wrap' },
              h('div', { className: 'zt-req-heading' },
                h('span', { className: 'zt-req-title' }, '迭代'),
                h('span', { className: 'zt-req-count' }, '共 ' + iterations.length + ' 个迭代'),
              ),
              renderJumpBack(() => {
                setIterFilters({ project: [], status: [], delayed: [], q: '' });
              }),
            ),
            h(
              'div',
              { className: 'zt-team-actions' },
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (teamIterations.loading ? ' zt-spinning' : ''),
                  type: 'button',
                  title: '刷新迭代统计',
                  onClick: () => loadTeamIterations(true, { force: true }),
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
            ),
          ),
          h(
            'div',
            { className: 'zt-team-overview zt-iter-overview' },
            h(
              'div',
              { className: 'zt-team-overview-head' },
              h('span', { className: 'zt-team-overview-title' }, '迭代总览'),
            ),
            h(
              'div',
              { className: 'zt-iter-cards' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'zt-team-card zt-iter-card zt-iter-card-doing' + (doingActive ? ' zt-iter-card-active' : ''),
                  style: { '--zt-card-accent': 'var(--td-brand-color)' },
                  onClick: clickDoing,
                  title: doingActive ? '取消进行中筛选' : '只看进行中的迭代',
                },
                h('div', { className: 'zt-team-card-name' }, '进行中迭代'),
                h(
                  'div',
                  { className: 'zt-team-card-metrics' },
                  h(
                    'span',
                    { className: 'zt-team-card-metric' },
                    h('span', { className: 'zt-team-card-value zt-team-card-value-todo' }, String(doingCount)),
                    h('span', { className: 'zt-team-card-label' }, '个迭代'),
                  ),
                ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'zt-team-card zt-iter-card zt-iter-card-delayed' + (delayedActive ? ' zt-iter-card-active' : ''),
                  style: { '--zt-card-accent': 'var(--td-error-color)' },
                  onClick: clickDelayed,
                  title: delayedActive ? '取消延期筛选' : '只看延期的迭代',
                },
                h('div', { className: 'zt-team-card-name' }, '延期迭代'),
                h(
                  'div',
                  { className: 'zt-team-card-metrics' },
                  h(
                    'span',
                    { className: 'zt-team-card-metric' },
                    h(
                      'span',
                      {
                        className:
                          'zt-team-card-value ' +
                          (delayedCount > 0 ? 'zt-team-card-value-overdue' : 'zt-team-card-value-zero'),
                      },
                      String(delayedCount),
                    ),
                    h('span', { className: 'zt-team-card-label' }, '个迭代'),
                  ),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'zt-team-filters zt-iter-filters' },
            h(MultiFilterSelect, {
              value: iterFilters.project,
              options: projects.map((name) => ({ value: name, label: name })),
              allLabel: '全部项目',
              title: '按所属项目筛选',
              onChange: (value) => patchFilters({ project: value }),
            }),
            h(MultiFilterSelect, {
              value: iterFilters.status,
              options: EXEC_STATUS_OPTIONS.map((option) => ({ value: option.value, label: option.label })),
              allLabel: '全部状态',
              title: '按状态筛选',
              onChange: (value) => patchFilters({ status: value }),
            }),
            h(
              'select',
              {
                className: 'zt-team-input zt-team-select',
                value: delayedFilter[0] || '',
                onChange: (event) => patchFilters({ delayed: event.target.value ? [event.target.value] : [] }),
              },
              h('option', { value: '' }, '是否延期'),
              h('option', { value: 'yes' }, '仅延期'),
              h('option', { value: 'no' }, '未延期'),
            ),
            h('input', {
              className: 'zt-team-input zt-team-search',
              placeholder: '搜索迭代名称',
              value: iterFilters.q,
              onChange: (event) => patchFilters({ q: event.target.value }),
            }),
            h('button', { className: 'zt-chip-btn zt-chip-btn-primary', type: 'button', onClick: clearFilters }, '清除筛选'),
          ),
          bulkBar,
          h(
            'div',
            { className: 'zt-team-body' },
            teamIterations.loading && !teamIterations.loaded
              ? h('div', { className: 'zt-team-loading' }, '正在汇总所有迭代的统计…')
              : teamIterations.error && !teamIterations.loaded
                ? h('div', { className: 'zt-team-empty' }, teamIterations.error)
                : total === 0
                  ? h('div', { className: 'zt-team-empty' }, '没有符合条件的迭代')
                  : h(
                      'table',
                      { className: 'zt-table zt-table-team zt-iter-table' },
                      h(
                        'colgroup',
                        null,
                        h('col', { style: { width: '36px' } }),
                        ITER_COLUMNS.map((column) => h('col', { key: column.key, style: { width: iterFractions()[column.key] * 100 + '%' } })),
                      ),
                      h(
                        'thead',
                        null,
                        h(
                          'tr',
                          null,
                          h(
                            'th',
                            { className: 'zt-team-th zt-team-col-check' },
                            h(
                              'label',
                              { className: 'zt-team-check', title: '全选当前页' },
                              h('input', {
                                type: 'checkbox',
                                checked: allPageSelected,
                                disabled: !rows.length,
                                onChange: (event) => togglePageSelect(pageIds, event.target.checked),
                              }),
                            ),
                          ),
                          iterTh('id', 'ID', 'zt-iter-col-id'),
                          iterTh('name', '迭代名称', 'zt-iter-col-name'),
                          iterTh('status', '状态', 'zt-iter-col-status'),
                          iterTh('delayed', '是否延期', 'zt-iter-col-delayed'),
                          iterTh('begin', '开始日期', 'zt-iter-col-date'),
                          iterTh('end', '结束日期', 'zt-iter-col-date'),
                          iterTh('project', '所属项目', 'zt-iter-col-project'),
                          iterTh('storyCount', '需求数', 'zt-iter-col-count'),
                          iterTh('bugCount', 'BUG数', 'zt-iter-col-count'),
                          iterTh('taskCount', '任务数', 'zt-iter-col-count'),
                          iterTh('buildCount', '版本数', 'zt-iter-col-count'),
                          iterTh('testtaskCount', '测试单', 'zt-iter-col-count'),
                          iterTh('testreportCount', '测试报告', 'zt-iter-col-count'),
                        ),
                      ),
                      h(
                        'tbody',
                        null,
                        rows.map((item) => {
                          const checked = iterSelected.includes(item.id);
                          return h(
                            'tr',
                            { key: item.id, className: checked ? 'zt-req-row-selected' : undefined },
                            h(
                              'td',
                              { className: 'zt-team-col-check' },
                              h(
                                'label',
                                { className: 'zt-team-check', title: '选择该迭代' },
                                h('input', {
                                  type: 'checkbox',
                                  checked,
                                  onChange: (event) => toggleSelect(item.id, event.target.checked),
                                }),
                              ),
                            ),
                            h('td', { className: 'zt-iter-col-id' }, String(item.id || '')),
                            h(
                              'td',
                              { className: 'zt-iter-col-name', title: item.name },
                              h(
                                'div',
                                { className: 'zt-iter-name-wrap' },
                                h('a', {
                                  href: baseUrl + '/execution-view-' + item.id + '.html',
                                  target: '_blank',
                                  rel: 'noreferrer noopener',
                                  title: '在项目视图中查看该迭代的研发需求（按住 ⌘ / Ctrl 点击在禅道中打开）',
                                  onClick: (event) => {
                                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                                    event.preventDefault();
                                    openIterationInProject(item);
                                  },
                                }, item.name || '（未命名迭代）'),
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-iter-col-status' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'zt-iter-status-btn',
                                  title: '点击修改迭代状态',
                                  onClick: (event) => openReqCell(event, item, 'iterStatus'),
                                },
                                h(
                                  'span',
                                  {
                                    className:
                                      'zt-tag ' +
                                      (item.status === 'doing'
                                        ? 'zt-tag-primary'
                                        : item.status === 'suspended'
                                          ? 'zt-tag-warning'
                                          : 'zt-tag-default'),
                                  },
                                  item.statusText || EXEC_STATUS_TEXT[item.status] || item.status || '—',
                                ),
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-iter-col-delayed' },
                              item.delayed ? h('span', { className: 'zt-iter-delayed-tag' }, '延期') : null,
                            ),
                            h(
                              'td',
                              { className: 'zt-iter-col-date' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'zt-iter-date-btn',
                                  title: '点击修改迭代起止日期（' + (item.begin || '—') + ' ~ ' + (item.end || '—') + '）',
                                  onClick: (event) => openReqCell(event, item, 'iterDates'),
                                },
                                shortDate(item.begin),
                              ),
                            ),
                            h(
                              'td',
                              { className: 'zt-iter-col-date' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'zt-iter-date-btn',
                                  title: '点击修改迭代起止日期（' + (item.begin || '—') + ' ~ ' + (item.end || '—') + '）',
                                  onClick: (event) => openReqCell(event, item, 'iterDates'),
                                },
                                shortDate(item.end),
                              ),
                            ),
                            h('td', { className: 'zt-iter-col-project', title: item.projectName || '' }, item.projectName || '—'),
                            iterCountCell(item, item.storyCount, '需求', 'story'),
                            iterCountCell(item, item.bugCount, 'BUG', 'bug'),
                            iterCountCell(item, item.taskCount, '任务', 'task'),
                            iterCountCell(item, item.buildCount, '版本', 'build'),
                            iterCountCell(item, item.testtaskCount, '测试单', 'testtask'),
                            iterCountCell(item, item.testreportCount, '测试报告', 'testreport'),
                          );
                        }),
                      ),
                    ),
          ),
          renderTeamPager({
            total,
            page,
            pageCount,
            pageSize: iterPageSize,
            setPage: (next) => {
              setIterPage(next);
              setIterSelected([]);
            },
            setPageSize: (size) => {
              setIterPageSize(size);
              setIterPage(1);
              setIterSelected([]);
            },
          }),
          renderReqCellPopup(),
        );
      };

        const itemIterationList = itemModal ? itemModal.iterations || [] : [];
        const itemIterationQuery = String(itemModal ? itemModal.iterationQuery || '' : '').trim().toLowerCase();
        const itemIterationsFiltered = itemIterationList.filter(
          (item) =>
            !itemIterationQuery ||
            ((item.projectName || '') + ' / ' + (item.name || '')).toLowerCase().includes(itemIterationQuery),
        );
        const itemSelectedIteration = itemIterationList.find(
          (item) => Number(item.id) === Number(itemModal && itemModal.executionId),
        );
        const renderItemIterationGroup = (label, items) =>
          items.length
            ? [
                h('div', { key: 'group-' + label, className: 'zt-select-group' }, label),
                ...items.map((item) =>
                  h(
                    'button',
                    {
                      key: 'iter-' + item.id,
                      type: 'button',
                      className:
                        'zt-select-option' +
                        (itemModal && Number(itemModal.executionId) === Number(item.id) ? ' zt-select-option-active' : ''),
                      onClick: (event) => {
                        event.stopPropagation();
                        changeItemModalIteration(item.id);
                      },
                    },
                    h('span', { className: 'zt-select-option-label' }, (item.projectName ? item.projectName + ' / ' : '') + (item.name || '迭代')),
                    h(
                      'span',
                      { className: 'zt-option-status' },
                      h('span', { className: 'zt-status-dot zt-status-dot-' + (item.status === 'doing' ? 'doing' : 'wait') }),
                      h('span', { className: 'zt-option-status-text' }, item.status === 'doing' ? '进行中' : '未开始'),
                    ),
                  ),
                ),
              ]
            : [];
      const showProjectPane = view === 'list' && layout.leftOpen;

      // 强制更新遮罩：必须升级到最新版，否则不给用

      return h(
        'div',
        {
          style: {
            // lightsPad = how much of the panel's left edge is under the lights;
            // target content x ≈ 84px, and the collapsed rail eats 48px of that.
            '--zt-pane-head-pad': Math.max(16, 8 + lightsPad) + 'px',
            '--zt-main-head-pad': Math.max(16, lightsPad - 64) + 'px',
            '--zt-left-w': (showProjectPane ? layout.leftW : 0) + 'px',
          },
          className:
            'zt-root' +
            (isMac ? ' zt-mac' : '') +
            (lightsPad > 0 ? ' zt-under-lights' : '') +
            (layout.leftOpen ? ' zt-left-open' : ' zt-left-closed') +
            (dshLeftCollapsed ? ' zt-dsh-left-collapsed' : '') +
            (floatChat ? ' zt-float-chat' : '') +
            (floatChat && floatFabPos ? ' zt-float-chat-moved' : '') +
            (floatChat && floatChatOpen ? ' zt-float-chat-open' : ''),
          ref: rootRef,
        },
        h('style', { key: 'zt-style' }, CSS),
        taskModal ? renderTaskModal() : null,
        emojiModal
          ? h(
              'dialog',
              {
                className: 'zt-modal-dialog',
                ref: emojiDialogRef,
                'aria-label': '自定义Emoji',
                onCancel: (event) => {
                  event.preventDefault();
                  setEmojiModal(null);
                },
              },
              h(
                'div',
                { className: 'zt-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '自定义Emoji' },
                h(
                  'div',
                  { className: 'zt-modal-head' },
                  h('span', { className: 'zt-modal-title' }, '自定义 Emoji'),
                  h(
                    'button',
                    { className: 'zt-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: () => setEmojiModal(null) },
                    h(GlyphIcon, { name: 'close', size: 16 }),
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-modal-body' },
                  h('div', { className: 'zt-modal-hint' }, '项目：' + (emojiModal.projectName || '')),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('Emoji', false),
                    h('input', {
                      className: 'zt-input',
                      value: emojiModal.value,
                      maxLength: 8,
                      placeholder: '输入或粘贴一个 Emoji，例如 🚀',
                      onChange: (event) => setEmojiModal((prev) => (prev ? Object.assign({}, prev, { value: event.target.value }) : prev)),
                    }),
                  ),
                  h(
                    'div',
                    { className: 'zt-emoji-grid' },
                    [
                      '📁', '📂', '📦', '🗂️', '🚀', '🛠️', '⚙️', '🧰',
                      '🧪', '🔬', '📊', '📈', '📉', '💡', '🎯', '🔥',
                      '⭐', '✨', '🧩', '🐞', '🐛', '✅', '☑️', '📝',
                      '📋', '🗒️', '🎨', '🖌️', '🏷️', '🔖', '📌', '📍',
                      '🧭', '🗺️', '🏗️', '🏭', '💻', '🖥️', '📱', '☁️',
                      '🔒', '🔑', '🧠', '🤖', '🌐', '🛰️', '📡', '🧮',
                    ].map((emoji) =>
                      h(
                        'button',
                        {
                          key: emoji,
                          type: 'button',
                          className: 'zt-emoji-option' + (emojiModal.value === emoji ? ' zt-emoji-option-active' : ''),
                          onClick: () => setEmojiModal((prev) => (prev ? Object.assign({}, prev, { value: emoji }) : prev)),
                        },
                        emoji,
                      ),
                    ),
                  ),
                  h(
                    'button',
                    {
                      className: 'zt-link-btn',
                      type: 'button',
                      onClick: () => setEmojiModal((prev) => (prev ? Object.assign({}, prev, { value: '' }) : prev)),
                    },
                    '恢复默认图标',
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-modal-foot' },
                  h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: () => setEmojiModal(null) }, '取消'),
                  h(
                    'button',
                    {
                      className: 'zt-btn zt-btn-primary',
                      type: 'button',
                      onClick: () => {
                        const value = String(emojiModal.value || '').trim();
                        const next = Object.assign({}, projectEmojis);
                        if (value) next[emojiModal.projectId] = value;
                        else delete next[emojiModal.projectId];
                        commitProjectEmojis(next);
                        setEmojiModal(null);
                      },
                    },
                    '保存',
                  ),
                ),
              ),
            )
          : null,
        iterationModal
          ? h(
              'dialog',
              {
                className: 'zt-modal-dialog',
                ref: iterationDialogRef,
                'aria-label': '创建迭代',
                onCancel: (event) => {
                  event.preventDefault();
                  setIterationModal(null);
                },
              },
              h(
                'div',
                { className: 'zt-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '创建迭代' },
                h(
                  'div',
                  { className: 'zt-modal-head' },
                  h('span', { className: 'zt-modal-title' }, '创建迭代'),
                  h(
                    'button',
                    { className: 'zt-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: () => setIterationModal(null) },
                    h(GlyphIcon, { name: 'close', size: 16 }),
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-modal-body' },
                  h('div', { className: 'zt-modal-hint' }, '项目：' + (iterationModal.projectName || '')),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('迭代名称', true),
                    h('input', {
                      className: 'zt-input',
                      value: iterationModal.name,
                      placeholder: '例如 Sprint 25 迭代',
                      onChange: (event) =>
                        setIterationModal((prev) => (prev ? Object.assign({}, prev, { name: event.target.value, error: '' }) : prev)),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('迭代代号', false),
                    h('input', {
                      className: 'zt-input',
                      value: iterationModal.code,
                      placeholder: '留空自动生成',
                      onChange: (event) =>
                        setIterationModal((prev) => (prev ? Object.assign({}, prev, { code: event.target.value }) : prev)),
                    }),
                  ),
                  h(
                    'div',
                    { className: 'zt-modal-grid2' },
                    h(
                      'label',
                      { className: 'zt-field' },
                      fieldLabel('开始日期', true),
                      h('input', {
                        className: 'zt-input',
                        type: 'date',
                        value: iterationModal.begin,
                        onChange: (event) =>
                          setIterationModal((prev) => (prev ? Object.assign({}, prev, { begin: event.target.value, error: '' }) : prev)),
                      }),
                    ),
                    h(
                      'label',
                      { className: 'zt-field' },
                      fieldLabel('结束日期', true),
                      h('input', {
                        className: 'zt-input',
                        type: 'date',
                        value: iterationModal.end,
                        onChange: (event) =>
                          setIterationModal((prev) => (prev ? Object.assign({}, prev, { end: event.target.value, error: '' }) : prev)),
                      }),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('状态', false),
                    h(
                      'select',
                      {
                        className: 'zt-input',
                        value: iterationModal.status,
                        onChange: (event) =>
                          setIterationModal((prev) => (prev ? Object.assign({}, prev, { status: event.target.value }) : prev)),
                      },
                      h('option', { value: 'wait' }, '未开始'),
                      h('option', { value: 'doing' }, '进行中'),
                    ),
                  ),
                  h('div', { className: 'zt-modal-hint' }, '团队成员：沿用项目现有成员'),
                  iterationModal.error ? h('div', { className: 'zt-field-error' }, iterationModal.error) : null,
                ),
                h(
                  'div',
                  { className: 'zt-modal-foot' },
                  h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: () => setIterationModal(null) }, '取消'),
                  h(
                    'button',
                    { className: 'zt-btn zt-btn-primary', type: 'button', disabled: iterationModal.submitting, onClick: submitIterationModal },
                    iterationModal.submitting ? '创建中…' : '创建',
                  ),
                ),
              ),
            )
          : null,
        itemModal
          ? h(
              'dialog',
              {
                className: 'zt-modal-dialog',
                ref: itemDialogRef,
                'aria-label': itemModal.kind === 'story' ? '新建研发需求' : '新建 BUG',
                onCancel: (event) => {
                  event.preventDefault();
                  setItemModal(null);
                },
              },
              h(
                'div',
                { className: 'zt-modal', role: 'dialog', 'aria-modal': 'true' },
                h(
                  'div',
                  { className: 'zt-modal-head' },
                  h('span', { className: 'zt-modal-title' }, itemModal.kind === 'story' ? '新建研发需求' : '新建 BUG'),
                  h(
                    'button',
                    { className: 'zt-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: () => setItemModal(null) },
                    h(GlyphIcon, { name: 'close', size: 16 }),
                  ),
                ),
                h(
                  'div',
                  {
                    className: 'zt-modal-body',
                    onClick: () =>
                      setItemModal((prev) =>
                        prev && prev.iterationOpen ? Object.assign({}, prev, { iterationOpen: false }) : prev,
                      ),
                  },
                  itemModal.kind === 'story'
                    ? h(
                        'div',
                        { className: 'zt-field', onClick: (event) => event.stopPropagation() },
                        fieldLabel('所属迭代', true),
                        h(
                          'div',
                          { className: 'zt-select-field' + (itemModal.iterationOpen ? ' zt-select-field-open' : '') },
                          h(
                            'button',
                            {
                              className:
                                'zt-select-trigger' + (!itemIterationList.length ? ' zt-select-trigger-disabled' : ''),
                              type: 'button',
                              disabled: !itemIterationList.length,
                              'aria-haspopup': 'listbox',
                              'aria-expanded': itemModal.iterationOpen ? 'true' : 'false',
                              onClick: () =>
                                setItemModal((prev) =>
                                  prev
                                    ? Object.assign({}, prev, {
                                        iterationOpen: !prev.iterationOpen,
                                        iterationQuery: '',
                                      })
                                    : prev,
                                ),
                            },
                            itemSelectedIteration
                              ? h(
                                  'span',
                                  { className: 'zt-select-value' },
                                  (itemSelectedIteration.projectName ? itemSelectedIteration.projectName + ' / ' : '') +
                                    (itemSelectedIteration.name || '迭代'),
                                )
                              : h(
                                  'span',
                                  { className: 'zt-select-placeholder' },
                                  !itemIterationList.length
                                    ? itemModal.loading
                                      ? '正在读取迭代…'
                                      : '暂无可选迭代'
                                    : '请选择迭代',
                                ),
                            h('span', { className: 'zt-select-arrow' }, h(GlyphIcon, { name: 'chevron-down', size: 16 })),
                          ),
                          itemModal.iterationOpen
                            ? h(
                                'div',
                                {
                                  className: 'zt-select-popup',
                                  role: 'listbox',
                                  onClick: (event) => event.stopPropagation(),
                                },
                                h(
                                  'div',
                                  {
                                    className: 'zt-select-search-wrap',
                                    onClick: (event) => event.stopPropagation(),
                                  },
                                  h('input', {
                                    className: 'zt-select-search',
                                    type: 'search',
                                    placeholder: '输入关键词筛选迭代…',
                                    value: itemModal.iterationQuery || '',
                                    autoFocus: true,
                                    onChange: (event) =>
                                      setItemModal((prev) =>
                                        prev ? Object.assign({}, prev, { iterationQuery: event.target.value }) : prev,
                                      ),
                                    onKeyDown: (event) => {
                                      if (event.key === 'Escape') {
                                        event.stopPropagation();
                                        setItemModal((prev) =>
                                          prev ? Object.assign({}, prev, { iterationOpen: false }) : prev,
                                        );
                                      }
                                    },
                                  }),
                                ),
                                itemIterationsFiltered.filter((item) => item.status === 'doing').length ||
                                  itemIterationsFiltered.filter((item) => item.status === 'wait').length
                                  ? [
                                      ...renderItemIterationGroup(
                                        '进行中',
                                        itemIterationsFiltered.filter((item) => item.status === 'doing'),
                                      ),
                                      ...renderItemIterationGroup(
                                        '未开始',
                                        itemIterationsFiltered.filter((item) => item.status === 'wait'),
                                      ),
                                    ]
                                  : h(
                                      'div',
                                      { className: 'zt-select-empty' },
                                      itemIterationQuery ? '没有匹配的迭代' : '暂无可用迭代',
                                    ),
                              )
                            : null,
                        ),
                      )
                    : h('div', { className: 'zt-modal-hint' }, '迭代：' + (itemModal.executionName || '当前迭代')),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel(itemModal.kind === 'story' ? '需求标题' : 'BUG 标题', true),
                    h('input', {
                      className: 'zt-input',
                      value: itemModal.title,
                      placeholder: itemModal.kind === 'story' ? '简要描述需求' : '简要描述问题',
                      onChange: (event) =>
                        setItemModal((prev) => (prev ? Object.assign({}, prev, { title: event.target.value, error: '' }) : prev)),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('优先级', false),
                    h(
                      'select',
                      {
                        className: 'zt-input',
                        value: itemModal.priority,
                        onChange: (event) =>
                          setItemModal((prev) => (prev ? Object.assign({}, prev, { priority: event.target.value }) : prev)),
                      },
                      h('option', { value: '1' }, 'P1'),
                      h('option', { value: '2' }, 'P2'),
                      h('option', { value: '3' }, 'P3'),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel('指派给', false),
                    h(
                      'select',
                      {
                        className: 'zt-input',
                        value: itemModal.assignedTo,
                        disabled: itemModal.loading,
                        onChange: (event) =>
                          setItemModal((prev) => (prev ? Object.assign({}, prev, { assignedTo: event.target.value }) : prev)),
                      },
                      h('option', { value: '' }, itemModal.loading ? '读取成员…' : '未指派'),
                      (itemModal.users || []).map((user) => h('option', { key: user.value, value: user.value }, user.label)),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'zt-field' },
                    fieldLabel(itemModal.kind === 'story' ? '需求描述' : '重现步骤', false),
                    h('textarea', {
                      className: 'zt-textarea',
                      rows: 4,
                      value: itemModal.description,
                      placeholder: itemModal.kind === 'story' ? '背景、目标、范围等（可直接粘贴图片）' : '操作步骤、实际结果等',
                      onPaste: (event) => {
                        if (itemModal.kind !== 'story' || itemModal.uploadingImage) return;
                        const item = Array.from(event.clipboardData.items || []).find(
                          (entry) => entry.kind === 'file' && entry.type.indexOf('image/') === 0,
                        );
                        const file = item && item.getAsFile();
                        if (!file) return;
                        event.preventDefault();
                        uploadStoryImage(file);
                      },
                      onChange: (event) =>
                        setItemModal((prev) => (prev ? Object.assign({}, prev, { description: event.target.value }) : prev)),
                    }),
                    itemModal.kind === 'story'
                      ? h(
                          'div',
                          { className: 'zt-field-extra' },
                          h(
                            'button',
                            {
                              className: 'zt-link-btn',
                              type: 'button',
                              disabled: itemModal.uploadingImage,
                              onClick: () => storyImageInputRef.current && storyImageInputRef.current.click(),
                            },
                            itemModal.uploadingImage ? '图片上传中…' : '上传图片',
                          ),
                          h('span', { className: 'zt-field-hint' }, '也可以直接粘贴截图'),
                          h('input', {
                            ref: storyImageInputRef,
                            type: 'file',
                            accept: 'image/*',
                            style: { display: 'none' },
                            onChange: (event) => {
                              const file = event.target.files && event.target.files[0];
                              event.target.value = '';
                              if (file) uploadStoryImage(file);
                            },
                          }),
                        )
                      : null,
                  ),
                  itemModal.kind === 'story'
                    ? h(
                        'label',
                        { className: 'zt-field' },
                        fieldLabel('验收标准', false),
                        h('textarea', {
                          className: 'zt-textarea',
                          rows: 3,
                          value: itemModal.acceptance,
                          placeholder: '怎样算完成',
                          onChange: (event) =>
                            setItemModal((prev) => (prev ? Object.assign({}, prev, { acceptance: event.target.value }) : prev)),
                        }),
                      )
                    : null,
                  itemModal.error ? h('div', { className: 'zt-field-error' }, itemModal.error) : null,
                ),
                h(
                  'div',
                  { className: 'zt-modal-foot' },
                  h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: () => setItemModal(null) }, '取消'),
                  h(
                    'button',
                    { className: 'zt-btn zt-btn-primary', type: 'button', disabled: itemModal.submitting || itemModal.loading || itemModal.uploadingImage, onClick: submitItemModal },
                    itemModal.submitting ? '创建中…' : '确定',
                  ),
                ),
              ),
            )
          : null,
        listMenu
          ? [
              h('div', { key: 'menu-backdrop', className: 'zt-menu-backdrop', onClick: () => setListMenu(null) }),
              h(
                'div',
                { key: 'list-menu', className: 'zt-context-menu', style: { left: listMenu.x, top: listMenu.y }, role: 'menu' },
                h(
                  'button',
                  {
                    className: 'zt-context-item',
                    type: 'button',
                    role: 'menuitem',
                    onClick: () => {
                      const kind = listMenu.kind || 'task';
                      setListMenu(null);
                      if (kind === 'task') openTaskModal(undefined, selection.executionId);
                      else openItemModal(kind);
                    },
                  },
                  h(GlyphIcon, { name: 'plus', size: 14 }),
                  h(
                    'span',
                    null,
                    listMenu.kind === 'story' ? '新建需求' : listMenu.kind === 'bug' ? '新建 BUG' : '新建任务',
                  ),
                ),
              ),
            ]
          : null,
        settingsOpen
          ? h(
              'dialog',
              {
                className: 'zt-modal-dialog',
                ref: settingsDialogRef,
                'aria-label': '设置',
                onCancel: (event) => {
                  event.preventDefault();
                  setSettingsOpen(false);
                },
              },
              h(
                'div',
                { className: 'zt-modal zt-modal-settings', role: 'dialog', 'aria-modal': 'true', 'aria-label': '设置' },
                h(
                  'div',
                  { className: 'zt-modal-head' },
                  h('span', { className: 'zt-modal-title' }, '设置'),
                  h(
                    'button',
                    { className: 'zt-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: () => setSettingsOpen(false) },
                    h(GlyphIcon, { name: 'close', size: 16 }),
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-modal-body zt-settings-body' },
                  h(
                    'div',
                    { className: 'zt-settings-layout' },
                    h(
                      'div',
                      { className: 'zt-settings-nav', role: 'tablist', 'aria-label': '设置分类' },
                      [
                        { key: 'zentao', label: '禅道连接' },
                        { key: 'deepseek', label: 'DeepSeek API' },
                        { key: 'prefs', label: '提醒与界面' },
                        { key: 'caldav', label: '日程同步' },
                      ].map((item) =>
                        h(
                          'button',
                          {
                            key: item.key,
                            className: 'zt-settings-tab' + (settingsTab === item.key ? ' zt-settings-tab-active' : ''),
                            type: 'button',
                            role: 'tab',
                            'aria-selected': settingsTab === item.key ? 'true' : 'false',
                            onClick: () => setSettingsTab(item.key),
                          },
                          item.label,
                        ),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'zt-settings-panel', role: 'tabpanel' },
                      settingsLoading
                        ? h('div', { className: 'zt-modal-hint' }, '正在读取设置…')
                        : settingsTab === 'zentao'
                          ? h(
                              'div',
                              { className: 'zt-settings-group' },
                              h(
                                'div',
                                { key: 'heading', className: 'zt-settings-heading' },
                                h('div', { className: 'zt-settings-title' }, '禅道连接'),
                                h('div', { className: 'zt-settings-sub' }, '配置禅道服务器地址与登录账号。'),
                              ),
                              h(
                                'label',
                                { key: 'baseUrl', className: 'zt-field' },
                                fieldLabel('禅道地址', true),
                                h('input', {
                                  className: 'zt-input',
                                  value: settingsForm.baseUrl,
                                  placeholder: 'http://127.0.0.1:8080',
                                  onChange: (event) =>
                                    setSettingsForm((prev) => Object.assign({}, prev, { baseUrl: event.target.value })),
                                }),
                              ),
                              h(
                                'label',
                                { key: 'account', className: 'zt-field' },
                                fieldLabel('账号', true),
                                h('input', {
                                  className: 'zt-input',
                                  value: settingsForm.account,
                                  onChange: (event) =>
                                    setSettingsForm((prev) => Object.assign({}, prev, { account: event.target.value })),
                                }),
                              ),
                              h(
                                'label',
                                { key: 'password', className: 'zt-field' },
                                fieldLabel('密码', false),
                                h('input', {
                                  className: 'zt-input',
                                  type: 'password',
                                  value: settingsForm.password,
                                  placeholder: settingsForm.hasPassword ? '已保存，留空不修改' : '请输入禅道密码',
                                  onChange: (event) =>
                                    setSettingsForm((prev) => Object.assign({}, prev, { password: event.target.value })),
                                }),
                              ),
                            )
                          : settingsTab === 'deepseek'
                            ? h(
                                'div',
                                { className: 'zt-settings-group' },
                                h(
                                  'div',
                                  { key: 'heading', className: 'zt-settings-heading' },
                                  h('div', { className: 'zt-settings-title' }, 'DeepSeek API'),
                                  h('div', { className: 'zt-settings-sub' }, '配置插件内对话使用的模型服务。'),
                                ),
                                h(
                                  'label',
                                  { key: 'ds-key', className: 'zt-field' },
                                  fieldLabel('API Key', false),
                                  h('input', {
                                    className: 'zt-input',
                                    type: 'password',
                                    value: settingsForm.deepseekApiKey,
                                    placeholder: settingsForm.hasDeepseekKey ? '已保存，留空不修改' : '留空则使用 DSH 当前模型',
                                    onChange: (event) =>
                                      setSettingsForm((prev) => Object.assign({}, prev, { deepseekApiKey: event.target.value })),
                                  }),
                                ),
                                h(
                                  'label',
                                  { key: 'ds-base', className: 'zt-field' },
                                  fieldLabel('API 地址', false),
                                  h('input', {
                                    className: 'zt-input',
                                    value: settingsForm.deepseekBaseUrl,
                                    placeholder: 'https://api.deepseek.com',
                                    onChange: (event) =>
                                      setSettingsForm((prev) => Object.assign({}, prev, { deepseekBaseUrl: event.target.value })),
                                  }),
                                ),
                                h(
                                  'label',
                                  { key: 'ds-model', className: 'zt-field' },
                                  fieldLabel('默认模型', false),
                                  h(
                                    'select',
                                    {
                                      className: 'zt-input',
                                      value: settingsForm.deepseekModel,
                                      onChange: (event) =>
                                        setSettingsForm((prev) => Object.assign({}, prev, { deepseekModel: event.target.value })),
                                    },
                                    [...new Set([settingsForm.deepseekModel, ...modelInfo.models].filter(Boolean))].map((model) =>
                                      h('option', { key: model, value: model }, model),
                                    ),
                                  ),
                                ),
                              )
                            : settingsTab === 'caldav'
                              ? (() => {
                                  const accountList = (() => {
                                    try {
                                      const parsed = JSON.parse(settingsForm.caldavAccounts || '[]');
                                      return Array.isArray(parsed) ? parsed : [];
                                    } catch (error) {
                                      return [];
                                    }
                                  })();
                                  const patchAccounts = (next) =>
                                    setSettingsForm((prev) => Object.assign({}, prev, { caldavAccounts: JSON.stringify(next) }));
                                  const patchAccount = (index, patch) =>
                                    patchAccounts(accountList.map((item, i) => (i === index ? Object.assign({}, item, patch) : item)));
                                  const macSelected = (() => {
                                    try {
                                      const parsed = JSON.parse(settingsForm.localCalendars || '[]');
                                      return Array.isArray(parsed) ? parsed : [];
                                    } catch (error) {
                                      return [];
                                    }
                                  })();
                                  const usableAccounts = accountList.filter((item) => item && item.url && item.user);
                                  const fromReady =
                                    settingsForm.caldavSource === 'mac' ? macSelected.length > 0 : usableAccounts.length > 0;
                                  const card = (key, title, desc, stateText, ready, onClick) =>
                                    h(
                                      'button',
                                      {
                                        key,
                                        type: 'button',
                                        className: 'zt-sync-card' + (ready ? ' zt-sync-card-ready' : ''),
                                        onClick,
                                      },
                                      h(
                                        'div',
                                        { className: 'zt-sync-card-head' },
                                        h('div', { className: 'zt-sync-card-title' }, title),
                                        h(
                                          'span',
                                          { className: 'zt-sync-chip' + (ready ? ' zt-sync-chip-on' : '') },
                                          ready ? '已配置' : '未配置',
                                        ),
                                      ),
                                      h('div', { className: 'zt-sync-card-desc' }, desc),
                                      h('div', { className: 'zt-sync-card-state' }, stateText),
                                      h('span', { className: 'zt-sync-card-go' }, '进入设置 →'),
                                    );
                                  return h(
                                    'div',
                                    { className: 'zt-settings-group' },
                                    h(
                                      'div',
                                      { key: 'heading', className: 'zt-settings-heading' },
                                      h('div', { className: 'zt-settings-title' }, '日程同步'),
                                      h(
                                        'div',
                                        { className: 'zt-settings-sub' },
                                        syncSection === 'overview'
                                          ? '三块配置各自独立，点开分别设置；改完记得点「保存」。'
                                          : '改完记得点下面的「保存」。',
                                      ),
                                    ),
                                    syncSection === 'overview'
                                      ? h(
                                          'div',
                                          { key: 'overview', className: 'zt-sync-cards' },
                                          card(
                                            'caldav',
                                            'CalDAV 订阅',
                                            '接入一个或多个日历服务（CalDAV）账号。',
                                            accountList.length
                                              ? accountList.length + ' 个账户：' + accountList.map((item) => item.name || '未命名').join('、')
                                              : '还没有账户',
                                            accountList.length > 0,
                                            () => setSyncSection('caldav'),
                                          ),
                                          card(
                                            'tocal',
                                            '同步到系统日历',
                                            '把指派给你的禅道任务生成订阅地址，系统日历可订阅。',
                                            calendarFeed ? '已生成订阅地址' : '保存后生成地址',
                                            Boolean(calendarFeed),
                                            () => setSyncSection('tocal'),
                                          ),
                                          card(
                                            'fromcal',
                                            '从系统日历同步',
                                            '把日历里的日程写成禅道任务。',
                                            settingsForm.caldavSource === 'mac'
                                              ? macSelected.length
                                                ? '本机日历，已选 ' + macSelected.length + ' 个'
                                                : '本机日历，还没选日历'
                                              : usableAccounts.length
                                                ? '来源：CalDAV（' + usableAccounts.length + ' 个账户）'
                                                : '来源：CalDAV，还没配好账户',
                                            fromReady,
                                            () => setSyncSection('fromcal'),
                                          ),
                                        )
                                      : h(
                                          'div',
                                          { key: 'page', className: 'zt-sync-page' },
                                          h(
                                            'button',
                                            {
                                              key: 'back',
                                              type: 'button',
                                              className: 'zt-sync-back',
                                              onClick: () => setSyncSection('overview'),
                                            },
                                            '‹ 返回概览',
                                          ),
                                          syncSection === 'caldav'
                                            ? h(
                                                'div',
                                                { key: 'caldav-page' },
                                                h(
                                                  'div',
                                                  { className: 'zt-settings-heading zt-caldav-feed-heading' },
                                                  h('div', { className: 'zt-settings-title' }, 'CalDAV 账户'),
                                                  h('div', { className: 'zt-settings-sub' }, '同步来源选「日历服务（CalDAV）」时使用；可配置多个账户。'),
                                                ),
                                                                                  h(
                                    'div',
                                    { key: 'caldav-accounts', className: 'zt-sync-accounts' },
                                    accountList.length === 0
                                      ? h('div', { className: 'zt-sync-accounts-empty' }, '还没有 CalDAV 账户，点下面的「添加账户」。')
                                      : accountList.map((item, index) =>
                                          h(
                                            'div',
                                            { key: item.id || 'acct-' + index, className: 'zt-sync-account' },
                                            h(
                                              'div',
                                              { className: 'zt-sync-account-head' },
                                              h('span', { className: 'zt-sync-account-name' }, item.name || 'CalDAV 账户 ' + (index + 1)),
                                              h(
                                                'div',
                                                { className: 'zt-sync-account-tools' },
                                                h(
                                                  'button',
                                                  {
                                                    className: 'zt-btn zt-btn-ghost zt-btn-sm',
                                                    type: 'button',
                                                    disabled: Boolean(caldavBusy),
                                                    onClick: () => runCaldavAccountTest(item, item.id || item.url || item.user),
                                                  },
                                                  '测试',
                                                ),
                                                h(
                                                  'button',
                                                  {
                                                    className: 'zt-btn zt-btn-ghost zt-btn-sm',
                                                    type: 'button',
                                                    onClick: () => patchAccounts(accountList.filter((_, i) => i !== index)),
                                                  },
                                                  '删除',
                                                ),
                                              ),
                                            ),
                                            h(
                                              'div',
                                              { className: 'zt-sync-account-grid' },
                                              h(
                                                'label',
                                                { className: 'zt-field' },
                                                fieldLabel('名称', false),
                                                h('input', {
                                                  className: 'zt-input',
                                                  value: item.name || '',
                                                  placeholder: '例如 讯飞手写本',
                                                  onChange: (event) => patchAccount(index, { name: event.target.value }),
                                                }),
                                              ),
                                              h(
                                                'label',
                                                { className: 'zt-field' },
                                                fieldLabel('地址', false),
                                                h('input', {
                                                  className: 'zt-input',
                                                  value: item.url || '',
                                                  placeholder: 'https://你的日历服务地址/',
                                                  onChange: (event) => patchAccount(index, { url: event.target.value }),
                                                }),
                                              ),
                                              h(
                                                'label',
                                                { className: 'zt-field' },
                                                fieldLabel('用户名', false),
                                                h('input', {
                                                  className: 'zt-input',
                                                  value: item.user || '',
                                                  placeholder: '账号',
                                                  onChange: (event) => patchAccount(index, { user: event.target.value }),
                                                }),
                                              ),
                                              h(
                                                'label',
                                                { className: 'zt-field' },
                                                fieldLabel('密码 / 应用密码', false),
                                                h('input', {
                                                  className: 'zt-input',
                                                  type: 'password',
                                                  value: item.password || '',
                                                  placeholder: item.hasPassword ? '已保存，留空不修改' : '密码',
                                                  onChange: (event) => patchAccount(index, { password: event.target.value }),
                                                }),
                                              ),
                                            ),
                                          ),
                                        ),
                                    h(
                                      'button',
                                      {
                                        className: 'zt-btn zt-btn-ghost zt-btn-sm',
                                        type: 'button',
                                        onClick: () =>
                                          patchAccounts(
                                            accountList.concat([
                                              { id: 'acct-' + Date.now(), name: '', url: '', user: '', password: '' },
                                            ]),
                                          ),
                                      },
                                      '+ 添加账户',
                                    ),
                                    h(
                                      'span',
                                      { className: 'zt-field-hint' },
                                      '可配置多个账户，同步时都会读取；密码留空表示沿用已保存的那个。',
                                    ),
                                  ),
                                                caldavMessage
                                                  ? h(
                                                      'div',
                                                      { className: 'zt-field-hint zt-caldav-msg' + (caldavMessage.tone === 'error' ? ' zt-caldav-msg-error' : '') },
                                                      caldavMessage.text,
                                                    )
                                                  : null,
                                              )
                                            : syncSection === 'tocal'
                                              ? h('div', { key: 'tocal-page' },                                   h(
                                    'div',
                                    { key: 'feed-heading', className: 'zt-settings-heading zt-caldav-feed-heading' },
                                    h('div', { className: 'zt-settings-title' }, '把禅道任务同步到系统日历'),
                                    h('div', { className: 'zt-settings-sub' }, '在 Mac「日历」里 文件 → 新建日历订阅，粘贴这个地址，禅道里指派给你的任务就会出现在系统日历上。'),
                                  ),
                                  h(
                                    'label',
                                    { key: 'feed-url', className: 'zt-field' },
                                    fieldLabel('订阅地址', false),
                                    h('input', {
                                      className: 'zt-input',
                                      type: 'text',
                                      readOnly: true,
                                      value: calendarFeed ? calendarFeed.webcalUrl : '（保存后生成）',
                                      onFocus: (event) => event.target.select(),
                                    }),
                                    h(
                                      'div',
                                      { className: 'zt-caldav-actions' },
                                      h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: copyCalendarFeed }, '复制地址'),
                                      h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: regenerateCalendarFeed }, '重新生成'),
                                    ),
                                    h('span', { className: 'zt-field-hint' }, '地址里带密钥，别外传；重新生成后旧地址立刻失效。手机端需公网地址，本机地址只在 Mac 上能用。'),
                                    calendarFeed && calendarFeed.proxy && calendarFeed.proxy.enabled && !calendarFeed.proxy.bypassesLocal
                                      ? h(
                                          'div',
                                          { className: 'zt-caldav-msg zt-caldav-msg-error' },
                                          '检测到系统代理（' + (calendarFeed.proxy.host || '') + ':' + (calendarFeed.proxy.port || '') + '）且未放行 127.0.0.1，系统日历订阅可能因此失败。把 localhost 加进系统代理的忽略列表后重试。',
                                        )
                                      : null,
                                  ),)
                                              : h('div', { key: 'fromcal-page' },                                   h(
                                    'div',
                                    { key: 'sync-heading', className: 'zt-settings-heading zt-caldav-feed-heading' },
                                    h('div', { className: 'zt-settings-title' }, '从日历同步成禅道任务'),
                                    h('div', { className: 'zt-settings-sub' }, '选择来源与要同步的日历，日程会写成指派给自己的禅道任务。'),
                                  ),
                                  h(
                                    'div',
                                    { key: 'accounts-hint', className: 'zt-sync-inline-hint' },
                                    h('span', null, '来源选「日历服务（CalDAV）」的话，账户在「CalDAV 订阅」里配置。'),
                                    h('button', { type: 'button', className: 'zt-sync-inline-link', onClick: () => setSyncSection('caldav') }, '去配置账户'),
                                  ),
                                  h(
                                    'label',
                                    { key: 'caldav-source', className: 'zt-field' },
                                    fieldLabel('同步来源', false),
                                    h(
                                      'select',
                                      {
                                        className: 'zt-input zt-select',
                                        value: settingsForm.caldavSource === 'mac' ? 'mac' : 'caldav',
                                        onChange: (event) =>
                                          setSettingsForm((prev) => Object.assign({}, prev, { caldavSource: event.target.value })),
                                      },
                                      h('option', { value: 'caldav' }, '日历服务（CalDAV）'),
                                      h('option', { value: 'mac' }, '本机系统日历（Mac）'),
                                    ),
                                    h('span', { className: 'zt-field-hint' }, '选哪个，同步就用哪个来源；两边都配也可以随时切换。'),
                                  ),
                                  h(
                                    'div',
                                    { key: 'local-cal', className: 'zt-field' },
                                    h(
                                      'div',
                                      { className: 'zt-caldav-label-row' },
                                      h('span', { className: 'zt-field-label' }, '同步的日历'),
                                      h(
                                        'button',
                                        {
                                          className: 'zt-btn zt-btn-ghost zt-btn-sm',
                                          type: 'button',
                                          disabled: localCalBusy,
                                          onClick: loadLocalCalendars,
                                        },
                                        localCalBusy ? '读取中…' : '读取本机日历',
                                      ),
                                    ),
                                    localCalendars.length
                                      ? h(
                                          'div',
                                          { className: 'zt-calendar-picker' },
                                          localCalendars.map((calendar) => {
                                            let selected = [];
                                            try {
                                              selected = JSON.parse(String(settingsForm.localCalendars || '[]'));
                                            } catch (error) {
                                              selected = [];
                                            }
                                            const checked = Array.isArray(selected) && selected.indexOf(calendar.id) >= 0;
                                            return h(
                                              'label',
                                              { key: calendar.id, className: 'zt-calendar-option' + (checked ? ' zt-calendar-option-on' : '') },
                                              h('input', {
                                                type: 'checkbox',
                                                checked,
                                                onChange: (event) => {
                                                  let current = [];
                                                  try {
                                                    current = JSON.parse(String(settingsForm.localCalendars || '[]'));
                                                  } catch (error) {
                                                    current = [];
                                                  }
                                                  const next = Array.isArray(current) ? current.slice() : [];
                                                  const index = next.indexOf(calendar.id);
                                                  if (event.target.checked && index < 0) next.push(calendar.id);
                                                  if (!event.target.checked && index >= 0) next.splice(index, 1);
                                                  setSettingsForm((prev) => Object.assign({}, prev, { localCalendars: JSON.stringify(next) }));
                                                },
                                              }),
                                              h('span', { className: 'zt-calendar-name' }, calendar.title || calendar.id),
                                              calendar.source
                                                ? h('span', { className: 'zt-calendar-source' }, calendar.source)
                                                : null,
                                            );
                                          }),
                                        )
                                      : h('span', { className: 'zt-field-hint' }, '点「读取本机日历」列出 Mac 日历，勾选要同步的那几个（只同步勾选的）。'),
                                    h('span', { className: 'zt-field-hint' }, '只同步勾选的日历，其它日历不会读取，也不会生成任务。'),
                                  ),
                                  h(
                                    'div',
                                    { key: 'caldav-auto', className: 'zt-setting-row' },
                                    h(
                                      'div',
                                      { className: 'zt-setting-copy' },
                                      h('div', { className: 'zt-setting-label' }, '自动同步'),
                                      h('div', { className: 'zt-setting-desc' }, '每 30 分钟把新日程写成禅道任务（同步过的不会重复建）。'),
                                    ),
                                    h(
                                      'button',
                                      {
                                        className: 'zt-switch' + (settingsForm.caldavAuto !== false ? ' zt-switch-on' : ''),
                                        type: 'button',
                                        role: 'switch',
                                        'aria-checked': settingsForm.caldavAuto !== false ? 'true' : 'false',
                                        onClick: () =>
                                          setSettingsForm((prev) => Object.assign({}, prev, { caldavAuto: prev.caldavAuto === false })),
                                      },
                                      h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                                    ),
                                  ),
                                  h(
                                    'label',
                                    { key: 'caldav-days', className: 'zt-field' },
                                    fieldLabel('同步范围（天）', false),
                                    h('input', {
                                      className: 'zt-input',
                                      type: 'number',
                                      min: 1,
                                      max: 60,
                                      value: settingsForm.caldavDays || 14,
                                      onChange: (event) =>
                                        setSettingsForm((prev) => Object.assign({}, prev, { caldavDays: event.target.value })),
                                    }),
                                    h('span', { className: 'zt-field-hint' }, '从昨天开始往后同步多少天，默认 14 天。'),
                                  ),
                                  h(
                                    'label',
                                    { key: 'caldav-exec', className: 'zt-field' },
                                    fieldLabel('目标迭代', false),
                                    h('input', {
                                      className: 'zt-input',
                                      type: 'text',
                                      placeholder: '其他_001',
                                      value: settingsForm.caldavExecution || '',
                                      onChange: (event) =>
                                        setSettingsForm((prev) => Object.assign({}, prev, { caldavExecution: event.target.value })),
                                    }),
                                    h('span', { className: 'zt-field-hint' }, '日程写成任务时挂在哪个迭代下；找不到就用「其他_001」。'),
                                  ),
                                  h(
                                    'div',
                                    { key: 'caldav-actions', className: 'zt-caldav-actions' },
                                    h(
                                      'button',
                                      { className: 'zt-btn zt-btn-ghost', type: 'button', disabled: Boolean(caldavBusy), onClick: runCaldavTest },
                                      caldavBusy === 'test' ? '测试中…' : '测试连接',
                                    ),
                                    h(
                                      'button',
                                      { className: 'zt-btn zt-btn-primary', type: 'button', disabled: Boolean(caldavBusy), onClick: runCaldavSync },
                                      caldavBusy === 'sync' ? '同步中…' : '立即同步',
                                    ),
                                  ),
                                  caldavMessage
                                    ? h(
                                        'div',
                                        {
                                          key: 'caldav-msg',
                                          className: 'zt-field-hint zt-caldav-msg' + (caldavMessage.tone === 'error' ? ' zt-caldav-msg-error' : ''),
                                        },
                                        caldavMessage.text,
                                      )
                                    : null,
                                  caldavStatus && caldavStatus.last
                                    ? h(
                                        'div',
                                        { key: 'caldav-last', className: 'zt-field-hint' },
                                        '上次同步：' +
                                          new Date(caldavStatus.last.at).toLocaleString('zh-CN') +
                                          '（新建 ' + (caldavStatus.last.created || 0) +
                                          '，更新 ' + (caldavStatus.last.updated || 0) +
                                          '，跳过 ' + (caldavStatus.last.skipped || 0) + '）',
                                      )
                                    : null,),
                                        ),
                                  );
                                })()

                              : h(
                                'div',
                                { className: 'zt-settings-group' },
                                h(
                                  'div',
                                  { key: 'heading', className: 'zt-settings-heading' },
                                  h('div', { className: 'zt-settings-title' }, '提醒与界面'),
                                  h('div', { className: 'zt-settings-sub' }, '设置启动提醒与默认打开的页面。'),
                                ),
                                h(
                                  'div',
                                  { key: 'floatchat', className: 'zt-setting-row' },
                                  h(
                                    'div',
                                    { className: 'zt-setting-copy' },
                                    h('div', { className: 'zt-setting-label' }, '浮动小助手'),
                                    h(
                                      'div',
                                      { className: 'zt-setting-desc' },
                                      floatChat
                                        ? '右侧会话栏收起成右下角气泡，点击气泡展开会话窗口（所有视图都可用）。'
                                        : '右侧会话栏常驻显示，不使用右下角气泡。',
                                    ),
                                  ),
                                  h(
                                    'button',
                                    {
                                      className: 'zt-switch' + (floatChat ? ' zt-switch-on' : ''),
                                      type: 'button',
                                      role: 'switch',
                                      'aria-checked': floatChat ? 'true' : 'false',
                                      title: floatChat ? '关闭浮动小助手' : '开启浮动小助手',
                                      onClick: toggleFloatChat,
                                    },
                                    h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                                  ),
                                ),
                                h(
                                  'div',
                                  { key: 'reminder', className: 'zt-setting-row' },
                                  h(
                                    'div',
                                    { className: 'zt-setting-copy' },
                                    h('div', { className: 'zt-setting-label' }, '启动时提醒今日待办'),
                                    h('div', { className: 'zt-setting-desc' }, '打开 DSH 后，在右下角提示今天到期或已逾期的未完成任务。'),
                                  ),
                                  h(
                                    'button',
                                    {
                                      className: 'zt-switch' + (todayReminderOn ? ' zt-switch-on' : ''),
                                      type: 'button',
                                      role: 'switch',
                                      'aria-checked': todayReminderOn ? 'true' : 'false',
                                      title: todayReminderOn ? '关闭今日待办提醒' : '开启今日待办提醒',
                                      onClick: () => {
                                        const next = !todayReminderOn;
                                        setTodayReminderOn(next);
                                        setTodayReminderEnabled(next);
                                      },
                                    },
                                    h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                                  ),
                                ),
                                h(
                                  'div',
                                  { key: 'assign-watch', className: 'zt-setting-row' },
                                  h(
                                    'div',
                                    { className: 'zt-setting-copy' },
                                    h('div', { className: 'zt-setting-label' }, '新指派提醒'),
                                    h('div', { className: 'zt-setting-desc' }, '有新的任务 / 需求 / BUG 指派给你时，在右上角提示。'),
                                  ),
                                  h(
                                    'button',
                                    {
                                      className: 'zt-switch' + (settingsForm.assignmentWatch !== false ? ' zt-switch-on' : ''),
                                      type: 'button',
                                      role: 'switch',
                                      'aria-checked': settingsForm.assignmentWatch !== false ? 'true' : 'false',
                                      title: settingsForm.assignmentWatch !== false ? '关闭新指派提醒' : '开启新指派提醒',
                                      onClick: () =>
                                        setSettingsForm((prev) =>
                                          Object.assign({}, prev, { assignmentWatch: prev.assignmentWatch === false }),
                                        ),
                                    },
                                    h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                                  ),
                                ),
                                h(
                                  'label',
                                  { key: 'default-view', className: 'zt-field' },
                                  fieldLabel('默认打开的视图', false),
                                  h(
                                    'select',
                                    {
                                      className: 'zt-input',
                                      value: settingsForm.defaultView || 'dashboard',
                                      onChange: (event) =>
                                        setSettingsForm((prev) => Object.assign({}, prev, { defaultView: event.target.value })),
                                    },
                                    DEFAULT_VIEW_OPTIONS.map((option) =>
                                      h('option', { key: option.value, value: option.value }, option.label),
                                    ),
                                  ),
                                  h('span', { className: 'zt-field-hint' }, '下次打开插件时生效；今日待办提醒仍会直接进入任务列表。'),
                                ),
                                h(
                                  'label',
                                  { key: 'calendar-mode', className: 'zt-field' },
                                  fieldLabel('日历视图默认显示', false),
                                  h(
                                    'select',
                                    {
                                      className: 'zt-input',
                                      value: settingsForm.calendarMode || 'week',
                                      onChange: (event) =>
                                        setSettingsForm((prev) => Object.assign({}, prev, { calendarMode: event.target.value })),
                                    },
                                    CALENDAR_MODE_OPTIONS.map((option) =>
                                      h('option', { key: option.value, value: option.value }, option.label),
                                    ),
                                  ),
                                  h('span', { className: 'zt-field-hint' }, '进入日历视图时默认展示的视图。'),
                                ),
                              ),
                      settingsError ? h('div', { key: 'err', className: 'zt-field-error' }, settingsError) : null,
                    ),
                  ),
                  h(
                    'div',
                    { className: 'zt-settings-foot' },
                    h('span', { className: 'zt-settings-copy' }, '© 数字探索'),
                    h('span', { className: 'zt-settings-sep' }, '·'),
                    h(
                      'a',
                      {
                        className: 'zt-settings-link',
                        href: 'https://github.com/shuzitansuo/',
                        target: '_blank',
                        rel: 'noreferrer noopener',
                        title: '打开公司的 GitHub 主页',
                      },
                      'GitHub',
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-modal-foot' },
                  h('button', { className: 'zt-btn zt-btn-ghost', type: 'button', onClick: () => setSettingsOpen(false) }, '取消'),
                  h(
                    'button',
                    { className: 'zt-btn zt-btn-primary', type: 'button', disabled: settingsSaving || settingsLoading, onClick: saveSettingsForm },
                    settingsSaving ? '保存中…' : '保存',
                  ),
                ),
              ),
            )
          : null,
        h(
          'nav',
          { className: 'zt-nav', 'aria-label': '页面切换' },
          h('div', { className: 'zt-nav-spacer', 'aria-hidden': true }),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'dashboard' ? ' zt-nav-btn-active' : ''),
              title: '仪表盘',
              'aria-label': '仪表盘',
              'aria-pressed': view === 'dashboard',
              onClick: () => switchView('dashboard'),
            },
            h(Icon, { size: 20 }),
            h('span', null, '仪表盘'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'calendar' ? ' zt-nav-btn-active' : ''),
              title: '日历',
              'aria-label': '日历',
              'aria-pressed': view === 'calendar',
              onClick: () => switchView('calendar'),
            },
            h(GlyphIcon, { name: 'calendar', size: 20 }),
            h('span', null, '日历'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'list' ? ' zt-nav-btn-active' : ''),
              title: '项目',
              'aria-label': '项目',
              'aria-pressed': view === 'list',
              onClick: () => switchView('list'),
            },
            h(GlyphIcon, { name: 'folder', size: 20 }),
            h('span', null, '项目'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'iterations' ? ' zt-nav-btn-active' : ''),
              title: '迭代',
              'aria-label': '迭代',
              'aria-pressed': view === 'iterations',
              onClick: () => switchView('iterations'),
            },
            h(GlyphIcon, { name: 'clock', size: 20 }),
            h('span', null, '迭代'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'team' ? ' zt-nav-btn-active' : ''),
              title: '任务',
              'aria-label': '任务',
              'aria-pressed': view === 'team',
              onClick: () => switchView('team'),
            },
            h(GlyphIcon, { name: 'view-list', size: 20 }),
            h('span', null, '任务'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'stories' ? ' zt-nav-btn-active' : ''),
              title: '需求',
              'aria-label': '需求',
              'aria-pressed': view === 'stories',
              onClick: () => switchView('stories'),
            },
            h(GlyphIcon, { name: 'bookmark', size: 20 }),
            h('span', null, '需求'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'zt-nav-btn' + (view === 'bugs' ? ' zt-nav-btn-active' : ''),
              title: 'BUG',
              'aria-label': 'BUG',
              'aria-pressed': view === 'bugs',
              onClick: () => switchView('bugs'),
            },
            h(GlyphIcon, { name: 'bug', size: 20 }),
            h('span', null, 'BUG'),
          ),
          view === 'list'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'zt-nav-btn zt-nav-collapse',
                  title: layout.leftOpen ? '收起项目/迭代' : '展开项目/迭代',
                  'aria-label': layout.leftOpen ? '收起项目/迭代' : '展开项目/迭代',
                  onClick: () => setLayout((l) => {
                    // A manual re-open wins over the auto-fold until the window grows again.
                    leftFoldSuppressedRef.current = !l.leftOpen;
                    return Object.assign({}, l, { leftOpen: !l.leftOpen, leftAutoFolded: false });
                  }),
                },
                h(GlyphIcon, { name: layout.leftOpen ? 'chevron-left' : 'chevron-right', size: 18 }),
                h('span', null, layout.leftOpen ? '收起' : '展开'),
              )
            : null,
          h(
            'div',
            { className: 'zt-nav-foot' },
            h(
              'button',
              {
                className: 'zt-nav-mini',
                type: 'button',
                ref: assignBellRef,
                title: assignEvents.unread ? '指派提醒（' + assignEvents.unread + ' 条未读）' : '指派提醒',
                'aria-label': '指派提醒',
                onClick: () => setAssignMenuOpen((v) => !v),
              },
              h(GlyphIcon, { name: 'bell', size: 15 }),
              assignEvents.unread ? h('span', { className: 'zt-bell-dot', 'aria-hidden': true }) : null,
            ),
            h(
              'button',
              {
                className: 'zt-nav-mini',
                type: 'button',
                title: '设置禅道账号与模型',
                'aria-label': '设置',
                onClick: openSettings,
              },
              h(GlyphIcon, { name: 'settings', size: 15 }),
            ),
            h(
              'button',
              {
                className: 'zt-nav-mini' + (updateState.checking ? ' zt-spinning' : ''),
                type: 'button',
                ref: updateBtnRef,
                title: '检查版本更新（当前 ' + pluginVersion + '）',
                'aria-label': '检查版本更新',
                disabled: updateState.checking,
                onClick: checkForUpdates,
              },
              h(GlyphIcon, { name: 'refresh', size: 15 }),
              updateState.available ? h('span', { className: 'zt-update-dot', 'aria-hidden': true }) : null,
            ),
            h('span', { className: 'zt-nav-version', title: '禅道 AI 工作台版本' }, pluginVersion),
            updateState.text
              ? h(
                  'div',
                  { className: 'zt-update-pop zt-update-pop-' + (updateState.tone || 'info') },
                  h('span', { className: 'zt-update-pop-text' }, updateState.text),
                  h(
                    'button',
                    {
                      className: 'zt-update-pop-close',
                      type: 'button',
                      title: '关闭',
                      'aria-label': '关闭',
                      onClick: () => setUpdateState((prev) => Object.assign({}, prev, { text: '', available: '' })),
                    },
                    h(GlyphIcon, { name: 'close', size: 12 }),
                  ),
                )
              : null,
            assignMenuOpen ? renderAssignMenu() : null,
          ),
        ),
        showProjectPane
          ? h(
              'aside',
              { className: 'zt-pane zt-left', style: { width: layout.leftW } },
              h(
                'div',
                { className: 'zt-tree-filter-row' },
                searchOpen
                  ? h(
                      'div',
                      { className: 'zt-tree-search' },
                      h('span', { className: 'zt-tree-search-icon' }, h(GlyphIcon, { name: 'search', size: 16 })),
                      h('input', {
                        ref: searchInputRef,
                        className: 'zt-tree-search-input',
                        type: 'search',
                        placeholder: '搜索项目 / 迭代…',
                        value: filter,
                        onChange: (e) => setFilter(e.target.value),
                        onKeyDown: (e) => {
                          if (e.key === 'Escape') closeSearch();
                        },
                        'aria-label': '搜索项目 / 迭代',
                      }),
                      h(
                        'button',
                        { className: 'zt-icon-btn', title: '关闭搜索', 'aria-label': '关闭搜索', onClick: closeSearch },
                        h(GlyphIcon, { name: 'close', size: 16 }),
                      ),
                    )
                  : [
                      h('span', { key: 'label', className: 'zt-tree-filter-label' }, '显示进行中'),
                      h(
                        'div',
                        { key: 'actions', className: 'zt-tree-filter-actions' },
                        h(
                          'button',
                          {
                            className: 'zt-icon-btn',
                            title: '搜索项目 / 迭代',
                            'aria-label': '搜索项目 / 迭代',
                            onClick: () => setSearchOpen(true),
                          },
                          h(GlyphIcon, { name: 'search', size: 16 }),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-icon-btn' + (treeBusy ? ' zt-spinning' : ''),
                            title: treeBusy ? '刷新中…' : '刷新项目/迭代',
                            'aria-label': '刷新项目/迭代',
                            disabled: treeBusy,
                            onClick: refreshAll,
                          },
                          h(GlyphIcon, { name: 'refresh', size: 16 }),
                        ),
                        h(
                          'button',
                          {
                            className: 'zt-switch' + (showActiveOnly ? ' zt-switch-on' : ''),
                            type: 'button',
                            role: 'switch',
                            'aria-checked': showActiveOnly ? 'true' : 'false',
                            'aria-label': '只显示进行中的项目和迭代',
                            title: showActiveOnly ? '显示全部项目/迭代' : '只显示进行中的项目/迭代',
                            onClick: toggleShowActiveOnly,
                          },
                          h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                        ),
                      ),
                    ],
              ),
                !query && pinned.length
                  ? h(
                      'div',
                      { className: 'zt-pinned' },
                      h('div', { className: 'zt-pinned-head' }, '置顶'),
                      pinned.map((item) =>
                        h(
                          'div',
                          {
                            key: 'pin-' + item.executionId,
                            className:
                              'zt-tree-row zt-pinned-row' + (selection.executionId === item.executionId ? ' zt-active' : ''),
                            title: item.projectName ? item.projectName + ' / ' + item.executionName : item.executionName,
                            draggable: true,
                            onDragStart: (event) =>
                              onDragStart(event, {
                                type: 'execution',
                                id: item.executionId,
                                title: item.executionName,
                                projectId: item.projectId,
                                projectName: item.projectName,
                              }),
                            onClick: () =>
                              selectExecution(
                                { id: item.projectId, name: item.projectName },
                                { id: item.executionId, name: item.executionName },
                              ),
                          },
                          h('span', { className: 'zt-tree-icon zt-pinned-icon' }, h(GlyphIcon, { name: 'bookmark', size: 16 })),
                          h('span', { className: 'zt-name' }, item.executionName),
                          h(
                            'button',
                            {
                              className: 'zt-pinned-unpin',
                              type: 'button',
                              title: '取消置顶',
                              'aria-label': '取消置顶',
                              onClick: (event) => {
                                event.stopPropagation();
                                unpinExecution(item.executionId);
                              },
                            },
                            h(GlyphIcon, { name: 'close', size: 14 }),
                          ),
                        ),
                      ),
                    )
                  : null,
              h(
                'div',
                { className: 'zt-tree-head' },
                h(
                  'button',
                  {
                    className: 'zt-tree-head-btn' + (treeSort.key === 'name' ? ' zt-tree-head-active' : ''),
                    type: 'button',
                    title: treeSort.key === 'name' && treeSort.dir === -1 ? '按项目名称倒序' : '按项目名称正序',
                    onClick: () => toggleTreeSort('name'),
                  },
                  h('span', { className: 'zt-tree-head-label' }, '项目/迭代'),
                  treeSort.key === 'name'
                    ? h('span', { className: 'zt-tree-head-arrow' }, h(GlyphIcon, { name: treeSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                    : null,
                ),
                (() => {
                  const ids = visibleProjects.map(({ project }) => project.id);
                  const allOpen = ids.length > 0 && ids.every((id) => !!openProjects[id]);
                  return h(
                    'button',
                    {
                      className: 'zt-tree-head-btn zt-tree-head-toggle',
                      type: 'button',
                      title: allOpen ? '折叠全部项目' : '展开全部项目',
                      'aria-label': allOpen ? '折叠全部项目' : '展开全部项目',
                      disabled: Boolean(query),
                      onClick: toggleAllProjects,
                    },
                    h(GlyphIcon, { name: allOpen ? 'fold-vertical' : 'unfold-vertical', size: 16 }),
                  );
                })(),
                h(
                  'button',
                  {
                    className:
                      'zt-tree-head-btn zt-tree-head-status' + (treeSort.key === 'status' ? ' zt-tree-head-active' : ''),
                    type: 'button',
                    title: treeSort.key === 'status' && treeSort.dir === -1 ? '按项目状态倒序' : '按项目状态正序',
                    onClick: () => toggleTreeSort('status'),
                  },
                  h('span', { className: 'zt-tree-head-label' }, '状态'),
                  treeSort.key === 'status'
                    ? h('span', { className: 'zt-tree-head-arrow' }, h(GlyphIcon, { name: treeSort.dir === 1 ? 'arrow-up' : 'arrow-down', size: 16 }))
                    : null,
                ),
              ),
              h(
                'div',
                { className: 'zt-tree' },
                treeError ? h('div', { className: 'zt-empty' }, '加载失败：' + treeError) : null,
                !treeError && projects.length === 0
                  ? h('div', { className: 'zt-empty' }, showActiveOnly ? '暂无进行中的项目' : '暂无可见项目')
                  : null,
                !treeError && query && visibleProjects.length === 0
                  ? h('div', { className: 'zt-empty' }, '没有匹配的项目或迭代')
                  : null,
                !treeError && treeBusy ? h('div', { className: 'zt-tree-busy' }, '刷新中…') : null,
                visibleProjects.map(({ project, execs: execList }) => {
                  const open = query ? true : !!openProjects[project.id];
                  return h(
                    'div',
                    { key: 'p' + project.id, className: 'zt-tree-group' },
                    h(
                      'div',
                      {
                        className: 'zt-tree-row zt-tree-project' + (project.status === 'closed' ? ' zt-tree-closed' : ''),
                        draggable: true,
                        onDragStart: (e) => onDragStart(e, { type: 'project', id: project.id, title: project.name }),
                        onClick: () => toggleProject(project),
                        onContextMenu: (event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setTreeMenu({
                            type: 'project',
                            id: project.id,
                            name: project.name,
                            status: project.status,
                            x: Math.min(event.clientX, Math.max(8, window.innerWidth - 190)),
                            y: Math.min(event.clientY, Math.max(8, window.innerHeight - 170)),
                          });
                        },
                      },
                      h(
                        'span',
                        { className: 'zt-tree-icon' + (open ? ' zt-tree-icon-open' : '') },
                        projectEmojis[project.id]
                          ? h('span', { className: 'zt-tree-emoji', 'aria-hidden': true }, projectEmojis[project.id])
                          : h(
                              'span',
                              { className: 'zt-tree-icon-folder' },
                              h(GlyphIcon, { name: open ? 'folder-open' : 'folder', size: 16 }),
                            ),
                        h(
                          'span',
                          { className: 'zt-tree-icon-caret' },
                          h(GlyphIcon, { name: open ? 'chevron-down' : 'chevron-right', size: 16 }),
                        ),
                      ),
                      h('span', { className: 'zt-name', title: project.name }, project.name),
                      h('span', { className: 'zt-status' }, h(StatusDot, { status: project.status }), project.statusText || ''),
                    ),
                    h(
                      'div',
                      { className: 'zt-tree-children-wrap' + (open ? ' zt-tree-children-open' : '') },
                      h(
                        'div',
                        { className: 'zt-tree-children' },
                        execList.length === 0 && !query && execs[project.id]
                          ? h('div', { className: 'zt-empty zt-empty-sm' }, '暂无迭代')
                          : null,
                        execList.map((exec) =>
                            h(
                              'div',
                              {
                                key: 'e' + exec.id,
                                className:
                                  'zt-tree-row zt-tree-exec' +
                                  (selection.executionId === exec.id ? ' zt-active' : '') +
                                  (exec.status === 'closed' ? ' zt-tree-closed' : ''),
                                draggable: true,
                                onDragStart: (e) =>
                                  onDragStart(e, {
                                    type: 'execution',
                                    id: exec.id,
                                    title: exec.name,
                                    projectId: project.id,
                                    projectName: project.name,
                                  }),
                                onClick: () => selectExecution(project, exec),
                                onContextMenu: (event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setTreeMenu({
                                    type: 'execution',
                                    id: exec.id,
                                    name: exec.name,
                                    status: exec.status,
                                    x: Math.min(event.clientX, Math.max(8, window.innerWidth - 190)),
                                    y: Math.min(event.clientY, Math.max(8, window.innerHeight - 170)),
                                  });
                                },
                              },
                              h('span', { className: 'zt-name', title: exec.name }, exec.name),
                              h(
                                'button',
                                {
                                  className:
                                    'zt-tree-pin' + (pinned.some((item) => item.executionId === exec.id) ? ' zt-tree-pin-active' : ''),
                                  type: 'button',
                                  title: pinned.some((item) => item.executionId === exec.id) ? '取消置顶' : '置顶该迭代',
                                  'aria-label': pinned.some((item) => item.executionId === exec.id) ? '取消置顶' : '置顶该迭代',
                                  onClick: (event) => {
                                    event.stopPropagation();
                                    togglePinned(project, exec);
                                  },
                                },
                                h(GlyphIcon, { name: 'bookmark', size: 14 }),
                              ),
                              h('span', { className: 'zt-status' }, h(StatusDot, { status: exec.status }), exec.statusText || ''),
                            ),
                          ),
                        ),
                      ),
                  );
                }),
              ),
              h(
                'div',
                { className: 'zt-left-foot' },
                h(
                  'div',
                  { className: 'zt-foot-left' },
                  h('span', { className: 'zt-plugin-version', title: '禅道 AI 工作台版本' }, pluginVersion),
                  h(
                    'button',
                    {
                      className: 'zt-check-update' + (updateState.available ? ' zt-check-update-new' : ''),
                      type: 'button',
                      disabled: updateState.checking,
                      onClick: checkForUpdates,
                    },
                    updateState.checking ? '检查中…' : '检查更新',
                    updateState.available ? h('span', { className: 'zt-update-dot', 'aria-hidden': true }) : null,
                  ),
                ),
                h(
                  'div',
                  { className: 'zt-foot-right' },
                  h(
                    'button',
                    {
                      className: 'zt-icon-btn zt-settings-btn',
                      type: 'button',
                      title: '设置禅道账号与模型',
                      'aria-label': '设置',
                      onClick: openSettings,
                    },
                    h(GlyphIcon, { name: 'settings', size: 16 }),
                  ),
                  h(
                    'button',
                    {
                      className: 'zt-icon-btn zt-bell-btn',
                      type: 'button',
                      title: assignEvents.unread ? '指派提醒（' + assignEvents.unread + ' 条未读）' : '指派提醒',
                      'aria-label': '指派提醒',
                      onClick: () => setAssignMenuOpen((v) => !v),
                    },
                    h(GlyphIcon, { name: 'bell', size: 16 }),
                    assignEvents.unread ? h('span', { className: 'zt-bell-dot', 'aria-hidden': true }) : null,
                  ),
                ),
                updateState.text
                  ? h(
                      'div',
                      { className: 'zt-update-pop zt-update-pop-' + (updateState.tone || 'info'), ref: updatePopRef },
                      h('span', { className: 'zt-update-pop-text' }, updateState.text),
                      h(
                        'button',
                        {
                          className: 'zt-update-pop-close',
                          type: 'button',
                          title: '关闭',
                          'aria-label': '关闭',
                          onClick: () => setUpdateState((prev) => Object.assign({}, prev, { text: '', available: '' })),
                        },
                        h(GlyphIcon, { name: 'close', size: 12 }),
                      ),
                    )
                  : null,
              ),
            )
          : null,
        showProjectPane ? h('div', { className: 'zt-split', onMouseDown: (e) => startDrag('left', e) }) : null,
        h(
          'main',
          {
            className: 'zt-main' + (view === 'dashboard' || view === 'calendar' ? ' zt-main-dashboard' : view === 'team' ? ' zt-main-team' : view === 'stories' ? ' zt-main-stories' : view === 'bugs' ? ' zt-main-team' : view === 'iterations' ? ' zt-main-iterations' : ''),
            onDoubleClick: (event) => {
              if (view !== 'list' || !['story', 'bug', 'task'].includes(tab) || !selection.executionId) return;
              if (event.target.closest('tr, button, a, input, select, textarea, .zt-main-head, .zt-modal-dialog')) return;
              event.preventDefault();
              if (tab === 'task') openTaskModal(undefined, selection.executionId);
              else openItemModal(tab);
            },
            onContextMenu: (event) => {
              if (view !== 'list' || !['story', 'bug', 'task'].includes(tab) || !selection.executionId) return;
              if (event.target.closest('tr, button, a, input, select, textarea, .zt-main-head, .zt-modal-dialog')) return;
              event.preventDefault();
              setListMenu({
                kind: tab,
                x: Math.min(event.clientX, Math.max(8, window.innerWidth - 190)),
                y: Math.min(event.clientY, Math.max(8, window.innerHeight - 60)),
              });
            },
          },
          h('div', { className: 'zt-main-dragstrip', 'aria-hidden': true }),
          view === 'dashboard' ? h('div', { className: 'zt-dashboard' }, renderDashboard()) : null,
          view === 'calendar' ? h('div', { className: 'zt-dashboard' }, h('div', { className: 'zt-dash-inner' }, renderCalendarView())) : null,
          view === 'team' ? h('div', { className: 'zt-team-wrap' }, renderTeamTasks()) : null,
          view === 'stories' ? h('div', { className: 'zt-team-wrap' }, renderRequirements()) : null,
          view === 'bugs' ? h('div', { className: 'zt-team-wrap' }, renderBugs()) : null,
          view === 'iterations' ? h('div', { className: 'zt-team-wrap' }, renderIterations()) : null,
          h(
            'div',
            { className: 'zt-main-head' },
            renderTabs(
              ['story', 'task', 'bug', 'testtask', 'report'].map((key) => ({
                key,
                label: TAB_LABELS[key],
                count: TAB_COUNTS[key],
              })),
              tab,
              setTab,
            ),
            h(
              'div',
              { className: 'zt-main-actions' },
              renderJumpBack(() => {
                setSelection({ projectId: 0, projectName: '', executionId: 0, executionName: '' });
                setItems({ story: [], bug: [], task: [], testtask: [], report: [] });
              }),
              nativeMode && layoutSvc && typeof layoutSvc.selectPanel === 'function'
                ? h(
                    'button',
                    {
                      className: 'zt-chip-btn',
                      type: 'button',
                      title: '切到 DeepSeek 原生会话聊天',
                      onClick: () => layoutSvc.selectPanel('conversation'),
                    },
                    h(GlyphIcon, { name: 'chevron-right', size: 16 }),
                    '打开会话',
                  )
                : null,
              h(
                'div',
                {
                  className: 'zt-only-mine-switch',
                  title: onlyMine ? '关闭筛选：显示全部需求/BUG' : '只看指派给我的需求/BUG',
                  onClick: toggleOnlyMine,
                },
                h('span', { className: 'zt-only-mine-label' }, '只看我'),
                h(
                  'button',
                  {
                    className: 'zt-switch' + (onlyMine ? ' zt-switch-on' : ''),
                    type: 'button',
                    role: 'switch',
                    'aria-checked': onlyMine ? 'true' : 'false',
                    'aria-label': '只看我',
                    onClick: (e) => {
                      e.stopPropagation();
                      toggleOnlyMine();
                    },
                  },
                  h('span', { className: 'zt-switch-handle', 'aria-hidden': true }),
                ),
              ),
              h(
                'button',
                {
                  className: 'zt-icon-btn' + (loading ? ' zt-spinning' : ''),
                  title: loading ? '刷新中…（可再次点击重新刷新）' : selection.executionId ? '刷新当前列表（跳过缓存）' : '请先在左侧选择一个迭代',
                  'aria-label': '刷新当前列表',
                  type: 'button',
                  disabled: !selection.executionId,
                  onClick: () => {
                    if (!selection.executionId) return;
                    loadItems(selection.executionId, true, tab);
                  },
                },
                h(GlyphIcon, { name: 'refresh', size: 16 }),
              ),
            ),
          ),
          h(
            'div',
            { className: 'zt-table-wrap' },
            listError ? h('div', { className: 'zt-empty' }, '加载失败：' + listError) : null,
            !listError && !selection.executionId
              ? h(EmptyState, { icon: 'view-list', title: '暂未选择迭代' })
              : null,
            !listError && selection.executionId && !loading && list.length === 0
              ? h(EmptyState, {
                  icon: tab === 'bug' ? 'bug' : 'file',
                  title: onlyMine ? '暂无指派给我的' + TAB_LABELS[tab] : '暂无' + TAB_LABELS[tab],
                })
              : null,
            list.length
              ? h(
                  'table',
                  {
                    className: 'zt-table zt-table-' + tab + (colWidths ? ' zt-cols-fixed' : ''),
                    style: colWidths
                      ? {
                          // Resized columns keep their px widths, but the table
                          // still fills the pane: extra space is distributed
                          // instead of leaving a blank area on the right.
                          width: '100%',
                        }
                      : undefined,
                  },
                  colWidths
                    ? h(
                        'colgroup',
                        null,
                        visibleColumns.map((column) =>
                          h('col', {
                            key: column.key,
                            style: { width: (column.virtual ? colWidths[column.key] || (column.key === 'bugStatus' ? 86 : 72) : colWidths[column.key] || 80) + 'px' },
                          }),
                        ),
                      )
                    : null,
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      visibleColumns.map((column) => {
                        const active = sort.key === column.key;
                        if (!isCoreTab) {
                          return h(
                            'th',
                            {
                              key: column.key,
                              'data-col': column.key,
                              className: column.className + (active ? ' zt-th-sorted zt-th-sorted-' + sort.dir : ''),
                              'aria-sort': active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
                              title: '点击按「' + column.label + '」排序，拖动右边缘调整列宽',
                            },
                            h(
                              'button',
                              { className: 'zt-th-btn', type: 'button', onClick: () => toggleSort(column.key) },
                              h('span', { className: 'zt-th-label' }, column.label),
                              active
                                ? h(
                                    'span',
                                    { className: 'zt-sort', 'aria-hidden': true },
                                    h(GlyphIcon, { name: sort.dir === 'asc' ? 'arrow-up' : 'arrow-down', size: 16 }),
                                  )
                                : null,
                            ),
                            h('span', {
                              className: 'zt-col-resize',
                              title: '拖动调整列宽，双击恢复默认列宽',
                              onMouseDown: (e) => startColResize(e, column),
                              onDoubleClick: resetColWidths,
                            }),
                          );
                        }
                        if (column.virtual) {
                          return h(
                            'th',
                            {
                              key: column.key,
                              'data-col': column.key,
                              className: column.className + (active ? ' zt-th-sorted zt-th-sorted-' + sort.dir : ''),
                              'aria-sort': active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
                            },
                            h(
                              'button',
                              { className: 'zt-th-btn', type: 'button', onClick: () => toggleSort(column.key) },
                              h('span', { className: 'zt-th-label' }, column.label),
                              active
                                ? h(
                                    'span',
                                    { className: 'zt-sort', 'aria-hidden': true },
                                    h(GlyphIcon, { name: sort.dir === 'asc' ? 'arrow-up' : 'arrow-down', size: 16 }),
                                  )
                                : null,
                            ),
                            h('span', {
                              className: 'zt-col-resize',
                              title: '拖动调整列宽，双击恢复默认列宽与列顺序',
                              onMouseDown: (e) => startColResize(e, column),
                              onDoubleClick: resetColWidths,
                            }),
                          );
                        }
                        const hint =
                          dropHint.key === column.key
                            ? draggingCol && draggingCol !== column.key
                              ? ' zt-col-drop-' + dropHint.side
                              : ''
                            : '';
                        return h(
                          'th',
                          {
                            key: column.key,
                            'data-col': column.key,
                            className: column.className + (active ? ' zt-th-sorted zt-th-sorted-' + sort.dir : '') + hint + (draggingCol === column.key ? ' zt-col-dragging' : ''),
                            'aria-sort': active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
                            draggable: true,
                            onDragStart: (e) => {
                              setDraggingCol(column.key);
                              setDropHint({ key: '', side: '' });
                              e.dataTransfer.effectAllowed = 'move';
                              try {
                                e.dataTransfer.setData('text/plain', column.key);
                              } catch (error) {
                                /* older engines */
                              }
                            },
                            onDragOver: (e) => {
                              if (!draggingCol || draggingCol === column.key) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = 'move';
                              const rect = e.currentTarget.getBoundingClientRect();
                              const side = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                              if (dropHint.key !== column.key || dropHint.side !== side) setDropHint({ key: column.key, side });
                            },
                            onDragLeave: (e) => {
                              if (e.currentTarget === e.target) setDropHint({ key: '', side: '' });
                            },
                            onDrop: (e) => {
                              e.preventDefault();
                              const from = draggingCol || e.dataTransfer.getData('text/plain');
                              moveColumn(from, column.key, dropHint.side || 'before');
                              setDraggingCol('');
                              setDropHint({ key: '', side: '' });
                            },
                            onDragEnd: () => {
                              setDraggingCol('');
                              setDropHint({ key: '', side: '' });
                            },
                            title: active
                              ? sort.dir === 'asc' ? '当前升序，点击改为降序；拖动可调整列顺序' : '当前降序，点击改为升序；拖动可调整列顺序'
                              : '点击按「' + column.label + '」排序；拖动可调整列顺序',
                          },
                          h(
                            'button',
                            { className: 'zt-th-btn', type: 'button', onClick: () => toggleSort(column.key) },
                            h('span', { className: 'zt-th-label' }, column.label),
                            active
                              ? h(
                                  'span',
                                  { className: 'zt-sort', 'aria-hidden': true },
                                  h(GlyphIcon, { name: sort.dir === 'asc' ? 'arrow-up' : 'arrow-down', size: 16 }),
                                )
                              : null,
                          ),
                          h('span', {
                            className: 'zt-col-resize',
                            title: '拖动调整列宽，双击恢复默认列宽与列顺序',
                            onMouseDown: (e) => startColResize(e, column),
                            onDoubleClick: resetColWidths,
                          }),
                        );
                      }),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    sortedList.map((item) =>
                      h(
                        'tr',
                        {
                          key: item.type + item.id,
                          draggable: true,
                          onDragStart: (e) => onDragStart(e, { type: item.type, id: item.id, title: item.title }),
                        },
                        visibleColumns.map((column) => renderCell(item, column.key)),
                      ),
                    ),
                  ),
                )
              : null,
          ),
        ),
        nativeMode || floatChat ? null : layout.rightOpen ? h('div', { className: 'zt-split', onMouseDown: (e) => startDrag('right', e) }) : null,
        nativeMode
          ? null
          : layout.rightOpen || floatChat
          ? h(
              'aside',
              {
                className: 'zt-pane zt-right' + (floatChat ? ' zt-float-pane' : '') + (floatChat && !floatChatOpen ? ' zt-float-pane-hidden' : ''),
                style: floatChat
                  ? floatFabPos
                    ? (() => {
                        // 面板贴着被拖走的小助手，同时保证整块浮层不出屏幕
                        const paneW = Math.min(392, window.innerWidth - 48);
                        const paneH = Math.min(640, window.innerHeight - 44);
                        const right = clamp(floatFabPos.right, 12, Math.max(12, window.innerWidth - 12 - paneW));
                        const bottom = clamp(floatFabPos.bottom, 12, Math.max(12, window.innerHeight - 12 - paneH));
                        return { right: right + 'px', bottom: bottom + 'px', top: 'auto' };
                      })()
                    : undefined
                  : { width: layout.rightW },
              },
              h(
                'div',
                { className: 'zt-pane-head' },
                h(
                  'span',
                  { className: 'zt-pane-title' },
                  (conversations.find((c) => c.id === activeId) || {}).title || 'DeepSeek 会话',
                ),
                h(
                  'div',
                  { className: 'zt-head-actions' },
                  h(
                    'button',
                    {
                      className: 'zt-icon-btn',
                      title: '历史会话',
                      'aria-label': '历史会话',
                      onClick: () => setHistoryOpen((v) => !v),
                    },
                    h(GlyphIcon, { name: 'history', size: 16 }),
                  ),
                  h('button', { className: 'zt-icon-btn', title: '新建会话', 'aria-label': '新建会话', onClick: startNewConversation }, h(GlyphIcon, { name: 'new-chat', size: 16 })),
                  h(
                    'button',
                    {
                      className: 'zt-icon-btn',
                      title: floatChat ? '收起小助手' : '收起右栏',
                      'aria-label': floatChat ? '收起小助手' : '收起右栏',
                      onClick: () => {
                        if (floatChat) {
                          setFloatChatOpen(false);
                          return;
                        }
                        setLayout((l) => Object.assign({}, l, { rightOpen: false }));
                      },
                    },
                    h(GlyphIcon, { name: floatChat ? 'close' : 'chevron-right', size: 16 }),
                  ),
                ),
              ),
              historyOpen ? renderHistoryMenu() : null,
              h(
                'div',
                { className: 'zt-chat', ref: scrollRef },
                messages.length === 0
                  ? h(
                      'div',
                      { className: 'zt-chat-empty' },
                      h('div', { className: 'zt-chat-empty-title' }, '把左侧对象拖进来，或直接描述需求'),
                      h('div', { className: 'zt-suggestions' }, quickButtonNodes('zt-suggest-btn')),
                    )
                  : messages.map((msg) =>
                      h(
                        'div',
                        { key: msg.id, className: 'zt-msg zt-msg-' + msg.role },
                        msg.text
                          ? h(
                              'div',
                              { className: 'zt-bubble' + (msg.role === 'assistant' ? ' zt-markdown' : '') },
                              msg.role === 'assistant' ? renderMarkdown(msg.text) : msg.text,
                            )
                          : msg.role === 'assistant' && msg.cards.length === 0 && !busy
                            ? null
                            : null,
                        msg.role === 'user' && msg.images && msg.images.length
                          ? h(
                              'div',
                              { className: 'zt-msg-image-names' },
                              msg.images.map((image, index) =>
                                h('span', { key: index, className: 'zt-msg-image-name' }, '🖼 ' + (image.name || '图片')),
                              ),
                            )
                          : null,
                        msg.role === 'user' && msg.text
                          ? h(
                              'div',
                              { className: 'zt-msg-meta' },
                              msg.at ? h('span', { className: 'zt-msg-time' }, formatChatTime(msg.at)) : null,
                              h(
                                'button',
                                {
                                  className: 'zt-icon-btn zt-msg-action' + (copiedMsgId === msg.id ? ' zt-msg-copied' : ''),
                                  type: 'button',
                                  title: copiedMsgId === msg.id ? '已复制' : '复制',
                                  'aria-label': copiedMsgId === msg.id ? '已复制' : '复制',
                                  onClick: () => copyMessageText(msg.text, msg.id),
                                },
                                h(GlyphIcon, { name: 'copy', size: 16 }),
                              ),
                            )
                          : null,
                        msg.cards.map((card, index) =>
                          h(Card, {
                            key: msg.id + '-c' + index,
                            card,
                            baseUrl,
                            onAction: (action) => send('', action),
                            onCardEdit: (edit) => handleCardEdit(msg.id, index, edit),
                          }),
                        ),
                      ),
                    ),
                statusText ? h('div', { className: 'zt-typing' }, statusText) : null,
                busy && !statusText ? h('div', { className: 'zt-typing' }, '正在思考…') : null,
              ),
              h(
                'div',
                { className: 'zt-composer' + (dropActive ? ' zt-drop-active' : '') },
                h('div', {
                  className: 'zt-resize',
                  title: '拖动调整输入框高度（双击恢复默认）',
                  onMouseDown: startInputResize,
                  onDoubleClick: () => setInputH(DEFAULT_INPUT_H),
                }),
                contexts.length
                  ? h(
                      'div',
                      { className: 'zt-chips' },
                      contexts.map((item) =>
                        h(
                          'span',
                          { key: item.type + item.id, className: 'zt-chip', title: item.title },
                          h('span', { className: 'zt-chip-type' }, CONTEXT_LABEL[item.type] || item.type),
                          h('span', { className: 'zt-chip-text' }, '#' + item.id),
                          h(
                            'button',
                            { className: 'zt-chip-x', title: '移除', onClick: () => removeContext(item) },
                            h(GlyphIcon, { name: 'close', size: 16 }),
                          ),
                        ),
                      ),
                    )
                  : null,
                pendingImages.length
                  ? h(
                      'div',
                      { className: 'zt-image-chips' },
                      pendingImages.map((image, index) =>
                        h(
                          'div',
                          { key: index, className: 'zt-image-chip', title: image.name },
                          h('img', { src: image.preview, alt: image.name }),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'zt-image-chip-x',
                              title: '移除图片',
                              'aria-label': '移除图片',
                              onClick: () => removePendingImage(index),
                            },
                            h(GlyphIcon, { name: 'close', size: 12 }),
                          ),
                        ),
                      ),
                    )
                  : null,
                renderComposerMenu(),
                h(
                  'div',
                  { className: 'zt-composer-card' },
                  h(
                    'textarea',
                    {
                      className: 'zt-input',
                    rows: 3,
                    style: { height: inputH + 'px', resize: 'none' },
                    placeholder: 'Enter 发送，Shift + Enter 换行。/ 选择功能，@ 选择迭代',
                    value: input,
                    readOnly: recording,
                    onChange: (e) => {
                      setInput(e.target.value);
                      analyzeComposerInput(e.target.value);
                    },
                    onDragOver: (e) => {
                      e.preventDefault();
                      setDropActive(true);
                    },
                    onDragLeave: () => setDropActive(false),
                    onDrop,
                    onPaste: handleImagePaste,
                    onKeyDown: (e) => {
                      if (e.key === 'Escape' && composerMenu) {
                        e.preventDefault();
                        setComposerMenu(null);
                        return;
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        send(input, null);
                      }
                    },
                  }),
                  h(
                    'div',
                    { className: 'zt-composer-row' },
                    h(
                      'div',
                      { className: 'zt-composer-tools' },
                      h(
                        'button',
                        {
                          className: 'zt-tool-btn',
                          type: 'button',
                          title: '更多功能（输入 / 也可以打开）',
                          'aria-label': '更多功能',
                          onClick: toggleCommandsMenu,
                        },
                        h(GlyphIcon, { name: 'plus', size: 16 }),
                      ),
                      h(
                        'button',
                        {
                          className: 'zt-tool-btn',
                          type: 'button',
                          title: docBusy ? '正在读取文档…' : '上传需求文档（.md / .txt / .docx）',
                          'aria-label': '上传需求文档',
                          disabled: docBusy,
                          onClick: () => docInputRef.current && docInputRef.current.click(),
                        },
                        docBusy ? h('span', { className: 'zt-spinner' }) : h(GlyphIcon, { name: 'attach', size: 16 }),
                      ),
                      h('input', {
                        ref: docInputRef,
                        type: 'file',
                        accept: '.md,.markdown,.txt,.docx',
                        style: { display: 'none' },
                        onChange: onDocumentSelected,
                      }),
                    ),
                    h(
                      'div',
                      { className: 'zt-composer-actions' },
                      modelInfo.models.length
                        ? h(
                            'span',
                            { className: 'zt-model-wrap' },
                            h(
                              'select',
                              {
                                className: 'zt-model-chip',
                                value: modelInfo.current || modelInfo.models[0],
                                title: '选择对话模型',
                                'aria-label': '选择对话模型',
                                onChange: (event) => setChatModel(event.target.value),
                              },
                              modelInfo.models.map((model) =>
                                h('option', { key: model, value: model }, modelLabel(model)),
                              ),
                            ),
                            h(GlyphIcon, { name: 'chevron-down', size: 12 }),
                          )
                        : null,
                      h(
                        'button',
                        {
                          className: 'zt-tool-btn zt-mic-btn' + (recording ? ' zt-tool-recording' : ''),
                          type: 'button',
                          disabled: busy || transcribing || voiceStarting,
                          title: recording ? '停止录音' : transcribing ? '正在识别…' : '语音输入',
                          'aria-label': recording ? '停止录音' : '语音输入',
                          onClick: recording ? stopRecording : startRecording,
                        },
                        transcribing || voiceStarting
                          ? h('span', { className: 'zt-spinner' })
                          : h(GlyphIcon, { name: 'mic', size: 17 }),
                      ),
                      h(
                        'button',
                        {
                          className: 'zt-send' + (busy ? ' zt-send-busy' : ''),
                          disabled: busy || (!input.trim() && !contexts.length),
                          title: busy ? '生成中…' : '发送',
                          'aria-label': busy ? '生成中' : '发送',
                          onClick: () => send(input, null),
                        },
                        busy ? h('span', { className: 'zt-spinner' }) : h(GlyphIcon, { name: 'arrow-up', size: 16 }),
                      ),
                    ),
                  ),
                ),
              ),
            )
          : h(
              'div',
              { className: 'zt-rail zt-rail-right' },
              h(
                'button',
                {
                  className: 'zt-icon-btn',
                  title: '展开 DeepSeek 会话',
                  'aria-label': '展开 DeepSeek 会话',
                  onClick: () => setLayout((l) => Object.assign({}, l, { rightOpen: true })),
                },
                h(GlyphIcon, { name: 'chevron-left', size: 16 }),
              ),
            ),
        treeMenu
          ? [
              h('div', { key: 'tree-backdrop', className: 'zt-menu-backdrop', onClick: () => setTreeMenu(null) }),
              h(
                'div',
                { key: 'tree-menu', className: 'zt-context-menu', style: { left: treeMenu.x, top: treeMenu.y }, role: 'menu' },
                h('div', { className: 'zt-context-head' }, treeMenu.name),
                treeMenu.type === 'project'
                  ? [
                      h(
                        'button',
                        {
                          key: 'create-iteration',
                          type: 'button',
                          className: 'zt-context-item',
                          role: 'menuitem',
                          onClick: () => openIterationModal({ id: treeMenu.id, name: treeMenu.name }),
                        },
                        h(GlyphIcon, { name: 'plus', size: 14 }),
                        h('span', null, '创建迭代'),
                      ),
                      h(
                        'div',
                        { key: 'status-subwrap', className: 'zt-context-subwrap' },
                        h(
                          'button',
                          { type: 'button', className: 'zt-context-item', role: 'menuitem' },
                          h(GlyphIcon, { name: 'settings', size: 14 }),
                          h('span', null, '修改状态'),
                          h('span', { className: 'zt-context-caret' }, h(GlyphIcon, { name: 'chevron-right', size: 12 })),
                        ),
                        h('div', { className: 'zt-context-menu zt-context-sub', role: 'menu' }, treeStatusItems()),
                      ),
                      h(
                        'button',
                        {
                          key: 'custom-emoji',
                          type: 'button',
                          className: 'zt-context-item',
                          role: 'menuitem',
                          onClick: () => {
                            setTreeMenu(null);
                            setEmojiModal({
                              projectId: treeMenu.id,
                              projectName: treeMenu.name,
                              value: projectEmojis[treeMenu.id] || '',
                            });
                          },
                        },
                        h('span', { className: 'zt-context-emoji' }, projectEmojis[treeMenu.id] || '🙂'),
                        h('span', null, '自定义Emoji'),
                      ),
                    ]
                  : treeStatusItems(),
              ),
            ]
          : null,
        assignToast
          ? h(
              'div',
              { className: 'zt-assign-toast' },
              h(
                'div',
                { className: 'zt-assign-toast-head' },
                h('span', null, '新指派提醒'),
                h(
                  'button',
                  {
                    className: 'zt-icon-btn',
                    type: 'button',
                    title: '关闭提醒',
                    'aria-label': '关闭提醒',
                    onClick: () => setAssignToast(null),
                  },
                  h(GlyphIcon, { name: 'close', size: 16 }),
                ),
              ),
              h(
                'div',
                { className: 'zt-assign-toast-body' },
                [assignToast].filter(Boolean).map((event) =>
                  h(
                    'div',
                    { key: event.id, className: 'zt-assign-toast-row' },
                    h('span', { className: 'zt-assign-kind' }, assignmentKindLabel(event)),
                    h(
                      'a',
                      {
                        className: 'zt-assign-title',
                        href: assignmentUrl(event) || undefined,
                        target: '_blank',
                        rel: 'noreferrer noopener',
                        title: '在浏览器中打开禅道详情',
                        onClick: () => openAssignment(event),
                      },
                      event.title || '（无标题）',
                    ),
                    h('span', { className: 'zt-assign-meta' }, describeAssignment(event)),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'zt-assign-toast-actions' },
                h(
                  'button',
                  {
                    className: 'zt-chip-btn',
                    type: 'button',
                    onClick: () => {
                      setAssignMenuOpen(true);
                      setAssignToast(null);
                    },
                  },
                  '查看全部',
                ),
                h(
                  'button',
                  {
                    className: 'zt-chip-btn',
                    type: 'button',
                    onClick: () => {
                      markAssignmentsRead(null);
                      setAssignToast(null);
                    },
                  },
                  '全部已读',
                ),
              ),
            )
          : null,
        cellPopup,
        teamBlankPopup,
        calendarTaskPopup,
        calendarStatusPopup,
        taskDeleteDialog,
        teamBulkDeleteDialog,
        taskIterPickerDialog,
        actionError ? h('div', { className: 'zt-toast' }, actionError) : null,
        floatChat && !nativeMode
          ? h(
              'button',
              {
                className: 'zt-chat-fab' + (floatChatOpen ? ' zt-chat-fab-hidden' : '') + (floatFabPos ? ' zt-chat-fab-moved' : ''),
                type: 'button',
                title: '打开小助手（可拖动）',
                'aria-label': '打开小助手',
                draggable: false,
                onDragStart: (event) => event.preventDefault(),
                style: floatFabPos
                  ? {
                      right: clamp(floatFabPos.right, 8, Math.max(8, window.innerWidth - 94)) + 'px',
                      bottom: clamp(floatFabPos.bottom, 8, Math.max(8, window.innerHeight - 94)) + 'px',
                      left: 'auto',
                      top: 'auto',
                    }
                  : undefined,
                onMouseDown: (event) => {
                  if (event.button !== 0) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  const startX = event.clientX;
                  const startY = event.clientY;
                  const offsetX = startX - rect.left;
                  const offsetY = startY - rect.top;
                  let moved = false;
                  const move = (ev) => {
                    if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) moved = true;
                    if (!moved) return;
                    setFloatFabPos({
                      right: clamp(window.innerWidth - (ev.clientX - offsetX) - 86, 8, Math.max(8, window.innerWidth - 94)),
                      bottom: clamp(window.innerHeight - (ev.clientY - offsetY) - 86, 8, Math.max(8, window.innerHeight - 94)),
                    });
                  };
                  const up = () => {
                    window.removeEventListener('mousemove', move);
                    window.removeEventListener('mouseup', up);
                    document.body.style.userSelect = '';
                    if (moved) {
                      // 松手后才落盘，避免拖动过程中写爆 localStorage
                      setFloatFabPos((prev) => {
                        if (prev) {
                          try {
                            localStorage.setItem('dsh-zentao-float-fab-v1', JSON.stringify(prev));
                          } catch (error) {
                            /* ignore */
                          }
                        }
                        return prev;
                      });
                      return;
                    }
                    setFloatChatOpen(true);
                  };
                  document.body.style.userSelect = 'none';
                  window.addEventListener('mousemove', move);
                  window.addEventListener('mouseup', up);
                },
              },
              h('img', {
                className: 'zt-chat-fab-img',
                src: '/zentao/asset/assistant/nod.webp',
                alt: '',
                draggable: false,
                onError: (event) => {
                  event.currentTarget.style.display = 'none';
                },
              }),
              h(GlyphIcon, { name: 'new-chat', size: 20, className: 'zt-chat-fab-fallback' }),
            )
          : null,
      );
    }

    function actionLabel(action) {
      if (!action) return '';
      if (action.type === 'quick') return '开始流程：' + ({ story: '录入需求', bug: '录入 BUG', testcase: '生成测试用例', execution: '新增迭代', status: '修改状态', doc: '批量录入需求' }[action.value] || action.value);
      if (action.type === 'choice') return action.label || '选择：' + action.value;
      if (action.type === 'confirm') return '确认推送';
      return '';
    }

    function AutoTextarea(props) {
      const ref = useRef(null);
      const resize = () => {
        const el = ref.current;
        if (!el) return;
        // rows would floor scrollHeight at a multi-line box; measure one row.
        el.rows = 1;
        el.style.height = 'auto';
        el.style.height = Math.min(el.scrollHeight, 360) + 'px';
      };
      useEffect(resize, [props.value]);
      return h(
        'textarea',
        Object.assign({}, props, {
          ref,
          onInput: (event) => {
            if (props.onInput) props.onInput(event);
            resize();
          },
        }),
      );
    }

    // Draft / polished result cards are editable: every field commits on blur and
    // the edit travels with the next chat action so the host can push it.
    function EditablePromptCard(props) {
      const card = props.card;
      const data = card.data || {};
      const isBug = data.type === 'bug';
      const polished = card.kind === 'polish';
      const [values, setValues] = useState(() => ({
        title: String(data.title || ''),
        description: String(data.description || ''),
        acceptance: String(data.acceptance || ''),
        steps: String(data.steps || ''),
        expected: String(data.expected || ''),
      }));
      const commit = () => {
        if (props.onEdit) props.onEdit({ target: polished ? 'polished' : 'draft', values: Object.assign({}, values) });
      };
      const bind = (key) => ({
        value: values[key],
        onChange: (e) => setValues((prev) => Object.assign({}, prev, { [key]: e.target.value })),
        onBlur: commit,
      });
      const textarea = (key, label, rows, placeholder) =>
        h(
          'label',
          { className: 'zt-edit-field' },
          label ? h('span', { className: 'zt-edit-label' }, label) : null,
          h(AutoTextarea, Object.assign({ className: 'zt-edit-textarea', rows: rows || 3, placeholder: placeholder || '' }, bind(key))),
        );
      return h(
        'div',
        { className: 'zt-card' + (polished ? ' zt-card-primary' : '') },
        h(
          'div',
          { className: 'zt-card-head' },
          h('span', { className: 'zt-card-tag' }, polished ? '润色结果' : isBug ? 'BUG 草稿' : '需求草稿'),
          h('span', { className: 'zt-edit-hint' }, '可直接编辑'),
        ),
        h(
          'label',
          { className: 'zt-edit-field' },
          h('span', { className: 'zt-edit-label' }, '标题'),
          h('input', Object.assign({ className: 'zt-edit-title', type: 'text', placeholder: '标题' }, bind('title'))),
        ),
        textarea('description', '描述', 4, '需求/BUG 描述'),
        !isBug ? textarea('acceptance', '验收标准', 3, '可留空') : null,
        isBug ? textarea('steps', '重现步骤', 3, '重现步骤') : null,
        isBug ? textarea('expected', '期望结果', 2, '期望结果') : null,
        polished
          ? h(
              'div',
              { className: 'zt-card-meta' },
              h('span', null, '优先级建议：P' + (data.priority || 3)),
              h('span', null, '模块建议：' + (data.module || '未指定')),
            )
          : null,
      );
    }

    function EditableTestCasesCard(props) {
      const data = props.card.data || {};
      const [cases, setCases] = useState(() =>
        (data.cases || []).map((item) => ({
          title: String(item.title || ''),
          precondition: String(item.precondition || ''),
          steps: Array.isArray(item.steps) && item.steps.length ? item.steps.map((step) => ({ step: String(step.step || ''), expect: String(step.expect || '') })) : [{ step: '', expect: '' }],
          priority: Number(item.priority) || 3,
          direction: item.direction === 'negative' ? 'negative' : 'positive',
        })),
      );
      const commit = () => props.onEdit && props.onEdit({ target: 'cases', values: { cases } });
      const updateCase = (index, key, value) => setCases((prev) => prev.map((item, i) => (i === index ? Object.assign({}, item, { [key]: value }) : item)));
      const updateStep = (caseIndex, stepIndex, key, value) =>
        setCases((prev) =>
          prev.map((item, i) =>
            i !== caseIndex
              ? item
              : Object.assign({}, item, { steps: item.steps.map((step, j) => (j === stepIndex ? Object.assign({}, step, { [key]: value }) : step)) }),
          ),
        );
      return h(
        'div',
        { className: 'zt-card' },
        h('div', { className: 'zt-card-head' }, h('span', { className: 'zt-card-tag' }, '测试用例'), h('span', { className: 'zt-edit-hint' }, '可直接编辑')),
        cases.map((item, i) =>
          h(
            'div',
            { key: i, className: 'zt-case' },
            h('label', { className: 'zt-edit-field' }, h('span', { className: 'zt-edit-label' }, `用例 ${i + 1}`), h('input', { className: 'zt-edit-title', value: item.title, onChange: (e) => updateCase(i, 'title', e.target.value), onBlur: commit })),
            h('label', { className: 'zt-edit-field' }, h('span', { className: 'zt-edit-label' }, '前置条件'), h(AutoTextarea, { className: 'zt-edit-textarea', rows: 2, value: item.precondition, onChange: (e) => updateCase(i, 'precondition', e.target.value), onBlur: commit })),
            item.steps.map((step, j) =>
              h('div', { key: j, className: 'zt-case-edit-step' },
                h('span', { className: 'zt-edit-label' }, `步骤 ${j + 1}`),
                h(AutoTextarea, { className: 'zt-edit-textarea', rows: 2, value: step.step, onChange: (e) => updateStep(i, j, 'step', e.target.value), onBlur: commit }),
                h(AutoTextarea, { className: 'zt-edit-textarea', rows: 2, placeholder: '预期结果', value: step.expect, onChange: (e) => updateStep(i, j, 'expect', e.target.value), onBlur: commit }),
              ),
            ),
            h('label', { className: 'zt-edit-field' }, h('span', { className: 'zt-edit-label' }, '优先级'), h('select', { className: 'zt-select', value: item.priority, onChange: (e) => updateCase(i, 'priority', Number(e.target.value)), onBlur: commit }, [1, 2, 3, 4].map((value) => h('option', { key: value, value }, 'P' + value)))),
          ),
        ),
      );
    }

    // 任务计划卡：识别出来的字段可当场改，改完再推送
    function EditableTaskPlanCard(props) {
      const d = props.card.data || {};
      const members = Array.isArray(d.members) ? d.members : [];
      const targets = Array.isArray(d.targets) ? d.targets : [];
      const [tasks, setTasks] = useState(() =>
        (Array.isArray(d.tasks) ? d.tasks : []).map((item) => ({
          title: String(item.title || ''),
          assignedTo: String(item.assignedTo || ''),
          deadline: String(item.deadline || ''),
          priority: Number(item.priority) || 3,
        })),
      );
      const [executionId, setExecutionId] = useState(() => Number(d.executionId) || 0);
      const commit = (nextTasks, nextExecutionId) => {
        if (!props.onEdit) return;
        props.onEdit({
          target: 'task-plan',
          values: {
            executionId: Number(nextExecutionId || executionId) || 0,
            tasks: nextTasks || tasks,
          },
        });
      };
      const update = (index, key, value) => {
        const next = tasks.map((item, i) => (i === index ? Object.assign({}, item, { [key]: value }) : item));
        setTasks(next);
        commit(next, executionId);
      };
      return h(
        'div',
        { className: 'zt-card' },
        h(
          'div',
          { className: 'zt-card-head' },
          h('span', { className: 'zt-card-tag' }, '任务计划'),
          h('span', { className: 'zt-card-title' }, tasks.length + ' 个任务'),
          h('span', { className: 'zt-edit-hint' }, '可改'),
        ),
        targets.length
          ? h(
              'label',
              { className: 'zt-edit-field zt-plan-iter' },
              h('span', { className: 'zt-edit-label' }, '迭代'),
              h(
                'select',
                {
                  className: 'zt-select zt-plan-select',
                  value: String(executionId || ''),
                  onChange: (event) => {
                    const value = Number(event.target.value) || 0;
                    setExecutionId(value);
                    commit(tasks, value);
                  },
                },
                targets.map((item) =>
                  h(
                    'option',
                    { key: item.executionId, value: String(item.executionId) },
                    (item.projectName ? item.projectName + ' / ' : '') + item.executionName,
                  ),
                ),
              ),
            )
          : h('div', { className: 'zt-card-sub' }, '写入迭代：' + (d.executionName || '未指定')),
        tasks.map((task, index) =>
          h(
            'div',
            { key: index, className: 'zt-plan-row' },
            h('input', {
              className: 'zt-edit-title zt-plan-title',
              value: task.title,
              placeholder: '任务名称',
              onChange: (event) => update(index, 'title', event.target.value),
            }),
            members.length
              ? h(
                  'select',
                  {
                    className: 'zt-select zt-plan-select',
                    value: task.assignedTo,
                    onChange: (event) => update(index, 'assignedTo', event.target.value),
                  },
                  h('option', { value: '' }, '未指派'),
                  members.map((member) => h('option', { key: member.value, value: member.value }, member.label)),
                )
              : h('input', {
                  className: 'zt-select zt-plan-select',
                  value: task.assignedTo,
                  placeholder: '指派人账号',
                  onChange: (event) => update(index, 'assignedTo', event.target.value),
                }),
            h('input', {
              className: 'zt-plan-select zt-plan-date',
              type: 'date',
              value: task.deadline || '',
              onChange: (event) => update(index, 'deadline', event.target.value),
            }),
            h(
              'select',
              {
                className: 'zt-select zt-plan-select zt-plan-priority',
                value: String(task.priority),
                onChange: (event) => update(index, 'priority', Number(event.target.value)),
              },
              [1, 2, 3, 4].map((value) => h('option', { key: value, value: String(value) }, 'P' + value)),
            ),
          ),
        ),
      );
    }

    function Card(props) {
      const d = props.card.data || {};
      const onAction = props.onAction;
      const kind = props.card.kind;

      if (kind === 'draft' || kind === 'polish') {
        return h(EditablePromptCard, { card: props.card, onEdit: props.onCardEdit });
      }
      if (kind === 'choices') {
        return h(
          'div',
          { className: 'zt-choices' },
          (d.options || []).map((opt) =>
            h(
              'button',
              {
                key: opt.value,
                className: 'zt-choice' + (opt.tone === 'primary' ? ' zt-choice-primary' : ''),
                onClick: () => onAction({ type: 'choice', id: d.id, value: opt.value, label: opt.label }),
              },
              opt.label,
            ),
          ),
        );
      }
      if (kind === 'confirm') {
        return h(
          'div',
          { className: 'zt-card' },
          h('div', { className: 'zt-card-head' }, h('span', { className: 'zt-card-tag zt-card-tag-warn' }, '待写入字段')),
          h(ConfirmForm, { fields: d.fields || [], onSubmit: (values) => onAction({ type: 'confirm', values }) }),
        );
      }
      if (kind === 'testcases') {
        return h(EditableTestCasesCard, { card: props.card, onEdit: props.onCardEdit });
      }
      if (kind === 'result') {
        return h(
          'div',
          { className: 'zt-card zt-result' + (d.ok ? ' zt-result-ok' : ' zt-result-fail') },
          h('div', { className: 'zt-result-title' }, d.ok ? '✓ ' + (d.message || '操作成功') : '✕ ' + (d.message || '操作失败')),
          d.title
            ? h('div', { className: 'zt-result-sub' }, (d.kind === 'execution' ? '迭代' : d.kind === 'bug' ? 'BUG' : '需求') + '「' + d.title + '」')
            : null,
          d.url
            ? h(
                'a',
                { className: 'zt-result-link', href: props.baseUrl + d.url, target: '_blank', rel: 'noreferrer noopener' },
                '在禅道中打开',
              )
            : null,
        );
      }
      if (kind === 'doc-plan') {
        const items = Array.isArray(d.items) ? d.items : [];
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '文档批量录入'),
            h('span', { className: 'zt-card-title' }, (d.count || items.length) + ' 条需求'),
          ),
          h('div', { className: 'zt-card-sub' }, '来源：' + (d.name || '未命名文档') + (d.target ? ' · 写入「' + d.target.projectName + ' / ' + d.target.executionName + '」' : '')),
          h(
            'div',
            { className: 'zt-api-list' },
            items.slice(0, 8).map((item, index) =>
              h(
                'div',
                { key: index, className: 'zt-api-item' },
                h('span', { className: 'zt-api-id' }, String(index + 1) + '.'),
                h('span', { className: 'zt-api-name', title: item.title }, item.title || ''),
              ),
            ),
            items.length > 8 ? h('div', { className: 'zt-card-sub' }, '…还有 ' + (items.length - 8) + ' 条') : null,
          ),
        );
      }
      if (kind === 'doc-result') {
        const items = Array.isArray(d.items) ? d.items : [];
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '批量创建'),
            h('span', { className: 'zt-card-title' }, '成功 ' + (d.ok || 0) + ' / 共 ' + (d.count || items.length) + ' 条'),
          ),
          h(
            'div',
            { className: 'zt-api-list' },
            items.slice(0, 20).map((item, index) =>
              h(
                'div',
                { key: index, className: 'zt-api-item' },
                h('span', { className: 'zt-api-id' }, item.ok ? '✓' : '✕'),
                h('span', { className: 'zt-api-name', title: item.title }, item.title || ''),
                item.ok ? null : h('span', { className: 'zt-api-extra zt-doc-error' }, item.error || '失败'),
              ),
            ),
          ),
        );
      }
      if (kind === 'task-plan') {
        if (d.editable !== false) return h(EditableTaskPlanCard, { card: props.card, onEdit: props.onCardEdit });
        const tasks = Array.isArray(d.tasks) ? d.tasks : [];
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '任务计划'),
            h('span', { className: 'zt-card-title' }, tasks.length + ' 个任务'),
          ),
          h('div', { className: 'zt-card-sub' }, '写入迭代：' + (d.executionName || '未指定')),
          h(
            'div',
            { className: 'zt-api-list' },
            tasks.map((item, index) =>
              h(
                'div',
                { key: index, className: 'zt-api-item' },
                h('span', { className: 'zt-api-id' }, String(index + 1) + '.'),
                h('span', { className: 'zt-api-name', title: item.title }, item.title || ''),
                h(
                  'span',
                  { className: 'zt-api-extra' },
                  'P' + (item.priority || 3) + ' · ' + (item.assignedTo || '未指派') + ' · ' + (item.deadline || '无截止日期'),
                ),
              ),
            ),
          ),
        );
      }
      if (kind === 'task-result') {
        const items = Array.isArray(d.items) ? d.items : [];
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '任务创建'),
            h('span', { className: 'zt-card-title' }, '成功 ' + (d.okCount || 0) + ' / 共 ' + (d.total || items.length) + ' 条'),
          ),
          h('div', { className: 'zt-card-sub' }, '迭代：' + (d.executionName || '')),
          h(
            'div',
            { className: 'zt-api-list' },
            items.map((item, index) =>
              h(
                'div',
                { key: index, className: 'zt-api-item' },
                h('span', { className: 'zt-api-id' }, item.ok ? '✓' : '✕'),
                h('span', { className: 'zt-api-name', title: item.title }, item.title || ''),
                item.ok ? null : h('span', { className: 'zt-api-extra zt-doc-error' }, item.error || '失败'),
              ),
            ),
          ),
        );
      }
      if (kind === 'api-plan') {
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '接口计划'),
            h('span', { className: 'zt-card-title' }, d.summary || d.label || '查询'),
          ),
          h('div', { className: 'zt-api-meta' }, h('span', null, '方法'), h('code', null, d.method || 'GET')),
          h('div', { className: 'zt-api-meta' }, h('span', null, '接口'), h('code', { className: 'zt-api-code' }, d.path || '')),
          h('div', { className: 'zt-card-sub' }, '确认后才会执行查询，不会修改禅道数据。'),
        );
      }
      if (kind === 'api-result') {
        const items = Array.isArray(d.items) ? d.items : [];
        return h(
          'div',
          { className: 'zt-card' },
          h(
            'div',
            { className: 'zt-card-head' },
            h('span', { className: 'zt-card-tag' }, '查询结果'),
            h('span', { className: 'zt-card-title' }, (d.label || '结果') + ' · ' + (d.total || 0) + ' 条'),
          ),
          items.length
            ? h(
                'div',
                { className: 'zt-api-list' },
                items.map((item, index) =>
                  h(
                    'div',
                    { key: item.id || index, className: 'zt-api-item' },
                    h('span', { className: 'zt-api-id' }, '#' + (item.id === undefined ? '?' : item.id)),
                    h('span', { className: 'zt-api-name', title: item.label }, item.label || ''),
                    item.extra ? h('span', { className: 'zt-api-extra' }, item.extra) : null,
                  ),
                ),
              )
            : d.detail
              ? h('pre', { className: 'zt-api-detail' }, JSON.stringify(d.detail, null, 2).slice(0, 2000))
              : h('div', { className: 'zt-card-sub' }, '没有查到数据。'),
          h('div', { className: 'zt-api-path' }, d.path ? '/api.php/v1/' + d.path : ''),
        );
      }
      if (kind === 'status-plan') {
        return h(
          'div',
          { className: 'zt-card' },
          h('div', { className: 'zt-card-head' }, h('span', { className: 'zt-card-tag' }, '状态修改')),
          h('div', { className: 'zt-card-body' }, (CONTEXT_LABEL[d.target.type] || d.target.type) + '「' + d.target.name + '」：' + (d.from || '当前') + ' → ' + d.to),
        );
      }
      if (kind === 'status-options') {
        return h(
          'div',
          { className: 'zt-card' },
          h('div', { className: 'zt-card-head' }, h('span', { className: 'zt-card-tag zt-card-tag-warn' }, '状态不支持')),
          h('div', { className: 'zt-card-body' }, '对象「' + d.target.name + '」没有这个状态，请选择：'),
          h(
            'div',
            { className: 'zt-choices' },
            (d.options || []).map((opt) =>
              h('button', {
                key: opt.key,
                className: 'zt-choice',
                onClick: () => props.onAction({ type: 'choice', id: 'status', value: 'status:' + opt.key, label: opt.label }),
              }, opt.label),
            ),
          ),
        );
      }
      if (kind === 'story') {
        return h('div', { className: 'zt-card' }, h('div', { className: 'zt-card-body' }, '需求 #' + d.id + '「' + d.title + '」'));
      }
      return null;
    }

    function ConfirmForm(props) {
      const fields = props.fields;
      const initial = {};
      fields.forEach((f) => {
        initial[f.key] = f.value !== undefined && f.value !== null ? f.value : '';
      });
      const [values, setValues] = useState(initial);
      return h(
        'div',
        { className: 'zt-confirm' },
        fields.map((f) =>
          h(
            'div',
            { key: f.key, className: 'zt-field' },
            h('label', { className: 'zt-field-label' }, f.label),
            f.type === 'select'
              ? h(
                  'div',
                  { className: 'zt-select-wrap' },
                  h(
                    'select',
                    {
                      className: 'zt-select',
                      value: String(values[f.key]),
                      onChange: (e) => {
                        const raw = e.target.value;
                        const numeric = (f.options || []).every((o) => typeof o.value === 'number');
                        setValues((prev) => Object.assign({}, prev, { [f.key]: numeric ? Number(raw) : raw }));
                      },
                    },
                    (f.options || []).map((o) =>
                      h('option', { key: String(o.value), value: String(o.value) }, o.label),
                    ),
                  ),
                  h('span', { className: 'zt-select-caret' }, h(GlyphIcon, { name: 'chevron-down', size: 16 })),
                )
              : h('div', { className: 'zt-field-value' }, String(f.value === undefined || f.value === null ? '' : f.value)),
          ),
        ),
        h(
          'button',
          { className: 'zt-choice zt-choice-primary zt-confirm-btn', onClick: () => props.onSubmit(values) },
          '确认推送',
        ),
      );
    }

    const CSS = `/* ── TDesign token layer (scoped to the panel) ───────────────────────────────
   Values mirror tdesign-react@1.12.3 dist/tdesign.min.css (light:
   :root,:root[theme-mode=light]; dark: :root[theme-mode=dark]). Dark turns on
   with the DSH shell's own body[data-ds-dark-theme] attribute. */
.zt-root{
--td-brand-color:#0052d9;--td-brand-color-hover:#366ef4;--td-brand-color-focus:#d9e1ff;--td-brand-color-active:#003cab;--td-brand-color-disabled:#b5c7ff;--td-brand-color-light:#f2f3ff;--td-brand-color-light-hover:#d9e1ff;
--td-success-color:#2ba471;--td-success-color-hover:#56c08d;--td-success-color-focus:#c6f3d7;--td-success-color-disabled:#92dab2;--td-success-color-light:#e3f9e9;
--td-warning-color:#e37318;--td-warning-color-hover:#fa9550;--td-warning-color-focus:#ffd9c2;--td-warning-color-disabled:#ffb98c;--td-warning-color-light:#fff1e9;
--td-error-color:#d54941;--td-error-color-hover:#f6685d;--td-error-color-focus:#ffd8d2;--td-error-color-disabled:#ffb9b0;--td-error-color-light:#fff0ed;
--zt-ai-c-story:#8fa6b2;--zt-ai-c-bug:#c08a84;--zt-ai-c-task:#9caf94;--zt-iter-c0:#ff3b30;--zt-iter-c1:#ff9500;--zt-iter-c2:#ffcc00;--zt-iter-c3:#34c759;--zt-iter-c4:#00c7be;--zt-iter-c5:#30b0c7;--zt-iter-c6:#32ade6;--zt-iter-c7:#007aff;--zt-iter-c8:#5856d6;--zt-iter-c9:#af52de;--zt-iter-c10:#ff2d55;--zt-iter-c11:#a2845e;
--td-text-color-primary:rgba(0,0,0,.9);--td-text-color-secondary:rgba(0,0,0,.6);--td-text-color-placeholder:rgba(0,0,0,.4);--td-text-color-disabled:rgba(0,0,0,.26);--td-text-color-anti:#fff;--td-text-color-brand:#0052d9;
--td-bg-color-page:#eee;--td-bg-color-container:#fff;--td-bg-color-container-hover:#f3f3f3;--td-bg-color-container-active:#e8e8e8;
--td-bg-color-secondarycontainer:#f3f3f3;--td-bg-color-secondarycontainer-hover:#eee;
--td-bg-color-component:#e8e8e8;--td-bg-color-component-hover:#ddd;--td-bg-color-component-disabled:#eee;--td-bg-color-specialcomponent:#fff;
--td-border-level-1-color:#e8e8e8;--td-border-level-2-color:#ddd;--td-component-stroke:#e8e8e8;--td-component-border:#ddd;
--td-radius-small:2px;--td-radius-default:3px;--td-radius-medium:6px;--td-radius-large:9px;--td-radius-extraLarge:12px;
--td-shadow-1:0 1px 10px rgba(0,0,0,.05),0 4px 5px rgba(0,0,0,.08),0 2px 4px -1px rgba(0,0,0,.12);
--td-shadow-2:0 3px 14px 2px rgba(0,0,0,.05),0 8px 10px 1px rgba(0,0,0,.06),0 5px 5px -3px rgba(0,0,0,.1);
--td-font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;--td-font-family-code:ui-monospace,SFMono-Regular,Menlo,monospace;
--td-font-body-small:12px/20px var(--td-font-family);--td-font-body-medium:14px/22px var(--td-font-family);--td-font-title-small:600 14px/22px var(--td-font-family);--td-font-title-medium:600 16px/24px var(--td-font-family);--td-font-mark-small:600 12px/20px var(--td-font-family);
--td-comp-size-xs:24px;--td-comp-size-s:28px;--td-comp-size-m:32px;--td-comp-size-l:36px;--td-comp-size-xxl:48px;
--td-comp-paddingLR-s:8px;--td-comp-paddingLR-m:12px;--td-comp-paddingLR-l:16px;--td-comp-paddingTB-s:8px;--td-comp-paddingTB-m:12px;--td-comp-paddingTB-l:16px;
--td-comp-margin-xs:4px;--td-comp-margin-s:8px;--td-comp-margin-m:12px;--td-comp-margin-l:16px;--td-comp-margin-xl:20px;
--td-gray-color-1:#f3f3f3;--td-gray-color-2:#eee;--td-gray-color-3:#e8e8e8;--td-gray-color-8:#777;
--td-scrollbar-color:rgba(0,0,0,.1);--td-scrollbar-hover-color:rgba(0,0,0,.3);
}

body[data-ds-dark-theme] .zt-root .zt-main,body[data-ds-dark-theme] .zt-root .zt-table-wrap,body[data-ds-dark-theme] .zt-root .zt-table th{background:#242424}
body[data-ds-dark-theme] .zt-root{--zt-iter-c0:#ff453a;--zt-iter-c1:#ff9f0a;--zt-iter-c2:#ffd60a;--zt-iter-c3:#30d158;--zt-iter-c4:#63e6e2;--zt-iter-c5:#40c8e0;--zt-iter-c6:#64d2ff;--zt-iter-c7:#0a84ff;--zt-iter-c8:#5e5ce6;--zt-iter-c9:#bf5af2;--zt-iter-c10:#ff375f;--zt-iter-c11:#ac8e68;--zt-ai-c-story:#9db2bd;--zt-ai-c-bug:#c99a93;--zt-ai-c-task:#a8bc9f;--zt-card-bg:#1e2a3b;--zt-card-border:#33445c;--zt-card-primary-bg:#253549;
--td-brand-color:#4582e6;--td-brand-color-hover:#2667d4;--td-brand-color-focus:#173463;--td-brand-color-active:#699ef5;--td-brand-color-disabled:#143975;--td-brand-color-light:#1b2f51;--td-brand-color-light-hover:#173463;
--td-success-color:#059465;--td-success-color-hover:#0d7a55;--td-success-color-focus:#1a4230;--td-success-color-disabled:#17533d;--td-success-color-light:#193a2a;
--td-warning-color:#cf6e2d;--td-warning-color-hover:#a75d2b;--td-warning-color-focus:#582f21;--td-warning-color-disabled:#733c23;--td-warning-color-light:#4f2a1d;
--td-error-color:#c64751;--td-error-color-hover:#a03f46;--td-error-color-focus:#5e2a2d;--td-error-color-disabled:#703439;--td-error-color-light:#472324;
--td-text-color-primary:rgba(255,255,255,.9);--td-text-color-secondary:rgba(255,255,255,.55);--td-text-color-placeholder:rgba(255,255,255,.35);--td-text-color-disabled:rgba(255,255,255,.22);--td-text-color-anti:#fff;--td-text-color-brand:#4582e6;
--td-bg-color-page:#181818;--td-bg-color-container:#242424;--td-bg-color-container-hover:#2c2c2c;--td-bg-color-container-active:#5e5e5e;
--td-bg-color-secondarycontainer:#2c2c2c;--td-bg-color-secondarycontainer-hover:#393939;
--td-bg-color-component:#393939;--td-bg-color-component-hover:#4b4b4b;--td-bg-color-component-disabled:#2c2c2c;--td-bg-color-specialcomponent:transparent;
--td-border-level-1-color:#393939;--td-border-level-2-color:#5e5e5e;--td-component-stroke:#393939;--td-component-border:#5e5e5e;
--td-gray-color-1:#f3f3f3;--td-gray-color-2:#eee;--td-gray-color-3:#e8e8e8;--td-gray-color-8:#777;
--td-scrollbar-color:hsla(0,0%,100%,.1);--td-scrollbar-hover-color:hsla(0,0%,100%,.3);
}

.zt-root{position:relative;display:flex;flex-wrap:nowrap;width:100%;max-width:100%;height:100%;min-height:0;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);overflow:hidden;--zt-radius:5px;--zt-icon:var(--dsw-alias-menu-icon,var(--dsw-alias-label-secondary,#666));--zt-icon-muted:var(--dsw-alias-label-tertiary,#999);--zt-icon-strong:var(--dsw-alias-label-primary,#1a1a1a);--zt-icon-brand:var(--dsw-alias-link,var(--dsw-static-deepseek-500,#4176e6));--zt-card-bg:#eff5ff;--zt-card-border:#dbe7fb;--zt-card-primary-bg:#e2edfe;--zt-card-primary-border:var(--td-brand-color)}
.zt-boot{align-items:center;justify-content:center}
.zt-boot-hint{font:var(--td-font-body-small);color:var(--td-text-color-placeholder)}
.zt-root *,.zt-root *:before,.zt-root *:after{box-sizing:border-box}
.zt-pane{display:flex;flex:0 0 auto;flex-direction:column;min-width:0;min-height:0;overflow:hidden;background:var(--td-bg-color-container)}
.zt-root.zt-float-chat .zt-pane.zt-right.zt-float-pane{position:fixed;right:20px;bottom:88px;width:min(392px,calc(100vw - 48px));height:min(620px,calc(100vh - 150px));max-height:calc(100vh - 150px);z-index:70;border:1px solid var(--td-component-stroke);border-radius:16px;box-shadow:0 18px 46px rgba(0,0,0,.20);overflow:hidden;background:var(--td-bg-color-container)}
.zt-root.zt-float-chat .zt-pane.zt-right.zt-float-pane .zt-pane-head{border-top-left-radius:16px;border-top-right-radius:16px}
.zt-root.zt-float-chat .zt-pane.zt-right.zt-float-pane .zt-resize{display:none}
.zt-root.zt-float-chat .zt-pane.zt-right.zt-float-pane-hidden{display:none}
.zt-root.zt-float-chat-open .zt-pane.zt-right.zt-float-pane{top:auto;bottom:22px;height:min(640px,calc(100vh - 44px))}
.zt-chat-fab{position:fixed;right:18px;bottom:52px;width:86px;height:86px;padding:0;border:0;background:none;box-shadow:none;cursor:grab;touch-action:none;user-select:none;z-index:71;display:inline-flex;align-items:flex-end;justify-content:center;overflow:visible;transition:transform .16s}
.zt-chat-fab:active{cursor:grabbing}
.zt-chat-fab-moved{right:auto;bottom:auto}
.zt-chat-fab:hover{transform:translateY(-3px) scale(1.03)}
.zt-chat-fab:focus-visible{outline:none}
.zt-chat-fab:focus-visible .zt-chat-fab-img{filter:drop-shadow(0 0 0 rgba(0,0,0,0)) drop-shadow(0 8px 18px rgba(0,0,0,.28))}
.zt-chat-fab-hidden{display:none}
.zt-chat-fab-img{width:86px;height:86px;object-fit:contain;object-position:center bottom;filter:drop-shadow(0 8px 16px rgba(0,0,0,.28));transition:filter .16s}
.zt-chat-fab-fallback{color:var(--td-brand-color)}
.zt-chat-fab-img+.zt-chat-fab-fallback{display:none}
.zt-left{position:relative;background:var(--dsw-specific-sidebar-fill,var(--td-bg-color-secondarycontainer))}
.zt-nav{flex:0 0 52px;width:52px;display:flex;flex-direction:column;align-items:center;gap:3px;padding:10px 0 12px;background:linear-gradient(180deg,#2f7cf6,#245fd6);z-index:2;user-select:none;-webkit-app-region:no-drag}
.zt-under-lights .zt-nav{padding-top:57px}
.zt-nav-spacer{flex:0 0 60px;width:60px;height:60px}
.zt-nav-btn{width:44px;height:50px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;border:0;border-radius:11px;background:transparent;color:rgba(255,255,255,.86);font:500 10px/1 var(--td-font-family);cursor:pointer;transition:background-color .15s,color .15s}
.zt-nav-btn:hover{background:rgba(255,255,255,.16);color:#fff}
.zt-nav-btn-active,.zt-nav-btn-active:hover{background:#fff;color:var(--td-brand-color)}
.zt-nav-foot{margin-top:auto;display:flex;flex-direction:column;align-items:center;gap:2px;width:100%;padding:6px 0 2px;position:relative}
.zt-nav-mini{position:relative;width:34px;height:28px;display:flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:9px;background:transparent;color:rgba(255,255,255,.82);cursor:pointer;transition:background-color .15s,color .15s}
.zt-nav-mini:hover{background:rgba(255,255,255,.16);color:#fff}
.zt-nav-mini:disabled{opacity:.55;cursor:default}
.zt-nav-mini.zt-spinning svg{animation:zt-spin .9s linear infinite}
.zt-nav-mini .zt-bell-dot{top:4px;right:5px;box-shadow:0 0 0 1.5px var(--td-brand-color)}
.zt-nav-mini .zt-update-dot{position:absolute;top:4px;right:5px}
.zt-nav-version{font-size:9px;line-height:1;color:rgba(255,255,255,.55);letter-spacing:.2px;user-select:none}
.zt-nav-foot .zt-update-pop{left:calc(100% + 10px);right:auto;bottom:6px;width:250px}
.zt-nav-foot .zt-assign-menu{left:calc(100% + 10px);right:auto;bottom:6px;width:300px;max-width:calc(100vw - 100px)}
.zt-nav-collapse{height:46px;margin-top:32px}
body[data-ds-dark-theme] .zt-root .zt-nav{background:linear-gradient(180deg,#2f7cf6,#245fd6)}
body[data-ds-dark-theme] .zt-root .zt-nav-btn-active,body[data-ds-dark-theme] .zt-root .zt-nav-btn-active:hover{background:#fff;color:var(--td-brand-color)}
.zt-main{position:relative;flex:1 1 0;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;background:var(--td-bg-color-container);container-type:inline-size}
.zt-main-dragstrip{position:absolute;left:0;right:0;top:0;height:14px;z-index:6;-webkit-app-region:drag}
.zt-main:not(.zt-main-dashboard){padding-top:14px}
.zt-split{flex:0 0 8px;width:8px;cursor:col-resize;background:transparent;position:relative;z-index:2}
.zt-split:after{content:'';position:absolute;left:50%;top:0;bottom:0;width:1px;margin-left:-0.5px;background:var(--td-component-stroke)}
.zt-split:hover:after,.zt-split:active:after{background:var(--td-brand-color);width:2px;margin-left:-1px}
.zt-rail{flex:0 0 40px;width:40px;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 4px;background:var(--td-bg-color-container);user-select:none}
.zt-rail-left{border-right:1px solid var(--td-component-stroke)}
.zt-rail-right{border-left:1px solid var(--td-component-stroke)}
/* macOS overlay title bar: keep the collapsed rail clear of the traffic lights. */
.zt-mac .zt-rail{padding-top:0}
.zt-under-lights .zt-left .zt-pane-head{padding-left:var(--zt-pane-head-pad,16px)}
.zt-under-lights.zt-left-closed .zt-main-head{padding-left:var(--zt-main-head-pad,16px)}
/* DSH collapsed: all view headings share one shift. New views must use
   .zt-main-head .zt-tabs (tab headers) or .zt-team-title-wrap (view header)
   so they inherit this rule automatically. */
:is(html,body):has([data-sidebar-collapsed]) .zt-root{--zt-dsh-heading-shift:100px}
:is(html,body):has([data-sidebar-collapsed]) .zt-root .zt-tree-filter-label{margin-left:var(--zt-dsh-heading-shift,100px)}
:is(html,body):has([data-sidebar-collapsed]) .zt-root .zt-dash-title-wrap,
:is(html,body):has([data-sidebar-collapsed]) .zt-root .zt-main .zt-team-title-wrap,
/* 项目视图的 tab 行只有左树收起、它才真的落在信号灯底下时才需要位移；
   左树展开时它已在中间列里，再右移就是凭空的空白。 */
:is(html,body):has([data-sidebar-collapsed]) .zt-root.zt-left-closed .zt-main-head .zt-tabs{margin-left:var(--zt-dsh-heading-shift,100px)}
.zt-pane-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 8px 0 16px;border-bottom:1px solid var(--td-component-stroke);height:48px;min-height:48px;min-width:0;-webkit-app-region:drag}
.zt-pane-title{font:var(--td-font-title-small);color:var(--td-text-color-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;transition:max-width .22s cubic-bezier(.4,0,.2,1),opacity .12s linear}
.zt-head-actions{display:flex;align-items:center;gap:4px;margin-left:auto;-webkit-app-region:no-drag}
.zt-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:0 0 auto;border:0;background:transparent;color:var(--zt-icon);cursor:pointer;padding:0;border-radius:var(--zt-radius);transition:background-color .2s linear,color .2s linear}
.zt-icon-btn:hover:not(:disabled){background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-icon-btn:active:not(:disabled){background:var(--td-bg-color-container-active)}
.zt-icon-btn:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:0}
.zt-icon-btn:disabled{color:var(--td-text-color-disabled);cursor:not-allowed}
.zt-icon-btn.zt-spinning svg{animation:zt-spin .9s linear infinite}
@keyframes zt-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.zt-icon-btn.zt-spinning svg{animation:none}}
.zt-tree-filter-row{display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid var(--td-component-stroke);flex:0 0 auto;-webkit-app-region:drag}
.zt-tree-filter-row button,.zt-tree-filter-row input{-webkit-app-region:no-drag}
.zt-tree-filter-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--td-font-body-small);color:var(--td-text-color-secondary)}
.zt-tree-filter-actions{display:flex;align-items:center;gap:4px;flex:0 0 auto}
.zt-tree-search{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0;-webkit-app-region:no-drag}
.zt-tree-search-icon{display:flex;flex:0 0 auto;color:var(--zt-icon)}
.zt-tree-search-input{flex:1 1 auto;min-width:0;height:24px;border:0;background:transparent;color:var(--td-text-color-primary);font:var(--td-font-body-medium);outline:none;padding:0}
.zt-tree-search-input::placeholder{color:var(--td-text-color-placeholder)}
.zt-tree-search-input::-webkit-search-cancel-button,.zt-tree-search-input::-webkit-search-decoration{-webkit-appearance:none;appearance:none}
.zt-setting-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 0;border-top:1px solid var(--td-component-border)}
.zt-setting-copy{min-width:0}
.zt-setting-label{font:var(--td-font-body-medium);font-weight:500;color:var(--td-text-color-primary)}
.zt-setting-desc{margin-top:3px;font-size:12px;line-height:1.5;color:var(--td-text-color-secondary)}
.zt-switch{position:relative;display:inline-flex;align-items:center;height:20px;min-width:32px;flex:0 0 auto;padding:0;border:0;border-radius:var(--td-radius-round,999px);background:var(--td-bg-color-component);cursor:pointer;transition:background-color .2s cubic-bezier(.38,0,.24,1)}
.zt-switch:hover{background:var(--td-bg-color-component-hover)}
.zt-switch-handle{position:absolute;left:4px;top:4px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:var(--td-shadow-1);transition:left .2s cubic-bezier(.38,0,.24,1)}
.zt-switch-on{background:var(--td-brand-color)}
.zt-switch-on:hover{background:var(--td-brand-color-hover)}
.zt-switch-on .zt-switch-handle{left:calc(100% - 16px)}
.zt-switch:active .zt-switch-handle{width:16px}
.zt-switch:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:2px}
.zt-tree{overflow:auto;flex:1;min-width:0;padding:8px;scrollbar-width:thin}
.zt-tree-busy{font-size:12px;line-height:20px;color:var(--td-text-color-secondary);padding:4px 8px}
.zt-tree{padding:6px 8px 10px}
.zt-left-foot{position:relative;flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 10px 6px;border-top:1px solid var(--td-component-stroke)}
.zt-left-foot{display:none}
.zt-foot-left,.zt-foot-right{display:flex;align-items:center;gap:8px;flex:0 0 auto;min-width:0}
.zt-plugin-version{flex:0 0 auto;min-width:0;padding:4px 0;font-size:11px;line-height:16px;color:var(--td-text-color-placeholder);user-select:none}
.zt-pinned{padding:0 0 6px;margin:0 0 6px;border-bottom:1px solid var(--td-component-stroke)}
.zt-pinned-head{display:flex;align-items:center;height:28px;padding:0 16px;color:var(--td-text-color-placeholder);font-size:12px;line-height:20px}
.zt-pinned-row{padding-left:16px}
.zt-pinned-icon{color:var(--td-brand-color)}
.zt-pinned-unpin{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin-right:2px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--td-text-color-placeholder);cursor:pointer;opacity:0;transition:opacity .15s,color .15s,background-color .15s}
.zt-pinned-row:hover .zt-pinned-unpin{opacity:1}
.zt-pinned-unpin:hover{background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-tree-pin{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-left:2px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--td-text-color-placeholder);cursor:pointer;opacity:0;flex:0 0 auto;transition:opacity .15s,color .15s,background-color .15s}
.zt-tree-row:hover .zt-tree-pin{opacity:1}
.zt-tree-pin:hover{background:var(--td-bg-color-container-hover);color:var(--td-brand-color)}
.zt-tree-pin-active{opacity:1;color:var(--td-brand-color)}
.zt-tree-head{display:flex;align-items:center;gap:8px;flex:0 0 auto;height:28px;padding:0 16px;color:var(--td-text-color-placeholder);font-size:12px;line-height:20px}
.zt-tree-head-btn{display:inline-flex;align-items:center;gap:4px;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.zt-tree-head-btn:hover{color:var(--td-text-color-primary)}
.zt-tree-head-active{color:var(--td-text-color-secondary)}
.zt-tree-head-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-tree-head-arrow{display:inline-flex;color:var(--zt-icon-brand)}
.zt-tree-head-btn:first-child{margin-right:auto}
.zt-tree-head-toggle{flex:0 0 auto;padding:0 4px;color:var(--td-text-color-placeholder)}
.zt-tree-head-toggle:hover{color:var(--td-text-color-primary)}
.zt-tree-head-toggle:disabled{opacity:.45;cursor:default}
.zt-tree-head-status{margin-left:4px;min-width:62px;justify-content:flex-end}
.zt-tree-row{display:flex;align-items:center;gap:8px;height:34px;padding:0 8px;border-radius:6px;cursor:pointer;user-select:none;min-width:0;overflow:hidden;transition:background-color .12s linear}
.zt-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.zt-tree-project{font-weight:500}
.zt-tree-project .zt-name{color:var(--td-text-color-primary)}
.zt-tree-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 18px;width:18px;height:18px;color:var(--zt-icon)}
.zt-tree-icon-open{color:var(--zt-icon-brand)}
.zt-tree-icon-folder{display:inline-flex;align-items:center;justify-content:center}
.zt-tree-icon-caret{display:none;align-items:center;justify-content:center;color:var(--zt-icon)}
.zt-tree-project:hover .zt-tree-icon-folder{display:none}
.zt-tree-project:hover .zt-tree-emoji{display:none}
.zt-tree-emoji{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;font-size:15px;line-height:18px}
.zt-context-emoji{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;font-size:13px;line-height:14px}
.zt-emoji-grid{display:grid;grid-template-columns:repeat(8,1fr);gap:6px}
.zt-emoji-option{height:32px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);font-size:17px;line-height:30px;cursor:pointer}
.zt-emoji-option:hover{border-color:var(--td-brand-color);background:var(--td-bg-color-container-hover)}
.zt-emoji-option-active{border-color:var(--td-brand-color);background:var(--td-brand-color-light)}
.zt-link-btn{align-self:flex-start;padding:0;border:0;background:transparent;color:var(--td-text-color-brand);font-size:12px;cursor:pointer}
.zt-link-btn:hover{text-decoration:underline}
.zt-link-btn:disabled{color:var(--td-text-color-placeholder);cursor:default;text-decoration:none}
.zt-field-extra{display:flex;align-items:center;gap:10px;margin-top:6px}
.zt-field-hint{font-size:11px;line-height:16px;color:var(--td-text-color-placeholder)}
.zt-tree-project:hover .zt-tree-icon-caret{display:inline-flex}
.zt-tree-children-wrap{display:grid;grid-template-rows:0fr;transition:grid-template-rows .22s cubic-bezier(.4,0,.2,1)}
.zt-tree-children-wrap.zt-tree-children-open{grid-template-rows:1fr}
.zt-tree-children{display:flex;flex-direction:column;gap:1px;margin:0;padding-left:26px;overflow:hidden;min-height:0;opacity:0;transition:opacity .18s ease}
.zt-tree-children-wrap.zt-tree-children-open .zt-tree-children{opacity:1}
.zt-tree-children .zt-empty{padding:4px 4px 4px 8px;text-align:left}
.zt-tree-exec{height:32px;font-weight:400}
.zt-tree-exec .zt-name{color:var(--td-text-color-secondary)}
.zt-tree-exec:hover .zt-name{color:var(--td-text-color-primary)}
.zt-tree-exec.zt-active{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.1))}
.zt-tree-exec.zt-active .zt-name{color:var(--td-text-color-primary);font-weight:500}
.zt-tree-exec.zt-active .zt-status{color:var(--td-text-color-secondary)}
.zt-tree-closed .zt-name{color:var(--td-text-color-placeholder)}
.zt-tree-closed .zt-tree-icon{opacity:.75}
.zt-name{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--td-font-body-medium)}
.zt-status{flex:0 0 auto;display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:62px;font-size:12px;line-height:20px;color:var(--td-text-color-placeholder);white-space:nowrap}
.zt-dot{width:6px;height:6px;border-radius:50%;display:inline-block;flex:0 0 auto;background:var(--dsw-alias-state-idle-primary,var(--td-text-color-disabled))}
.zt-dot-success{background:var(--dsw-alias-state-success-primary,var(--td-success-color))}
.zt-dot-warn{background:var(--dsw-alias-state-warn-primary,var(--td-warning-color))}
.zt-dot-error{background:var(--dsw-alias-state-error-primary,var(--td-error-color))}
.zt-empty{padding:16px;color:var(--td-text-color-placeholder);text-align:center;font:var(--td-font-body-medium)}
.zt-empty-sm{padding:4px 8px;text-align:left;font:var(--td-font-body-small)}
.zt-main-head{display:flex;align-items:flex-end;justify-content:space-between;gap:8px;padding:0 16px;border-bottom:1px solid var(--td-component-stroke);min-height:48px;min-width:0;overflow:hidden;-webkit-app-region:drag}
.zt-tabs{display:flex;align-items:stretch;gap:0;flex:1 1 auto;min-width:0;align-self:stretch;-webkit-app-region:no-drag;overflow-x:auto;scrollbar-width:none}
.zt-tabs::-webkit-scrollbar{display:none}
.zt-tab{position:relative;display:inline-flex;align-items:center;gap:6px;height:48px;padding:0 16px;border:0;background:transparent;color:var(--td-text-color-secondary);cursor:pointer;font:var(--td-font-body-medium);white-space:nowrap;transition:background-color .2s linear}
.zt-tab:hover{background:var(--td-bg-color-container-hover)}
.zt-tab:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--td-brand-color-focus)}
.zt-tab-active{color:var(--td-brand-color);text-shadow:0 0 .3px currentcolor}
.zt-tab-active:after{content:'';position:absolute;left:12px;right:12px;bottom:0;height:3px;border-radius:var(--td-radius-small) var(--td-radius-small) 0 0;background:var(--td-brand-color)}
.zt-count{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:var(--zt-radius);background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-secondary);font:var(--td-font-body-small);font-size:12px;line-height:18px}
.zt-tab-active .zt-count{background:var(--td-brand-color-light);color:var(--td-brand-color)}
.zt-main-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0;flex:0 0 auto;padding:8px 0;margin-left:auto;-webkit-app-region:no-drag}
.zt-view-switch{display:inline-flex;align-items:center;flex:0 0 auto;gap:2px;padding:2px;border:1px solid var(--td-border-level-2-color);border-radius:var(--td-radius-round,999px);background:var(--td-bg-color-container);-webkit-app-region:no-drag}
.zt-view-btn{height:24px;padding:0 10px;border:0;border-radius:var(--td-radius-round,999px);background:transparent;color:var(--td-text-color-secondary);cursor:pointer;font-size:12px;line-height:24px;white-space:nowrap;transition:background-color .15s,color .15s}
.zt-view-btn:hover{color:var(--td-text-color-primary)}
.zt-view-btn-active{background:var(--td-brand-color-light);color:var(--td-text-color-brand);font-weight:500}
.zt-main-dashboard .zt-main-head,.zt-main-dashboard .zt-table-wrap{display:none}
.zt-main-team .zt-main-head,.zt-main-team .zt-table-wrap,.zt-main-stories .zt-main-head,.zt-main-stories .zt-table-wrap,.zt-main-iterations .zt-main-head,.zt-main-iterations .zt-table-wrap{display:none}
.zt-main-team,.zt-main-stories,.zt-main-iterations{overflow:hidden}
.zt-req-heading{display:flex;align-items:center;gap:10px;min-width:0;padding:0;min-height:48px}
.zt-req-title{font-size:16px;font-weight:600;line-height:22px;color:var(--td-text-color-primary);white-space:nowrap}
.zt-req-count{font-size:12px;line-height:18px;color:var(--td-text-color-placeholder);white-space:nowrap}
.zt-req-card{width:220px;flex:0 1 220px}
.zt-req-table,.zt-table.zt-req-table,.zt-table.zt-table-team.zt-req-table{min-width:760px;table-layout:fixed}
.zt-iter-table,.zt-table.zt-iter-table,.zt-table.zt-table-team.zt-iter-table{min-width:1120px;table-layout:fixed}
.zt-iter-table td{vertical-align:middle}
.zt-iter-name-wrap{display:flex;align-items:center;gap:6px;min-width:0}
.zt-iter-col-status{width:6%;white-space:nowrap}
.zt-iter-col-status .zt-iter-status-btn{max-width:100%;min-width:0}
.zt-iter-col-status .zt-tag,.zt-bug-col-status .zt-tag,.zt-team-col-status .zt-tag{max-width:100%;overflow:hidden;text-overflow:ellipsis;vertical-align:middle}
.zt-bug-col-status .zt-cell-action,.zt-team-col-status .zt-cell-action{max-width:100%;min-width:0}
.zt-iter-col-id{font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--td-text-color-secondary)}
.zt-iter-name-wrap a{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--td-text-color-primary);text-decoration:none}
.zt-iter-name-wrap a:hover{color:var(--td-brand-color);text-decoration:none}
.zt-iter-name-wrap .zt-tag{flex:0 0 auto;font-size:10px;padding:1px 5px}
.zt-iter-col-name{width:18%}
.zt-iter-col-delayed{width:6%;text-align:center}
.zt-iter-col-date{width:9.5%;white-space:nowrap;color:var(--td-text-color-secondary)}
.zt-iter-date-btn{padding:2px 6px;border:1px solid transparent;border-radius:6px;background:none;font:inherit;color:inherit;cursor:pointer;font-variant-numeric:tabular-nums}
.zt-iter-date-btn:hover{border-color:var(--td-component-stroke);color:var(--td-text-color-primary)}
.zt-iter-date-btn:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-req-date-form{display:flex;flex-direction:column;gap:8px;padding:6px 10px 10px}
.zt-req-date-row{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--td-text-color-secondary)}
.zt-req-date-label{flex:0 0 28px}
.zt-req-date-input{flex:1 1 auto;min-width:0;height:28px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:inherit}
.zt-req-date-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}
.zt-iter-col-project{width:9%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--td-text-color-secondary)}
.zt-iter-col-count{width:7%;text-align:center;white-space:nowrap;font-variant-numeric:tabular-nums}
.zt-iter-count-link{font:inherit;font-variant-numeric:tabular-nums;color:var(--td-text-color-primary);background:none;border:0;padding:0 4px;border-radius:4px;cursor:pointer;text-decoration:none;line-height:inherit}
.zt-iter-count-link:hover{color:var(--td-brand-color);background:var(--td-bg-color-container-hover);text-decoration:underline}
.zt-iter-count-link:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-iter-delayed-tag{display:inline-flex;align-items:center;justify-content:center;height:20px;padding:0 6px;border-radius:4px;background:#e34d59;color:#fff;font-size:12px;line-height:1;white-space:nowrap}
.zt-iter-dash{color:var(--td-text-color-placeholder)}
.zt-iter-cards{display:flex;flex-wrap:wrap;justify-content:flex-start;gap:12px;align-items:stretch}
.zt-iter-card{flex:0 1 320px;width:320px;max-width:100%;cursor:pointer;text-align:left}
.zt-iter-card .zt-team-card-metrics{justify-content:flex-start;align-items:flex-start}
.zt-iter-card .zt-team-card-metric{align-items:flex-start;justify-content:flex-end;text-align:left;flex:0 1 auto}
.zt-iter-card-active{border-color:var(--td-brand-color);background:var(--td-brand-color-light)}
.zt-iter-bulk{padding-top:7px;padding-bottom:7px}
.zt-req-table .zt-req-col-name{min-width:0}
.zt-req-table .zt-req-col-id{white-space:nowrap;color:var(--td-text-color-secondary)}
.zt-req-table td{vertical-align:middle}
.zt-req-table td.zt-req-col-name a{display:block;color:var(--td-text-color-primary);line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-req-table td.zt-req-col-name a:hover{color:var(--td-brand-color)}
.zt-req-table tr.zt-req-row-selected{background:var(--td-brand-color-light)}
.zt-req-cell-btn{max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:middle}
.zt-req-bulk .zt-team-bulk-select{min-width:112px}
.zt-req-popup-task{display:flex;align-items:baseline;gap:6px;padding:4px 8px 6px;font-size:12px;line-height:18px;color:var(--td-text-color-primary);min-width:0}
.zt-req-popup-id{flex:0 0 auto;color:var(--td-text-color-placeholder);font-variant-numeric:tabular-nums}
.zt-req-popup-title{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-popup.zt-req-popup{max-height:min(720px,calc(100vh - 16px));overflow-y:auto}
.zt-req-iters{display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:18px;color:var(--td-text-color-secondary);white-space:normal;word-break:break-word}
.zt-req-iter{display:flex;align-items:center;gap:6px;min-width:0}
.zt-req-iter-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-iter-status-btn{display:inline-flex;padding:0;border:0;background:none;font:inherit;cursor:pointer;border-radius:6px}
.zt-iter-status-btn:hover .zt-tag{box-shadow:0 0 0 2px color-mix(in srgb,var(--td-brand-color) 22%,transparent)}
.zt-iter-status-btn:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:2px}
.zt-team-wrap{flex:1;min-height:0;display:flex;flex-direction:column;background:var(--td-bg-color-container);overflow:hidden}
.zt-team{flex:1;min-height:0;display:flex;flex-direction:column;padding:0;gap:0;min-width:0}
.zt-team-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;flex:0 0 auto;padding:0 16px 6px;border-bottom:1px solid var(--td-component-stroke);-webkit-app-region:drag}
.zt-team-head .zt-tabs,.zt-team-head .zt-team-actions,.zt-team-head button,.zt-team-head select,.zt-team-head a{-webkit-app-region:no-drag}
.zt-team-title-wrap{display:flex;align-items:stretch;min-width:0}
.zt-team-back{align-self:center;margin-left:12px;white-space:nowrap}
.zt-table.zt-table-team.zt-bug-table{min-width:0}
.zt-bug-col-exec{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-bug-col-resolved{white-space:nowrap;font-variant-numeric:tabular-nums}
.zt-team-col-deadline{white-space:nowrap;font-variant-numeric:tabular-nums}
.zt-bug-range-label{min-width:auto;margin-left:4px}
.zt-bug-range-sep{color:var(--td-text-color-placeholder)}
.zt-bug-date{width:136px}
.zt-bug-search{width:200px;flex:1 1 160px;min-width:140px}
.zt-team-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto;margin-left:auto}
.zt-team-export{height:30px;padding:0 14px;font-size:12px}
.zt-team-new{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 12px;font-size:12px;white-space:nowrap}
.zt-team-new svg{flex:0 0 auto}
.zt-team-filters{display:flex;align-items:center;flex-wrap:wrap;gap:8px;flex:0 0 auto;margin:0;padding:10px 16px;border:0;border-bottom:1px solid var(--td-component-stroke);border-radius:0;background:transparent}
.zt-team-filter-label{min-width:84px;font-size:12px;line-height:18px;color:var(--td-text-color-secondary);white-space:nowrap}
.zt-team-input{box-sizing:border-box;height:30px;min-height:30px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font-size:12px;line-height:28px;outline:none}
.zt-team-input:focus{border-color:var(--td-brand-color)}
.zt-team-select{width:128px;flex:0 0 auto}
.zt-multi-select{position:relative;width:150px;flex:0 0 auto}
.zt-multi-select-btn{display:flex;align-items:center;gap:6px;width:100%;text-align:left;cursor:pointer}
.zt-multi-select-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-multi-select-btn svg{flex:0 0 auto;color:var(--td-text-color-placeholder)}
.zt-multi-select-menu{position:absolute;left:0;top:calc(100% + 4px);z-index:40;min-width:160px;max-height:none;overflow:visible;padding:4px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);box-shadow:0 8px 24px rgba(0,0,0,.14)}
.zt-multi-select-item{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:5px;font-size:12px;line-height:18px;color:var(--td-text-color-primary);cursor:pointer;white-space:nowrap}
.zt-multi-select-item:hover{background:var(--td-bg-color-container-hover)}
.zt-multi-select-item input{width:14px;height:14px;margin:0;accent-color:var(--td-brand-color);cursor:pointer}
.zt-team-execution-select{width:auto;min-width:144px;max-width:220px}
.zt-team-col-check{width:36px;min-width:36px;max-width:36px;padding-left:12px!important;padding-right:0!important;text-align:center}
.zt-team-check{display:inline-flex;align-items:center;justify-content:center;margin-right:6px;vertical-align:middle;cursor:pointer}
.zt-team-check input{width:14px;height:14px;margin:0;accent-color:var(--td-brand-color);cursor:pointer}
.zt-team-col-id{white-space:nowrap}
.zt-team-bulk{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 16px;border-bottom:1px solid var(--td-component-stroke);background:var(--td-brand-color-light)}
.zt-team-bulk-count{font-size:12px;font-weight:600;color:var(--td-brand-color);white-space:nowrap}
.zt-team-bulk-select{width:auto;min-width:132px;max-width:220px}
.zt-team-bulk-date{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--td-text-color-secondary);white-space:nowrap}
.zt-team-bulk-date .zt-team-input{width:132px}
.zt-chip-btn.zt-chip-btn-active,.zt-chip-btn.zt-chip-btn-active:hover{background:var(--td-brand-color-light);border-color:var(--td-brand-color);color:var(--td-brand-color)}
.zt-chip-btn.zt-chip-btn-primary,.zt-chip-btn.zt-chip-btn-primary:hover{background:var(--td-brand-color);border-color:var(--td-brand-color);color:#fff}
.zt-team-range{display:flex;align-items:center;gap:6px;height:30px;min-width:250px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);box-sizing:border-box}
.zt-team-range:focus-within{border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus)}
.zt-team-range-text{width:96px;min-width:0;padding:0;border:0;background:transparent;color:var(--td-text-color-primary);font-size:12px;line-height:28px;outline:none;cursor:pointer}
.zt-team-range-text::placeholder{color:var(--td-text-color-placeholder)}
.zt-team-range-sep{color:var(--td-text-color-placeholder)}
.zt-team-range-icon{display:inline-flex;align-items:center;color:var(--td-text-color-placeholder);margin-left:auto}
.zt-team-picker{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;border:0;padding:0}
.zt-team-search{flex:1 1 160px;min-width:120px;width:auto;padding:0 10px}
.zt-team-overview{flex:0 0 auto;margin:14px 16px 4px;padding:0;border:0;border-radius:0;background:transparent}
.zt-team-overview-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px}
.zt-team-overview-head-inline{justify-content:flex-start}
.zt-team-overview-switch{display:inline-flex;align-items:center;gap:6px;margin-left:12px;cursor:pointer;user-select:none}
.zt-team-overview-switch-text{font-size:12px;color:var(--td-text-color-secondary)}

.zt-team-overview-title{font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-team-overview-hint{font-size:11px;color:var(--td-text-color-placeholder)}
.zt-team-cards{display:flex;flex-wrap:wrap;justify-content:flex-start;gap:12px;align-items:stretch}
.zt-team-cards.zt-team-cards-even{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px;align-items:stretch}
.zt-team-cards-even .zt-team-card{flex:none;width:auto;max-width:none;min-width:0;height:112px}
.zt-team-card{flex:1 1 344px;width:344px;max-width:500px;min-width:344px}
.zt-req-card{flex:0 1 220px;width:220px}
.zt-team-card{position:relative;display:flex;flex-direction:column;gap:6px;min-width:0;min-height:112px;padding:14px 18px 12px 20px;border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);box-shadow:0 2px 8px rgba(0,0,0,.06);transition:box-shadow .2s,border-color .2s,transform .2s}
.zt-team-card::before{content:'';position:absolute;left:0;top:14px;bottom:14px;width:3px;border-radius:0 3px 3px 0;background:var(--zt-card-accent,var(--td-brand-color))}
.zt-team-card:hover{box-shadow:0 6px 16px rgba(0,0,0,.12);border-color:var(--td-border-level-2-color);transform:translateY(-1px)}
.zt-team-card-name{font-size:13px;line-height:18px;color:var(--td-text-color-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-team-card-metrics{display:flex;align-items:flex-end;justify-content:space-between;gap:6px;margin-top:2px;width:100%}
.zt-team-card-metric{display:flex;flex:1 1 0;flex-direction:column;align-items:flex-start;gap:2px;padding:0;border:0;background:transparent;font:inherit;text-align:left;cursor:pointer;border-radius:4px;min-width:0}
.zt-team-card > .zt-team-card-metric{width:100%;align-items:center}
.zt-team-card:not(.zt-req-card){justify-content:center}
.zt-team-card:not(.zt-req-card) .zt-team-card-metrics{flex:1;align-items:stretch}
.zt-team-card:not(.zt-req-card) .zt-team-card-metric{align-items:center;justify-content:center;text-align:center}
.zt-team-card:not(.zt-req-card) > .zt-team-card-metric{flex:1;justify-content:center;align-items:center;text-align:center}
.zt-team-card-metric:hover .zt-team-card-value{text-decoration:underline}
.zt-team-card-value{font-size:26px;line-height:32px;font-weight:600;color:var(--td-text-color-primary);white-space:nowrap}
.zt-team-card-value-todo{color:var(--td-brand-color)}
.zt-team-card-value-done{color:#2ba471}
.zt-team-card-value-overdue{color:#e34d59}
.zt-team-card-value-today{color:#ed7b2f}
.zt-team-card-value-today-done{color:#0f8f6f}
.zt-team-card-value.zt-team-card-value-zero{color:#2ba471}
.zt-team-date-today{display:inline-block;padding:2px 8px;border-radius:4px;background:#ed7b2f;color:#fff;font-weight:600;line-height:18px}
.zt-team-card-label{font-size:12px;line-height:16px;color:var(--td-text-color-placeholder);white-space:nowrap}
.zt-team-overview-empty{padding:18px 0;text-align:center;color:var(--td-text-color-placeholder);font-size:12px}
.zt-team-error{margin:0;color:var(--td-error-color);font-size:12px}
.zt-team-body{flex:1;min-height:0;overflow:auto;border:0;border-radius:0;background:var(--td-bg-color-container)}
.zt-team-loading,.zt-team-empty{display:flex;align-items:center;justify-content:center;height:100%;min-height:160px;color:var(--td-text-color-placeholder);font-size:13px}
.zt-table.zt-table-team{table-layout:fixed;min-width:860px}
.zt-table.zt-table-team.zt-task-table{min-width:880px}
.zt-table.zt-table-team .zt-team-col-resolved{white-space:nowrap}
.zt-table-team .zt-team-col-title a{color:var(--td-text-color-primary);text-decoration:none}
.zt-table-team .zt-team-col-title a:hover{color:var(--td-text-color-brand);text-decoration:underline}
.zt-table-team tbody tr{cursor:default}
.zt-table-team td.zt-cell-editable{cursor:pointer}
.zt-table-team td.zt-cell-editable:hover{background:var(--td-bg-color-container-hover)}
.zt-team-pager .zt-chip-btn{height:26px;padding:0 10px;font-size:12px}
.zt-team-pager .zt-chip-btn:disabled{opacity:.45;cursor:default;color:var(--td-text-color-placeholder);border-color:var(--td-component-stroke)}
.zt-team-row-overdue .zt-team-date-value{display:inline-block}
.zt-team-date-overdue{display:inline-block;padding:2px 8px;border-radius:4px;background:#e34d59;color:#fff;font-weight:600;line-height:18px}
.zt-team-col-creator{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--td-text-color-secondary)}
.zt-team-col-assignee{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-team-col-overdue-days{white-space:nowrap;font-variant-numeric:tabular-nums}
.zt-team-overdue-days{color:var(--td-error-color);font-weight:600}
.zt-team-overdue-text{color:#e34d59;font-weight:600}
.zt-team-pager{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:0 0 auto;padding:10px 16px 12px;border-top:1px solid var(--td-component-stroke);font-size:12px;color:var(--td-text-color-secondary)}
.zt-team-pager-right{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.zt-team-page-size{width:112px;height:30px;min-height:30px;font-size:12px;padding:0 6px;flex:0 0 auto}
.zt-page-btn{min-width:30px;height:30px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font-size:12px;line-height:28px;cursor:pointer}
.zt-page-btn:hover{border-color:var(--td-brand-color);color:var(--td-brand-color)}
.zt-page-btn-active,.zt-page-btn-active:hover{background:var(--td-brand-color);border-color:var(--td-brand-color);color:#fff}
.zt-page-arrow{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--td-text-color-secondary);cursor:pointer}
.zt-page-arrow:hover:not(:disabled){background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-page-arrow:disabled{opacity:.4;cursor:default}
.zt-page-ellipsis{min-width:18px;text-align:center;color:var(--td-text-color-placeholder)}
.zt-main-dashboard{overflow:hidden}
.zt-dashboard{flex:1;min-height:0;overflow:auto;padding:0 20px 28px;background:var(--td-bg-color-container)}
.zt-dash-inner{width:100%;max-width:none;margin:0;display:flex;flex-direction:column;gap:16px;padding-top:20px}
@media (min-width:1800px){.zt-dash-inner{max-width:1560px;margin:0 auto}}
.zt-dash-dragbar{height:12px;margin:-20px -20px -4px;-webkit-app-region:drag;flex:0 0 auto}
.zt-dash-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;-webkit-app-region:drag;padding:2px 0 4px;margin:0 -20px;padding-left:20px;padding-right:20px;cursor:grab;user-select:none;position:sticky;top:0;z-index:3;background:var(--td-bg-color-container);border-bottom:1px solid var(--td-component-stroke)}
.zt-dash-top:active{cursor:grabbing}
.zt-dash-top *{user-select:none}
.zt-dash-top .zt-icon-btn{-webkit-app-region:no-drag}
.zt-dash-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.zt-dash-settings-wrap{position:relative;-webkit-app-region:no-drag;cursor:default}
.zt-dash-settings-pop{position:absolute;right:0;top:36px;width:260px;box-sizing:border-box;padding:10px;border:1px solid var(--td-component-stroke);border-radius:12px;background:var(--td-bg-color-container);box-shadow:0 12px 30px rgba(0,0,0,.18);z-index:20;cursor:default}
.zt-dash-settings-head{padding:2px 8px 8px;font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-dash-settings-list{display:flex;flex-direction:column;gap:2px;max-height:360px;overflow:auto;scrollbar-width:thin}
.zt-dash-settings-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;font-size:13px;color:var(--td-text-color-primary);cursor:pointer}
.zt-dash-settings-item:hover{background:var(--td-bg-color-container-hover)}
.zt-dash-settings-item input{margin:0;accent-color:var(--td-brand-color);cursor:pointer}
.zt-dash-settings-note{margin-top:8px;padding:8px 8px 2px;border-top:1px solid var(--td-component-stroke);font-size:11px;line-height:1.5;color:var(--td-text-color-secondary)}
.zt-dash-settings-reset{margin-top:8px;width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font-size:13px;cursor:pointer}
.zt-dash-settings-reset:hover{background:var(--td-bg-color-container-hover);border-color:var(--td-brand-color)}
.zt-dash-title{font-size:18px;font-weight:600;color:var(--td-text-color-primary)}
.zt-dash-sub{margin-top:4px;font-size:12px;color:var(--td-text-color-secondary)}
.zt-dash-range{margin-left:4px;font-size:12px;font-weight:400;color:var(--td-text-color-placeholder);font-variant-numeric:tabular-nums}
.zt-dash-error{margin-top:2px;padding:10px 14px;border:1px solid var(--td-error-color-3, #ffd3d0);border-radius:var(--td-radius-default,6px);background:var(--td-error-color-1, #fff0ef);color:var(--td-error-color);font-size:12px}
.zt-dash-loading{padding:28px 0;color:var(--td-text-color-secondary);font-size:13px}
.zt-dash-flow{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:14px;align-items:start}
.zt-dash-widget{position:relative;min-width:0;cursor:grab;user-select:none;border-radius:16px}
.zt-dash-widget:active{cursor:grabbing}
.zt-dash-widget-sized > *:not(.zt-dash-card-menu-wrap):not(.zt-dash-resize-handle){height:100%;box-sizing:border-box;overflow:auto;scrollbar-width:thin}
.zt-dash-widget.zt-dash-resizing{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-main-dashboard .zt-dash-widget,
.zt-main-dashboard .zt-dash-widget *{scrollbar-width:none}
.zt-main-dashboard .zt-dash-widget::-webkit-scrollbar,
.zt-main-dashboard .zt-dash-widget *::-webkit-scrollbar{width:0;height:0;display:none}
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling,
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling *{scrollbar-width:thin}
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling::-webkit-scrollbar,
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling *::-webkit-scrollbar{width:6px;height:6px;display:block}
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling::-webkit-scrollbar-thumb,
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling *::-webkit-scrollbar-thumb{background:var(--td-scrollbar-color);border-radius:11px}
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling::-webkit-scrollbar-track,
.zt-main-dashboard .zt-dash-widget.zt-dash-scrolling *::-webkit-scrollbar-track{background:transparent}
.zt-dash-resize-handle{position:absolute;right:4px;bottom:4px;z-index:6;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--td-text-color-placeholder);cursor:nwse-resize;touch-action:none;opacity:.65;transition:opacity .15s,background .15s,color .15s}
.zt-dash-resize-handle::after{content:'';width:9px;height:9px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;border-radius:0 0 2px 0}
.zt-dash-resize-handle:hover,.zt-dash-resize-handle:focus-visible{opacity:1;color:var(--td-brand-color);background:var(--td-brand-color-light);outline:none}
.zt-dash-card-menu-wrap{position:absolute;top:8px;right:8px;z-index:30}
.zt-dash-card-menu-btn{width:26px;height:26px;padding:0;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);color:var(--td-text-color-secondary);box-shadow:0 1px 4px rgba(0,0,0,.06)}
.zt-dash-card-menu-btn:hover{color:var(--td-brand-color);border-color:color-mix(in srgb,var(--td-brand-color) 40%,var(--td-component-stroke));background:var(--td-brand-color-light)}
.zt-dash-card-menu{position:absolute;top:32px;right:0;z-index:20;min-width:112px;padding:4px;border:1px solid var(--td-component-stroke);border-radius:10px;background:var(--td-bg-color-container);box-shadow:0 8px 24px rgba(0,0,0,.14)}
.zt-dash-card-menu-item{display:block;width:100%;padding:7px 10px;border:0;border-radius:7px;background:transparent;color:var(--td-text-color-primary);font:13px/1.4 var(--td-font-family);text-align:left;white-space:nowrap;cursor:pointer}
.zt-dash-card-menu-item:hover{background:var(--td-bg-color-container-hover);color:var(--td-brand-color)}
.zt-dash-widget .zt-mytask-head{padding-right:30px}
.zt-dash-widget .zt-dash-list-head{padding-right:40px}
.zt-dash-widget .zt-ai-chart-head{padding-right:34px}
.zt-dash-widget .zt-wl-head{padding-right:34px}
.zt-dash-widget .zt-dash-overdue-badge{right:42px}
.zt-dash-widget.zt-dash-dragging{opacity:.55}
.zt-dash-widget.zt-dash-drop-target{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-dash-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
/* 首页个人任务卡片：今天到期 / 已延期，优先于其他仪表盘内容展示 */
.zt-mytask-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.zt-mytask-card{position:relative;display:flex;flex-direction:column;gap:10px;min-width:0;padding:16px 18px 14px 22px;border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);box-shadow:0 4px 14px rgba(0,0,0,.08);overflow:hidden}
.zt-mytask-card::before{content:'';position:absolute;left:0;top:16px;bottom:16px;width:4px;border-radius:0 4px 4px 0;background:var(--td-brand-color)}
.zt-mytask-card-today{border-color:color-mix(in srgb,var(--td-brand-color) 40%,var(--td-component-stroke));background:linear-gradient(135deg,color-mix(in srgb,var(--td-brand-color) 10%,var(--td-bg-color-container)),var(--td-bg-color-container) 65%)}
.zt-mytask-card-overdue{border-color:color-mix(in srgb,var(--td-error-color) 40%,var(--td-component-stroke));background:linear-gradient(135deg,color-mix(in srgb,var(--td-error-color) 9%,var(--td-bg-color-container)),var(--td-bg-color-container) 65%)}
.zt-mytask-card-overdue::before{background:var(--td-error-color)}
.zt-mytask-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.zt-mytask-title{font-size:16px;font-weight:700;line-height:1.3;color:var(--td-text-color-primary)}
.zt-mytask-count{flex:0 0 auto;font-size:34px;line-height:1;font-weight:700;color:var(--td-brand-color);font-variant-numeric:tabular-nums}
.zt-mytask-card-overdue .zt-mytask-count{color:var(--td-error-color)}
.zt-mytask-count.is-zero{color:var(--td-text-color-placeholder)}
.zt-mytask-list{display:flex;flex-direction:column;gap:6px;max-height:200px;overflow:auto;scrollbar-width:thin}
.zt-mytask-row{display:flex;align-items:center;gap:8px;min-width:0;padding:8px 10px;border:1px solid var(--td-component-stroke);border-radius:9px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);text-decoration:none;transition:border-color .15s,box-shadow .15s}
.zt-mytask-row:hover{border-color:var(--td-border-level-2-color);box-shadow:0 2px 8px rgba(0,0,0,.08)}
.zt-mytask-status{flex:0 0 auto;padding:1px 7px;border-radius:999px;font-size:11px;line-height:18px;font-weight:600}
.zt-mytask-status-doing{color:var(--td-text-color-brand);background:var(--td-brand-color-light)}
.zt-mytask-status-wait{color:var(--td-text-color-secondary);background:var(--td-bg-color-secondarycontainer)}
.zt-mytask-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500}
.zt-mytask-row-meta{flex:0 0 auto;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--td-text-color-secondary)}
.zt-mytask-card-overdue .zt-mytask-row-meta{color:var(--td-error-color);font-weight:600}
.zt-mytask-empty{padding:12px 4px;font-size:12px;color:var(--td-text-color-placeholder)}
/* 仪表盘顶部：数字探索小助理（左气泡 / 右形象） */
.zt-ai-hero{display:flex;align-items:flex-end;gap:16px;min-width:0}
.zt-ai-bubbles{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:10px}
.zt-ai-bubbles > .zt-ai-bubble{flex:0 0 auto}
.zt-ai-greet-row{display:flex;align-items:baseline;gap:12px;min-height:24px;margin:0 0 2px}
.zt-ai-greet-row .zt-ai-bubble-line{margin:0}
.zt-ai-divider{border-top:1px dashed var(--td-component-stroke);margin:10px 0 8px}
.zt-day-subtask-field{gap:6px}
.zt-day-subtask-note{font-size:12px;line-height:1.5;color:var(--td-text-color-secondary);background:var(--td-bg-color-secondarycontainer);border-radius:6px;padding:6px 8px}
.zt-day-subtask-count{margin-left:6px;font-weight:400;color:var(--td-text-color-placeholder)}
.zt-day-subtask-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px;max-height:168px;overflow:auto}
.zt-day-subtask{display:flex;align-items:center;gap:6px;padding:4px 6px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container)}
.zt-day-subtask-checkbox{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:24px;height:24px;margin:0 2px 0 0;border-radius:6px;cursor:pointer;transition:background-color .15s}
.zt-day-subtask-checkbox:hover{background:var(--td-bg-color-container-hover)}
.zt-day-subtask-check{width:15px;height:15px;margin:0;accent-color:var(--td-brand-color);cursor:pointer}
.zt-day-subtask-done .zt-day-subtask-name{color:var(--td-text-color-placeholder);text-decoration:line-through}
.zt-day-subtask-name{flex:1 1 auto;min-width:0;padding:2px 4px;border:1px solid transparent;border-radius:5px;background:none;font-size:12.5px;color:var(--td-text-color-primary);text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:text}
.zt-day-subtask-name:hover{border-color:var(--td-component-stroke);background:var(--td-bg-color-container)}
.zt-day-subtask-name:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-day-subtask-edit{flex:1 1 auto;min-width:0;height:24px;font-size:12.5px}
.zt-day-subtask-del{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;padding:0;border:1px solid transparent;border-radius:5px;background:none;color:var(--td-error-color);cursor:pointer}
.zt-day-subtask-del:hover{background:var(--td-error-color-light);border-color:var(--td-error-color)}
.zt-day-subtask-empty{margin:0;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-day-subtask-add{display:flex;align-items:center;gap:6px}
.zt-day-subtask-add .zt-day-input{flex:1 1 auto;min-width:0}
.zt-day-subtask-add .zt-btn{padding:0 10px;white-space:nowrap}
.zt-day-input{height:28px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);font-size:12px;color:var(--td-text-color-primary)}
.zt-day-input:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-ai-mood-inline{flex:1 1 0;min-width:0;font-size:12.5px;line-height:1.6;color:var(--td-text-color-secondary);text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-ai-mood-inline-on{color:var(--td-text-color-secondary);opacity:.95}
.zt-ai-bubble{position:relative;flex:1 1 auto;min-width:0;background:var(--td-bg-color-container);border:1px solid var(--td-brand-color);border-radius:14px;padding:16px 18px;box-shadow:0 2px 8px rgba(0,0,0,.06);animation:zt-ai-breathe 4.2s ease-in-out infinite}
@keyframes zt-ai-breathe{
  0%,100%{border-color:color-mix(in srgb,var(--td-brand-color) 42%,transparent);box-shadow:0 2px 8px rgba(0,0,0,.06),0 0 10px 0 color-mix(in srgb,var(--td-brand-color) 16%,transparent)}
  50%{border-color:color-mix(in srgb,var(--td-brand-color) 88%,transparent);box-shadow:0 2px 8px rgba(0,0,0,.06),0 0 0 1px color-mix(in srgb,var(--td-brand-color) 22%,transparent),0 0 26px 3px color-mix(in srgb,var(--td-brand-color) 42%,transparent)}
}
@media (prefers-reduced-motion:reduce){.zt-ai-bubble{animation:none;border-color:var(--td-brand-color)}}
.zt-ai-bubble::after{content:'';position:absolute;right:-7px;bottom:30px;width:12px;height:12px;background:var(--td-bg-color-container);border-right:1px solid color-mix(in srgb,var(--td-brand-color) 65%,transparent);border-bottom:1px solid color-mix(in srgb,var(--td-brand-color) 65%,transparent);transform:rotate(-45deg)}
.zt-ai-bubble-line{margin:0 0 8px;font-size:13.5px;line-height:1.75;color:var(--td-text-color-secondary);font-weight:500}
.zt-ai-bubble-line:last-of-type{margin-bottom:0}
.zt-ai-bubble-strong{font-size:16px;font-weight:700;color:var(--td-text-color-primary)}
.zt-ai-bubble-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.zt-ai-chip{display:inline-flex;align-items:baseline;gap:6px;padding:3px 10px;border-radius:var(--td-radius-round,999px);background:var(--td-bg-color-secondarycontainer)}
.zt-ai-chip-link{border:1px solid transparent;font:inherit;color:inherit;cursor:pointer;transition:background .18s,border-color .18s,box-shadow .18s}
.zt-ai-chip-link:hover{background:var(--td-brand-color-light);border-color:color-mix(in srgb,var(--td-brand-color) 45%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--td-brand-color) 12%,transparent)}
.zt-ai-chip-link:hover .zt-ai-chip-label,.zt-ai-chip-link:hover .zt-ai-chip-value{color:var(--td-text-color-brand)}
.zt-ai-chip-link:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-ai-chip-label{font-size:11px;color:var(--td-text-color-secondary)}
.zt-ai-chip-value{font-size:13px;font-weight:700;color:var(--td-text-color-primary);font-variant-numeric:tabular-nums}
.zt-ai-chip-alert{color:var(--td-error-color)}
.zt-ai-tone-alert{color:var(--td-error-color);font-weight:700}
.zt-ai-tone-warn{color:var(--td-warning-color);font-weight:700}
.zt-ai-inline-link{font:inherit;padding:0;margin:0 1px;border:0;background:none;color:var(--td-text-color-brand);font-weight:600;cursor:pointer}
.zt-ai-inline-link:hover{color:var(--td-brand-color-hover);text-decoration:underline}
.zt-ai-inline-link.zt-ai-tone-alert{color:var(--td-error-color)}
.zt-ai-inline-link.zt-ai-tone-warn{color:var(--td-warning-color)}
.zt-ai-inline-link.zt-ai-tone-alert:hover{color:var(--td-error-color);text-decoration:underline}
.zt-ai-inline-link:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px;border-radius:3px}
.zt-ai-face{flex:0 0 auto;width:150px;height:150px;display:flex;justify-content:center;align-items:flex-end;cursor:pointer;border-radius:16px;transition:transform .18s ease,filter .18s ease}
.zt-ai-face:hover{transform:translateY(-2px);filter:brightness(1.03)}
.zt-ai-face:active{transform:translateY(0) scale(.985)}
.zt-ai-face:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:2px}
.zt-ai-reminder{display:flex;align-items:flex-start;gap:7px;margin:2px 0 10px;padding:9px 12px;border-radius:12px;background:var(--td-brand-color-light);border:1px solid color-mix(in srgb,var(--td-brand-color) 24%,transparent);font-size:13.5px;line-height:1.7;color:var(--td-text-color-primary)}
.zt-ai-reminder svg{flex:0 0 auto;margin-top:4px;color:var(--td-text-color-brand)}
.zt-ai-reminder-text{min-width:0}
.zt-ai-face-img{display:block;width:100%;height:100%;max-height:150px;object-fit:contain;object-position:bottom center;user-select:none;-webkit-user-drag:none}
.zt-rank-card{min-height:0}
.zt-dash-widget .zt-rank-head{padding-right:34px}
/* 两张柱状图：纯 CSS，避免引入图表库 */
.zt-ai-charts{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.zt-burn-wrap{display:flex;flex-direction:column;gap:10px}
.zt-burn-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.zt-burn-title{margin:0;font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-burn-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.zt-burn-tab{height:26px;padding:0 10px;font-size:12px;color:var(--td-text-color-secondary);background:var(--td-bg-color-secondarycontainer);border:1px solid transparent}
.zt-burn-tab-active{color:var(--td-text-color-brand);background:var(--td-brand-color-light);border-color:color-mix(in srgb,var(--td-brand-color) 34%,transparent)}
.zt-burn-dates{display:flex;align-items:center;gap:6px;margin-left:auto}
.zt-burn-date{height:28px;width:140px;font-size:12px;padding:0 8px}
.zt-burn-sep{color:var(--td-text-color-placeholder);font-size:12px}
.zt-burn-empty{padding:22px 0;text-align:center;font-size:12px;color:var(--td-text-color-placeholder);border:1px dashed var(--td-component-stroke);border-radius:14px}
.zt-burn{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}
.zt-burn-svg{width:100%;height:auto;display:block;overflow:visible}
.zt-burn-line{fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.zt-burn-area{opacity:.10;stroke:none}
.zt-burn-ideal{fill:none;stroke:var(--td-component-stroke);stroke-width:1;stroke-dasharray:3 3}
.zt-burn-dot-group{cursor:pointer;outline:none}
.zt-burn-dot-hit{fill:transparent}
.zt-burn-dot{stroke:var(--td-bg-color-container);stroke-width:1.5;pointer-events:none}
.zt-burn-dot-group:hover .zt-burn-dot,.zt-burn-dot-group:focus-visible .zt-burn-dot{stroke:var(--td-brand-color);stroke-width:2.5}
.zt-burn-value{font-size:10px;font-weight:600;fill:var(--td-text-color-secondary);font-variant-numeric:tabular-nums}
.zt-burn-axis{font-size:9px;fill:var(--td-text-color-placeholder)}
.zt-burn-num{font-size:12px;font-weight:600;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.zt-ai-chart{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px 16px 10px;border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-ai-chart-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.zt-ai-chart-title{margin:0;font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-ai-chart-hint{display:block;margin-top:2px;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-ai-legend{display:flex;flex-wrap:wrap;gap:10px}
.zt-ai-legend-item{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--td-text-color-secondary)}
.zt-ai-legend-dot{width:8px;height:8px;border-radius:2px}
.zt-ai-bars{display:flex;align-items:flex-end;gap:14px;height:176px;padding:6px 2px 0;overflow-x:auto;overflow-y:hidden}
.zt-ai-group{display:flex;flex-direction:column;align-items:center;gap:6px;flex:1 1 0;min-width:64px;max-width:420px}
.zt-ai-group-bars{display:flex;align-items:flex-end;justify-content:center;gap:3px;height:140px;width:100%}
.zt-ai-bar-slot{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:2px;height:100%;width:clamp(10px,20%,36px)}
.zt-ai-bar{width:100%;min-height:2px;border-radius:4px 4px 0 0;transition:opacity .15s}
.zt-ai-bar-slot:hover .zt-ai-bar{opacity:.78}
.zt-ai-bar-story{background:var(--zt-ai-c-story,#8fa6b2)}
.zt-ai-bar-clickable{padding:0;border:0;width:100%;cursor:pointer;transition:filter .15s,transform .15s}
.zt-ai-bar-clickable:hover{transform:translateY(-1px);box-shadow:0 2px 6px rgba(0,0,0,.18)}
.zt-ai-bar-clickable:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:2px}
.zt-ai-bar-bug{background:var(--zt-ai-c-bug,#c08a84)}
.zt-ai-bar-task{background:var(--zt-ai-c-task,#9caf94)}
.zt-ai-bar-empty{background:var(--td-component-stroke)}
.zt-ai-bar-num{font-size:10px;line-height:1;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums}
.zt-ai-group-label{max-width:84px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--td-text-color-secondary)}
.zt-ai-chart-empty{margin:26px 0;text-align:center;font-size:12px;color:var(--td-text-color-placeholder)}
@media (max-width:900px){.zt-ai-face{width:112px;height:112px}.zt-ai-face-img{max-height:112px}.zt-ai-hero{gap:10px}.zt-ai-bubble{padding:12px 14px}}
.zt-dash-card{position:relative;border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);padding:16px 18px 16px 20px;display:flex;flex-direction:column;gap:8px;min-width:0;box-shadow:0 2px 8px rgba(0,0,0,.06);transition:box-shadow .2s,border-color .2s,transform .2s}
.zt-dash-card:hover{box-shadow:0 6px 16px rgba(0,0,0,.12);border-color:var(--td-border-level-2-color);transform:translateY(-1px)}
.zt-dash-card[draggable="true"]{cursor:grab;user-select:none}
.zt-dash-card[draggable="true"]:active{cursor:grabbing}
.zt-dash-card.zt-dash-dragging,.zt-dash-list.zt-dash-dragging{opacity:.55}
.zt-dash-drop-target{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-dash-list{position:relative}
.zt-dash-list[draggable="true"]{cursor:grab;user-select:none}
.zt-dash-list[draggable="true"]:active{cursor:grabbing}
.zt-dash-list-head{cursor:grab;user-select:none}
.zt-dash-list-head:active{cursor:grabbing}
.zt-dash-grip{flex:0 0 auto;width:8px;height:14px;margin-right:1px;opacity:.7;background-image:radial-gradient(circle,currentColor 1px,transparent 1.2px);background-size:4px 4px;background-repeat:repeat;background-position:0 0}
.zt-dash-panel{min-width:0}
.zt-dash-panel.zt-dash-dragging{opacity:.55}
.zt-dash-panel.zt-dash-drop-target{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-dash-panel-handle{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:16px;height:20px;align-self:center;color:inherit;cursor:grab;opacity:.8}
.zt-dash-panel-handle:hover{opacity:1}
.zt-dash-panel-handle:active{cursor:grabbing}
.zt-dash-panel-handle .zt-dash-grip{width:8px;height:14px;margin:0;color:inherit;opacity:.9}
.zt-dash-card::before{content:'';position:absolute;left:0;top:16px;bottom:16px;width:3px;border-radius:0 3px 3px 0;background:var(--td-brand-color)}
.zt-dash-card-bug::before{background:var(--td-error-color)}
.zt-dash-card-task::before{background:var(--td-warning-color)}
.zt-dash-card-label{font-size:13px;color:var(--td-text-color-secondary)}
.zt-dash-card-count{font-size:30px;line-height:1;font-weight:600;color:var(--td-text-color-primary);font-variant-numeric:tabular-nums}
.zt-dash-card-meta{font-size:12px;color:var(--td-text-color-placeholder)}
.zt-dash-lists{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.zt-dash-list{border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);display:flex;flex-direction:column;min-width:0;height:260px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-dash-list-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid rgba(255,255,255,.18);font-size:13px;font-weight:600;color:#fff;flex:0 0 auto}
.zt-dash-list-head-story{background:#2f7cf6}
.zt-dash-list-head-bug{background:#e34d59}
.zt-dash-list-head-task{background:#ed7b2f}
.zt-dash-list-count{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;padding:0 7px;border-radius:20px;background:rgba(255,255,255,.22);color:#fff;font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
.zt-dash-list-body{flex:1;min-height:0;overflow:auto;padding:4px 0;scrollbar-width:thin}
.zt-dash-row{display:flex;align-items:center;gap:10px;padding:9px 14px;text-decoration:none;color:var(--td-text-color-primary)}
.zt-dash-overdue-badge{position:absolute;top:14px;right:16px;padding:1px 8px;border-radius:10px;background:#e34d59;color:#fff;font-size:11px;line-height:18px;font-weight:500;z-index:1}
.zt-dash-row-overdue{flex:0 0 auto;color:#e34d59;font-size:12px;font-weight:600;line-height:18px}
.zt-dash-row-dot{flex:0 0 auto;width:5px;height:5px;border-radius:50%;background:var(--td-brand-color)}
.zt-dash-dot-story{background:var(--td-brand-color)}
.zt-dash-dot-bug{background:#e34d59}
.zt-dash-dot-task{background:#ed7b2f}
.zt-dash-row:hover{background:var(--td-bg-color-container-hover)}
.zt-dash-row-title{flex:1;min-width:0;font-size:13px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-dash-row-date{flex:0 0 auto;font-size:12px;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums}
.zt-dash-empty{padding:18px 14px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-rank-card{display:flex;flex-direction:column;gap:14px;min-width:0;padding:16px 18px 18px;border:1px solid var(--td-component-stroke);border-radius:16px;background:linear-gradient(135deg,color-mix(in srgb,var(--td-warning-color) 8%,var(--td-bg-color-container)),var(--td-bg-color-container) 55%);box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-rank-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.zt-rank-heading{min-width:0}
.zt-rank-title{margin:0;font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-rank-hint{display:block;margin:3px 0 0;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-rank-badge{flex:0 0 auto;padding:2px 9px;border-radius:10px;background:color-mix(in srgb,var(--td-warning-color) 14%,var(--td-bg-color-container));color:var(--td-warning-color);font-size:11px;font-weight:600;line-height:18px;white-space:nowrap}
.zt-rank-list{display:grid;grid-template-columns:1fr;gap:8px}
.zt-rank-row{display:flex;align-items:center;gap:9px;min-width:0;padding:8px 11px 8px 9px;border:1px solid var(--td-component-stroke);border-radius:11px;background:var(--td-bg-color-container);transition:border-color .15s,box-shadow .15s;cursor:default}
.zt-rank-row:focus-visible{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-rank-row:hover{border-color:var(--td-border-level-2-color);box-shadow:0 2px 8px rgba(0,0,0,.08)}
.zt-rank-row-top{background:linear-gradient(90deg,color-mix(in srgb,var(--td-brand-color) 8%,var(--td-bg-color-container)),var(--td-bg-color-container) 75%)}
.zt-rank-row-1{border-color:#e9b44c;background:linear-gradient(90deg,rgba(245,180,60,.18),var(--td-bg-color-container) 75%)}
.zt-rank-row-2{border-color:#c2c8d0;background:linear-gradient(90deg,rgba(160,170,185,.16),var(--td-bg-color-container) 75%)}
.zt-rank-row-3{border-color:#d9986a;background:linear-gradient(90deg,rgba(205,130,80,.15),var(--td-bg-color-container) 75%)}
.zt-rank-row-1 .zt-rank-count{color:#c58a12}
.zt-rank-row-2 .zt-rank-count{color:#7d8796}
.zt-rank-row-3 .zt-rank-count{color:#b86e3a}
.zt-rank-medal{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;font-size:18px;line-height:1}
.zt-rank-num{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-secondary);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.zt-rank-name{flex:0 0 64px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500;color:var(--td-text-color-primary)}
.zt-rank-count{flex:0 0 56px;min-width:0;display:inline-flex;align-items:baseline;justify-content:center;gap:2px;font-size:16px;font-weight:700;line-height:1;color:var(--td-brand-color);font-variant-numeric:tabular-nums}
.zt-rank-count-unit{font-size:11px;font-weight:400;color:var(--td-text-color-secondary)}
.zt-rank-metrics{flex:0 0 auto;margin-left:auto;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.zt-rank-metric{display:inline-flex;align-items:baseline;gap:3px;padding:3px 8px;border:1px solid var(--td-component-stroke);border-radius:999px;background:var(--td-bg-color-container);color:var(--td-text-color-secondary);font:inherit;line-height:1;cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s}
.zt-rank-metric:hover{border-color:var(--td-brand-color);background:var(--td-bg-color-container-hover);box-shadow:0 1px 4px rgba(0,0,0,.06)}
.zt-rank-metric:focus-visible{outline:2px solid var(--td-brand-color);outline-offset:2px}
.zt-rank-metric-label{font-size:11px}
.zt-rank-metric-value{font-size:15px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--td-brand-color)}
.zt-rank-metric-closed .zt-rank-metric-value{color:var(--td-success-color)}
.zt-rank-empty{padding:14px 4px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-dash-widget-sized > .zt-mytask-card{overflow:auto;scrollbar-width:thin}
.zt-dash-widget-sized > .zt-mytask-card .zt-mytask-list{max-height:none;min-height:0;flex:1 1 auto}
.zt-dash-widget-sized > .zt-dash-list{height:100%}
@media (max-width: 560px){.zt-rank-list{grid-template-columns:1fr}}
@container (max-width: 720px){
.zt-dash-flow{grid-template-columns:1fr}
.zt-dash-widget{grid-column:1/-1!important}
}
@container (max-width: 440px){
.zt-dash-cards{grid-template-columns:1fr}
}
.zt-quick-add{margin:0 0 14px;padding:0;border:1px solid var(--td-component-border);border-radius:16px;background:var(--td-bg-color-container);box-shadow:0 6px 20px rgba(15,23,42,.08),0 2px 6px rgba(15,23,42,.05);display:flex;flex-direction:column;gap:0;overflow:hidden;color:var(--td-text-color-primary)}
.zt-quick-add-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid rgba(255,255,255,.18);background:#2f7cf6;color:#fff}
.zt-quick-add-title{font-size:13px;font-weight:600;color:#fff}
.zt-quick-add-hint{font-size:12px;color:rgba(255,255,255,.74)}
.zt-quick-add-row{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;min-width:0;padding:14px 16px 0}
.zt-quick-add-icon{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;margin-top:5px;border-radius:50%;background:var(--td-bg-color-secondarycontainer);color:var(--td-brand-color);flex:0 0 auto}
.zt-quick-add-input{flex:1 1 240px;min-width:0;min-height:40px;max-height:140px;resize:vertical;box-sizing:border-box;padding:8px 10px;border:1px solid #fff;border-radius:8px;background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-primary);font:13px/22px var(--td-font-family);outline:none;transition:background-color .15s ease,border-color .15s ease,box-shadow .15s ease}
.zt-quick-add-input:focus{border-color:var(--td-brand-color);background:var(--td-bg-color-container);box-shadow:0 0 0 3px var(--td-brand-color-light)}
.zt-quick-add-input::placeholder{color:var(--td-text-color-secondary)}
body[data-ds-dark-theme] .zt-quick-add{border-color:rgba(255,255,255,.28);box-shadow:0 6px 18px rgba(0,0,0,.32)}
body[data-ds-dark-theme] .zt-quick-add-input{border-color:rgba(255,255,255,.18)}
.zt-quick-add .zt-quick-add-btn{height:40px;flex:0 0 auto;padding:0 14px;border-radius:8px;font-size:13px}
.zt-quick-add-meta{padding:8px 16px 14px 54px;font-size:11px;line-height:16px;color:var(--td-text-color-secondary)}
.zt-quick-add-iter{color:var(--td-text-color-brand);font-weight:600}
.zt-quick-add-iter.is-guessed{color:var(--td-brand-color)}
.zt-quick-add-meta:has(+ .zt-quick-add-msg){padding-bottom:6px}
.zt-quick-add-msg{padding:0 16px 14px 54px;font-size:12px;line-height:18px;color:var(--td-success-color)}
.zt-quick-add-msg.is-error{color:var(--td-error-color)}
.zt-cal{border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-cal-head{display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:'handle title actions';align-items:center;gap:10px;padding:8px 14px;border-bottom:1px solid rgba(255,255,255,.18);background:#2f7cf6;color:#fff}
.zt-cal-head>.zt-dash-panel-handle{grid-area:handle}
.zt-cal-head>.zt-cal-title-wrap{grid-area:title}
.zt-cal-head>.zt-cal-actions{grid-area:actions}
@media (max-width:1200px){.zt-cal-head{grid-template-columns:auto minmax(0,1fr);grid-template-areas:'handle title' 'actions actions';row-gap:6px}.zt-cal-head>.zt-cal-actions{justify-self:end}}
.zt-cal-head .zt-icon-btn{color:rgba(255,255,255,.9)}
.zt-cal-head .zt-icon-btn:hover{background:rgba(255,255,255,.16);color:#fff}
.zt-cal-title-line{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.zt-cal-title{font-size:14px;font-weight:600;color:#fff}
.zt-cal-sub{margin-top:2px;font-size:12px;color:rgba(255,255,255,.78);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.4}
.zt-cal-title-wrap{min-width:0;flex:1 1 auto;overflow:hidden;margin-right:14px}
.zt-cal-title-line{flex-wrap:nowrap;overflow:hidden}
.zt-cal-title-line>*{flex:0 0 auto}
.zt-cal-mode-slot{display:flex;align-items:center;margin-left:12px;flex:0 0 auto}
.zt-cal-actions{display:flex;align-items:center;gap:4px;flex-wrap:nowrap;justify-content:flex-end;min-width:0}
.zt-cal-actions>*{flex:0 0 auto}
.zt-cal-mode{display:inline-flex;gap:2px;padding:2px;border:1px solid rgba(255,255,255,.45);border-radius:var(--td-radius-round,999px);background:#2f7cf6}
.zt-cal-mode-btn{height:24px;width:56px;padding:0;border:0;border-radius:var(--td-radius-round,999px);background:transparent;color:rgba(255,255,255,.9);cursor:pointer;font-size:12px;line-height:24px;white-space:nowrap;text-align:center;transition:background-color .15s,color .15s}
.zt-cal-mode-btn:hover{background:rgba(255,255,255,.18);color:#fff}
.zt-cal-mode-btn-active{background:#fff;color:var(--td-brand-color);font-weight:500;font-variant-numeric:tabular-nums}
.zt-cal-month{width:156px;min-width:156px;padding:0 4px;text-align:center;font-size:13px;font-weight:500;color:#fff;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-cal-today-btn{height:28px;padding:0 10px;white-space:nowrap;border:1px solid rgba(255,255,255,.55);border-radius:var(--td-radius-round,999px);background:transparent;color:#fff;cursor:pointer;font-size:12px}
.zt-cal-today-btn:hover{background:rgba(255,255,255,.16);border-color:#fff;color:#fff}
.zt-cal-title-line{display:flex;align-items:center;gap:12px;min-width:0}
.zt-cal-done-toggle{display:inline-flex;align-items:center;gap:5px;color:rgba(255,255,255,.92);font-size:11px;line-height:16px;cursor:pointer;user-select:none;white-space:nowrap}
.zt-cal-done-toggle input{width:14px;height:14px;margin:0;accent-color:#fff;cursor:pointer}
.zt-cal-error{padding:8px 14px;background:rgba(0,0,0,.18);color:#fff;font-size:12px}
.zt-cal-filter-note{padding:8px 16px;font-size:12px;color:var(--td-text-color-secondary);background:var(--td-bg-color-container-hover);border-bottom:1px solid var(--td-component-stroke)}
.zt-cal-grid-week .zt-cal-col-last{border-right:0}
.zt-cal-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border-top:0}
.zt-cal-week{padding:8px 10px;font-size:12px;font-weight:500;color:var(--td-text-color-placeholder);text-align:center;border-bottom:1px solid var(--td-component-stroke);border-right:1px solid var(--td-component-stroke)}
.zt-cal-grid:not(.zt-cal-grid-week) .zt-cal-week:nth-child(7){border-right:0}
.zt-cal-week-weekend{color:var(--td-text-color-placeholder);background:#fafafa}
body[data-ds-dark-theme] .zt-root .zt-cal-cell,
body[data-ds-dark-theme] .zt-root .zt-cal-week{background:var(--td-bg-color-container)}
body[data-ds-dark-theme] .zt-root .zt-cal-weekend,
body[data-ds-dark-theme] .zt-root .zt-cal-week-weekend{background:#202124}
body[data-ds-dark-theme] .zt-root .zt-cal-blank{background:#181818}
body[data-ds-dark-theme] .zt-root .zt-cal-cell:hover,
body[data-ds-dark-theme] .zt-root .zt-cal-weekend:hover{background:#2a3550}
body[data-ds-dark-theme] .zt-root .zt-cal-task{background:#253549;color:#a9c7ff}
body[data-ds-dark-theme] .zt-root .zt-cal-task:hover{background:#2d4262;border-color:var(--td-brand-color)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-done{background:#2c2c2c;color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-done .zt-cal-task-link{color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-inactive{background:#2c2c2c;color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-inactive:hover{background:#343434;color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-inactive .zt-cal-task-link{color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-cal-day-num{color:rgba(255,255,255,.78)}
body[data-ds-dark-theme] .zt-root .zt-cal-lunar{color:rgba(255,255,255,.44)}
body[data-ds-dark-theme] .zt-root .zt-cal-lunar-festival{color:#ff8a80}
body[data-ds-dark-theme] .zt-root .zt-cal-lunar-term{color:#6fdc9e}
body[data-ds-dark-theme] .zt-root .zt-cal-selected{box-shadow:inset 0 0 0 2px var(--td-brand-color)}
body[data-ds-dark-theme] .zt-root .zt-cal-today .zt-cal-day-num{background:var(--td-brand-color);color:#fff}
.zt-cal-cell{height:104px;min-height:0;padding:6px 8px;border-bottom:1px solid var(--td-component-stroke);border-right:1px solid var(--td-component-stroke);display:flex;flex-direction:column;gap:4px;min-width:0;background:var(--td-bg-color-container);transition:background-color .15s;overflow:hidden;box-sizing:border-box}
.zt-cal-grid:not(.zt-cal-grid-week) .zt-cal-cell:nth-child(7n){border-right:0}
.zt-cal-cell:hover{background:var(--td-brand-color-light,#f2f3ff)}
.zt-cal-weekend{background:#fafafa}
.zt-cal-weekend:hover{background:var(--td-brand-color-light,#f2f3ff)}
.zt-cal-blank{background:var(--td-bg-color-page)}
.zt-cal-blank:hover{background:var(--td-bg-color-page)}
.zt-cal-day{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.zt-cal-day-left{display:flex;align-items:center;gap:4px;min-width:0}
.zt-cal-lunar{font-size:11px;line-height:16px;color:var(--td-text-color-placeholder);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}
.zt-cal-lunar-festival{color:#d54941}
.zt-cal-lunar-term{color:#2ba471}
.zt-cal-day-week{font-size:11px;color:var(--td-text-color-placeholder)}
.zt-cal-holiday{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 3px;border-radius:4px;color:#fff;font-size:10px;line-height:16px;font-weight:500;box-sizing:border-box}
.zt-cal-holiday-rest{background:var(--td-brand-color)}
.zt-cal-holiday-work{background:#e34d59}
.zt-cal-grid-week .zt-cal-cell{height:624px;min-height:624px}
.zt-cal-day-num{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;border-radius:50%;font-size:12px;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums}
.zt-cal-today .zt-cal-day-num{background:var(--td-brand-color);color:#fff;font-weight:600}
.zt-cal-selected{box-shadow:inset 0 0 0 2px var(--td-brand-color-focus, rgba(0,82,217,.35))}
.zt-cal-tasks{display:flex;flex-direction:column;gap:4px;overflow:hidden;margin-top:2px}
.zt-cal-tasks-month{gap:4px;margin-top:1px}
.zt-cal-task{display:block;padding:0;border-radius:6px;color:var(--td-text-color-primary);font-size:12px;line-height:16px;text-decoration:none;cursor:grab;border:0;background:transparent;transition:background-color .15s,border-color .15s;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;user-select:none}
.zt-cal-task-link{display:block;color:inherit;background:transparent;border:0;padding:0;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-cal-task-title-input{display:block;width:100%;min-width:0;height:16px;padding:0 2px;margin:0;border:1px solid var(--td-brand-color);border-radius:3px;background:var(--td-bg-color-container);font:inherit;font-size:inherit;line-height:14px;color:var(--td-text-color-primary);outline:none}
.zt-cal-task-week{display:flex;align-items:flex-start;gap:6px;white-space:normal;padding:3px 7px;border-left:3px solid var(--zt-task-accent,var(--td-brand-color));background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 12%,transparent);color:var(--td-text-color-primary)}
.zt-cal-task-month{display:flex;align-items:center;gap:5px;padding:2px 7px;line-height:14px;font-size:11px;max-height:20px;flex:0 0 auto;white-space:nowrap;overflow:hidden;border-left:3px solid var(--zt-task-accent,var(--td-brand-color));background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 12%,transparent);color:var(--td-text-color-primary)}
.zt-cal-task-month .zt-cal-task-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-cal-task-month .zt-cal-task-check{width:12px;height:12px;margin:0}
.zt-cal-task-month .zt-cal-task-title-input{flex:1;width:auto;min-width:0}
.zt-cal-tasks-month .zt-cal-task-link{border-left-width:2px;padding:1px 6px}
.zt-cal-task-week .zt-cal-task-link{flex:1;min-width:0;white-space:normal;word-break:break-all;max-height:32px;overflow:hidden}
.zt-cal-task-check{width:13px;height:13px;margin:2px 0 0;flex:0 0 auto;accent-color:var(--td-brand-color);cursor:pointer}
.zt-cal-task-done,.zt-cal-task-done:hover{background:var(--td-bg-color-container-hover);border-color:transparent;color:var(--td-text-color-placeholder);cursor:grab;box-shadow:none}
.zt-cal-task-done:active{cursor:grabbing}
.zt-cal-task-check:disabled{pointer-events:none;cursor:grab}
.zt-cal-task-done .zt-cal-task-link{color:var(--td-text-color-placeholder)}
.zt-cal-task:hover{background:var(--td-brand-color-light, #e3f2fd);border-color:var(--td-brand-color);color:var(--td-text-color-brand)}
.zt-cal-task-inactive,.zt-cal-task-inactive:hover{background:var(--td-bg-color-container-hover);border-color:transparent;color:var(--td-text-color-placeholder);box-shadow:none}
.zt-cal-task-inactive .zt-cal-task-link{color:var(--td-text-color-placeholder)}
.zt-cal-task-mark{width:14px;height:14px;margin:1px 0 0;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1}
.zt-cal-task:active{cursor:grabbing}
.zt-cal-task.zt-cal-task-dragging{opacity:.55;border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-light);cursor:grabbing}
.zt-cal-task.zt-cal-task-drop-before{box-shadow:inset 0 2px 0 var(--td-brand-color)}
.zt-cal-task.zt-cal-task-drop-after{box-shadow:inset 0 -2px 0 var(--td-brand-color)}

.zt-day-view{display:grid;grid-template-columns:56px minmax(0,1fr) 300px;align-items:stretch;background:var(--td-bg-color-container);min-height:0}
.zt-day-axis{position:relative;border-right:1px solid var(--td-component-stroke);background:#fff;box-sizing:border-box}
.zt-day-slot{position:relative;box-sizing:border-box;border-bottom:1px solid rgba(15,23,42,.06)}
.zt-day-slot>span{position:absolute;top:-7px;right:6px;font-size:10px;line-height:14px;color:var(--td-text-color-placeholder);font-variant-numeric:tabular-nums;background:#fff;padding:0 1px;z-index:1}
.zt-day-slot:first-child>span{top:2px}
.zt-day-lane{position:relative;overflow:hidden;box-sizing:border-box;border-right:1px solid var(--td-component-stroke);background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,rgba(15,23,42,.055) 27px,rgba(15,23,42,.055) 28px),repeating-linear-gradient(to bottom,transparent 0,transparent 55px,rgba(15,23,42,.1) 55px,rgba(15,23,42,.1) 56px);background-color:var(--td-bg-color-container)}
.zt-day-now-line{position:absolute;left:0;right:0;height:2px;background:#e34d59;z-index:3;pointer-events:none;box-shadow:0 0 0 1px rgba(227,77,89,.12)}
.zt-day-now-label{position:absolute;left:5px;transform:translateY(-50%);z-index:4;padding:1px 5px;border-radius:4px;background:#e34d59;color:#fff;font-size:9px;line-height:14px;font-weight:600;font-variant-numeric:tabular-nums;pointer-events:none}
.zt-day-empty{position:absolute;left:50%;top:120px;transform:translateX(-50%);font-size:12px;color:var(--td-text-color-placeholder);pointer-events:none;white-space:nowrap}
.zt-day-event{position:absolute;z-index:2;box-sizing:border-box;padding:4px 7px 3px;border-radius:7px;border:1px solid transparent;border-bottom:2px solid #fff;border-left:3px solid var(--zt-task-accent,var(--td-brand-color));background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 12%,transparent);color:var(--td-text-color-primary);cursor:grab;overflow:hidden;transition:background-color .15s,border-color .15s,box-shadow .15s;user-select:none;touch-action:none}
.zt-day-event:hover{background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 20%,#fff);box-shadow:0 2px 8px rgba(0,0,0,.12)}
.zt-day-event-selected{box-shadow:0 0 0 2px var(--td-brand-color),0 2px 8px rgba(0,82,217,.14)}
.zt-day-event-copying{outline:2px dashed var(--td-brand-color);outline-offset:-2px;opacity:.92}
.zt-day-event-copy-tag{margin-left:6px;padding:0 5px;border-radius:4px;background:var(--td-brand-color);color:#fff;font-size:10px;line-height:14px;vertical-align:1px}
.zt-day-event-dragging{cursor:grabbing;z-index:6;opacity:.96;box-shadow:0 8px 20px rgba(15,23,42,.18)}
.zt-day-event-head{display:flex;align-items:flex-start;gap:5px;min-width:0}
.zt-day-event-check{width:12px;height:12px;margin:2px 0 0;flex:0 0 auto;accent-color:var(--td-brand-color);cursor:pointer}
.zt-day-event-mark{width:12px;height:12px;margin:2px 0 0;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;font-size:9px;line-height:1}
.zt-day-event-title{flex:1;min-width:0;font-size:12px;line-height:15px;font-weight:500;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all}
.zt-day-event-title-input{flex:1 1 auto;min-width:0;height:20px;padding:0 4px;border:1px solid var(--td-brand-color);border-radius:4px;background:var(--td-bg-color-container);font-size:12.5px;color:var(--td-text-color-primary);outline:none}
.zt-day-event-time{display:block;margin-top:2px;font-size:10px;line-height:13px;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-day-event-short{display:flex;align-items:center;gap:6px;padding:2px 6px}
.zt-day-event-short .zt-day-event-head{flex:1 1 auto;min-width:0;align-items:center;gap:4px}
.zt-day-event-short .zt-day-event-time{display:block;flex:0 0 auto;margin-top:0;font-size:9px;line-height:12px}
.zt-day-event-short .zt-day-event-title{-webkit-line-clamp:1;line-height:14px}
.zt-day-event-done,.zt-day-event-done:hover{background:var(--td-bg-color-container-hover);border-color:transparent;color:var(--td-text-color-placeholder);border-left-color:var(--td-text-color-placeholder)}
.zt-day-event-done .zt-day-event-title{color:var(--td-text-color-placeholder)}
.zt-day-event-inactive,.zt-day-event-inactive:hover{background:var(--td-bg-color-container-hover);border-color:transparent;color:var(--td-text-color-placeholder);border-left-color:var(--td-text-color-placeholder)}
.zt-day-event-inactive .zt-day-event-title{color:var(--td-text-color-placeholder)}
.zt-day-event.zt-day-event-pause,.zt-day-event.zt-day-event-cancel{background:var(--td-bg-color-container-hover)}
.zt-day-event-done,.zt-day-event-done:hover,.zt-day-event-inactive,.zt-day-event-inactive:hover,.zt-day-event.zt-day-event-pause,.zt-day-event.zt-day-event-cancel{border-bottom-color:#fff}
.zt-day-resize{position:absolute;left:0;right:0;height:7px;z-index:4;cursor:ns-resize;touch-action:none}
.zt-day-resize-top{top:0;border-radius:7px 7px 0 0}
.zt-day-resize-bottom{bottom:0;border-radius:0 0 7px 7px}
.zt-day-resize:after{content:'';position:absolute;left:12px;right:12px;height:2px;border-radius:2px;background:transparent;transition:background-color .15s}
.zt-day-resize-top:after{top:2px}
.zt-day-resize-bottom:after{bottom:2px}
.zt-day-event:hover .zt-day-resize:after{background:rgba(0,82,217,.28)}
.zt-day-resize:hover:after{background:var(--td-brand-color)}
.zt-day-detail{min-width:0;overflow:auto;box-sizing:border-box;padding:14px 14px 108px;background:var(--td-bg-color-container);border-left:1px solid var(--td-component-stroke)}
.zt-day-detail-empty{display:flex;flex-direction:column;justify-content:flex-start;padding-top:26px}
.zt-day-detail-empty-title{font-size:13px;font-weight:600;color:var(--td-text-color-primary);margin-bottom:8px}
.zt-day-detail-empty p{margin:0;font-size:12px;line-height:19px;color:var(--td-text-color-placeholder)}
.zt-day-detail-loading{font-size:12px;color:var(--td-text-color-placeholder)}
.zt-day-detail-head{display:flex;align-items:flex-start;gap:10px;margin-bottom:8px}
.zt-day-detail-title{flex:1;min-width:0;font-size:14px;line-height:20px;font-weight:600;color:var(--td-text-color-primary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;word-break:break-all}
.zt-day-detail-open{flex:0 0 auto;font-size:11px;line-height:20px;color:var(--td-brand-color);text-decoration:none}
.zt-day-detail-open:hover{text-decoration:underline}
.zt-day-detail-meta{display:flex;align-items:center;gap:8px;margin-bottom:7px}
.zt-day-detail-time{font-size:12px;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums;margin-bottom:10px}
.zt-day-detail-time span{margin-left:7px;color:var(--td-text-color-placeholder);font-size:11px}
.zt-day-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.zt-day-field-label{font-size:11px;line-height:16px;color:var(--td-text-color-placeholder)}
.zt-day-field-label-strong{font-size:12.5px;line-height:18px;font-weight:600;color:var(--td-text-color-primary);display:flex;align-items:center;gap:6px;padding-top:2px;border-top:1px dashed var(--td-component-stroke);margin-top:2px}
.zt-day-select{width:100%;height:30px;padding:0 8px;border:1px solid var(--td-component-stroke);border-radius:5px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);font-size:12px;outline:none;box-sizing:border-box}
.zt-day-select:focus{border-color:var(--td-brand-color)}
.zt-day-detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 10px;padding:9px 0 10px;margin-bottom:2px;border-top:1px solid var(--td-component-stroke);border-bottom:1px solid var(--td-component-stroke);font-size:11px;line-height:17px;color:var(--td-text-color-placeholder)}
.zt-day-detail-grid b{display:block;font-weight:500;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums;word-break:break-all}
.zt-day-desc-field{margin-top:10px}
.zt-day-desc{width:100%;min-height:104px;resize:vertical;box-sizing:border-box;padding:8px 9px;border:1px solid var(--td-component-stroke);border-radius:5px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);font-size:12px;line-height:18px;outline:none}
.zt-day-desc:focus{border-color:var(--td-brand-color)}
.zt-day-desc-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px}
.zt-day-detail-message{font-size:11px;color:#2ba471}
.zt-day-detail-error{font-size:11px;color:#d54941}
.zt-day-detail-error-block{padding:10px 0;font-size:12px;color:#d54941}
body[data-ds-dark-theme] .zt-root .zt-day-axis{background:#181818}
body[data-ds-dark-theme] .zt-root .zt-day-slot>span{background:#181818}
body[data-ds-dark-theme] .zt-root .zt-day-slot{border-bottom-color:rgba(255,255,255,.06)}
body[data-ds-dark-theme] .zt-root .zt-day-slot>span{background:#181818}
body[data-ds-dark-theme] .zt-root .zt-day-lane{background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,rgba(255,255,255,.055) 27px,rgba(255,255,255,.055) 28px),repeating-linear-gradient(to bottom,transparent 0,transparent 55px,rgba(255,255,255,.09) 55px,rgba(255,255,255,.09) 56px);background-color:#181818}
body[data-ds-dark-theme] .zt-root .zt-day-event{background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 30%,transparent);color:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 60%,#fff)}
body[data-ds-dark-theme] .zt-root .zt-cal-task-week,body[data-ds-dark-theme] .zt-root .zt-cal-task-month{background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 30%,transparent);color:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 60%,#fff)}
body[data-ds-dark-theme] .zt-root .zt-day-event:hover{background:color-mix(in srgb,var(--zt-task-accent,var(--td-brand-color)) 40%,#1b2534)}
body[data-ds-dark-theme] .zt-root .zt-day-event-done,body[data-ds-dark-theme] .zt-root .zt-day-event-inactive{background:#2c2c2c;color:rgba(255,255,255,.42);border-left-color:rgba(255,255,255,.3)}
body[data-ds-dark-theme] .zt-root .zt-day-event-done .zt-day-event-title,body[data-ds-dark-theme] .zt-root .zt-day-event-inactive .zt-day-event-title{color:rgba(255,255,255,.42)}
body[data-ds-dark-theme] .zt-root .zt-day-detail{background:var(--td-bg-color-container)}

.zt-modal-dialog{position:fixed;inset:0;width:100vw;height:100vh;max-width:100vw;max-height:100vh;margin:0;padding:24px;border:0;background:transparent;display:flex;align-items:center;justify-content:center;box-sizing:border-box;overflow:auto}
.zt-modal-dialog::backdrop{background:rgba(0,0,0,.4)}
.zt-modal{width:520px;max-width:100%;border-radius:8px;background:var(--td-bg-color-container);box-shadow:0 12px 40px rgba(0,0,0,.18);display:flex;flex-direction:column;max-height:calc(100vh - 48px);overflow:visible}
.zt-modal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:20px 24px 0}
.zt-modal-title{font-size:16px;font-weight:600;color:var(--td-text-color-primary);line-height:24px}
.zt-modal-close{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--td-text-color-secondary);cursor:pointer}
.zt-modal-close:hover{background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-modal-body{padding:16px 24px 4px;display:flex;flex-direction:column;gap:16px;overflow:visible}
.zt-modal.zt-modal-batch{width:760px}
.zt-modal.zt-modal-settings{width:720px}
.zt-wl{display:flex;flex-direction:column;gap:10px;padding:14px 16px 16px;border:1px solid var(--td-component-stroke);border-radius:16px;background:var(--td-bg-color-container);box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-wl-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.zt-wl-title{margin:0;font-size:15px;font-weight:600;color:var(--td-text-color-primary)}
.zt-wl-hint{margin:4px 0 0;font-size:12px;color:var(--td-text-color-secondary)}
.zt-wl-tabs{display:flex;gap:4px;padding:3px;border-radius:10px;background:var(--td-bg-color-secondarycontainer)}
.zt-wl-tab{height:26px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--td-text-color-secondary);font-size:12px;cursor:pointer}
.zt-wl-tab-active{background:var(--td-bg-color-container);color:var(--td-text-color-brand);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.zt-wl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.zt-wl-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--td-component-stroke);border-radius:12px;background:var(--td-bg-color-secondarycontainer)}
.zt-wl-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.zt-wl-card-name{font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-wl-card-total{font-size:12px;color:var(--td-text-color-secondary);font-variant-numeric:tabular-nums}
.zt-wl-rows{display:flex;flex-direction:column;gap:6px}
.zt-wl-row{display:grid;grid-template-columns:96px minmax(0,1fr) 44px;align-items:center;gap:8px;font-size:12px;color:var(--td-text-color-secondary)}
.zt-wl-row-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-wl-bar-track{height:8px;border-radius:999px;background:var(--td-bg-color-container);overflow:hidden}
.zt-wl-bar{display:block;height:100%;border-radius:999px;background:var(--td-brand-color)}
.zt-wl-row-value{text-align:right;font-variant-numeric:tabular-nums;color:var(--td-text-color-primary)}
.zt-wl-table{max-height:380px;overflow:auto}
.zt-table-wl{width:100%;border-collapse:collapse}
.zt-wl-name{font-weight:600;color:var(--td-text-color-primary);white-space:nowrap}
.zt-wl-iter{max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-wl-col-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.zt-sync-cards{display:flex;flex-direction:column;gap:10px;margin-top:2px}
.zt-sync-card{display:block;width:100%;text-align:left;padding:13px 15px;border:1px solid var(--td-component-stroke);border-left:3px solid var(--td-component-stroke);border-radius:12px;background:var(--td-bg-color-container);cursor:pointer;transition:border-color .15s,box-shadow .15s}
.zt-sync-card:hover{border-color:var(--td-brand-color);box-shadow:0 2px 8px rgba(0,0,0,.06)}
.zt-sync-card:focus-visible{outline:2px solid var(--td-brand-color);outline-offset:1px}
.zt-sync-card-ready{border-left-color:var(--td-brand-color)}
.zt-sync-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.zt-sync-card-title{font-size:14px;font-weight:600;color:var(--td-text-color-primary)}
.zt-sync-chip{flex:0 0 auto;font-size:11px;line-height:18px;padding:0 8px;border-radius:9px;background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-placeholder)}
.zt-sync-chip-on{background:var(--td-brand-color-light);color:var(--td-text-color-brand)}
.zt-sync-card-desc{margin-top:5px;font-size:12px;line-height:1.6;color:var(--td-text-color-secondary)}
.zt-sync-card-state{margin-top:6px;font-size:12px;color:var(--td-text-color-placeholder);word-break:break-all}
.zt-sync-card-go{display:none}
.zt-sync-page{padding-top:2px}
.zt-sync-back{margin:0 0 6px;padding:0;border:0;background:none;font-size:12px;color:var(--td-text-color-brand);cursor:pointer}
.zt-sync-back:hover{text-decoration:underline}
.zt-sync-accounts{margin-top:4px}
.zt-sync-accounts-empty{padding:12px;border:1px dashed var(--td-component-stroke);border-radius:10px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-sync-account{margin-top:10px;padding:10px 12px;border:1px solid var(--td-component-stroke);border-radius:10px;background:var(--td-bg-color-container)}
.zt-sync-account-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.zt-sync-account-name{font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-sync-account-tools{display:flex;gap:6px}
.zt-sync-account-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
@media (max-width:1080px){.zt-sync-account-grid{grid-template-columns:minmax(0,1fr)}}
.zt-sync-account-grid .zt-field{margin:0}
.zt-btn-sm{height:26px;padding:0 10px;font-size:12px}
.zt-sync-inline-hint{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:6px 0 2px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-sync-inline-link{padding:0;border:0;background:none;font-size:12px;color:var(--td-text-color-brand);cursor:pointer}
.zt-sync-inline-link:hover{text-decoration:underline}
.zt-caldav-feed-heading{margin-top:14px;padding-top:12px;border-top:1px solid var(--td-component-stroke)}
.zt-settings-group > .zt-caldav-feed-heading:first-child{margin-top:0;padding-top:0;border-top:0}
.zt-caldav-label-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.zt-btn-sm{height:26px;padding:0 10px;font-size:12px}
.zt-sync-inline-hint{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:6px 0 2px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-sync-inline-link{padding:0;border:0;background:none;font-size:12px;color:var(--td-text-color-brand);cursor:pointer}
.zt-sync-inline-link:hover{text-decoration:underline}
.zt-calendar-picker{display:flex;flex-direction:column;gap:4px;max-height:190px;overflow-y:auto;padding:6px 8px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-secondarycontainer)}
.zt-calendar-option{display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:6px;font-size:12px;color:var(--td-text-color-primary);cursor:pointer}
.zt-calendar-option:hover{background:var(--td-bg-color-container)}
.zt-calendar-option-on{background:var(--td-bg-color-container)}
.zt-calendar-option input{margin:0}
.zt-calendar-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-calendar-source{flex:0 0 auto;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-caldav-actions{display:flex;gap:8px;margin:2px 0 10px}
.zt-caldav-msg{color:var(--td-success-color)}
.zt-caldav-msg-error{color:var(--td-error-color)}
.zt-caldav-feed-heading{margin-top:6px;padding-top:12px;border-top:1px dashed var(--td-component-stroke)}
.zt-settings-body{padding:0!important;display:block!important;overflow:hidden}
.zt-settings-panel{overflow-y:auto;overflow-x:hidden;min-height:0;box-sizing:border-box;padding-right:6px}
.zt-settings-panel::-webkit-scrollbar{width:8px}
.zt-settings-panel::-webkit-scrollbar-thumb{background:var(--td-component-stroke);border-radius:4px}
.zt-settings-layout{display:grid;grid-template-columns:168px minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;height:min(520px,calc(100vh - 260px));min-height:360px;border-top:1px solid var(--td-component-stroke)}
.zt-settings-nav{display:flex;flex-direction:column;gap:2px;padding:14px 10px;border-right:1px solid var(--td-component-stroke);background:var(--td-bg-color-container);min-width:0}
.zt-settings-tab{height:36px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--td-text-color-secondary);font:var(--td-font-body-medium);font-size:13px;text-align:left;cursor:pointer;white-space:nowrap}
.zt-settings-tab:hover{background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-settings-tab-active,.zt-settings-tab-active:hover{background:var(--td-brand-color-light);color:var(--td-brand-color);font-weight:600}
.zt-settings-panel{padding:18px 22px 10px;overflow:auto;display:flex;flex-direction:column;gap:16px;min-width:0}
.zt-settings-group{display:flex;flex-direction:column;gap:16px;min-width:0}
.zt-settings-heading{display:flex;flex-direction:column;gap:4px;padding-bottom:2px}
.zt-settings-title{font-size:14px;font-weight:600;line-height:22px;color:var(--td-text-color-primary)}
.zt-settings-sub{font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-settings-foot{grid-column:1 / -1;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:6px;padding:8px 16px;border-top:1px solid var(--td-component-stroke);background:var(--td-bg-color-container);font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-settings-copy{color:var(--td-text-color-placeholder)}
.zt-settings-sep{color:var(--td-text-color-placeholder);opacity:.6}
.zt-settings-link{color:var(--td-text-color-brand);text-decoration:none;border-bottom:1px dashed transparent}
.zt-settings-link:hover{text-decoration:underline}
@media (max-width:640px){.zt-settings-layout{grid-template-columns:132px minmax(0,1fr)}.zt-settings-panel{padding:14px 16px 8px}}
.zt-task-modal-tabs{display:flex;gap:4px;padding:10px 24px 0;margin-top:8px;border-bottom:1px solid var(--td-component-stroke)}
.zt-task-modal-tab{position:relative;height:34px;padding:0 12px;border:0;background:transparent;color:var(--td-text-color-secondary);cursor:pointer;font:var(--td-font-body-medium);font-size:13px;white-space:nowrap}
.zt-task-modal-tab:hover{color:var(--td-text-color-primary)}
.zt-task-modal-tab-active{color:var(--td-brand-color);font-weight:600}
.zt-task-modal-tab-active:after{content:'';position:absolute;left:10px;right:10px;bottom:-1px;height:2px;border-radius:2px 2px 0 0;background:var(--td-brand-color)}
.zt-modal-body-batch{padding-top:14px;gap:12px;max-height:calc(100vh - 238px);overflow:auto}
.zt-batch-textarea{min-height:138px!important;resize:vertical}
.zt-batch-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:-4px}
.zt-batch-count{font-size:12px;color:var(--td-text-color-secondary)}
.zt-batch-identify{height:30px;padding:0 18px}
.zt-batch-hint{font-size:12px;line-height:18px;color:var(--td-text-color-placeholder);margin-top:-4px}
.zt-batch-result{display:flex;flex-direction:column;gap:8px}
.zt-batch-result-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:2px}
.zt-batch-result-title{font-size:13px;font-weight:600;color:var(--td-text-color-primary)}
.zt-batch-result-sub{font-size:12px;color:var(--td-text-color-secondary)}
.zt-batch-list{display:flex;flex-direction:column;gap:8px}
.zt-batch-row{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container)}
.zt-batch-row-head{display:flex;align-items:center;gap:8px;min-width:0}
.zt-batch-index{font-size:11px;color:var(--td-text-color-placeholder);font-variant-numeric:tabular-nums;flex:0 0 auto}
.zt-batch-title{flex:1;min-width:0;font-size:13px;font-weight:500;color:var(--td-text-color-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-batch-match{flex:0 0 auto;padding:1px 6px;border-radius:4px;background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-secondary);font-size:11px;line-height:16px}
.zt-batch-match-hit{background:var(--td-success-color-light,#e8f8f0);color:var(--td-success-color,#2ba471)}
.zt-batch-remove{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:4px;background:transparent;color:var(--td-text-color-placeholder);cursor:pointer;flex:0 0 auto}
.zt-batch-remove:hover{background:var(--td-bg-color-container-hover);color:var(--td-error-color,#d54941)}
.zt-batch-controls{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) 132px;gap:8px}
.zt-batch-control{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:11px;color:var(--td-text-color-secondary)}
.zt-batch-control .zt-input{height:30px;min-height:30px;padding:0 8px;font-size:12px;line-height:28px}
.zt-batch-control select.zt-input{appearance:auto;padding-right:24px}
.zt-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:20px 24px 24px}
.zt-modal .zt-field{display:flex;flex-direction:column;align-items:stretch;gap:6px;text-align:left}
.zt-modal .zt-field-label{display:flex;align-items:center;gap:2px;font-size:13px;line-height:20px;color:var(--td-text-color-primary);white-space:nowrap}
.zt-modal .zt-field-required{color:var(--td-error-color,#d54941);font-weight:600;line-height:18px}
.zt-modal .zt-field-label-text{line-height:18px}
.zt-modal .zt-input,.zt-modal .zt-textarea{width:100%;box-sizing:border-box;min-height:0;border:1px solid var(--td-border-level-2-color,#dcdcdc);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);font-size:13px;transition:border-color .15s,box-shadow .15s}
.zt-modal .zt-input{height:32px;padding:0 10px;line-height:30px}
.zt-modal .zt-textarea{height:auto;min-height:76px;padding:8px 10px;line-height:20px;resize:vertical;font-family:inherit}
.zt-modal .zt-input:hover,.zt-modal .zt-textarea:hover{border-color:var(--td-brand-color)}
.zt-modal .zt-input:focus,.zt-modal .zt-textarea:focus{outline:none;border:1px solid var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus,rgba(0,82,217,.2))}
.zt-modal .zt-input::placeholder,.zt-modal .zt-textarea::placeholder{color:var(--td-text-color-placeholder)}
.zt-select-field{position:relative}
.zt-select-trigger{width:100%;height:32px;padding:0 10px;box-sizing:border-box;display:flex;align-items:center;gap:8px;border:1px solid var(--td-border-level-2-color,#dcdcdc);border-radius:6px;background:var(--td-bg-color-container);cursor:pointer;font:var(--td-font-body-medium);font-size:13px;color:var(--td-text-color-primary);text-align:left;transition:border-color .15s,box-shadow .15s}
.zt-select-trigger:hover{border-color:var(--td-brand-color)}
.zt-select-field-open .zt-select-trigger{border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus,rgba(0,82,217,.2))}
.zt-select-trigger-disabled{opacity:.6;cursor:default;background:var(--td-bg-color-container-hover)}
.zt-select-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-select-placeholder{flex:1;min-width:0;color:var(--td-text-color-placeholder);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-select-arrow{display:inline-flex;color:var(--td-text-color-placeholder);flex:0 0 auto;transition:transform .15s}
.zt-select-field-open .zt-select-arrow{transform:rotate(180deg)}
.zt-select-popup{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:20;max-height:240px;overflow:auto;padding:4px 0;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);box-shadow:0 6px 24px rgba(0,0,0,.14);scrollbar-width:thin}
.zt-select-search-wrap{padding:6px;border-bottom:1px solid var(--td-component-stroke);position:sticky;top:0;background:var(--td-bg-color-container);z-index:1}
.zt-select-search{width:100%;height:28px;padding:0 8px;box-sizing:border-box;border:1px solid var(--td-border-level-2-color,#dcdcdc);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);font-size:12px;outline:none}
.zt-select-search:focus{border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus,rgba(0,82,217,.2))}
.zt-select-search::placeholder{color:var(--td-text-color-placeholder)}
.zt-select-group{padding:6px 12px 4px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-select-option{width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;border:0;background:transparent;cursor:pointer;font-size:13px;color:var(--td-text-color-primary);text-align:left}
.zt-select-option:hover{background:var(--td-bg-color-container-hover)}
.zt-select-option-active{background:var(--td-brand-color-light,#f2f3ff);color:var(--td-text-color-brand)}
.zt-select-option-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-select-empty{padding:10px 12px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-option-status{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;font-size:12px;color:var(--td-text-color-secondary)}
.zt-status-dot{width:6px;height:6px;border-radius:50%;display:inline-block}
.zt-status-dot-doing{background:#2ba471}
.zt-status-dot-wait{background:#b9b9b9}
.zt-modal .zt-field-error{padding:8px 10px;border-radius:6px;background:var(--td-error-color-1,#fff0ef);color:var(--td-error-color,#d54941);font-size:12px}
.zt-btn{height:32px;padding:0 18px;border-radius:6px;border:1px solid transparent;cursor:pointer;font-size:13px}
.zt-btn-ghost{border-color:var(--td-border-level-2-color,#dcdcdc);background:transparent;color:var(--td-text-color-secondary)}
.zt-btn-ghost:hover{color:var(--td-text-color-primary);border-color:var(--td-brand-color)}
.zt-btn-primary{background:var(--td-brand-color);color:#fff}
.zt-btn-primary:hover{background:var(--td-brand-color-hover)}
.zt-btn-primary:disabled{opacity:.6;cursor:default}
.zt-btn-danger{display:inline-flex;align-items:center;gap:4px;background:var(--td-error-color);color:#fff}.zt-chip-btn-danger{display:inline-flex;align-items:center;gap:4px;color:var(--td-error-color);border-color:color-mix(in srgb,var(--td-error-color) 40%,transparent)}
.zt-chip-btn-danger:hover{background:color-mix(in srgb,var(--td-error-color) 10%,transparent)}
.zt-chip-btn-danger svg{color:var(--td-error-color)}

.zt-btn-danger:hover{background:var(--td-error-color-hover,#d54941)}
.zt-btn-danger:disabled{opacity:.6;cursor:default}
.zt-popup .zt-popup-item-danger{color:var(--td-error-color);gap:6px}.zt-popup .zt-popup-item-icon{gap:8px}
.zt-popup .zt-popup-item-icon svg{flex:0 0 auto;color:var(--td-text-color-placeholder)}
.zt-popup .zt-popup-item-icon:hover svg{color:var(--td-text-color-primary)}
.zt-popup .zt-popup-item-icon.zt-popup-item-danger svg{color:var(--td-error-color)}
.zt-popup .zt-popup-item-icon .zt-popup-item-arrow{margin-left:auto;color:var(--td-text-color-placeholder)}

.zt-popup .zt-popup-item-danger svg{flex:0 0 auto}
.zt-popup .zt-popup-item-danger:hover{background:var(--td-error-color-light,#fff0ed);color:var(--td-error-color)}
.zt-modal-dialog.zt-confirm-dialog{z-index:1200;background:rgba(0,0,0,.28)}
.zt-modal.zt-modal-confirm{width:min(380px,calc(100vw - 48px));background:var(--td-bg-color-container)}.zt-modal.zt-iter-picker{width:min(460px,calc(100vw - 48px))}
.zt-iter-picker-search{width:100%;box-sizing:border-box;height:32px;margin:8px 0 10px;padding:0 10px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:inherit;outline:none}
.zt-iter-picker-search:focus{border-color:var(--td-brand-color)}
.zt-iter-picker-list{max-height:280px;overflow:auto;display:flex;flex-direction:column;gap:2px;margin-bottom:4px}
.zt-iter-picker-item{display:flex;align-items:center;gap:10px;width:100%;padding:7px 8px;border:0;border-radius:8px;background:none;cursor:pointer;text-align:left;font:inherit;color:var(--td-text-color-primary)}
.zt-iter-picker-item:hover{background:var(--td-bg-color-container-hover)}
.zt-iter-picker-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.zt-iter-picker-status{flex:0 0 auto;font-size:11px;padding:1px 8px;border-radius:999px;background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-secondary)}
.zt-iter-picker-status-doing{background:var(--td-brand-color-light);color:var(--td-text-color-brand)}
.zt-iter-picker-empty{padding:14px 8px;color:var(--td-text-color-placeholder);font-size:12.5px}
.zt-iter-picker-current{flex:0 0 auto;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-iter-picker-item:disabled{opacity:.55;cursor:default}
.zt-iter-picker-item:disabled:hover{background:none}

.zt-confirm-text{font-size:13px;line-height:1.6;color:var(--td-text-color-primary);word-break:break-word}
.zt-confirm-hint{margin-top:6px;font-size:12px;line-height:1.6;color:var(--td-text-color-placeholder)}
.zt-only-mine-switch{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;padding:2px 4px;border-radius:6px;cursor:pointer;user-select:none;-webkit-app-region:no-drag}
.zt-only-mine-switch:hover{background:var(--td-bg-color-container-hover)}
.zt-only-mine-label{font-size:12px;line-height:18px;color:var(--td-text-color-secondary);white-space:nowrap}
.zt-cell-me{color:var(--td-error-color);font-weight:500}
@container (max-width:430px){.zt-main-head .zt-current{display:none}}
.zt-current{flex:0 1 auto;min-width:120px;max-width:280px;font:var(--td-font-body-small);color:var(--td-text-color-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}
.zt-table-wrap{display:flex;flex-direction:column;flex:1 1 0;overflow:auto;min-height:0;min-width:0;background:#fff}
.zt-empty-state{display:flex;flex-direction:column;align-items:center;justify-content:center;margin:auto;padding:24px;text-align:center;font:var(--td-font-body-medium)}
.zt-empty-image{display:flex;align-items:center;justify-content:center;color:var(--zt-icon-muted)}
.zt-empty-title{margin-top:8px;font:var(--td-font-body-medium);color:var(--td-text-color-secondary)}
.zt-empty-description{margin-top:4px;font:var(--td-font-body-small);color:var(--td-text-color-placeholder)}
.zt-table{width:100%;min-width:0;border-collapse:separate;border-spacing:0;table-layout:fixed;font:var(--td-font-body-medium)}
.zt-table th{user-select:none}
.zt-table th.zt-col-dragging{opacity:.45}
.zt-table th.zt-col-drop-before:before,.zt-table th.zt-col-drop-after:before{content:'';position:absolute;top:0;bottom:0;width:2px;background:var(--td-brand-color);z-index:4;pointer-events:none}
.zt-table th.zt-col-drop-before:before{left:0}
.zt-table th.zt-col-drop-after:before{right:0}
.zt-col-resize{position:absolute;top:0;right:0;bottom:0;width:6px;z-index:3;cursor:col-resize;user-select:none;touch-action:none}
.zt-col-resize:after{content:'';position:absolute;right:2px;top:7px;bottom:7px;width:1px;border-radius:1px;background:transparent;transition:background-color .1s linear}
.zt-table th:hover .zt-col-resize:after{background:var(--td-border-level-2-color)}
.zt-table th .zt-col-resize:hover:after,.zt-table th .zt-col-resize.zt-resizing:after{background:var(--td-brand-color);width:2px}
.zt-table.zt-cols-fixed{min-width:100%}
.zt-th-btn{display:flex;align-items:center;gap:2px;min-width:0;max-width:100%;margin:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;font-weight:inherit;line-height:inherit;white-space:nowrap;text-align:left;cursor:pointer;border-radius:var(--zt-radius)}
.zt-th-btn:hover{color:var(--td-text-color-primary)}
.zt-th-btn:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:1px}
.zt-th-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-table th.zt-th-sorted{color:var(--td-text-color-brand)}
.zt-table th.zt-th-sorted .zt-th-btn:hover{color:var(--td-brand-color)}
.zt-sort{display:inline-flex;align-items:center;margin-left:4px;color:var(--zt-icon-brand)}
.zt-table th.zt-col-id{width:10%}.zt-table th.zt-col-title{width:30%}.zt-table th.zt-col-module{width:14%}.zt-table th.zt-col-priority{width:12%}.zt-table th.zt-col-assignee{width:12%}.zt-table th.zt-col-state{width:22%}
.zt-table.zt-table-story th.zt-col-id{width:8%}.zt-table.zt-table-story th.zt-col-title{width:26%}.zt-table.zt-table-story th.zt-col-module{width:12%}.zt-table.zt-table-story th.zt-col-priority{width:9%}.zt-table.zt-table-story th.zt-col-assignee{width:9%}.zt-table.zt-table-story th.zt-col-storystate{width:9%}.zt-table.zt-table-story th.zt-col-state{width:27%}
.zt-table th.zt-col-id,.zt-table td.zt-col-id{min-width:54px}
.zt-table th.zt-col-priority,.zt-table td.zt-col-priority{min-width:56px}
.zt-table th.zt-col-assignee,.zt-table td.zt-col-assignee{min-width:86px}
.zt-table th.zt-col-state,.zt-table td.zt-col-state{min-width:86px}
.zt-table th.zt-col-storystate,.zt-table td.zt-col-storystate{min-width:86px}
.zt-table th.zt-col-bugstatus,.zt-table td.zt-col-bugstatus{min-width:86px;width:86px;white-space:nowrap}
.zt-table th.zt-col-deadline,.zt-table td.zt-col-deadline{min-width:96px}
.zt-table th.zt-col-date,.zt-table td.zt-col-date{min-width:96px}
.zt-table th.zt-col-owner,.zt-table td.zt-col-owner{min-width:96px}
.zt-table.zt-table-task th.zt-col-id{width:8%}.zt-table.zt-table-task th.zt-col-title{width:26%}.zt-table.zt-table-task th.zt-col-module{width:13%}.zt-table.zt-table-task th.zt-col-priority{width:9%}.zt-table.zt-table-task th.zt-col-state{width:16%}.zt-table.zt-table-task th.zt-col-assignee{width:14%}.zt-table.zt-table-task th.zt-col-deadline{width:14%}
.zt-table.zt-table-testtask th.zt-col-id{width:9%}.zt-table.zt-table-testtask th.zt-col-title{width:32%}.zt-table.zt-table-testtask th.zt-col-state{width:12%}.zt-table.zt-table-testtask th.zt-col-owner{width:17%}.zt-table.zt-table-testtask th.zt-col-date{width:15%}
.zt-table.zt-table-report th.zt-col-id{width:9%}.zt-table.zt-table-report th.zt-col-title{width:45%}.zt-table.zt-table-report th.zt-col-testtask{width:30%}.zt-table.zt-table-report th.zt-col-date{width:16%}
@container (max-width: 560px){
.zt-table.zt-table-task th.zt-col-module,.zt-table.zt-table-task td.zt-col-module{display:none}
.zt-table.zt-table-task th.zt-col-priority,.zt-table.zt-table-task td.zt-col-priority{width:14%}
.zt-table.zt-table-testtask th.zt-col-date:nth-of-type(5),.zt-table.zt-table-testtask td.zt-col-date:nth-of-type(5),.zt-table.zt-table-testtask th.zt-col-date:nth-of-type(6),.zt-table.zt-table-testtask td.zt-col-date:nth-of-type(6){display:none}
.zt-table.zt-table-report th.zt-col-testtask,.zt-table.zt-table-report td.zt-col-testtask{display:none}
}
@container (max-width: 480px){
.zt-table.zt-table-task th.zt-col-priority,.zt-table.zt-table-task td.zt-col-priority{display:none}
.zt-table.zt-table-testtask th.zt-col-owner,.zt-table.zt-table-testtask td.zt-col-owner{display:none}
}
.zt-popup-date{display:flex;flex-direction:column;gap:10px;padding:12px}
.zt-popup-date-input{height:32px;padding:0 10px;border:1px solid var(--td-border-level-2-color);border-radius:var(--td-radius-default,6px);background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);box-sizing:border-box;width:100%}
.zt-popup-date-actions{display:flex;justify-content:flex-end;gap:8px}
.zt-popup-date-btn{height:28px;padding:0 12px;border:1px solid var(--td-border-level-2-color);border-radius:var(--td-radius-round,999px);background:transparent;color:var(--td-text-color-secondary);cursor:pointer;font-size:12px}
.zt-popup-date-primary{border-color:var(--td-brand-color);background:var(--td-brand-color);color:#fff}
@container (max-width: 620px){
.zt-table.zt-table-story:not(.zt-cols-fixed) th.zt-col-module,.zt-table.zt-table-story:not(.zt-cols-fixed) td.zt-col-module{display:none}
.zt-table.zt-table-story th.zt-col-id{width:10%}.zt-table.zt-table-story th.zt-col-title{width:30%}.zt-table.zt-table-story th.zt-col-priority{width:12%}.zt-table.zt-table-story th.zt-col-assignee{width:14%}.zt-table.zt-table-story th.zt-col-storystate{width:12%}.zt-table.zt-table-story th.zt-col-state{width:22%}
}
@container (max-width: 480px){
.zt-table.zt-table-story:not(.zt-cols-fixed) th.zt-col-assignee,.zt-table.zt-table-story:not(.zt-cols-fixed) td.zt-col-assignee{display:none}
.zt-table.zt-table-story th.zt-col-id{width:12%}.zt-table.zt-table-story th.zt-col-title{width:36%}.zt-table.zt-table-story th.zt-col-priority{width:14%}.zt-table.zt-table-story th.zt-col-storystate{width:14%}.zt-table.zt-table-story th.zt-col-state{width:24%}
}
.zt-table-wrap{container-type:inline-size}
@container (max-width:440px){
.zt-table:not(.zt-cols-fixed) th.zt-col-id{width:15%}.zt-table:not(.zt-cols-fixed) th.zt-col-title{width:45%}.zt-table:not(.zt-cols-fixed) th.zt-col-priority{width:17%}.zt-table:not(.zt-cols-fixed) th.zt-col-state{width:23%}
.zt-table:not(.zt-cols-fixed) .zt-col-module,.zt-table:not(.zt-cols-fixed) .zt-col-assignee{display:none}
}
@container (max-width:340px){
.zt-table:not(.zt-cols-fixed) th.zt-col-id{width:18%}.zt-table:not(.zt-cols-fixed) th.zt-col-title{width:54%}.zt-table:not(.zt-cols-fixed) th.zt-col-state{width:28%}
.zt-table:not(.zt-cols-fixed) .zt-col-priority{display:none}
}
.zt-table th{position:sticky;top:0;z-index:1;height:40px;padding:0 8px;text-align:left;font-size:12px;line-height:20px;font-weight:500;color:var(--td-text-color-placeholder);background:#fff;border-bottom:1px solid var(--td-component-border);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-table td{height:44px;padding:0 8px;border-bottom:1px solid rgba(15,23,42,.06);color:var(--td-text-color-primary);vertical-align:middle;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body[data-ds-dark-theme] .zt-root .zt-table td{border-bottom-color:rgba(255,255,255,.08)}
.zt-table tbody tr{cursor:grab;transition:background-color .2s linear}
.zt-table tbody tr:hover{background:var(--td-bg-color-container-hover)}
.zt-mono{font-family:var(--td-font-family-code);font-size:12px;color:var(--td-text-color-placeholder)}
.zt-title-cell a{color:var(--td-text-color-primary);text-decoration:none}
.zt-title-cell a:hover{color:var(--td-text-color-brand);text-decoration:underline}
.zt-cell-action{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 6px;margin:-2px -6px;border:0;background:transparent;border-radius:var(--zt-radius);cursor:pointer;font:inherit;color:inherit;text-align:left;overflow:hidden}
.zt-cell-action:hover{background:var(--td-bg-color-container-hover)}
.zt-cell-action.zt-overdue-date{background:#e34d59;color:#fff;font-weight:600;padding:2px 8px;margin:0;border-radius:4px}
.zt-cell-action.zt-overdue-date:hover{background:#c93b47;color:#fff}
.zt-overdue-date .zt-cell-text{color:#fff}
.zt-cell-action:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:0}
.zt-cell-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-cell-caret{display:inline-flex;flex:0 0 auto;color:var(--zt-icon-muted);opacity:0;transition:opacity .1s linear}
.zt-cell-action:hover .zt-cell-caret,.zt-cell-action:focus-visible .zt-cell-caret{opacity:1}
.zt-popup-layer{position:fixed;inset:0;z-index:60}
.zt-popup{position:fixed;z-index:61;box-sizing:border-box;max-height:min(720px,calc(100vh - 16px));overflow:auto;padding:4px;background:var(--td-bg-color-container);border:1px solid var(--td-component-border);border-radius:var(--td-radius-medium);box-shadow:var(--td-shadow-2);display:flex;flex-direction:column;gap:2px}
.zt-popup-head{padding:4px 8px 6px;font:var(--td-font-body-small);color:var(--td-text-color-secondary);border-bottom:1px solid var(--td-component-stroke);margin-bottom:2px}
.zt-cal-status-task{padding:6px 8px 6px;font-size:12px;line-height:16px;color:var(--td-text-color-placeholder);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-cal-status-error{padding:2px 8px 6px;font-size:11px;line-height:16px;color:var(--td-error-color,#e34d59)}
.zt-cal-status-pop .zt-popup-list{gap:1px}
.zt-popup-list{display:flex;flex-direction:column;gap:2px}
.zt-popup-item{display:flex;align-items:center;width:100%;box-sizing:border-box;padding:6px 8px;border:0;background:transparent;border-radius:var(--td-radius-default);cursor:pointer;font:var(--td-font-body-medium);color:var(--td-text-color-primary);text-align:left}
.zt-popup-item-sub{justify-content:space-between;gap:10px}
.zt-popup-item-arrow{color:var(--td-text-color-placeholder);font-size:15px;line-height:1}
.zt-popup-layer-sub{z-index:62;pointer-events:none}
.zt-popup-layer-sub>.zt-popup{pointer-events:auto}
.zt-popup-item:hover:not(:disabled){background:var(--td-bg-color-container-hover)}
.zt-popup-item-active{background:var(--td-brand-color-light);color:var(--td-text-color-brand);font-weight:500}
.zt-popup-item:disabled{opacity:.5;cursor:progress}
.zt-popup-loading{padding:10px 8px;font:var(--td-font-body-small);color:var(--td-text-color-placeholder)}
.zt-toast{position:fixed;left:50%;top:64px;transform:translateX(-50%);z-index:70;max-width:min(520px,82vw);padding:8px 12px;border-radius:var(--td-radius-medium);background:var(--td-error-color-light);border:1px solid var(--td-error-color);color:var(--td-error-color);font:var(--td-font-body-small);box-shadow:var(--td-shadow-2)}
.zt-tag{display:inline-flex;align-items:center;height:24px;max-width:100%;box-sizing:border-box;padding:0 8px;border:1px solid transparent;border-radius:20px;font-weight:400;font-size:12px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.zt-tag-default{background:var(--td-bg-color-secondarycontainer);border-color:var(--td-component-border);color:var(--td-text-color-primary)}
.zt-tag-primary{background:var(--td-brand-color-light);color:var(--td-brand-color)}
.zt-tag-success{background:var(--td-success-color-light);color:var(--td-success-color)}
.zt-tag-warning{background:var(--td-warning-color-light);color:var(--td-warning-color)}
.zt-tag-error{background:var(--td-error-color-light);color:var(--td-error-color)}
.zt-chat{flex:1 1 0;overflow:auto;min-height:0;min-width:0;padding:16px;display:flex;flex-direction:column;gap:16px;background:var(--td-bg-color-container)}
.zt-chat-empty{margin:auto;text-align:center;color:var(--td-text-color-secondary);max-width:300px}
.zt-chat-empty-title{font:var(--td-font-title-small);color:var(--td-text-color-primary);margin-bottom:8px}
.zt-suggestions{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:16px;max-width:320px}
.zt-suggest-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 14px;border:1px solid var(--td-border-level-2-color);border-radius:10px;background:var(--td-bg-color-specialcomponent);color:var(--td-text-color-primary);cursor:pointer;font:var(--td-font-body-medium);transition:color .2s,border-color .2s,background-color .2s}
.zt-suggest-btn:hover{color:var(--td-brand-color-hover);border-color:var(--td-brand-color-hover);background:var(--td-bg-color-container-hover)}
.zt-suggest-btn:focus-visible{outline:2px solid var(--td-brand-color-focus);outline-offset:0}
.zt-msg{display:flex;flex-direction:column;gap:12px;max-width:100%;min-width:0}
.zt-msg-user{align-items:flex-end}
.zt-msg-user .zt-bubble{background:var(--dsw-specific-bubble,var(--td-brand-color-light));color:var(--td-text-color-primary);border-radius:20px;padding:12px 16px;max-width:85%;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.zt-msg-meta{display:flex;align-items:center;gap:10px;padding:0 6px;min-height:24px;font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-msg-time{white-space:nowrap}
.zt-msg-action{width:24px;height:24px;color:var(--td-text-color-placeholder)}
.zt-msg-action:hover:not(:disabled){color:var(--td-text-color-primary)}
.zt-msg-copied,.zt-msg-copied:hover:not(:disabled){color:var(--td-success-color)}
.zt-msg-assistant .zt-bubble{color:var(--td-text-color-primary);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.zt-msg-assistant .zt-bubble.zt-markdown{white-space:normal}
.zt-markdown>:first-child{margin-top:0}
.zt-markdown>:last-child{margin-bottom:0}
.zt-md-p{margin:0 0 8px;line-height:22px}
.zt-md-h{margin:12px 0 6px;line-height:1.4;font-weight:600;color:var(--td-text-color-primary)}
.zt-md-h1{font-size:18px}.zt-md-h2{font-size:16px}.zt-md-h3{font-size:15px}.zt-md-h4,.zt-md-h5,.zt-md-h6{font-size:14px}
.zt-md-list{margin:0 0 8px;padding-left:20px}
.zt-md-li{margin:2px 0;line-height:22px}
.zt-md-code{padding:1px 5px;border-radius:var(--td-radius-small);background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-primary);font-family:var(--td-font-family-code);font-size:12px}
.zt-md-pre{margin:0 0 8px;padding:10px 12px;border-radius:var(--td-radius-medium);background:var(--td-bg-color-secondarycontainer);border:1px solid var(--td-component-stroke);overflow:auto;max-height:360px}
.zt-md-pre code{font-family:var(--td-font-family-code);font-size:12px;line-height:20px;white-space:pre}
.zt-md-quote{margin:0 0 8px;padding:2px 0 2px 10px;border-left:3px solid var(--td-border-level-2-color);color:var(--td-text-color-secondary)}
.zt-md-hr{border:0;height:1px;background:var(--td-component-stroke);margin:10px 0}
.zt-md-link{color:var(--td-text-color-brand);text-decoration:none}
.zt-md-link:hover{text-decoration:underline}
.zt-md-image{max-width:100%;border-radius:var(--td-radius-medium);margin:4px 0}
.zt-md-table-wrap{margin:0 0 8px;overflow:auto;border:1px solid var(--td-component-border);border-radius:var(--td-radius-medium)}
.zt-md-table{width:100%;border-collapse:collapse;font:var(--td-font-body-small)}
.zt-md-table th,.zt-md-table td{padding:6px 10px;border-bottom:1px solid var(--td-component-stroke);text-align:left;vertical-align:top}
.zt-md-table th{background:var(--td-bg-color-secondarycontainer);font-weight:600;color:var(--td-text-color-secondary)}
.zt-md-table tr:last-child td{border-bottom:0}
.zt-typing{font:var(--td-font-body-small);color:var(--td-text-color-placeholder);padding:2px 4px}
.zt-card{border:1px solid var(--zt-card-border);background:var(--zt-card-bg);border-radius:15px;padding:16px;display:flex;flex-direction:column;gap:8px}
.zt-card-primary{border-color:var(--zt-card-primary-border);background:var(--zt-card-primary-bg)}
.zt-edit-hint{margin-left:auto;font:var(--td-font-body-small);color:var(--td-text-color-placeholder)}
.zt-edit-field{display:flex;flex-direction:column;gap:2px;min-width:0}
.zt-edit-label{font:var(--td-font-body-small);color:var(--td-text-color-secondary)}
.zt-edit-title{width:100%;box-sizing:border-box;margin:0;padding:4px 6px;border:1px solid transparent;border-radius:var(--zt-radius);background:transparent;color:var(--td-text-color-primary);font:var(--td-font-title-small);outline:none;transition:background-color .12s linear,border-color .12s linear,box-shadow .12s linear}
.zt-edit-textarea{display:block;width:100%;box-sizing:border-box;min-height:30px;height:auto;padding:4px 6px;border:1px solid transparent;border-radius:var(--zt-radius);background:transparent;color:var(--td-text-color-primary);font:var(--td-font-body-medium);line-height:22px;resize:none;overflow:hidden;outline:none;transition:background-color .12s linear,border-color .12s linear,box-shadow .12s linear}
.zt-edit-title::placeholder,.zt-edit-textarea::placeholder{color:var(--td-text-color-placeholder)}
.zt-edit-title:hover,.zt-edit-textarea:hover{background:var(--td-bg-color-container-hover)}
.zt-edit-title:focus,.zt-edit-textarea:focus{background:var(--td-bg-color-specialcomponent);border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus)}
.zt-plan-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px}
.zt-plan-iter{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;align-items:center;margin-top:2px}
.zt-plan-iter .zt-edit-label{white-space:nowrap}
.zt-plan-iter .zt-plan-select{width:100%}
.zt-plan-select{height:28px;font-size:12px;min-width:0}
.zt-plan-title{flex:1 1 100%;height:28px;font-size:12.5px}
.zt-plan-row .zt-plan-select:nth-of-type(1){flex:1 1 80px;min-width:80px}
.zt-plan-date{flex:0 0 140px;min-width:0;height:28px;font-size:12px;padding:0 4px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font-variant-numeric:tabular-nums}
.zt-plan-priority{flex:0 0 62px}
.zt-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.zt-card-tag{display:inline-flex;align-items:center;height:24px;padding:0 8px;border-radius:var(--zt-radius);background:var(--td-bg-color-container);color:var(--td-text-color-secondary);font-size:12px;line-height:20px}
.zt-card-tag-warn{background:var(--td-warning-color-light);color:var(--td-warning-color)}
.zt-api-meta{display:flex;align-items:center;gap:8px;font:var(--td-font-body-small);color:var(--td-text-color-secondary);min-width:0}
.zt-api-meta code{font-family:var(--td-font-family-code);font-size:12px;line-height:18px;padding:2px 6px;border-radius:4px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.zt-api-list{display:flex;flex-direction:column;gap:4px}
.zt-api-item{display:flex;align-items:center;gap:8px;min-width:0;font:var(--td-font-body-medium)}
.zt-api-id{flex:0 0 auto;font-family:var(--td-font-family-code);font-size:12px;color:var(--td-text-color-placeholder)}
.zt-api-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-api-extra{flex:0 0 auto;font-size:12px;color:var(--td-text-color-secondary)}
.zt-api-detail{margin:0;padding:8px 10px;border-radius:6px;background:var(--td-bg-color-container);font-family:var(--td-font-family-code);font-size:11px;line-height:17px;overflow:auto;max-height:220px}
.zt-api-path{margin-top:2px;font-family:var(--td-font-family-code);font-size:11px;color:var(--td-text-color-placeholder);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-doc-error{color:var(--td-error-color)}
.zt-card-title{font:var(--td-font-title-small);color:var(--td-text-color-primary)}
.zt-card-body{white-space:pre-wrap;word-break:break-word;color:var(--td-text-color-primary);font:var(--td-font-body-medium)}
.zt-card-sub{font:var(--td-font-body-small);color:var(--td-text-color-secondary);white-space:pre-wrap;word-break:break-word}
.zt-card-sub b{color:var(--td-text-color-primary);font-weight:600;display:block;margin-bottom:2px}
.zt-card-meta{display:flex;gap:16px;font:var(--td-font-body-small);color:var(--td-text-color-secondary);flex-wrap:wrap}
.zt-choices{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;min-width:0}
.zt-choice{display:inline-flex;align-items:center;justify-content:flex-start;height:auto;min-height:var(--td-comp-size-m);max-width:100%;padding:5px 15px;border:1px solid var(--td-border-level-2-color);border-radius:20px;background:var(--td-bg-color-specialcomponent);color:var(--td-text-color-primary);cursor:pointer;font:var(--td-font-body-medium);line-height:22px;white-space:normal;text-align:left;word-break:break-word;overflow-wrap:anywhere;transition:color .2s,border-color .2s,background-color .2s}
.zt-choice:hover{border-color:var(--td-brand-color-hover);color:var(--td-brand-color-hover)}
.zt-choice-primary{background:var(--td-brand-color);border-color:var(--td-brand-color);color:var(--td-text-color-anti)}
.zt-choice-primary:hover{background:var(--td-brand-color-hover);border-color:var(--td-brand-color-hover);color:var(--td-text-color-anti)}
.zt-result{background:var(--td-success-color-light);border:1px solid var(--td-success-color);border-radius:var(--td-radius-medium);padding:12px 16px;display:flex;flex-direction:column;gap:8px}
.zt-result-fail{background:var(--td-error-color-light);border-color:var(--td-error-color)}
.zt-result-title{font:var(--td-font-title-small);color:var(--td-success-color)}
.zt-result-sub{font:var(--td-font-body-medium);color:var(--td-text-color-primary);word-break:break-word}
.zt-result-fail .zt-result-title{color:var(--td-error-color)}
.zt-result-link{color:var(--td-text-color-brand);font:var(--td-font-body-small);text-decoration:none}
.zt-result-link:hover{text-decoration:underline}
.zt-case{border-top:1px solid var(--td-component-stroke);padding-top:12px;display:flex;flex-direction:column;gap:4px}
.zt-case-edit-step{display:grid;grid-template-columns:64px minmax(0,1fr);gap:6px 8px;align-items:start;padding:4px 0}
.zt-case-edit-step .zt-edit-textarea{grid-column:2}
.zt-case-title{font:var(--td-font-title-small)}
.zt-case-dir{display:inline-flex;align-items:center;height:20px;margin-left:8px;padding:0 6px;border-radius:var(--zt-radius);background:var(--td-bg-color-secondarycontainer);color:var(--td-text-color-secondary);font-size:12px;line-height:18px;font-weight:400}
.zt-case-row{font:var(--td-font-body-small);color:var(--td-text-color-primary)}
.zt-case-expect{color:var(--td-text-color-secondary)}
.zt-muted{color:var(--td-text-color-secondary)}
.zt-confirm{display:flex;flex-direction:column;gap:12px}
.zt-field{display:flex;align-items:center;gap:12px}
.zt-field-label{width:64px;flex:0 0 auto;font:var(--td-font-body-small);color:var(--td-text-color-secondary)}
.zt-field-value{font:var(--td-font-body-small);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-select{flex:1;min-width:0;height:var(--td-comp-size-m);padding:0 28px 0 var(--td-comp-paddingLR-s);background:var(--td-bg-color-specialcomponent);color:var(--td-text-color-primary);border:1px solid var(--td-border-level-2-color);border-radius:var(--td-radius-default);font:var(--td-font-body-medium);cursor:pointer;appearance:none;-webkit-appearance:none;text-overflow:ellipsis}
.zt-select:hover{border-color:var(--td-brand-color)}
.zt-select:focus,.zt-select:focus-visible{outline:none;border-color:var(--td-brand-color);box-shadow:0 0 0 2px var(--td-brand-color-focus)}
.zt-confirm-btn{align-self:flex-end}
.zt-composer{position:relative;padding:8px 16px 16px;display:flex;flex-direction:column;gap:8px;background:var(--td-bg-color-container);min-width:0;flex:0 0 auto}
.zt-composer-card{position:relative;display:flex;flex-direction:column;width:100%;box-sizing:border-box;border-radius:var(--dsw-radius-panel,28px);background:var(--dsw-specific-input-major,var(--td-bg-color-container));--dsw-elevation-stroke-color:var(--dsw-alias-border-l2,#0000001a);box-shadow:var(--dsw-elevation-soft,0 0 0 .5px var(--dsw-alias-border-l2,#0000001a),0 4px 16px 0 #00000008,0 0 24px 0 #00000008);overflow:hidden;transition:box-shadow .15s ease}
.zt-composer.zt-drop-active .zt-composer-card{outline:2px dashed var(--td-brand-color);outline-offset:2px}
.zt-image-chips{display:flex;flex-wrap:wrap;gap:8px;padding:0 4px 8px}
.zt-image-chip{position:relative;width:56px;height:56px;border-radius:8px;overflow:hidden;border:1px solid var(--td-component-stroke);background:var(--td-bg-color-container-hover)}
.zt-image-chip img{width:100%;height:100%;object-fit:cover;display:block}
.zt-image-chip-x{position:absolute;top:2px;right:2px;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer}
.zt-image-chip-x:hover{background:rgba(0,0,0,.75)}
.zt-msg-image-names{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;margin-top:6px}
.zt-msg-image-name{font-size:12px;line-height:18px;padding:2px 8px;border-radius:10px;background:var(--td-bg-color-container-hover);color:var(--td-text-color-secondary);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-chips{display:flex;gap:8px;flex-wrap:wrap}
.zt-chip{display:inline-flex;align-items:center;gap:4px;height:24px;max-width:220px;padding:0 4px 0 8px;background:var(--td-bg-color-secondarycontainer);border:1px solid var(--td-component-border);border-radius:var(--zt-radius);font:var(--td-font-body-small)}
.zt-chip-type{color:var(--td-brand-color);font-weight:600}
.zt-chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--td-text-color-secondary)}
.zt-chip-x{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 auto;border:0;background:transparent;color:var(--zt-icon-muted);cursor:pointer;padding:0;border-radius:var(--td-radius-small);transition:color .2s,background-color .2s}
.zt-chip-x:hover{color:var(--zt-icon-strong);background:var(--td-bg-color-component)}
.zt-quick{display:flex;gap:8px;flex-wrap:wrap}
.zt-chip-btn{display:inline-flex;align-items:center;justify-content:center;height:var(--td-comp-size-s);padding:0 11px;border:1px solid var(--td-border-level-2-color);border-radius:var(--zt-radius);background:var(--td-bg-color-specialcomponent);color:var(--td-text-color-primary);cursor:pointer;font:var(--td-font-body-small);gap:4px;transition:color .2s,border-color .2s}
.zt-chip-btn:hover{color:var(--td-brand-color-hover);border-color:var(--td-brand-color-hover)}
.zt-input{width:100%;box-sizing:border-box;min-height:36px;background:transparent;color:var(--dsw-alias-label-primary,var(--td-text-color-primary));border:0;border-radius:0;padding:12px 14px 4px;font:14px/24px var(--dsw-font-family,var(--td-font-family));caret-color:var(--dsw-alias-state-business-primary,var(--td-brand-color));outline:none;resize:none;overflow-y:auto}
.zt-input::placeholder{color:var(--dsw-alias-label-caption,var(--td-text-color-placeholder))}
.zt-input:hover{background:transparent}
.zt-input:focus,.zt-input:focus-visible{outline:none;border:0;box-shadow:none}
.zt-resize{display:flex;align-items:center;justify-content:center;height:10px;margin:-6px 0 -2px;cursor:ns-resize;user-select:none}
.zt-resize::before{content:'';width:38px;height:3px;border-radius:var(--td-radius-round);background:var(--td-border-level-2-color)}
.zt-resize:hover::before{background:var(--td-brand-color)}
.zt-composer-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;padding:2px 8px 8px 10px}
.zt-composer-tools{display:flex;align-items:center;gap:2px;flex:0 0 auto;min-width:0}
.zt-tool-btn{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--zt-icon);cursor:pointer;transition:background-color .12s,color .12s}
.zt-tool-btn:hover:not(:disabled){background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-tool-btn:disabled{opacity:.45;cursor:default}
.zt-tool-recording{color:var(--td-error-color)}
.zt-tool-recording svg{animation:zt-pulse 1.1s ease-in-out infinite}
@keyframes zt-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.zt-composer-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto;min-width:0}
.zt-model-wrap{position:relative;display:inline-flex;align-items:center;min-width:0;color:var(--td-text-color-secondary)}
.zt-model-wrap>svg{position:absolute;right:7px;pointer-events:none;opacity:.7}
.zt-model-chip{display:inline-flex;align-items:center;height:28px;max-width:150px;min-width:0;padding:0 24px 0 9px;border:0;border-radius:14px;background:transparent;color:var(--td-text-color-secondary);font-size:12px;line-height:18px;cursor:pointer;transition:background-color .12s,color .12s;appearance:none;-webkit-appearance:none;text-overflow:ellipsis}
.zt-model-chip:hover{background:var(--td-bg-color-container-hover);color:var(--td-text-color-primary)}
.zt-model-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-hint{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;font-size:12px;line-height:18px;color:var(--dsw-alias-label-caption,var(--td-text-color-placeholder))}
.zt-menu-backdrop{position:fixed;inset:0;z-index:39}
.zt-context-menu{position:fixed;z-index:41;min-width:168px;padding:4px;border:1px solid var(--td-component-stroke);border-radius:8px;background:var(--td-bg-color-container);box-shadow:var(--td-shadow-3,0 6px 24px rgba(0,0,0,.12))}
.zt-context-item{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--td-text-color-primary);font-size:13px;line-height:20px;text-align:left;cursor:pointer}
.zt-context-item:hover{background:var(--td-bg-color-container-hover)}
.zt-context-item svg{color:var(--td-text-color-secondary)}
.zt-context-head{padding:6px 10px 8px;margin-bottom:2px;border-bottom:1px solid var(--td-component-stroke);color:var(--td-text-color-placeholder);font-size:12px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-context-item-current{color:var(--td-text-color-placeholder);cursor:default}
.zt-context-check{margin-left:auto;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-context-item .zt-status-dot{width:6px;height:6px;border-radius:50%;background:var(--td-success-color)}
.zt-context-item .zt-status-dot-suspended{background:var(--td-warning-color)}
.zt-context-item .zt-status-dot-closed{background:var(--td-text-color-placeholder)}
.zt-context-subwrap{position:relative}
.zt-context-sub{display:none;position:absolute;left:calc(100% + 4px);top:-4px;min-width:148px}
.zt-context-subwrap:hover .zt-context-sub{display:block}
.zt-context-subwrap>.zt-context-item{width:100%}
.zt-context-caret{display:inline-flex;align-items:center;margin-left:auto;color:var(--td-text-color-placeholder)}
.zt-modal-grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.zt-composer-menu{position:absolute;z-index:40;left:16px;bottom:calc(100% - 8px);width:min(320px,calc(100% - 32px));max-height:min(360px,60vh);display:flex;flex-direction:column;border-radius:10px;background:var(--td-bg-color-container);border:1px solid var(--td-component-stroke);box-shadow:var(--td-shadow-3,0 6px 24px rgba(0,0,0,.12));overflow:hidden}
.zt-composer-menu-right{left:auto;right:16px}
.zt-menu-head{padding:10px 12px 6px;font-size:12px;line-height:18px;color:var(--td-text-color-placeholder);flex:0 0 auto}
.zt-menu-body{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-height:0;overflow:auto;padding:0 4px 4px}
.zt-menu-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:var(--td-text-color-primary);font:var(--td-font-body-medium);text-align:left;cursor:pointer}
.zt-menu-item:hover{background:var(--td-bg-color-container-hover)}
.zt-menu-item-active{background:var(--td-brand-color-light);color:var(--td-text-color-brand)}
.zt-menu-item-main{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-menu-item-meta{flex:0 0 auto;max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-menu-icon-placeholder{width:16px;height:16px;flex:0 0 16px}
.zt-menu-group{display:flex;flex-direction:column;gap:2px}
.zt-menu-group-label{padding:8px 8px 2px;font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-menu-empty{padding:12px 10px;font-size:12px;color:var(--td-text-color-placeholder)}
@container (max-width: 520px){.zt-hint{display:none}}
.zt-send{flex:0 0 auto;display:grid;place-items:center;width:34px;height:34px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-button-info-fill,var(--td-brand-color));color:#fff;cursor:pointer;transition:background-color .1s}
.zt-send:hover:not(:disabled){background:var(--dsw-alias-button-info-hover,var(--td-brand-color-hover))}
.zt-send:disabled{opacity:.4;cursor:default}
.zt-send.zt-send-busy:disabled{opacity:1;cursor:progress}
.zt-spinner{width:16px;height:16px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:zt-spin .8s linear infinite}
@media (prefers-reduced-motion:reduce){.zt-spinner{animation:none;border-right-color:currentColor;opacity:.6}}
.zt-select-wrap{position:relative;display:flex;align-items:center;flex:1 1 auto;min-width:0}
.zt-select-caret{position:absolute;right:8px;display:flex;color:var(--zt-icon);pointer-events:none}
.zt-right{position:relative}
.zt-panel-badge-dot{position:absolute;top:0;right:0;width:6px;height:6px;border-radius:50%;background:#e34d59;z-index:2}
.zt-version-line{display:inline-flex;align-items:center;gap:8px;min-width:0}
.zt-settings-btn{flex:0 0 auto}
.zt-model-select{height:26px;max-width:150px;min-width:90px;padding:0 22px 0 8px;border:1px solid var(--td-component-stroke);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font-size:12px;line-height:24px;cursor:pointer;appearance:auto}
.zt-model-select:hover{border-color:var(--td-brand-color)}
.zt-model-select:focus{outline:none;border-color:var(--td-brand-color)}
.zt-modal-section{font-size:12px;font-weight:600;color:var(--td-text-color-secondary);padding-top:2px}
.zt-modal-hint{padding:8px 0;color:var(--td-text-color-secondary);font-size:13px}
.zt-check-update{position:relative;display:inline-flex;align-items:center;gap:4px;padding:0;border:0;background:transparent;color:var(--td-text-color-brand);font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap}
.zt-check-update:hover{text-decoration:underline}
.zt-check-update:disabled{color:var(--td-text-color-placeholder);cursor:default;text-decoration:none}
.zt-check-update-new{font-weight:600}
.zt-update-dot{width:6px;height:6px;border-radius:50%;background:var(--td-error-color);display:inline-block}
.zt-update-pop{position:absolute;right:0;left:auto;bottom:calc(100% + 8px);z-index:45;width:calc(var(--zt-left-w, 300px) - 24px);max-width:calc(100vw - 24px);display:flex;align-items:flex-start;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--td-component-stroke);background:var(--td-bg-color-container);box-shadow:var(--td-shadow-3,0 6px 24px rgba(0,0,0,.12));font-size:12px;line-height:18px;color:var(--td-text-color-secondary);box-sizing:border-box}
.zt-update-pop-info{border-color:var(--td-brand-color-focus)}
.zt-update-pop-ok{border-color:var(--td-success-color-focus)}
.zt-update-pop-error{border-color:var(--td-error-color-focus);color:var(--td-error-color)}
.zt-update-pop-text{flex:1;min-width:0;word-break:break-word}
.zt-update-pop-close{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer}
.zt-update-pop-close:hover{background:var(--td-bg-color-container-hover)}
.zt-bell-btn{position:relative;flex:0 0 auto}
.zt-bell-dot{position:absolute;top:3px;right:3px;width:7px;height:7px;border-radius:50%;background:var(--td-error-color);box-shadow:0 0 0 1.5px var(--td-bg-color-container)}
.zt-btn-badge{position:absolute;top:1px;right:1px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--td-error-color);color:#fff;font-size:9px;line-height:14px;text-align:center;font-weight:500}
.zt-assign-menu{position:absolute;right:0;left:auto;bottom:calc(100% + 8px);z-index:40;width:calc(var(--zt-left-w, 300px) - 24px);max-width:calc(100vw - 24px);max-height:min(440px,74vh);display:flex;flex-direction:column;background:var(--td-bg-color-container);border:1px solid var(--td-component-stroke);border-radius:10px;box-shadow:var(--td-shadow-3,0 6px 24px rgba(0,0,0,.12));overflow:hidden;-webkit-app-region:no-drag}
.zt-assign-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px 6px;flex:0 0 auto;font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-assign-text-btn{border:0;background:transparent;color:var(--td-text-color-brand);font-size:12px;cursor:pointer;padding:0}
.zt-assign-list{display:flex;flex-direction:column;gap:1px;flex:1 1 auto;min-height:0;overflow:auto;padding:0 4px 4px}
.zt-assign-item{display:flex;align-items:flex-start;gap:6px;padding:7px 6px;border-radius:6px;min-width:0}
.zt-assign-item:hover{background:var(--td-bg-color-container-hover)}
.zt-assign-item-read{opacity:.65}
.zt-assign-unread-dot{width:6px;height:6px;border-radius:50%;background:var(--td-error-color);flex:0 0 auto;margin-top:7px}
.zt-assign-item-main{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0;padding:0;border:0;background:transparent;color:var(--td-text-color-primary);text-align:left;cursor:pointer;font:inherit;text-decoration:none}
.zt-assign-item-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--td-font-body-medium)}
.zt-assign-item-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--td-text-color-placeholder)}
.zt-assign-actions{display:flex;align-items:center;gap:0;flex:0 0 auto}
.zt-assign-actions .zt-icon-btn{width:24px;height:24px}
.zt-assign-empty{padding:12px 8px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-assign-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-top:1px solid var(--td-component-stroke);flex:0 0 auto;font-size:12px;color:var(--td-text-color-secondary)}
.zt-assign-toast{position:absolute;right:16px;top:56px;z-index:45;width:300px;max-width:calc(100% - 32px);display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;background:#fff7e6;border:1px solid #f0c36d;border-left:3px solid #ed7b2f;box-shadow:0 8px 28px rgba(0,0,0,.16);-webkit-app-region:no-drag}
body[data-ds-dark-theme] .zt-root .zt-assign-toast{background:#2e2718;border-color:#6b5420;border-left-color:#ed7b2f}
body[data-ds-dark-theme] .zt-root .zt-assign-toast-head{color:#f0d9a8}
.zt-assign-toast-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:18px;color:var(--td-text-color-secondary)}
.zt-assign-toast-body{display:flex;flex-direction:column;gap:4px}
.zt-assign-toast-row{display:flex;align-items:center;gap:6px;min-width:0;font:var(--td-font-body-medium)}
.zt-assign-kind{flex:0 0 auto;padding:0 4px;border-radius:3px;background:var(--td-bg-color-container-hover);font-size:11px;line-height:16px;color:var(--td-text-color-secondary)}
.zt-assign-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:inherit;text-decoration:none;cursor:pointer}
.zt-assign-title:hover,.zt-assign-item-main:hover .zt-assign-item-title{text-decoration:underline;color:var(--td-brand-color)}
.zt-assign-meta{flex:0 0 auto;font-size:11px;color:var(--td-text-color-placeholder)}
.zt-assign-toast-actions{display:flex;gap:8px;justify-content:flex-end}
.zt-history-menu{position:absolute;top:52px;right:8px;z-index:40;width:300px;max-width:calc(100% - 16px);max-height:min(420px,72vh);display:flex;flex-direction:column;background:var(--td-bg-color-container);border:1px solid var(--td-component-stroke);border-radius:10px;box-shadow:var(--td-shadow-3,0 6px 24px rgba(0,0,0,.12));overflow:hidden;-webkit-app-region:no-drag}
.zt-history-head{padding:10px 12px 6px;flex:0 0 auto;font-size:12px;line-height:18px;color:var(--td-text-color-placeholder)}
.zt-history-list{display:flex;flex-direction:column;gap:1px;flex:1 1 auto;min-height:0;overflow:auto;padding:0 4px 6px}
.zt-history-item{display:flex;align-items:center;gap:2px;padding:1px 2px 1px 8px;border-radius:6px;min-width:0}
.zt-history-item:hover{background:var(--td-bg-color-container-hover)}
.zt-history-item-active{background:var(--dsw-alias-interactive-bg-active)}
.zt-history-main{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;padding:7px 0;border:0;background:transparent;color:var(--td-text-color-primary);font:var(--td-font-body-medium);text-align:left;cursor:pointer}
.zt-history-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zt-history-time{flex:0 0 auto;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-history-action{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;flex:0 0 auto;border:0;border-radius:50%;background:transparent;color:var(--zt-icon-muted);cursor:pointer;opacity:0;transition:opacity .12s,color .12s}
.zt-history-item:hover .zt-history-action,.zt-history-item-active .zt-history-action{opacity:1}
.zt-history-action:hover{color:var(--zt-icon-strong);background:var(--td-bg-color-container-hover)}
.zt-history-archived-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;margin-top:4px;padding:8px;border:0;border-top:1px solid var(--td-component-stroke);background:transparent;color:var(--td-text-color-secondary);font-size:12px;line-height:18px;cursor:pointer}
.zt-history-archived-toggle:hover{color:var(--td-text-color-primary)}
.zt-history-empty{padding:10px 8px;font-size:12px;color:var(--td-text-color-placeholder)}
.zt-history-item-editing{background:var(--td-bg-color-container-hover)}
.zt-history-item-editing .zt-history-action{opacity:1}
.zt-history-edit{flex:1 1 auto;min-width:0;padding:4px 0}
.zt-history-input{width:100%;box-sizing:border-box;height:28px;padding:0 8px;border:1px solid var(--td-brand-color);border-radius:6px;background:var(--td-bg-color-container);color:var(--td-text-color-primary);font:var(--td-font-body-medium);outline:none}
.zt-tree::-webkit-scrollbar,.zt-table-wrap::-webkit-scrollbar,.zt-chat::-webkit-scrollbar,.zt-input::-webkit-scrollbar{width:6px;height:6px}
.zt-tree::-webkit-scrollbar-thumb,.zt-table-wrap::-webkit-scrollbar-thumb,.zt-chat::-webkit-scrollbar-thumb,.zt-input::-webkit-scrollbar-thumb{background:var(--td-scrollbar-color);border-radius:11px}
.zt-tree::-webkit-scrollbar-thumb:hover,.zt-table-wrap::-webkit-scrollbar-thumb:hover,.zt-chat::-webkit-scrollbar-thumb:hover,.zt-input::-webkit-scrollbar-thumb:hover{background:var(--td-scrollbar-hover-color)}
.zt-tree::-webkit-scrollbar-track,.zt-table-wrap::-webkit-scrollbar-track,.zt-chat::-webkit-scrollbar-track,.zt-input::-webkit-scrollbar-track{background:transparent}
`;

    const TODAY_REMINDER_CSS = `
.zt-today-reminder{position:absolute;right:24px;bottom:24px;z-index:30;display:flex;flex-direction:column;width:min(370px,calc(100vw - 32px));max-height:min(500px,calc(100vh - 48px));box-sizing:border-box;overflow:hidden;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,#fff));border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-md,12px);box-shadow:var(--dsw-elevation-panel,0 4px 16px rgba(0,0,0,.1));color:var(--dsw-alias-label-primary,#0f0f0f);font:var(--dsw-font-s-14,14px/22px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif);animation:zt-reminder-in .18s ease-out}
@keyframes zt-reminder-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.zt-today-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:14px 12px 10px 16px}
.zt-today-heading{display:flex;align-items:flex-start;gap:10px;min-width:0}
.zt-today-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:30px;height:30px;border-radius:8px;background:var(--dsw-alias-state-business-tertiary,#e4edfd);color:var(--dsw-alias-state-business-primary,#4176e6)}
.zt-today-title{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#0f0f0f)}
.zt-today-summary{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#545557)}
.zt-today-close{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#81858c);cursor:pointer}
.zt-today-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#0f0f0f)}
.zt-today-list{overflow:auto;max-height:280px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.zt-today-item{display:flex;flex-direction:column;gap:5px;width:100%;box-sizing:border-box;padding:10px 16px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.zt-today-item:last-child{border-bottom:0}
.zt-today-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.zt-today-task{display:-webkit-box;overflow:hidden;font-size:13px;line-height:1.45;color:var(--dsw-alias-label-primary,#0f0f0f);-webkit-line-clamp:2;-webkit-box-orient:vertical}
.zt-today-meta{display:flex;align-items:center;gap:8px}
.zt-today-due{font-size:12px;color:var(--dsw-alias-label-secondary,#545557)}
.zt-today-overdue{color:var(--dsw-alias-state-error-primary,#ec1313);font-weight:500}
.zt-today-tag{display:inline-flex;align-items:center;height:20px;box-sizing:border-box;padding:0 7px;border:1px solid transparent;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap}
.zt-today-tag-default{background:var(--dsw-alias-markdown-tag,#f5f6f7);border-color:var(--dsw-alias-border-l1,rgba(0,0,0,.06));color:var(--dsw-alias-label-secondary,#545557)}
.zt-today-tag-primary{background:var(--dsw-alias-state-business-tertiary,#e4edfd);color:var(--dsw-alias-state-business-primary,#4176e6)}
.zt-today-tag-success{background:var(--dsw-alias-state-success-tertiary,#e6faed);color:var(--dsw-alias-state-success-primary,#22c55e)}
.zt-today-tag-warning{background:var(--dsw-alias-state-warn-tertiary,#fef5e7);color:var(--dsw-alias-state-warn-label,#dd8629)}
.zt-today-tag-error{background:var(--dsw-alias-state-error-secondary,#f25a5a33);color:var(--dsw-alias-state-error-primary,#ec1313)}
.zt-today-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px 12px 16px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.zt-today-total{font-size:12px;color:var(--dsw-alias-label-secondary,#545557)}
.zt-today-actions{display:flex;gap:8px}
.zt-today-btn{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#545557);font:inherit;font-size:12px;cursor:pointer}
.zt-today-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary,#0f0f0f)}
.zt-today-btn-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,#0f0f0f);color:var(--dsw-alias-label-primary-foreground,#fff)}
.zt-today-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,#3c3c3d);color:var(--dsw-alias-label-primary-foreground,#fff)}
`;

    function TodayReminder(props) {
      const [enabled, setEnabled] = useState(todayReminderEnabled);
      const [visible, setVisible] = useState(false);
      const [tasks, setTasks] = useState([]);
      const [todayCount, setTodayCount] = useState(0);
      const [overdueCount, setOverdueCount] = useState(0);
      const snoozeTimer = useRef(null);

      useEffect(() => subscribeTodayReminder(setEnabled), []);
      useEffect(() => () => clearTimeout(snoozeTimer.current), []);

      useEffect(() => {
        if (!enabled) {
          setVisible(false);
          return undefined;
        }
        if (todayReminderSeen()) return undefined;
        let alive = true;
        api('/zentao/api/my-tasks')
          .then((data) => {
            if (!alive) return;
            const today = localDateKey();
            const items = (Array.isArray(data.tasks) ? data.tasks : [])
              .filter((item) => {
                const deadline = String(item.deadline || '');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline) || deadline > today) return false;
                if (item.done || item.status === 'closed' || item.status === 'cancel') return false;
                return true;
              })
              .sort(
                (a, b) =>
                  String(a.deadline).localeCompare(String(b.deadline)) ||
                  String(a.title || '').localeCompare(String(b.title || '')),
              );
            markTodayReminderSeen();
            if (!items.length) return;
            setTasks(items);
            setTodayCount(items.filter((item) => item.deadline === today).length);
            setOverdueCount(items.filter((item) => item.deadline < today).length);
            setVisible(true);
          })
          .catch(() => {
            /* not signed in / host older than this feature: stay silent */
          });
        return () => {
          alive = false;
        };
      }, [enabled]);

      if (!visible) return null;
      const today = localDateKey();
      const snooze = () => {
        setVisible(false);
        clearTimeout(snoozeTimer.current);
        snoozeTimer.current = setTimeout(() => {
          if (todayReminderStore.enabled) setVisible(true);
        }, 30 * 60 * 1000);
      };
      const openTasks = () => {
        setVisible(false);
        setTodayTasksPending(true);
        window.dispatchEvent(new Event(OPEN_TODAY_TASKS_EVENT));
        const layout = typeof props.layout === 'function' ? props.layout() : null;
        if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('zentao');
      };
      const summary = overdueCount
        ? '今天到期 ' + todayCount + ' 项 · 已逾期 ' + overdueCount + ' 项'
        : '今天有 ' + todayCount + ' 项任务到期';
      return h(
        'div',
        { className: 'zt-today-reminder', role: 'dialog', 'aria-label': '今日待办' },
        h('style', { key: 'zt-today-style' }, TODAY_REMINDER_CSS),
        h(
          'div',
          { className: 'zt-today-head' },
          h(
            'div',
            { className: 'zt-today-heading' },
            h('span', { className: 'zt-today-icon' }, h(GlyphIcon, { name: 'bell', size: 18 })),
            h(
              'div',
              null,
              h('div', { className: 'zt-today-title' }, '今日待办'),
              h('div', { className: 'zt-today-summary' }, summary),
            ),
          ),
          h(
            'button',
            {
              className: 'zt-today-close',
              type: 'button',
              title: '关闭',
              'aria-label': '关闭',
              onClick: () => setVisible(false),
            },
            h(GlyphIcon, { name: 'close', size: 14 }),
          ),
        ),
        h(
          'div',
          { className: 'zt-today-list' },
          tasks.map((item) =>
            h(
              'button',
              {
                key: item.id,
                className: 'zt-today-item',
                type: 'button',
                title: '查看任务',
                onClick: openTasks,
              },
              h('span', { className: 'zt-today-task' }, item.title || '任务 #' + item.id),
              h(
                'span',
                { className: 'zt-today-meta' },
                h('span', { className: 'zt-tag zt-tag-' + statusTone(item.status) }, item.statusText || item.status || '—'),
                h(
                  'span',
                  { className: 'zt-today-due' + (item.deadline < today ? ' zt-today-overdue' : '') },
                  item.deadline === today ? '今天' : '已逾期',
                ),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'zt-today-foot' },
          h('span', { className: 'zt-today-total' }, '共 ' + tasks.length + ' 项'),
          h(
            'div',
            { className: 'zt-today-actions' },
            h('button', { className: 'zt-today-btn', type: 'button', title: '30 分钟后再提醒', onClick: snooze }, '稍后提醒'),
            h('button', { className: 'zt-today-btn zt-today-btn-primary', type: 'button', onClick: openTasks }, '查看任务'),
          ),
        ),
      );
    }

    function PanelButton(props) {
      // The sidebar owns the clickable button; this entry renders only the icon.
      const size = Number(props.size) || 18;
      const [unread, setUnread] = useState(assignmentStore.unread);
      useEffect(() => {
        startAssignmentPolling();
        return subscribeAssignments(() => setUnread(assignmentStore.unread));
      }, []);
      return h(
        'span',
        {
          className: 'zt-panel-icon' + (props.active ? ' zt-panel-icon-active' : ''),
          title: unread ? unread + ' 条禅道指派提醒' : '禅道 AI 工作台',
          'aria-hidden': true,
          style: {
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: size,
            height: size,
            color: 'currentColor',
          },
        },
        h(Icon, { size }),
        unread ? h('span', { className: 'zt-panel-badge-dot', 'aria-hidden': true }) : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const layout = () => ctx.get('layout');
        ctx.effect(() =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({ name: 'sidebar.panellist', id: 'zentao', order: 4, label: '禅道 AI 工作台' }, (props) =>
              h(PanelButton, props),
            ),
          ),
        );
        ctx.effect(() =>
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: 'zentao' }, (props) =>
              h(Workbench, Object.assign({}, props, { layout: layout() })),
            ),
          ),
        );
        // Root overlay: loaded with the page, so the reminder can appear even
        // when the sidebar entry has never opened the workbench panel.
        ctx.effect(() =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register({ name: 'shell.overlay', id: 'zentao-today-reminder', order: 6 }, (props) =>
              h(TodayReminder, Object.assign({}, props, { layout })),
            ),
          ),
        );
      },
    };
  },
});
